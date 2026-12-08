const request = require('supertest');
const app = require('../service');
const { randomName, loginAsNewAdmin } = require('./testUtils.js');

const diner = { name: 'pizza diner', email: 'd@test.com', password: 'diner-password' };
let dinerAuthToken;
let menuItem;
let franchise;
let store;
let adminAuthToken;

beforeAll(async () => {
  diner.email = randomName() + '@test.com';
  const registerRes = await request(app).post('/api/auth').send(diner);
  dinerAuthToken = registerRes.body.token;

  // The test database starts empty, so set up a menu item, franchise, and store as an admin.
  adminAuthToken = await loginAsNewAdmin();

  const newMenuItem = { title: randomName(), description: 'A test pizza', image: 'pizza1.png', price: 0.05 };
  const menuRes = await request(app).put('/api/order/menu').set('Authorization', `Bearer ${adminAuthToken}`).send(newMenuItem);
  menuItem = menuRes.body.find((item) => item.title === newMenuItem.title);

  const franchiseRes = await request(app).post('/api/franchise').set('Authorization', `Bearer ${adminAuthToken}`).send({ name: randomName(), admins: [] });
  franchise = franchiseRes.body;

  const storeRes = await request(app).post(`/api/franchise/${franchise.id}/store`).set('Authorization', `Bearer ${adminAuthToken}`).send({ name: 'SLC' });
  store = storeRes.body;
});

afterEach(() => {
  jest.restoreAllMocks();
});

function newOrder() {
  return { franchiseId: franchise.id, storeId: store.id, items: [{ menuId: menuItem.id, description: menuItem.title, price: menuItem.price }] };
}

// Stand in for the pizza factory so tests don't send real orders to it.
function mockFactory(ok, body) {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok, json: async () => body });
}

test('create an order', async () => {
  mockFactory(true, { reportUrl: 'http://factory/report', jwt: 'factory.jwt.token' });
  const order = newOrder();

  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(order);
  expect(orderRes.status).toBe(200);
  expect(orderRes.body).toMatchObject({ order, followLinkToEndChaos: 'http://factory/report', jwt: 'factory.jwt.token' });
  expect(orderRes.body.order.id).toEqual(expect.any(Number));

  // The order is saved for the diner
  const ordersRes = await request(app).get('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`);
  expect(ordersRes.status).toBe(200);
  expect(ordersRes.body.orders).toEqual(expect.arrayContaining([expect.objectContaining({ id: orderRes.body.order.id, franchiseId: franchise.id, storeId: store.id, items: [expect.objectContaining(order.items[0])] })]));
});

test('create an order when the factory fails', async () => {
  mockFactory(false, { reportUrl: 'http://factory/report' });

  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(newOrder());
  expect(orderRes.status).toBe(500);
  expect(orderRes.body).toEqual({ message: 'Failed to fulfill order at factory', followLinkToEndChaos: 'http://factory/report' });
});

test('create an order when the factory cannot be reached', async () => {
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('fetch failed'));

  const orderRes = await request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(newOrder());
  expect(orderRes.status).toBe(500);
  // The raw error stays in the log; the client gets a generic message and no stack trace.
  expect(orderRes.body).toEqual({ message: 'internal server error' });
});

test('create an order without logging in', async () => {
  const orderRes = await request(app).post('/api/order').send(newOrder());
  expect(orderRes.status).toBe(401);
});

describe('order validation', () => {
  function placeOrder(order) {
    return request(app).post('/api/order').set('Authorization', `Bearer ${dinerAuthToken}`).send(order);
  }

  test("a store from a different franchise is rejected and the factory isn't called", async () => {
    const otherFranchise = (await request(app).post('/api/franchise').set('Authorization', `Bearer ${adminAuthToken}`).send({ name: randomName(), admins: [] })).body;
    const fetchSpy = jest.spyOn(global, 'fetch');

    const res = await placeOrder({ ...newOrder(), franchiseId: otherFranchise.id });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'unknown store' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a store that does not exist is rejected', async () => {
    const res = await placeOrder({ ...newOrder(), storeId: 999999999 });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'unknown store' });
  });

  test.each([['missing', undefined], ['text', 'abc'], ['negative', -1], ['fraction', 1.5], ['object', { id: 1 }]])('a %s storeId is rejected', async (_, storeId) => {
    const res = await placeOrder({ ...newOrder(), storeId });
    expect(res.status).toBe(400);
  });

  test('ids sent as numeric strings, like the frontend does, are accepted', async () => {
    mockFactory(true, { reportUrl: 'http://factory/report', jwt: 'factory-jwt' });
    const res = await placeOrder({ ...newOrder(), franchiseId: String(franchise.id), storeId: String(store.id) });
    expect(res.status).toBe(200);
    expect(res.body.order).toMatchObject({ franchiseId: franchise.id, storeId: store.id });
  });

  test('the same pizza twice is two items', async () => {
    mockFactory(true, { reportUrl: 'http://factory/report', jwt: 'factory-jwt' });
    const item = newOrder().items[0];
    const res = await placeOrder({ ...newOrder(), items: [item, item] });
    expect(res.status).toBe(200);
    expect(res.body.order.items).toHaveLength(2);
  });

  test('an order of 20 items is allowed but 21 is too many', async () => {
    mockFactory(true, { reportUrl: 'http://factory/report', jwt: 'factory-jwt' });
    const item = newOrder().items[0];
    expect((await placeOrder({ ...newOrder(), items: Array(20).fill(item) })).status).toBe(200);

    const res = await placeOrder({ ...newOrder(), items: Array(21).fill(item) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'an order can have at most 20 items' });
  });

  test('an unknown menu item is rejected', async () => {
    const res = await placeOrder({ ...newOrder(), items: [{ menuId: 999999999 }] });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'unknown menu item' });
  });
});
