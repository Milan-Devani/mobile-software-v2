import { test, expect } from '@playwright/test';

async function fixture(page, reply) {
  const requests = [];
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-session');
    localStorage.setItem('user', JSON.stringify({ id: 'me', full_name: 'Test Admin', role_id: 'admin' }));
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    if (url.origin === 'http://127.0.0.1:4179' && !url.pathname.startsWith('/api/')) return route.continue();
    if (url.hostname !== 'fixture.test') return route.abort();
    const result = await reply(url, route.request().method());
    if (result?.error) return route.fulfill({ status: result.status || 400, json: { message: result.error } });
    return route.fulfill({ json: { success: true, data: result || {} } });
  });
  return { requests, errors };
}

function entry(n) {
  return {
    id: String(n), category: 'Entry ' + n, entry_type: 'GIVE', source_type: 'MANUAL',
    amount: n, entry_date: '2026-12-01', payment_mode: 'CASH', is_auto: false,
  };
}

test('ledger keeps the current rows during refresh, shows errors and retries', async ({ page }) => {
  await page.clock.install();
  const entries = [entry(1)];
  let delay;
  let failed = false;
  const { errors } = await fixture(page, async url => {
    if (url.pathname !== '/api/expenses') return;
    if (delay) await delay;
    return failed ? { error: 'Unable to read ledger' } : { entries, total: entries.length };
  });
  await page.goto('/expenses');
  const table = page.getByRole('table').filter({ hasText: 'Entry 1' }).first();
  await expect(table).toBeVisible();
  const original = await table.elementHandle();
  let release;
  delay = new Promise(resolve => { release = resolve; });
  failed = true;
  await page.getByTitle('Refresh', { exact: true }).click();
  await expect(page.locator('[inert][aria-busy=true]')).toBeVisible();
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  release();
  await expect(page.getByRole('alert').filter({ hasText: 'Use Refresh' })).toBeVisible();
  // The shared Button deliberately ignores clicks for 300 ms. Advance that
  // existing cooldown so an instant fixture response cannot make retry flaky.
  await page.clock.fastForward(350);
  failed = false;
  entries.push(entry(2));
  await page.getByTitle('Refresh', { exact: true }).click();
  await expect(table.getByText('Entry 2', { exact: true })).toBeVisible();
  await expect(page.locator('[inert][aria-busy]')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('deleting the last ledger row on page two returns to page one', async ({ page }) => {
  const entries = Array.from({ length: 21 }, (_, i) => entry(i + 1));
  const { errors } = await fixture(page, (url, method) => {
    if (method === 'DELETE' && url.pathname === '/api/expenses/21') {
      entries.pop();
      return {};
    }
    if (url.pathname === '/api/expenses') {
      const start = (Number(url.searchParams.get('page')) - 1) * 20;
      return { entries: entries.slice(start, start + 20), total: entries.length };
    }
  });
  await page.goto('/expenses');
  await page.getByRole('button', { name: 'Next page', exact: true }).click();
  const lastRow = page.getByRole('row').filter({ hasText: 'Entry 21' });
  await lastRow.getByTitle('Delete Entry').click();
  await page.getByRole('button', { name: 'Yes, Delete', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Entry 1' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next page', exact: true })).toBeDisabled();
  expect(entries).toHaveLength(20);
  expect(errors).toEqual([]);
});

test('settings shares pending reads and loads review and messaging tools when opened', async ({ page }) => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const { requests, errors } = await fixture(page, async url => {
    if (url.pathname === '/api/settings') {
      await wait;
      return { shop: { name: 'Fixture Shop' }, notifications: {} };
    }
    if (url.pathname === '/api/auth/users') return { users: [], total: 2, counts: {} };
    if (url.pathname === '/api/parts/categories') return { categories: ['Battery'], details: [
      { name: 'Battery', count: 3, total_stock: 8, is_custom: false },
    ] };
    if (url.pathname === '/api/parts') return { parts: [], total: 0 };
  });
  const count = path => requests.filter(url => url.pathname === path).length;
  await page.goto('/settings');
  await expect.poll(() => count('/api/auth/users')).toBeGreaterThan(0);
  expect(count('/api/settings')).toBe(1);
  release();
  await expect(page.getByRole('button', { name: 'Shop Profile', exact: true })).toBeVisible();
  expect(count('/api/google-business/status')).toBe(0);
  expect(count('/api/whatsapp/status')).toBe(0);
  await page.getByRole('button', { name: /Notification/i }).filter({ hasText: /Notification/i }).first().click();
  await expect.poll(() => count('/api/whatsapp/status')).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Google Reviews Auto-Reply' }).click();
  await expect.poll(() => count('/api/google-business/status')).toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Parts & Stock' }).click();
  await expect(page.getByText('8 in stock', { exact: true })).toBeVisible();
  await expect(page.getByText('3 item types', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('mobile data saver loads the active route and uses local fonts', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true } }));
  const { requests, errors } = await fixture(page, url =>
    url.pathname === '/api/expenses' ? { entries: [entry(1)], total: 1 } : {});
  await page.goto('/expenses');
  await expect(page.getByText('Entry 1', { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.load('400 16px "Inter Variable"');
    await document.fonts.load('400 16px "JetBrains Mono Variable"');
    await new Promise(resolve => requestIdleCallback(resolve));
  });
  expect(requests.some(url => url.pathname.endsWith('.woff2'))).toBe(true);
  expect(requests.some(url => /fonts\.(googleapis|gstatic)\.com/.test(url.hostname))).toBe(false);
  expect(requests.some(url => url.pathname.endsWith('/JobDetail.jsx'))).toBe(false);
  expect(errors).toEqual([]);
});

test('an older ledger search response cannot replace newer results', async ({ page }) => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const { requests, errors } = await fixture(page, async url => {
    if (url.pathname !== '/api/expenses') return;
    const search = url.searchParams.get('search');
    if (search === 'older') await delayed;
    return { entries: [entry(search === 'newer' ? 3 : search === 'older' ? 2 : 1)], total: 1 };
  });
  await page.goto('/expenses');
  await expect(page.getByRole('row').filter({ hasText: 'Entry 1' }).first()).toBeVisible();
  const search = page.getByPlaceholder('Search Txn ID, category, customer, job, bill, notes...');
  await search.fill('older');
  await expect.poll(() => requests.some(url => url.searchParams.get('search') === 'older')).toBe(true);
  await search.fill('newer');
  await expect(page.getByRole('row').filter({ hasText: 'Entry 3' }).first()).toBeVisible();
  const oldResponse = page.waitForResponse(response => new URL(response.url()).searchParams.get('search') === 'older');
  release();
  await (await oldResponse).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByRole('row').filter({ hasText: 'Entry 3' }).first()).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Entry 2' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('shared settings reads recover after a failed request', async ({ page }) => {
  let failed = false;
  const { requests, errors } = await fixture(page, url => {
    if (url.pathname === '/api/settings') return failed ? { error: 'Settings unavailable' } : { shop: { name: 'Recovered Shop' } };
    if (url.pathname === '/api/expenses') return { entries: [entry(1)], total: 1 };
  });
  await page.goto('/expenses');
  await page.evaluate(async () => {
    const { settingsService } = await import('/src/services/settingsService.js');
    await settingsService.getSettings();
  });
  const countBefore = requests.filter(url => url.pathname === '/api/settings').length;
  failed = true;
  const statuses = await page.evaluate(async () => {
    const { settingsService } = await import('/src/services/settingsService.js');
    return (await Promise.allSettled([settingsService.getSettings(), settingsService.getSettings()])).map(result => result.status);
  });
  expect(statuses).toEqual(['rejected', 'rejected']);
  expect(requests.filter(url => url.pathname === '/api/settings')).toHaveLength(countBefore + 1);
  failed = false;
  const shopName = await page.evaluate(async () => {
    const { settingsService } = await import('/src/services/settingsService.js');
    return (await settingsService.getSettings()).shop.name;
  });
  expect(shopName).toBe('Recovered Shop');
  expect(requests.filter(url => url.pathname === '/api/settings')).toHaveLength(countBefore + 2);
  expect(errors).toEqual([]);
});

