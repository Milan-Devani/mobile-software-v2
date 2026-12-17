import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, resetFixture } from './fixtures/offline-db.js';

const { getCategories } = await import('../src/controllers/partsController.js');
const { getDashboardStats } = await import('../src/controllers/dashboardController.js');
const { getCustomerById } = await import('../src/controllers/customerController.js');
const { getSettings } = await import('../src/controllers/settingsController.js');

function invoke(controller, req = { query: {} }) {
  return new Promise((resolve, reject) => controller(req, { json: resolve }, reject));
}

test('category counts, case matching, stock totals and pagination are preserved', async t => {
  t.mock.method(db.parts, 'getCategories', async () => ['Battery', 'Display', 'Custom', 'Empty']);
  t.mock.method(db.parts, 'list', async () => ({ parts: [
    { category: 'BATTERY', stock_quantity: '3' },
    { category: 'Battery', stock_quantity: 0, quantity: 99 },
    { category: 'battery', quantity: 5 },
    { category: 'Display', stock_quantity: -2 },
    { category: 'Custom', stock_quantity: 'invalid' },
    { category: ' Battery ', stock_quantity: 100 },
  ] }));
  const response = await invoke(getCategories);
  assert.deepEqual(response.data.details, [
    { name: 'Battery', count: 3, total_stock: 8, is_custom: false },
    { name: 'Display', count: 1, total_stock: -2, is_custom: false },
    { name: 'Custom', count: 1, total_stock: 0, is_custom: true },
    { name: 'Empty', count: 0, total_stock: 0, is_custom: true },
  ]);
  const page = await invoke(getCategories, { query: { search: 'T', offset: '1', limit: '1' } });
  assert.equal(page.data.total, 3);
  assert.equal(page.data.page, 2);
  assert.deepEqual(page.data.categories, response.data.categories);
  assert.deepEqual(page.data.details, [response.data.details[2]]);
});

test('independent dashboard reads start together and preserve financial totals', async t => {
  const today = new Date().toISOString();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  const jobs = [{ id: 'a', status: 'RECEIVED', balance_due: 20, paid_amount: 10, created_at: today },
    { id: 'b', status: 'DELIVERED', balance_due: 0, payments: [{ amount: 50, paid_at: today }] },
    { id: 'c', status: 'CANCELLED', balance_due: 99, paid_amount: 5 }];
  t.mock.method(db.jobs, 'list', async () => { started.push('jobs'); await gate; return { jobs }; });
  t.mock.method(db.sales, 'list', async () => { started.push('sales'); await gate; return { sales: [{ total_amount: 100, balance_due: 25 }] }; });
  const pending = invoke(getDashboardStats);
  try { assert.deepEqual(started, ['jobs', 'sales']); } finally { release(); }
  const { data } = await pending;
  assert.deepEqual(data.recent_jobs, jobs);
  assert.equal(data.summary.total_jobs, 3);
  assert.equal(data.summary.pending_payments, 45);
  assert.equal(data.summary.total_revenue, 165);
  assert.equal(data.summary.today_revenue, 50);
  assert.equal(data.summary.today_jobs, 1);
});

test('customer detail keeps statistics over all jobs and limits legacy embedded rows to 100', async t => {
  const customer = { id: 'customer', full_name: 'Fixture Customer' };
  const jobs = Array.from({ length: 110 }, (_, id) => ({ id, status: 'DELIVERED', paid_amount: 10, balance_due: 2 }));
  const devices = [{ id: 'device' }];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  t.mock.method(db.customers, 'findById', async () => customer);
  t.mock.method(db.devices, 'listByCustomerId', async () => { started.push('devices'); await gate; return devices; });
  t.mock.method(db.jobs, 'list', async () => { started.push('jobs'); await gate; return { jobs }; });
  const pending = invoke(getCustomerById, { params: { id: 'customer' } });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.deepEqual(started, ['devices', 'jobs']); } finally { release(); }
  const { data } = await pending;
  assert.deepEqual(data.customer, customer);
  assert.deepEqual(data.devices, devices);
  assert.equal(data.jobs.length, 100);
  assert.equal(data.jobs_total, 110);
  assert.deepEqual(data.stats, { total_repairs: 110, active_repairs: 0, completed_repairs: 110,
    pending_payments: 220, total_spent: 1100 });
});

test('settings reads start together and keep private configuration out of the response', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const started = [];
  t.mock.method(db.shops, 'getProfile', async () => { started.push('shop'); await gate; return { id: 'shop' }; });
  t.mock.method(db.settings, 'get', async () => { started.push('settings'); await gate; return {
    email_enabled: false, whatsapp_enabled: true, sender_email: 'fixture@example.test', private_key: 'do-not-return',
  }; });
  const pending = invoke(getSettings);
  try { assert.deepEqual(started, ['shop', 'settings']); } finally { release(); }
  const { data } = await pending;
  assert.deepEqual(data.shop, { id: 'shop' });
  assert.equal(data.notifications.email_enabled, false);
  assert.equal(data.notifications.sender_email, 'fixture@example.test');
  assert.equal(JSON.stringify(data).includes('do-not-return'), false);
});

test('parallel read failures still go through the existing error handler', async t => {
  await resetFixture();
  const unavailable = new Error('Fixture database unavailable');
  t.mock.method(db.jobs, 'list', async () => { throw unavailable; });
  t.mock.method(db.sales, 'list', async () => ({ sales: [] }));
  await assert.rejects(invoke(getDashboardStats), error => error === unavailable);
  t.mock.method(db.shops, 'getProfile', async () => { throw unavailable; });
  t.mock.method(db.settings, 'get', async () => ({}));
  await assert.rejects(invoke(getSettings), error => error === unavailable);
  t.mock.method(db.customers, 'findById', async () => null);
  await assert.rejects(invoke(getCustomerById, { params: { id: 'absent' } }), { code: 'CUSTOMER_NOT_FOUND', statusCode: 404 });
});
