const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../config.js');
const { asyncHandler } = require('../endpointHelper.js');
const { DB, Role } = require('../database/database.js');
const metrics = require('../metrics.js');
const { RateLimiter, tooManyRequests } = require('../rateLimiter.js');

const authRouter = express.Router();

// How long a login stays valid. A stolen token stops working after this, even if the user never logs out.
const authTokenTtlSeconds = config.authTokenTtlSeconds ?? 60 * 60;

// Brute-force protection. Tests register and log in hundreds of times from one address,
// so under Jest the limits are loose; the rate-limit tests tighten them on purpose.
const isTest = process.env.NODE_ENV === 'test';
const MINUTE = 60 * 1000;
const limiters = {
  // New accounts per client address.
  register: new RateLimiter({ windowMs: 60 * MINUTE, max: isTest ? 10000 : 10 }),
  // Failed logins per client address: stops one client guessing across many accounts.
  loginByIp: new RateLimiter({ windowMs: 15 * MINUTE, max: isTest ? 10000 : 20 }),
  // Failed logins per email: stops guessing one account's password, even from many addresses.
  loginByEmail: new RateLimiter({ windowMs: 15 * MINUTE, max: isTest ? 10000 : 5 }),
};

// bcrypt only uses the first 72 bytes of a password, so anything longer would be silently cut.
const MAX_PASSWORD_BYTES = 72;
function passwordProblem(password) {
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
    return `password must be at most ${MAX_PASSWORD_BYTES} bytes`;
  }
  return null;
}

authRouter.docs = [
  {
    method: 'POST',
    path: '/api/auth',
    description: 'Register a new user',
    example: `curl -X POST localhost:3000/api/auth -d '{"name":"pizza diner", "email":"d@jwt.com", "password":"diner"}' -H 'Content-Type: application/json'`,
    response: { user: { id: 2, name: 'pizza diner', email: 'd@jwt.com', roles: [{ role: 'diner' }] }, token: 'tttttt' },
  },
  {
    method: 'PUT',
    path: '/api/auth',
    description: 'Login existing user',
    example: `curl -X PUT localhost:3000/api/auth -d '{"email":"a@jwt.com", "password":"admin"}' -H 'Content-Type: application/json'`,
    response: { user: { id: 1, name: '常用名字', email: 'a@jwt.com', roles: [{ role: 'admin' }] }, token: 'tttttt' },
  },
  {
    method: 'DELETE',
    path: '/api/auth',
    requiresAuth: true,
    description: 'Logout a user',
    example: `curl -X DELETE localhost:3000/api/auth -H 'Authorization: Bearer tttttt'`,
    response: { message: 'logout successful' },
  },
];

async function setAuthUser(req, res, next) {
  const token = readAuthToken(req);
  if (token) {
    try {
      // The token only proves who the caller is. Checking its signature first means a forged
      // or garbage token is rejected without a database trip.
      const claims = jwt.verify(token, config.jwtSecret);
      // What they may do (roles), and their current name and email, come from the database,
      // which also confirms the session was not logged out or revoked.
      const user = await DB.getSessionUser(token, claims.id);
      if (user) {
        req.user = user;
        req.user.isRole = (role) => !!req.user.roles.find((r) => r.role === role);
        metrics.userSeen(req.user.id);
      }
    } catch {
      req.user = null;
    }
  }
  next();
}

// Authenticate token
authRouter.authenticateToken = (req, res, next) => {
  if (!req.user) {
    return res.status(401).send({ message: 'unauthorized' });
  }
  next();
};

// register
authRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const { name, email, password } = req.body;
    if (typeof name !== 'string' || !name || typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
      return res.status(400).json({ message: 'name, email, and password are required' });
    }
    const problem = passwordProblem(password);
    if (problem) {
      return res.status(400).json({ message: problem });
    }
    // Every attempt counts, including ones rejected for a taken email, so the 409
    // cannot be used to check a long list of emails quickly.
    if (limiters.register.isLimited(req.ip)) {
      return tooManyRequests(res, limiters.register, req.ip);
    }
    limiters.register.hit(req.ip);
    const user = await DB.addUser({ name, email, password, roles: [{ role: Role.Diner }] });
    const auth = await setAuth(user);
    metrics.userSeen(user.id);
    res.json({ user: user, token: auth });
  })
);

// login
authRouter.put(
  '/',
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
      metrics.authAttempt(false);
      return res.status(400).json({ message: 'email and password are required' });
    }
    // Checked before touching the database, so a blocked client costs no bcrypt work.
    const emailKey = email.toLowerCase();
    if (limiters.loginByIp.isLimited(req.ip)) {
      metrics.authAttempt(false);
      return tooManyRequests(res, limiters.loginByIp, req.ip);
    }
    if (limiters.loginByEmail.isLimited(emailKey)) {
      metrics.authAttempt(false);
      return tooManyRequests(res, limiters.loginByEmail, emailKey);
    }
    let user;
    try {
      user = await DB.getUser(email, password);
    } catch (err) {
      metrics.authAttempt(false);
      if (err.statusCode === 404) {
        limiters.loginByIp.hit(req.ip);
        limiters.loginByEmail.hit(emailKey);
      }
      throw err; // keep the original 404 response
    }
    // The owner got in, so earlier wrong guesses on this account no longer matter.
    // The per-address count is not reset: an attacker could log into their own account to clear it.
    limiters.loginByEmail.reset(emailKey);
    metrics.authAttempt(true);
    metrics.userSeen(user.id);
    const auth = await setAuth(user);
    res.json({ user: user, token: auth });
  })
);

// logout
authRouter.delete(
  '/',
  authRouter.authenticateToken,
  asyncHandler(async (req, res) => {
    metrics.userLoggedOut(req.user.id);
    await clearAuth(req);
    res.json({ message: 'logout successful' });
  })
);

async function setAuth(user) {
  // jwtid makes every login a distinct session, so two logins in the same second
  // (or on two devices) never share a token that one logout or revocation would affect.
  const token = jwt.sign(user, config.jwtSecret, { expiresIn: authTokenTtlSeconds, jwtid: crypto.randomUUID() });
  await DB.loginUser(user.id, token, authTokenTtlSeconds);
  return token;
}

async function clearAuth(req) {
  const token = readAuthToken(req);
  if (token) {
    await DB.logoutUser(token);
  }
}

function readAuthToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    return authHeader.split(' ')[1];
  }
  return null;
}

module.exports = { authRouter, setAuthUser, setAuth, passwordProblem, limiters };
