const request = require('supertest');
const bcrypt = require('bcrypt');
const app = require('../service');
const { limiters } = require('../routes/authRouter.js');
const { randomName } = require('./testUtils.js');

// Under Jest the limits are loose so the other suites can create many users.
// These tests tighten them, then put them back.
const originalMax = Object.fromEntries(Object.entries(limiters).map(([name, l]) => [name, l.max]));

beforeEach(() => {
  for (const limiter of Object.values(limiters)) limiter.resetAll();
});

afterEach(() => {
  for (const [name, limiter] of Object.entries(limiters)) {
    limiter.max = originalMax[name];
    limiter.resetAll();
  }
  jest.restoreAllMocks();
});

function newUser() {
  return { name: 'protected diner', email: randomName() + '@test.com', password: 'diner-password' };
}

async function register(user) {
  return request(app).post('/api/auth').send(user);
}

async function login(email, password) {
  return request(app).put('/api/auth').send({ email, password });
}

describe('rate limits', () => {
  test('too many registrations from one address are refused', async () => {
    limiters.register.max = 2;
    expect((await register(newUser())).status).toBe(200);
    expect((await register(newUser())).status).toBe(200);

    const blocked = await register(newUser());
    expect(blocked.status).toBe(429);
    expect(blocked.body).toEqual({ message: 'too many attempts, try again later' });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('repeated wrong passwords lock that account for a while, even with the right password', async () => {
    const user = newUser();
    await register(user);
    limiters.loginByEmail.max = 3;

    for (let i = 0; i < 3; i++) {
      expect((await login(user.email, 'wrong-password')).status).toBe(404);
    }
    // Upper case must not get around the per-account count.
    expect((await login(user.email.toUpperCase(), user.password)).status).toBe(429);
  });

  test('a successful login clears the wrong guesses on that account', async () => {
    const user = newUser();
    await register(user);
    limiters.loginByEmail.max = 3;

    await login(user.email, 'wrong-password');
    await login(user.email, 'wrong-password');
    expect((await login(user.email, user.password)).status).toBe(200);
    await login(user.email, 'wrong-password');
    await login(user.email, 'wrong-password');
    expect((await login(user.email, user.password)).status).toBe(200);
  });

  test('one address guessing across many accounts is refused', async () => {
    limiters.loginByIp.max = 3;
    for (let i = 0; i < 3; i++) {
      expect((await login(randomName() + '@test.com', 'wrong-password')).status).toBe(404);
    }
    expect((await login(randomName() + '@test.com', 'wrong-password')).status).toBe(429);
  });
});

describe('login timing', () => {
  test('an email with no account still runs a bcrypt compare', async () => {
    const compare = jest.spyOn(bcrypt, 'compare');
    const res = await login(randomName() + '@test.com', 'some-password');
    expect(res.status).toBe(404);
    expect(compare).toHaveBeenCalledTimes(1);
  });
});

describe('password rules', () => {
  test('short passwords are allowed', async () => {
    const user = { ...newUser(), password: 'a' };
    expect((await register(user)).status).toBe(200);
    expect((await login(user.email, user.password)).status).toBe(200);
  });

  test('registration rejects a password longer than bcrypt can use', async () => {
    const res = await register({ ...newUser(), password: 'p'.repeat(73) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'password must be at most 72 bytes' });
  });

  test('changing to an overlong password is rejected and the old one keeps working', async () => {
    const user = newUser();
    const { body } = await register(user);
    const res = await request(app).put(`/api/user/${body.user.id}`).set('Authorization', `Bearer ${body.token}`).send({ password: 'p'.repeat(73) });
    expect(res.status).toBe(400);
    expect((await login(user.email, user.password)).status).toBe(200);
  });
});