test('temporary server failures retry reads but never repeat an ambiguous write', async ({ page }) => {
  const attempts = new Map();
  const { errors } = await fixture(page, (url, method) => {
    if (url.pathname === '/api/expenses') return { entries: [], total: 0 };
    if (!url.pathname.startsWith('/api/retry-')) return {};
    const key = method + url.pathname;
    attempts.set(key, (attempts.get(key) || 0) + 1);
    if (url.pathname === '/api/retry-read' && attempts.get(key) === 2) return { recovered: true };
    return { error: 'Temporary server failure', status: 503 };
  });
  await page.goto('/expenses');
  const result = await page.evaluate(async () => {
    const { default: api } = await import('/src/services/api.js');
    const writes = [];
    for (const method of ['post', 'put', 'patch', 'delete']) {
      try {
        await api.request({ url: '/retry-write', method, data: { amount: 125 } });
        writes.push('unexpected success');
      } catch (error) { writes.push({ status: error.status, message: error.message }); }
    }
    const read = await api.get('/retry-read');
    let noRetry;
    try { await api.get('/retry-disabled', { _noRetry: true }); }
    catch (error) { noRetry = error.status; }
    return { writes, read: read.data, noRetry };
  });
  expect(result.writes).toHaveLength(4);
  for (const error of result.writes) {
    expect(error.status).toBe(503);
    expect(error.message).toContain('Refresh and check before trying again');
  }
  expect(result.read).toEqual({ recovered: true });
  expect(result.noRetry).toBe(503);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(attempts.get(method + '/api/retry-write')).toBe(1);
  expect(attempts.get('GET/api/retry-read')).toBe(2);
  expect(attempts.get('GET/api/retry-disabled')).toBe(1);
  expect(errors).toEqual([]);
});
