import { mock } from 'node:test';

// Never load .env, initialize a real Supabase client, or start application workers.
mock.module('../../src/config/env.js', { namedExports: { env: { NODE_ENV: 'test' } } });
mock.module('../../src/config/supabase.js', { namedExports: {
  getSupabase: () => { throw new Error('Live database access is forbidden in offline tests'); },
  isSupabaseConfigured: () => false,
} });
mock.module('../../src/db/seedData.js', { namedExports: { createInitialSeedData: async () => ({}) } });

// db.js registers two maintenance timers at import time; disable only that registration.
const intervals = mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
let repository;
try {
  repository = await import('../../src/db/db.js');
} finally {
  intervals.mock.restore();
}
export const { db, initDb, getRawLocalDb } = repository;

export async function resetFixture(size = 8) {
  await initDb();
  const store = getRawLocalDb();
  Object.assign(store, {
    customers: [], devices: [], users: [{ id: 'tech', full_name: 'Fixture Technician' }],
    repair_jobs: [], repair_estimates: [], repair_estimate_items: [], payments: [],
    parts: [], sales: [], settings: [],
  });
  const statuses = ['RECEIVED', 'DELIVERED', 'IN_PROGRESS', 'CANCELLED'];
  const methods = ['CASH', 'CARD', 'UPI', 'BANK_TRANSFER'];
  for (let i = 0; i < size; i++) {
    const created = new Date(Date.UTC(2026, 10, 1, 12, i)).toISOString();
    store.customers.push({ id: `c${i}`, full_name: `Customer ${i}`, phone: `555000${i}`,
      whatsapp_number: `555111${i}`, alternate_phone: `555222${i}`, alternate_whatsapp: `555333${i}` });
    store.devices.push({ id: `d${i}`, brand: 'Fixture', model: `Model ${i}`, imei: `imei${i}` });
    store.repair_jobs.push({ id: `j${i}`, job_number: `JOB-${i}`, customer_id: `c${i}`, device_id: `d${i}`,
      assigned_technician_id: i % 2 ? 'tech' : null, created_at: created, status: statuses[i % 4],
      warranty_days: 90, customer_complaint: `Screen ${i}`, paid_amount: i + 10, balance_due: i * 5 });
    store.repair_estimates.push({ id: `e${i}`, job_id: `j${i}` });
    store.repair_estimate_items.push({ id: `ei${i}`, estimate_id: `e${i}`, warranty: i % 2 ? '6 Months' : 'No Warranty' });
    store.payments.push({ id: `p${i}`, job_id: `j${i}`, payment_number: `PAY-${i}`, amount: i + 10,
      payment_method: methods[i % 4], paid_at: created, transaction_reference: `ref${i}` });
    store.parts.push({ id: `part${i}`, name: `Part ${i}`, category: i % 2 ? 'Battery' : 'Display',
      stock_quantity: i, created_at: created });
  }
  // Exercise missing joins, first-match behavior, and legacy warranty fallbacks.
  store.customers.push({ id: 'c0', full_name: 'Duplicate must not win' });
  store.devices.push({ id: 'd0', model: 'Duplicate must not win' });
  store.repair_jobs.push({ id: 'orphan', job_number: 'JOB-ORPHAN', customer_id: 'missing',
    device_id: 'missing', created_at: '2026-11-02T12:00:00.000Z', status: 'DELIVERED', warranty_days: 15 });
  store.payments.push({ id: 'orphan-payment', job_id: 'missing', amount: 2.5, payment_method: 'CASH' });
  store.sales.push({ id: 'sale', invoice_number: 'INV-1', customer_name: 'Walk-in Buyer',
    total_amount: 100, balance_due: 25, invoice_date: '2026-11-02', created_at: '2026-11-02T12:00:00.000Z',
    payment_mode: 'upi', items: [{ name: 'Charger' }] });
  return store;
}

export const jobQueries = [
  {}, { limit: 2, offset: 2 }, { limit: 0 }, { offset: 100 },
  { status: 'DELIVERED' }, { customerId: 'c2' }, { technicianId: 'tech' },
  { startDate: '2026-11-02', endDate: '2026-11-02' },
  { startDate: 'invalid', endDate: 'invalid' },
  ...['customer 1', '5550002', '5551113', '5552224', '5553335', 'model 6', 'imei7', 'screen 0', 'absent']
    .map(search => ({ search, limit: 2 })),
  ...['created_at', 'job_number', 'status', 'paid_amount', 'warranty_days', 'customer', 'missing']
    .flatMap(sortBy => ['asc', 'desc'].map(sortDir => ({ sortBy, sortDir, limit: 3, offset: 1 }))),
];

export const paymentQueries = [
  {}, { limit: 2, offset: 2 }, { limit: 0 }, { offset: 100 },
  { startDate: '2026-11-02', endDate: '2026-11-02' },
  ...['CASH', 'CARD', 'UPI', 'BANK_TRANSFER'].map(method => ({ method })),
  ...['pay-1', 'job-2', 'customer 3', 'model 4', 'ref5', 'inv-1', 'charger', 'absent'].map(search => ({ search })),
];
