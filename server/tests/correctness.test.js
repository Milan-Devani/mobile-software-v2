import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, resetFixture } from './fixtures/offline-db.js';
const { isSupabaseConfigured } = await import('../src/config/supabase.js');
assert.equal(isSupabaseConfigured(), false, 'Correctness tests require the isolated database mock');
const { getDashboardStats } = await import('../src/controllers/dashboardController.js');

test('single and bulk payment deletions update existing invoice balances without changing issued details', async () => {
  const fixture = await resetFixture(2);
  fixture.payments = [];
  fixture.repair_estimates = [];
  fixture.job_status_history = [];
  fixture.invoice_items = [];
  fixture.invoices = [];
  for (const id of ['j0', 'j1']) {
    const job = fixture.repair_jobs.find(row => row.id === id);
    Object.assign(job, { total_amount: 100, subtotal: 100, paid_amount: 0, balance_due: 100 });
  }
  const invoice = await db.invoices.createOrUpdateForJob({ jobId: 'j0', warrantyDays: 45, notes: 'Original terms' });
  const item = { id: 'issued-line', invoice_id: invoice.id, item_name: 'Issued invoice line' };
  fixture.invoice_items.push(item);
  const paymentIds = [];
  for (const amount of [20, 30, 50]) {
    const { payment } = await db.payments.create({ jobId: 'j0', amount, paymentMethod: 'CASH' });
    paymentIds.push(payment.id);
  }
  const { payment: unbilled } = await db.payments.create({ jobId: 'j1', amount: 5, paymentMethod: 'CASH' });
  assert.equal(await db.payments.delete(paymentIds[0]), true);
  const partial = await db.invoices.getByJobId('j0');
  assert.equal(partial.paid_amount, 80);
  assert.equal(partial.balance_due, 20);
  assert.equal(partial.payment_status, 'PARTIAL');

  // Editing the job after issuance can change its total independently.
  fixture.repair_jobs.find(row => row.id === 'j0').total_amount = 120;
  assert.equal(await db.payments.bulkDelete([paymentIds[1], paymentIds[2], unbilled.id, 'absent']), 3);
  const updated = await db.invoices.getByJobId('j0');
  const updatedJob = await db.jobs.findById('j0');
  assert.equal(updatedJob.balance_due, 120);
  assert.equal(updated.total_amount, 100);
  assert.equal(updated.balance_due, 100);
  assert.equal(updated.paid_amount, 0);
  assert.equal(updated.payment_status, updatedJob.payment_status);
  assert.equal(updated.id, invoice.id);
  assert.equal(updated.invoice_number, invoice.invoice_number);
  assert.equal(updated.warranty_period, '45 Days Hardware Warranty');
  assert.equal(updated.notes, 'Original terms');
  assert.deepEqual(updated.items, [item]);
  assert.equal(await db.invoices.getByJobId('j1'), null);
});

test('dashboard aggregates all matching jobs and sales and still returns ten hydrated recent jobs', async () => {
  const fixture = await resetFixture(5001);
  fixture.sales = Array.from({ length: 5001 }, (_, i) => ({
    id: `sale-${i}`, invoice_date: '2026-11-02', total_amount: 2,
  }));
  const { data } = await new Promise((resolve, reject) =>
    getDashboardStats({ query: {} }, { json: resolve }, reject)
  );
  assert.equal(data.summary.total_jobs, 5002); // Includes the fixture's orphan job.
  assert.equal(data.summary.sales_balance, 10002);
  assert.equal(data.recent_jobs.length, 10);
  assert.ok(data.recent_jobs[0].device.brand);
  assert.deepEqual(data.recent_jobs, (await db.jobs.list({ limit: 10 })).jobs);
});

test('complete expense export retains the filters and includes rows beyond the normal page limit', async () => {
  const fixture = await resetFixture(2100);
  const shopId = 'audit-shop';
  fixture.shops = [{ id: shopId }];
  const filter = { sourceType: 'AUTO_REPAIR', limit: 2000 };
  const page = await db.expenseEntries.listUnified(shopId, filter);
  const complete = await db.expenseEntries.listUnified(shopId, { ...filter, all: true });
  assert.equal(page.entries.length, 2000);
  assert.equal(complete.entries.length, 2101);
  assert.deepEqual(complete.entries.slice(0, 2000), page.entries);
  assert.deepEqual(complete.filtered_summary, page.filtered_summary);
  assert.ok(complete.entries.every(row => row.source_type === 'AUTO_REPAIR'));
});

test('startup cleanup expires stale entries without resetting current work', async () => {
  const fixture = await resetFixture();
  const past = new Date(Date.now() - 11 * 60_000).toISOString();
  const recent = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  fixture.backup_logs = [
    { id: 'stale', status: 'RUNNING', started_at: past },
    { id: 'current', status: 'RUNNING', started_at: recent },
  ];
  fixture.google_business_connections = [
    { id: 'old-lock', shop_id: 'one', sync_status: 'SYNCING', sync_lock_until: past },
    { id: 'current-lock', shop_id: 'two', sync_status: 'SYNCING', sync_lock_until: future },
  ];
  await db.backup_logs.clearStaleJobs(10);
  assert.deepEqual(fixture.backup_logs.map(row => row.status), ['FAILED', 'RUNNING']);
  assert.equal(await db.googleBusinessConnections.clearStaleSyncLocks(), 1);
  assert.deepEqual(fixture.google_business_connections.map(row => row.sync_lock_until), [null, future]);
});
