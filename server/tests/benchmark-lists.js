import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { mock } from 'node:test';
import { db, resetFixture } from './fixtures/offline-db.js';

// Synthetic data only. No application startup, network calls or database writes.
const fixture = await resetFixture(5000);
const versions = [['working tree', db]];
if (process.argv.includes('--compare-head')) {
  // Optional paired comparison with the committed repository, using the same
  // isolated fixtures and configuration mocks. Requires Git; never starts the app.
  const dbUrl = new URL('../src/db/db.js', import.meta.url);
  const original = execFileSync('git', ['show', 'HEAD:server/src/db/db.js'], { encoding: 'utf8' });
  const source = original.replace(/^(import .* from )(['"])(.+?)\2;/gm, (_match, prefix, quote, specifier) => {
    const resolved = specifier.startsWith('.') ? new URL(specifier, dbUrl).href : import.meta.resolve(specifier);
    return `${prefix}${quote}${resolved}${quote};`;
  });
  const intervals = mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  let baseline;
  try { baseline = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')); }
  finally { intervals.mock.restore(); }
  await baseline.initDb();
  Object.assign(baseline.getRawLocalDb(), structuredClone(fixture));
  versions.unshift(['HEAD baseline', baseline.db]);
}
for (const name of ['jobs', 'payments']) {
  const samples = versions.map(() => []);
  for (const [, repo] of versions) await repo[name].list({ limit: 20 });
  for (let i = 0; i < 7; i++) {
    for (let version = 0; version < versions.length; version++) {
      const start = performance.now();
      await versions[version][1][name].list({ limit: 20 });
      samples[version].push(performance.now() - start);
    }
  }
  for (let version = 0; version < versions.length; version++) {
    samples[version].sort((a, b) => a - b);
    console.log(`${name} (${versions[version][0]}): 5,000 fixture rows, page 20, median ${samples[version][3].toFixed(2)} ms`);
  }
}
