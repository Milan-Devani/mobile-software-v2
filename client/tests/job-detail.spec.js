import { test, expect } from '@playwright/test';

const user = { id: 'test-user', full_name: 'Test Technician', role_id: 'admin' };
const makeJob = (overrides = {}) => ({
  id: 'job-one', job_number: 'JOB-TEST-001', status: 'DIAGNOSING',
  customer_complaint: 'Screen does not work', total_amount: 1000, paid_amount: 0,
  balance_due: 1000, created_at: '2026-12-01T10:00:00Z',
  customer: { id: 'customer-one', full_name: 'Sample Customer', phone: '9999999999' },
  device: { brand: 'Sample', model: 'Phone' },
  payments: [], tests: [], status_history: [], attachments: [],
  diagnosis: { reported_issue: 'Screen does not work', technician_findings: '',
    root_cause: 'Loose connector', recommended_solution: 'Replace connector',
    internal_technician_notes: 'Original note' },
  ...overrides,
});

async function setup(page, overrides = {}, role = 'admin', routeId = 'job-one') {
  const state = { job: makeJob(overrides), writes: [], reads: [], failDiagnosis: false,
    delayNextJob: null, errors: [] };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.addInitScript(({ user, role }) => {
    localStorage.setItem('token', 'frontend-test-token');
    localStorage.setItem('user', JSON.stringify({ ...user, role_id: role }));
  }, { user, role });
  // Every backend request is intercepted. No production server or database is used.
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === 'http://127.0.0.1:4179' && !url.pathname.startsWith('/api/')) return route.continue();
    if (url.hostname !== 'fixture.test') return route.abort();
    const path = url.pathname;
    const respond = (data, status = 200) => route.fulfill({ status, json: { success: status === 200, data } });
    if (request.method() === 'GET') {
      state.reads.push(path);
      if (path === '/api/jobs/job-one' || path === `/api/jobs/${routeId}`) {
        if (state.delayNextJob) { const wait = state.delayNextJob; state.delayNextJob = null; await wait; }
        return respond({ job: state.job });
      }
      if (path === '/api/settings') return respond({ shop: { name: 'Test Shop', currency_symbol: '₹', tax_rate: 18 } });
      if (path === '/api/parts') return respond(state.readParts?.(url.searchParams) || { parts: [], total: 0 });
      if (path === '/api/auth/me') return respond({ user: { ...user, role_id: role } });
      if (path === '/api/jobs') return respond({ jobs: [], total: 0 });
      return respond({ logs: [], notifications: [], users: [], total: 0 });
    }
    state.writes.push({ path, body: request.postDataJSON() });
    if (path.endsWith('/diagnosis')) {
      if (state.failDiagnosis) return route.fulfill({ status: 400, json: { message: 'Diagnosis rejected by test server' } });
      state.job.diagnosis = request.postDataJSON();
      return respond({ job: state.job });
    }
    if (path.endsWith('/start-diagnosis')) {
      state.job.status = 'DIAGNOSING';
      return respond({ job: state.job });
    }
    if (path === '/api/payments') {
      const amount = Number(request.postDataJSON().amount);
      state.job.paid_amount += amount;
      state.job.balance_due -= amount;
      state.job.payments.push({ id: 'payment-one', amount, payment_method: 'CASH', created_at: new Date().toISOString() });
      return respond({ payment: state.job.payments[0] });
    }
    return respond({ job: state.job });
  });
  await page.goto(`/jobs/${routeId}`);
  await expect(page.getByText('JOB-TEST-001', { exact: false }).first()).toBeVisible();
  return state;
}

const rootCause = page => page.getByPlaceholder('e.g. Physical drop impact damaged display flex connector');
const solution = page => page.getByPlaceholder('e.g. Replace OLED display assembly and clean USB-C charging port board.');

