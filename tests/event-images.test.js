import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import db from '../server/lib/db.js';
import { checkOrigin } from '../server/lib/auth.js';
import router from '../server/routes/event-images.js';

test('imágenes: permisos, borradores, sustitución y borrado físicos en almacén aislado', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vega-event-image-'));
  const old = { execute: db.execute, uploads: process.env.UPLOADS_DIR, mode: process.env.PROOF_STORAGE, origin: process.env.APP_ORIGIN };
  process.env.UPLOADS_DIR = dir; process.env.PROOF_STORAGE = 'filesystem'; process.env.APP_ORIGIN = 'http://localhost';
  db.execute = async (sql, params = []) => {
    if (sql.includes('FROM users WHERE id')) return [[{ id: 1, family_id: null, role: 'admin', active: 1 }]];
    if (sql.startsWith('SELECT id FROM events')) return [Number(params[0]) === 1 && (!sql.includes('published') || published) ? [{ id: 1 }] : []];
    throw new Error('SQL inesperada en test aislado');
  };
  let published = false;
  const app = express();
  app.use(express.json({ limit: '128kb' }));
  app.use((req, _res, next) => { req.session = { userId: req.get('X-Test-Admin') === '1' ? 1 : undefined, destroy(cb) { cb(); } }; next(); });
  app.use('/api', checkOrigin, router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: error.message }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { Origin: 'http://localhost', 'X-Test-Admin': '1', 'X-Expected-User-Id': '1', 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream' };
  const image1 = Buffer.from([0x89,80,78,71,13,10,26,10,1,2]);
  const image2 = Buffer.from([0xff,0xd8,0xff,3,4,5]);
  try {
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'PUT', headers: { ...headers, 'X-Test-Admin': '0' }, body: image1 })).status, 401);
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'PUT', headers: { ...headers, Origin: 'http://evil.invalid' }, body: image1 })).status, 403);
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'PUT', headers, body: Buffer.from('<svg/>') })).status, 400);
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'PUT', headers, body: image1 })).status, 200);
    assert.deepEqual(await fs.readFile(path.join(dir, 'event-images/1')), image1);
    assert.equal((await fetch(`${base}/public/events/1/image`)).status, 404);
    published = true;
    const visible = await fetch(`${base}/public/events/1/image`);
    assert.equal(visible.status, 200); assert.match(visible.headers.get('content-type'), /^image\/png/);
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'PUT', headers, body: image2 })).status, 200);
    assert.deepEqual(await fs.readFile(path.join(dir, 'event-images/1')), image2);
    assert.deepEqual(await fs.readdir(path.join(dir, 'event-images')), ['1']);
    assert.equal((await fetch(`${base}/admin/events/1/image`, { method: 'DELETE', headers })).status, 200);
    await assert.rejects(fs.stat(path.join(dir, 'event-images/1')), { code: 'ENOENT' });
    assert.equal((await fetch(`${base}/public/events/1/image`)).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve)); db.execute = old.execute;
    for (const [key, value] of [['UPLOADS_DIR', old.uploads], ['PROOF_STORAGE', old.mode], ['APP_ORIGIN', old.origin]]) value === undefined ? delete process.env[key] : process.env[key] = value;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
