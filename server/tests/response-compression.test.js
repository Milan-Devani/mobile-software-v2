import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import express from 'express';
import { responseCompression } from '../src/middleware/responseCompression.js';

test('HTTP compression preserves payloads and skips small, binary and streaming responses', async t => {
  const app = express();
  const payload = { success: true, data: Array.from({ length: 80 }, (_, id) => ({ id, name: 'Fixture repair job' })) };
  const text = JSON.stringify(payload);
  const binary = Buffer.alloc(4096, 7);
  app.use(responseCompression);
  app.use((_req, res, next) => { res.vary('Origin'); next(); });
  app.get('/json', (_req, res) => res.json(payload));
  app.get('/small', (_req, res) => res.json({ success: true }));
  app.get('/private', (_req, res) => res.set('Cache-Control', 'private, no-transform').json(payload));
  app.get('/events', (_req, res) => res.type('text/event-stream').send('data: ' + text + '\n\n'));
  app.get('/image', (_req, res) => res.type('image/png').send(binary));
  app.get('/download', (_req, res) => res.type('application/pdf').send(binary));
  app.get('/encoded', (_req, res) => res.type('application/json').set('Content-Encoding', 'custom').send(text));
  app.get('/error', (_req, res) => res.status(403).json({ ...payload, success: false }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const request = (path, encoding, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path, method,
      headers: encoding ? { 'Accept-Encoding': encoding } : {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });

  for (const [encoding, decompress] of [['gzip', gunzipSync], ['br', brotliDecompressSync]]) {
    const response = await request('/json', encoding);
    assert.equal(response.status, 200);
    assert.equal(response.headers['content-encoding'], encoding);
    assert.match(response.headers.vary, /Accept-Encoding/);
    assert.match(response.headers.vary, /Origin/);
    assert.deepEqual(JSON.parse(decompress(response.body)), payload);
    assert.ok(response.body.length < Buffer.byteLength(text) / 2);
  }
  for (const encoding of ['identity', undefined]) {
    const response = await request('/json', encoding);
    assert.equal(response.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(response.body), payload);
  }
  for (const path of ['/small', '/private', '/events', '/image', '/download']) {
    const response = await request(path, 'br, gzip');
    assert.equal(response.headers['content-encoding'], undefined, path);
    assert.ok(response.body.length > 0);
    if (path === '/image' || path === '/download') assert.deepEqual(response.body, binary);
    if (path === '/private') assert.deepEqual(JSON.parse(response.body), payload);
    if (path === '/events') assert.equal(response.body.toString(), 'data: ' + text + '\n\n');
  }
  const denied = await request('/error', 'gzip');
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(gunzipSync(denied.body)).success, false);
  assert.equal((await request('/encoded', 'gzip')).headers['content-encoding'], 'custom');
  assert.equal((await request('/json', 'gzip', 'HEAD')).body.length, 0);
});