test('job-number links still load and save using the canonical job id', async ({ page }) => {
  const state = await setup(page, {}, 'admin', 'JOB-TEST-001');
  await page.getByRole('button', { name: 'Edit Diagnosis', exact: true }).click();
  await solution(page).fill('Repair from job-number link');
  await page.getByRole('button', { name: 'Save Diagnosis', exact: true }).click();
  await expect(rootCause(page)).toHaveCount(0);
  expect(state.writes[0].path).toBe('/api/jobs/job-one/diagnosis');
  expect(state.errors).toEqual([]);
});

test('typing stays in diagnosis form and cancelled drafts survive reopening', async ({ page }) => {
  const state = await setup(page);
  const session = await page.context().newCDPSession(page);
  await session.send('Profiler.enable');
  await session.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
  const countPageRenders = async () => {
    const { result } = await session.send('Profiler.takePreciseCoverage');
    return result.filter(script => script.url.includes('/pages/jobs/JobDetail.jsx'))
      .flatMap(script => script.functions)
      .filter(fn => fn.functionName === 'JobDetail')
      .reduce((sum, fn) => sum + fn.ranges[0].count, 0);
  };
  await page.getByRole('button', { name: 'Edit Diagnosis', exact: true }).click();
  await expect(rootCause(page)).toHaveValue('Loose connector');
  expect(await countPageRenders()).toBeGreaterThan(0);
  await rootCause(page).press('End');
  await rootCause(page).pressSequentially(' damaged');
  expect(await countPageRenders()).toBe(0);
  await session.detach();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Edit Diagnosis', exact: true }).click();
  await expect(rootCause(page)).toHaveValue('Loose connector damaged');
  expect(state.writes).toHaveLength(0);
  expect(state.errors).toEqual([]);
});

test('diagnosis requires a solution before submitting', async ({ page }) => {
  const state = await setup(page);
  await page.getByRole('button', { name: 'Edit Diagnosis', exact: true }).click();
  await solution(page).fill('');
  await page.getByRole('button', { name: 'Save Diagnosis', exact: true }).click();
  await expect(solution(page)).toBeFocused();
  expect(state.writes).toHaveLength(0);
});

test('diagnosis save preserves the draft on failure and submits the existing payload', async ({ page }) => {
  const state = await setup(page);
  await page.getByRole('button', { name: 'Edit Diagnosis', exact: true }).click();
  await solution(page).fill('Reconnect display');
  state.failDiagnosis = true;
  await page.getByRole('button', { name: 'Save Diagnosis', exact: true }).click();
  await expect(page.getByText('Diagnosis rejected by test server')).toBeVisible();
  await expect(solution(page)).toHaveValue('Reconnect display');
  state.failDiagnosis = false;
  await rootCause(page).fill('');
  await rootCause(page).pressSequentially('Loose connector', { delay: 40 });
  await page.getByRole('button', { name: 'Save Diagnosis', exact: true }).click();
  await expect(rootCause(page)).toHaveCount(0);
  expect(state.writes.at(-1).body).toEqual({ reported_issue: 'Screen does not work',
    technician_findings: 'Loose connector', root_cause: 'Loose connector',
    recommended_solution: 'Reconnect display', internal_technician_notes: 'Original note' });
  await expect(page.getByText('Reconnect display', { exact: true })).toBeVisible();
  expect(state.errors).toEqual([]);
});

test('starting diagnosis still opens the form', async ({ page }) => {
  const state = await setup(page, { status: 'RECEIVED', diagnosis: null });
  await page.getByRole('button', { name: /Start Diagnosis$/ }).click();
  await expect(rootCause(page)).toBeVisible();
  expect(state.writes[0].path).toBe('/api/jobs/job-one/start-diagnosis');
  expect(state.errors).toEqual([]);
});

