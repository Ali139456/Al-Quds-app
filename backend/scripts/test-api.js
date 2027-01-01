/**
 * End-to-end API test: customer, rider, admin and inventory.
 * It creates and changes data, so it only runs against a local database.
 *
 *   DATABASE_URL=postgresql://postgres:password@localhost:5432/alquds_test npm test
 */
const assert = require('assert/strict');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.TEST_PORT) || 4055;
const STORAGE_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = { email: 'admin@test.local', password: 'test-admin-password' };

const dbHost = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : '';
if (!['localhost', '127.0.0.1'].includes(dbHost)) {
  console.error('Refusing to run: DATABASE_URL must point to a local test database.');
  process.exit(1);
}

// Stands in for Supabase Storage.
const bucket = new Map();
const storageServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.headers.apikey !== 'test-key') return res.writeHead(401).end();
    const key = req.url.replace(/^\/storage\/v1\/object\/(authenticated\/)?uploads\//, '');
    if (req.url.startsWith('/storage/v1/bucket')) return res.writeHead(200).end('{}');
    if (req.method === 'POST') {
      bucket.set(key, Buffer.concat(chunks));
      return res.writeHead(200).end('{}');
    }
    return bucket.has(key) ? res.writeHead(200).end(bucket.get(key)) : res.writeHead(404).end();
  });
});

async function call(method, url, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers, body: form || (body && JSON.stringify(body)) });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = text;
  }
  return { status: res.status, data };
}

async function ok(method, url, options) {
  const res = await call(method, url, options);
  assert.equal(res.status, 200, `${method} ${url} -> ${res.status} ${JSON.stringify(res.data)}`);
  return res.data;
}

async function refused(status, method, url, options) {
  const res = await call(method, url, options);
  assert.equal(res.status, status, `${method} ${url} -> ${res.status}, expected ${status}: ${JSON.stringify(res.data)}`);
  return res.data;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('  ok  ' + name);
}

