import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db, resetFixture, jobQueries, paymentQueries } from './fixtures/offline-db.js';

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('job and payment responses preserve the pre-optimization contract', async () => {
  await resetFixture();
  const actual = {};
  for (const [name, queries] of [['jobs', jobQueries], ['payments', paymentQueries]]) {
    actual[name] = [];
    for (const query of queries) actual[name].push({ query, sha256: fingerprint(await db[name].list(query)) });
  }
  const baseline = new URL('./fixtures/list-contracts.json', import.meta.url);
  assert.deepEqual(actual, JSON.parse(readFileSync(baseline, 'utf8')));
});

test('a later list reflects changed relations and deletions without a stale cache', async () => {
  const store = await resetFixture();
  const first = await db.jobs.list({ customerId: 'c0' });
  assert.equal(first.jobs[0].customer.full_name, 'Customer 0');
  store.customers[0].full_name = 'Updated Customer';
  store.repair_estimate_items[0].warranty = '1 Year';
  store.payments[0].amount = 75;
  const refreshed = await db.jobs.list({ customerId: 'c0' });
  assert.equal(refreshed.jobs[0].customer.full_name, 'Updated Customer');
  assert.equal(refreshed.jobs[0].warranty_days, 365);
  const ledger = await db.payments.list({ search: 'updated customer' });
  assert.equal(ledger.payments[0].amount, 75);
  assert.equal(ledger.stats.totalAmount, 75);
  store.repair_jobs.splice(0, 1);
  assert.equal((await db.jobs.list({ customerId: 'c0' })).total, 0);
});

test('ordinary pagination only builds response objects for the requested page', async () => {
  const store = await resetFixture(200);
  let hydratedRows = 0;
  for (const job of store.repair_jobs) {
    Object.defineProperty(job, 'response_marker', { enumerable: true, get() { hydratedRows++; return true; } });
  }
  const result = await db.jobs.list({ limit: 20, offset: 20 });
  assert.equal(result.total, 201);
  assert.equal(result.jobs.length, 20);
  assert.equal(hydratedRows, 20);
});
