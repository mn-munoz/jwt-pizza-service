const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const config = require('../config.js');
const { asyncHandler } = require('../endpointHelper.js');
const { DB, Role } = require('../database/database.js');
const metrics = require('../metrics.js');

const authRouter = express.Router();

// How long a login stays valid. A stolen token stops working after this, even if the user never logs out.
const authTokenTtlSeconds = config.authTokenTtlSeconds ?? 60 * 60;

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
      if (await DB.isLoggedIn(token)) {
        // Check the database to make sure the token is valid.
        req.user = jwt.verify(token, config.jwtSecret);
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
    let user;
    try {
      user = await DB.getUser(email, password);
    } catch (err) {
      metrics.authAttempt(false);
      throw err; // keep the original 404 response
    }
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

module.exports = { authRouter, setAuthUser, setAuth };