async function runTests() {
  const stamp = Date.now();
  const phone = '03' + String(stamp).slice(-9);
  const orderBody = (items, extra = {}) => ({
    items,
    total: 1200,
    addressLine: 'House 1, Saddar',
    latitude: 33.6,
    longitude: 73.05,
    customerName: 'Test Customer',
    customerPhone: '03001112222',
    ...extra,
  });
  let admin;
  let customer;
  let other;
  let rider;
  let menu;
  let stockItem;
  let orderId;

  await test('public menu, categories, deals, settings and banners load', async () => {
    menu = await ok('GET', '/api/menu');
    const seed = require('../db/seed-menu.js');
    assert.ok(seed.every((s) => menu.some((m) => m.id === s.id)));
    assert.equal(typeof menu[0].price, 'number');
    assert.equal(menu[0].stockAvailable, true);
    assert.ok(menu.find((m) => m.category === 'burgers').addons.length > 0);
    assert.ok((await ok('GET', '/api/categories')).length >= 6);
    const deals = await ok('GET', '/api/deals');
    assert.ok(deals.length >= 2 && deals[0].items.length > 0);
    await ok('GET', `/api/deals/${deals[0].id}`);
    await refused(404, 'GET', '/api/deals/nope');
    assert.equal((await ok('GET', '/api/settings')).storeOpen, true);
    assert.ok((await ok('GET', '/api/banners')).length >= 2);
    assert.ok((await ok('GET', '/api/addons')).length >= 8);
    await ok('GET', '/api/menu/featured');
  });

  await test('admin routes are closed without an admin login', async () => {
    for (const url of ['orders', 'users', 'stats', 'menu', 'inventory', 'settings', 'trash', 'reports']) {
      await refused(401, 'GET', `/api/admin/${url}`);
      await refused(401, 'GET', `/api/admin/${url}`, { token: 'admin-local' });
      await refused(401, 'GET', `/API/Admin/${url}`);
    }
    await refused(401, 'POST', '/api/admin/login', { body: { email: 'admin@alquds.local', password: 'admin123' } });
    admin = (await ok('POST', '/api/admin/login', { body: ADMIN })).token;
  });

  await test('customers register with their own password; 123456 opens nothing', async () => {
    const email = `c${stamp}@test.local`;
    customer = await ok('POST', '/api/auth/register', { body: { name: 'Cust', email, phone: '0300', password: 'my-password' } });
    other = await ok('POST', '/api/auth/register', { body: { name: 'Other', email: `o${stamp}@test.local`, password: 'my-password' } });
    await refused(409, 'POST', '/api/auth/register', { body: { name: 'Again', email, password: 'my-password' } });
    await refused(401, 'POST', '/api/auth/login', { body: { email, password: '123456' } });
    customer = await ok('POST', '/api/auth/login', { body: { email: email.toUpperCase(), password: 'my-password' } });
    await refused(401, 'GET', '/api/admin/orders', { token: customer.token });
    await refused(401, 'GET', '/api/orders', { token: customer.token + 'x' });
    await ok('POST', '/api/users', { token: customer.token, body: { name: 'New Name', email, phone: '0301' } });
    await refused(401, 'POST', '/api/users', { body: { id: customer.id, email: 'thief@test.local' } });
  });

  await test('inventory, recipes and stock limits', async () => {
    stockItem = await ok('POST', '/api/admin/inventory', {
      token: admin,
      body: { name: `Chicken ${stamp}`, unit: 'kg', quantity: 1, lowStock: 0.5 },
    });
    assert.equal(stockItem.quantity, 1);
    const recipe = await ok('PUT', '/api/admin/recipes', {
      token: admin,
      body: { targetType: 'menu_item', targetId: menu[0].id, ingredients: [{ inventoryItemId: stockItem.id, amount: 100, unit: 'g' }] },
    });
    assert.equal(recipe.ingredients.length, 1);
    const item = (await ok('GET', '/api/menu')).find((m) => m.id === menu[0].id);
    assert.equal(item.stockMaxQty, 10);
    const line = { foodId: item.id, name: item.name, price: item.price, quantity: 11 };
    const res = await refused(409, 'POST', '/api/orders', { body: orderBody([line]) });
    assert.match(res.error, /Only 10 left/);
    assert.equal((await ok('POST', '/api/inventory/check', { body: { items: [line] } })).ok, false);
    await ok('GET', '/api/admin/inventory/summary', { token: admin });
    await ok('GET', '/api/admin/recipes/targets', { token: admin });
  });

  await test('customer places an order and only they can see it', async () => {
    orderId = `order_${stamp}123456`;
    const body = orderBody(
      [
        { foodId: menu[0].id, name: menu[0].name, price: menu[0].price, quantity: 2, addons: 'Fries', image: 'data:image/png;base64,AAAA' },
        { foodId: menu[1].id, name: menu[1].name, price: 99.5, quantity: 1 },
      ],
      { id: orderId, userId: other.id, couponId: 'coupon_welcome', couponCode: 'WELCOME50', loyaltyPointsEarned: 99999 }
    );
    await ok('POST', '/api/orders', { token: customer.token, body });
    await refused(409, 'POST', '/api/orders', { token: customer.token, body });
    const mine = await ok('GET', '/api/orders', { token: customer.token });
    assert.equal(mine.length, 1);
    assert.match(mine[0].created_at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.match(mine[0].items_summary, / x2,/);
    assert.equal((await ok('GET', `/api/orders?userId=${customer.id}`, { token: other.token })).length, 0);
    await refused(401, 'GET', '/api/orders');
    await refused(404, 'GET', `/api/orders/${orderId}`);
    await refused(404, 'GET', `/api/orders/${orderId}`, { token: other.token });
    await refused(404, 'GET', `/api/orders/${orderId}/tracking`);
    const detail = await ok('GET', `/api/orders/${orderId}`, { token: customer.token });
    assert.equal(detail.items.length, 2);
    assert.equal(detail.items[0].image, menu[0].image);
    assert.equal(detail.items[1].price, 99.5);
    assert.equal((await ok('GET', '/api/loyalty/x', { token: customer.token })).points, 60);
  });

  await test('guest order, bad location and closed store', async () => {
    const items = [{ foodId: menu[2].id, name: menu[2].name, price: 500, quantity: 1 }];
    const guest = await ok('POST', '/api/orders', { body: orderBody(items, { userId: customer.id }) });
    assert.equal((await ok('GET', `/api/orders/${guest.id}`)).user_id, 'guest');
    await refused(400, 'POST', '/api/orders', { body: orderBody(items, { latitude: 24.8, longitude: 67 }) });
    await refused(400, 'POST', '/api/orders', { body: orderBody([]) });
    await ok('PATCH', '/api/admin/settings', { token: admin, body: { store_open: '0' } });
    await refused(503, 'POST', '/api/orders', { body: orderBody(items) });
    await ok('PATCH', '/api/admin/settings', { token: admin, body: { store_open: '1' } });
  });

  await test('admin adds a rider; the rider logs in with the code from the dashboard', async () => {
    await refused(401, 'POST', '/api/auth/otp/send', { body: { phone, purpose: 'rider_create' } });
    const { demoOtp } = await ok('POST', '/api/auth/otp/send', { token: admin, body: { phone, purpose: 'rider_create' } });
    const created = await ok('POST', '/api/admin/riders', { token: admin, body: { name: 'Rider', phone, otp: demoOtp } });
    const sent = await ok('POST', '/api/auth/otp/send', { body: { phone, purpose: 'login' } });
    assert.equal(sent.demoOtp, undefined);
    const listed = (await ok('GET', '/api/admin/riders', { token: admin })).find((r) => r.id === created.id);
    await refused(401, 'POST', '/api/auth/login/phone', { body: { phone, otp: '000000' } });
    rider = await ok('POST', '/api/auth/login/phone', { body: { phone, otp: listed.login_code } });
    assert.equal(rider.role, 'rider');
    await refused(401, 'POST', '/api/auth/login/phone', { body: { phone, otp: listed.login_code } });
  });

  await test('rider delivers the order; stock goes down once and comes back on cancel', async () => {
    await refused(403, 'GET', '/api/rider/orders', { token: customer.token });
    await refused(401, 'GET', `/api/rider/orders?riderId=${rider.id}`);
    await refused(403, 'PATCH', `/api/rider/orders/${orderId}/status`, { token: rider.token, body: { status: 'delivered' } });
    const assigned = await ok('PATCH', `/api/admin/orders/${orderId}`, { token: admin, body: { riderId: rider.id } });
    assert.equal(assigned.status, 'confirmed');
    const list = await ok('GET', '/api/rider/orders', { token: rider.token });
    assert.equal(list.available.length, 1);
    assert.equal(list.available[0].items.length, 2);
    await ok('GET', `/api/rider/orders/${orderId}`, { token: rider.token });
    await ok('PATCH', `/api/rider/orders/${orderId}/status`, { token: rider.token, body: { status: 'out_for_delivery' } });
    await ok('PATCH', '/api/rider/location', { token: rider.token, body: { latitude: 33.61, longitude: 73.06 } });
    await ok('PATCH', '/api/rider/location', { token: rider.token, body: { latitude: 33.62, longitude: 73.07 } });
    const track = await ok('GET', `/api/orders/${orderId}/tracking`, { token: customer.token });
    assert.equal(track.riderLatitude, 33.62);

    const stock = async () =>
      (await ok('GET', '/api/admin/inventory', { token: admin })).items.find((i) => i.id === stockItem.id).quantity;
    await ok('PATCH', `/api/rider/orders/${orderId}/status`, { token: rider.token, body: { status: 'delivered' } });
    assert.ok(Math.abs((await stock()) - 0.8) < 1e-9);
    const day = new Date().toISOString().slice(0, 10);
    const done = await ok('GET', `/api/rider/orders/completed?search=test&date=${day}`, { token: rider.token });
    assert.equal(done.total, 1);
    await ok('PATCH', `/api/admin/orders/${orderId}`, { token: admin, body: { status: 'cancelled' } });
    assert.ok(Math.abs((await stock()) - 1) < 1e-9);
  });

  await test('notifications belong to their owner', async () => {
    await refused(401, 'GET', `/api/notifications?userId=${customer.id}`);
    const list = await ok('GET', '/api/notifications', { token: customer.token });
    assert.ok(list.length >= 4);
    await ok('PATCH', `/api/notifications/${list[0].id}/read`, { token: other.token });
    assert.equal((await ok('GET', '/api/notifications', { token: customer.token })).filter((n) => n.read).length, 0);
    await ok('PATCH', '/api/notifications/read-all', { token: customer.token });
    assert.equal((await ok('GET', '/api/notifications', { token: customer.token })).filter((n) => !n.read).length, 0);
  });

  await test('admin orders, phone order, reports, trash and restore', async () => {
    const manual = await ok('POST', '/api/admin/orders', {
      token: admin,
      body: {
        source: 'phone', customerName: 'Walk in', customerPhone: '0300', addressLine: 'Saddar', total: 500,
        items: [{ foodId: menu[3].id, name: menu[3].name, price: 500, quantity: 1 }],
      },
    });
    await ok('PATCH', `/api/admin/orders/${manual.id}`, { token: admin, body: { status: 'preparing', riderId: rider.id } });
    const orders = await ok('GET', '/api/admin/orders', { token: admin });
    assert.ok(orders.every((o) => o.items.length > 0 && o.items_text));
    assert.equal(orders.find((o) => o.id === manual.id).status, 'preparing');
    assert.ok((await ok('GET', '/api/admin/reports', { token: admin })).todayOrders >= 3);
    await ok('GET', '/api/admin/stats', { token: admin });

    const remove = async (url, type, id) => {
      await ok('DELETE', `/api/admin/${url}/${id}`, { token: admin });
      await refused(404, 'DELETE', `/api/admin/${url}/${id}`, { token: admin });
      const entry = (await ok('GET', '/api/admin/trash', { token: admin })).find((t) => t.entityType === type && t.entityId === String(id));
      assert.equal(entry.daysUntilPurge, 30);
      const item = await ok('GET', `/api/admin/trash/${entry.id}`, { token: admin });
      assert.equal(item.payload.password_hash, undefined);
      await ok('POST', `/api/admin/trash/${entry.id}/restore`, { token: admin });
    };
    await remove('orders', 'order', manual.id);
    assert.equal((await ok('GET', `/api/orders/${manual.id}`, { token: admin })).items.length, 1);
    await remove('menu', 'menu_item', menu[5].id);
    await remove('addons', 'addon', 'addon_7up');
    await remove('deals', 'deal', 'deal_family_feast');
    await remove('riders', 'rider', rider.id);
    await remove('banners', 'banner', (await ok('GET', '/api/admin/banners', { token: admin }))[0].id);
    await refused(409, 'DELETE', '/api/admin/categories/burgers', { token: admin });
    const category = await ok('POST', '/api/admin/categories', { token: admin, body: { name: `Soup ${stamp}` } });
    await remove('categories', 'category', category.id);
  });

  await test('admin edits menu, add-ons, deals, coupons, banners, zones and campaigns', async () => {
    const auth = { token: admin };
    const item = await ok('POST', '/api/admin/menu', { ...auth, body: { name: `Soup ${stamp}`, price: 250, category: 'pasta' } });
    await ok('PATCH', `/api/admin/menu/${item.id}`, { ...auth, body: { price: 300, inStock: false, varieties: [{ name: 'L', priceModifier: 10 }] } });
    await ok('PATCH', `/api/admin/menu/${item.id}/featured`, { ...auth, body: { featured: true } });
    const found = await ok('GET', `/api/admin/menu?q=soup ${stamp}`, auth);
    assert.deepEqual([found.total, found.items[0].price, found.items[0].inStock], [1, 300, false]);
    const addon = await ok('POST', '/api/admin/addons', { ...auth, body: { name: `Dip ${stamp}`, price: 50 } });
    await ok('PATCH', `/api/admin/addons/${addon.id}`, { ...auth, body: { price: 60 } });
    const deal = await ok('POST', '/api/admin/deals', { ...auth, body: { title: `Deal ${stamp}`, dealPrice: 999, menuItemIds: [menu[0].id] } });
    await ok('PATCH', `/api/admin/deals/${deal.id}`, { ...auth, body: { active: false } });
    assert.equal((await ok('POST', '/api/admin/recipes/build-deal', { ...auth, body: { dealId: deal.id } })).ingredients.length, 1);
    const coupon = { id: `c_${stamp}`, code: `t${stamp}`, type: 'percent', value: 10 };
    await ok('POST', '/api/admin/coupons', { ...auth, body: coupon });
    await ok('POST', '/api/admin/coupons', { ...auth, body: { ...coupon, value: 20 } });
    assert.equal((await ok('POST', '/api/coupons/validate', { body: { code: coupon.code, subtotal: 1000 } })).discount, 200);
    const banner = await ok('POST', '/api/admin/banners', { ...auth, body: { title: 'B', image: '/uploads/x.jpg' } });
    await ok('PATCH', `/api/admin/banners/${banner.id}`, { ...auth, body: { display: false } });
    await ok('PATCH', '/api/admin/delivery-zones/zone_bahria', { ...auth, body: { delivery_fee: 200 } });
    const camp = { title: 'Hi', body: 'There', target: 'customers' };
    assert.ok((await ok('POST', '/api/admin/notification-campaigns', { ...auth, body: camp })).userCount >= 2);
    const later = await ok('POST', '/api/admin/notification-campaigns', { ...auth, body: { ...camp, scheduledAt: '2099-01-01T00:00:00Z' } });
    await ok('DELETE', `/api/admin/notification-campaigns/${later.id}`, auth);
    await ok('PATCH', `/api/admin/inventory/${stockItem.id}`, { ...auth, body: { quantity: 3, notes: 'x' } });
    const adjusted = await ok('POST', `/api/admin/inventory/${stockItem.id}/adjust`, { ...auth, body: { delta: -1 } });
    assert.equal(adjusted.item.quantity, 2);
    assert.ok((await ok('GET', `/api/admin/inventory/movements?itemId=${stockItem.id}`, auth)).length >= 4);
    await ok('DELETE', `/api/admin/inventory/${stockItem.id}`, auth);
    await ok('POST', '/api/feedback', { body: { rating: 5, comment: 'Good' } });
    await ok('POST', `/api/orders/${orderId}/rate`, { token: customer.token, body: { rating: 4 } });
    await refused(404, 'POST', `/api/orders/${orderId}/rate`, { body: { rating: 1 } });
  });

  await test('uploaded images reach storage and survive a wiped disk', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const form = new FormData();
    form.append('image', new Blob([png], { type: 'image/png' }), 'a.png');
    const { url } = await ok('POST', '/api/admin/menu/upload', { token: admin, form });
    const key = url.replace('/uploads/', '');
    assert.ok(bucket.has(key));
    await require('fs').promises.rm(path.join(__dirname, '..', url));
    assert.equal((await fetch(BASE + url)).status, 200);
    await require('fs').promises.rm(path.join(__dirname, '..', url));
    assert.equal((await fetch(`${BASE}/uploads/menu/missing.jpg`)).status, 404);
    const bad = new FormData();
    bad.append('image', new Blob(['<svg/>'], { type: 'image/svg+xml' }), 'a.svg');
    await refused(400, 'POST', '/api/payment-proof', { form: bad });
  });

  await test('repeated wrong passwords are blocked', async () => {
    let status;
    for (let i = 0; i < 12; i += 1) {
      status = (await call('POST', '/api/admin/login', { body: { email: ADMIN.email, password: 'wrong' } })).status;
    }
    assert.equal(status, 429);
  });
}

async function main() {
  await new Promise((resolve) => storageServer.listen(STORAGE_PORT, '127.0.0.1', resolve));
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
      SESSION_SECRET: 'test-secret-test-secret-test-secret',
      SUPABASE_URL: `http://127.0.0.1:${STORAGE_PORT}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-key',
      OTP_DEMO_MODE: '',
      RESEED_MENU_ON_START: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  try {
    const deadline = Date.now() + 30000;
    while (!log.includes('[al-quds] Ready')) {
      if (Date.now() > deadline || server.exitCode !== null) throw new Error('Server did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    await runTests();
    console.log(`\n${passed} tests passed`);
  } catch (err) {
    console.error('\nFAILED:', err.message, '\n\nServer log:\n' + log.slice(-3000));
    process.exitCode = 1;
  } finally {
    server.kill();
    storageServer.close();
  }
}

main();