test('payment refresh retains page DOM, blocks stale actions and updates balances', async ({ page }) => {
  const state = await setup(page);
  await page.getByRole('button', { name: 'Payments & Invoice', exact: true }).click();
  await page.getByRole('button', { name: /Record Payment|Add Payment|Collect Payment/ }).first().click();
  await page.getByPlaceholder('1000', { exact: true }).fill('250');
  const initialPartsReads = state.reads.filter(path => path === '/api/parts').length;
  let finish;
  state.delayNextJob = new Promise(resolve => { finish = resolve; });
  await page.getByText('JOB-TEST-001', { exact: false }).first().evaluate(el => { window.originalJobHeading = el; });
  await page.getByRole('button', { name: 'Confirm Payment', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Updating job details' })).toBeVisible();
  expect(await page.evaluate(() => window.originalJobHeading.isConnected)).toBe(true);
  await expect(page.locator('[aria-busy="true"][inert]')).toHaveCount(1);
  finish();
  await expect(page.locator('[aria-busy="true"][inert]')).toHaveCount(0);
  await expect(page.getByText('Payment Ledger (1)', { exact: true })).toBeVisible();
  await expect(page.getByText('₹750.00', { exact: true }).first()).toBeVisible();
  expect(state.reads.filter(path => path === '/api/parts')).toHaveLength(initialPartsReads);
  expect(initialPartsReads).toBe(0);
  expect(state.writes.filter(write => write.path === '/api/payments')).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

test('delivered jobs retain diagnosis edit lock', async ({ page }) => {
  await setup(page, { status: 'DELIVERED', balance_due: 0, paid_amount: 1000 });
  await page.getByRole('button', { name: 'Diagnosis & Solution', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Edit Diagnosis', exact: true })).toBeDisabled();
});

test('estimate inventory opens on demand and can select a part beyond the first page', async ({ page }) => {
  const state = await setup(page);
  const part = (id, name) => ({ id, name, selling_price: 150, stock_quantity: 3 });
  const display = part('part-51', 'QA display beyond page one');
  state.readParts = (params) => {
    if (params.get('search') === 'QA display') return { parts: [display], total: 1 };
    if (params.get('offset') === '50') return { parts: [display], total: 51 };
    return { parts: Array.from({ length: 50 }, (_, i) => part(`part-${i}`, `Fixture part ${i}`)), total: 51 };
  };
  await page.getByRole('button', { name: 'Parts & Estimate', exact: true }).click();
  await page.getByRole('button', { name: 'Create Estimate', exact: true }).first().click();
  expect(state.reads).not.toContain('/api/parts');
  await page.getByRole('button', { name: '+ From Inventory...', exact: true }).click();
  await page.getByRole('button', { name: 'Next parts', exact: true }).click();
  await expect(page.getByRole('button', { name: /QA display beyond page one/ })).toBeVisible();
  const search = page.getByPlaceholder('Search parts by name, brand, SKU...');
  await search.fill('QA display');
  await expect(page.getByText('Matching parts (1)', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /QA display beyond page one/ }).click();
  await expect(page.locator('input').filter({ visible: true }).and(page.locator('[value="QA display beyond page one"]'))).toHaveCount(1);
  expect(state.errors).toEqual([]);
});

test('staff retain restricted diagnosis controls', async ({ page }) => {
  await setup(page, {}, 'staff');
  await expect(page.getByRole('button', { name: 'Edit Diagnosis', exact: true })).toHaveCount(0);
});

test('quality checklist picks up server results after refreshing the current job', async ({ page }) => {
  const state = await setup(page, { status: 'TESTING', tests: [
    { test_key: 'touch', test_label: 'Touch response', result: 'FAIL', notes: '' },
  ] });
  await expect(page.getByText('0 / 1 Passed', { exact: false })).toBeVisible();
  state.job.tests[0].result = 'PASS';
  await page.getByRole('button', { name: 'Send Invoice', exact: true }).click();
  await expect(page.getByText('1 / 1 Passed', { exact: false })).toBeVisible();
  expect(state.errors).toEqual([]);
});
