const request = require('supertest');
const app = require('../service');
const { randomName, loginAsNewAdmin } = require('./testUtils.js');

const testUser = { name: 'pizza diner', email: 'reg@test.com', password: 'diner-password' };
let testUserAuthToken;
const menuItem = { title: 'Crusty', description: 'A dry mouthed favorite', image: 'pizza4.png', price: 0.0028 };

beforeAll(async () => {
  testUser.email = randomName() + '@test.com';
  const registerRes = await request(app).post('/api/auth').send(testUser);
  testUserAuthToken = registerRes.body.token;

  // The test database starts empty, so add a menu item as an admin.
  const adminAuthToken = await loginAsNewAdmin();
  const addRes = await request(app).put('/api/order/menu').set('Authorization', `Bearer ${adminAuthToken}`).send(menuItem);
  menuItem.id = addRes.body.find((item) => item.title === menuItem.title).id;
});

test('login', async () => {
  const loginRes = await request(app).put('/api/auth').send(testUser);
  expect(loginRes.status).toBe(200);
  expect(loginRes.body.token).toMatch(/^[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*\.[a-zA-Z0-9\-_]*$/);

  const user = { ...testUser, roles: [{ role: 'diner' }] };
  delete user.password;
  expect(loginRes.body.user).toMatchObject(user);
});


test('get menu as registered user', async () => {
  const menuRes = await request(app).get('/api/order/menu').set('Authorization', `Bearer ${testUserAuthToken}`);
  expect(menuRes.status).toBe(200);
  expect(menuRes.body).toEqual(expect.arrayContaining([expect.objectContaining(menuItem)]));
});

describe('session expiry and revocation', () => {
  const jwt = require('jsonwebtoken');
  const { DB } = require('../database/database.js');

  async function registerUser() {
    const user = { name: 'session tester', email: randomName() + '@test.com', password: 'original-password' };
    const res = await request(app).post('/api/auth').send(user);
    return { ...user, id: res.body.user.id, token: res.body.token };
  }

  function me(token) {
    return request(app).get('/api/user/me').set('Authorization', `Bearer ${token}`);
  }

  test('token carries a one hour expiry and a unique id', async () => {
    const user = await registerUser();
    const claims = jwt.decode(user.token);
    expect(claims.exp - claims.iat).toBe(60 * 60);
    expect(claims.jti).toBeTruthy();

    const loginRes = await request(app).put('/api/auth').send({ email: user.email, password: user.password });
    expect(loginRes.body.token).not.toBe(user.token);
  });

  test('expired session is rejected', async () => {
    const user = await registerUser();
    expect((await me(user.token)).status).toBe(200);

    const connection = await DB.getConnection();
    try {
      await DB.query(connection, `UPDATE auth SET expiresAt = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE userId=?`, [user.id]);
    } finally {
      connection.end();
    }

    expect((await me(user.token)).status).toBe(401);
  });

  test('password change revokes every existing session', async () => {
    const user = await registerUser();
    const loginRes = await request(app).put('/api/auth').send({ email: user.email, password: user.password });
    const otherDeviceToken = loginRes.body.token;

    const updateRes = await request(app)
      .put(`/api/user/${user.id}`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ password: 'changed-password' });
    expect(updateRes.status).toBe(200);

    expect((await me(user.token)).status).toBe(401);
    expect((await me(otherDeviceToken)).status).toBe(401);
    expect((await me(updateRes.body.token)).status).toBe(200);
  });

  test('changing only the name keeps existing sessions', async () => {
    const user = await registerUser();
    const updateRes = await request(app)
      .put(`/api/user/${user.id}`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'renamed' });
    expect(updateRes.status).toBe(200);
    expect((await me(user.token)).status).toBe(200);
  });
});

describe('error responses do not leak internals', () => {
  test('a database error returns a generic 500 with no stack trace', async () => {
    // The name column is VARCHAR(255), so MySQL rejects this with "Data too long for column 'name'".
    const res = await request(app).post('/api/auth').send({ name: 'x'.repeat(300), email: randomName() + '@test.com', password: 'diner-password' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'internal server error' });
  });

  test('malformed JSON is a 400 without a stack trace', async () => {
    const res = await request(app).put('/api/auth').set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.stack).toBeUndefined();
  });

  test('our own error messages still reach the client', async () => {
    const res = await request(app).put('/api/auth').send({ email: randomName() + '@test.com', password: 'wrong-password' });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: 'unknown user' });
  });
});

test('the public docs list endpoints but no infrastructure details', async () => {
  const res = await request(app).get('/api/docs');
  expect(res.status).toBe(200);
  expect(res.body.endpoints.length).toBeGreaterThan(0);
  expect(res.body.config).toBeUndefined();
  const config = require('../config.js');
  const text = JSON.stringify(res.body);
  expect(text).not.toContain(config.db.connection.host);
  expect(text).not.toContain(config.factory.url);
});
