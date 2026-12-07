import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import mysql from 'mysql2/promise';
import { checkOrigin } from '../server/lib/auth.js';
import { installTransferProofBodyPolicy } from '../server/lib/body-policy.js';
import { createAnnouncementsRouter } from '../server/routes/announcements.js';

const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('comunicados: migración, acceso, publicación y borrado en MariaDB y archivos temporales aislados', { skip: !available && 'MariaDB no está instalado', timeout: 100000 }, async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'vega-announcements-'));
  const data = path.join(dir, 'db'), uploads = path.join(dir, 'uploads'), socket = path.join(dir, 'db.sock');
  await fs.mkdir(data); await fs.mkdir(uploads, { mode: 0o700 });
  let proc, db, pool, server;
  const oldUploads = process.env.UPLOADS_DIR, oldOrigin = process.env.APP_ORIGIN;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end().catch(() => {});
    if (db) await db.end().catch(() => {});
    if (proc && proc.exitCode === null) { proc.kill('SIGTERM'); await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]); if (proc.exitCode === null) proc.kill('SIGKILL'); }
    if (oldUploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = oldUploads;
    if (oldOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = oldOrigin;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const initialized = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${data}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(initialized.status, 0, initialized.stderr);
  proc = spawn('mariadbd', ['--no-defaults', `--datadir=${data}`, `--socket=${socket}`, `--pid-file=${dir}/db.pid`, `--log-error=${dir}/db.log`, '--skip-networking', '--skip-log-bin', '--innodb-buffer-pool-size=32M'], { stdio: 'ignore' });
  for (let i = 0; i < 150; i++) {
    try { db = await mysql.createConnection({ socketPath: socket, user: 'root' }); break; } catch { await sleep(100); }
  }
  assert.ok(db, 'No arrancó la base temporal');
  const [[identity]] = await db.query('SELECT @@datadir AS data, @@socket AS socket');
  assert.equal(identity.data.replace(/\/$/, ''), data); assert.equal(identity.socket, socket);
  await db.query('CREATE DATABASE synthetic_announcements');
  const url = `mysql://root@localhost/synthetic_announcements?socketPath=${encodeURIComponent(socket)}`;
  const migrate = () => spawnSync(process.execPath, ['scripts/migrate.js', '--announcements-only'], { cwd: path.resolve('.'), env: { ...process.env, DATABASE_URL: url, CARTERO_MAINTENANCE_CONFIRMED: 'YES' }, encoding: 'utf8', timeout: 40000 });
  for (let i = 0; i < 2; i++) { const result = migrate(); assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`); }
  const [tables] = await db.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_announcements' ORDER BY TABLE_NAME");
  assert.deepEqual(new Set(tables.map(row => row.TABLE_NAME)), new Set(['announcement_attachments', 'announcements']));
  await db.query('CREATE TABLE synthetic_announcements.settings (setting_key VARCHAR(100) NOT NULL PRIMARY KEY, setting_value TEXT NOT NULL) ENGINE=InnoDB');
  pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'synthetic_announcements', dateStrings: true });
  process.env.UPLOADS_DIR = uploads; process.env.APP_ORIGIN = 'http://localhost';
  const app = express();
  installTransferProofBodyPolicy(app); app.use(express.json({ limit: '128kb' }));
  app.use((req, _res, next) => { req.session = { userId: 1 }; next(); });
  app.use('/api', checkOrigin, createAnnouncementsRouter({ pool, authenticate: (req, res, next) => req.get('X-Test-Admin') === '1' ? next() : res.status(401).json({ ok: false }) }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: error.message }));
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { Origin: 'http://localhost', 'X-Test-Admin': '1', 'X-Expected-User-Id': '1', 'X-Requested-With': 'XMLHttpRequest' };
  const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };
  const post = body => fetch(`${base}/admin/announcements`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });
  const put = (id, body) => fetch(`${base}/admin/announcements/${id}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify(body) });
  assert.equal((await fetch(`${base}/admin/announcements`)).status, 401);
  let response = await post({ title: 'Noticia sintética', body: 'Contenido de prueba aislada', published: false });
  assert.equal(response.status, 201); const article = (await response.json()).announcement;
  assert.equal(article.buttonText, null); assert.equal(article.buttonUrl, null);
  assert.deepEqual((await (await fetch(`${base}/public/announcements`)).json()).announcements, []);
  const initial = { title: 'Botón sintético', body: 'Contenido', published: false, displayDate: '2024-05-20', archived: false };
  response = await post({ ...initial, buttonText: '  Más información  ', buttonUrl: ' https://example.com/evento ' });
  assert.equal(response.status, 201); const buttonArticle = (await response.json()).announcement;
  assert.equal(buttonArticle.buttonText, 'Más información'); assert.equal(buttonArticle.buttonUrl, 'https://example.com/evento');
  assert.deepEqual((await (await fetch(`${base}/public/announcements`)).json()).announcements, []);
  response = await put(buttonArticle.id, { ...initial, published: true });
  assert.equal(response.status, 200); let updated = (await response.json()).announcement;
  assert.equal(updated.buttonText, 'Más información'); assert.equal(updated.buttonUrl, 'https://example.com/evento');
  let publishedButton = (await (await fetch(`${base}/public/announcements`)).json()).announcements.find(row => row.id === buttonArticle.id);
  assert.equal(publishedButton.buttonUrl, 'https://example.com/evento');
  response = await put(buttonArticle.id, { ...initial, published: false, buttonText: 'Ir al evento', buttonUrl: '/eventos/carteroreal' });
  assert.equal(response.status, 200); updated = (await response.json()).announcement;
  assert.equal(updated.buttonText, 'Ir al evento'); assert.equal(updated.buttonUrl, '/eventos/carteroreal');
  assert.ok(!(await (await fetch(`${base}/public/announcements`)).json()).announcements.some(row => row.id === buttonArticle.id));
  response = await put(buttonArticle.id, { title: initial.title, body: initial.body, published: true });
  updated = (await response.json()).announcement;
  assert.equal(updated.buttonUrl, '/eventos/carteroreal'); assert.equal(updated.displayDate, initial.displayDate);
  for (const bad of [
    { buttonText: 'Ir' }, { buttonUrl: '/eventos' }, { buttonText: '', buttonUrl: '/eventos' },
    { buttonText: 'Ir', buttonUrl: null }, { buttonText: 'Ir', buttonUrl: 'javascript:alert(1)' },
    { buttonText: 'Ir', buttonUrl: 'data:text/html,mal' }, { buttonText: 'Ir', buttonUrl: '//evil.invalid' },
    { buttonText: 'Ir', buttonUrl: '/\\evil.invalid' }, { buttonText: 'Ir', buttonUrl: 'https://user:pass@example.com/' },
    { buttonText: 'Ir', buttonUrl: 'https://example.com/\n' }, { buttonText: 'x'.repeat(101), buttonUrl: '/ok' },
    { buttonText: 'Ir', buttonUrl: '/' + 'x'.repeat(2048) },
  ]) {
    assert.equal((await put(buttonArticle.id, { ...initial, ...bad })).status, 400, JSON.stringify(bad));
  }
  updated = (await (await fetch(`${base}/admin/announcements`, { headers })).json()).announcements.find(row => row.id === buttonArticle.id);
  assert.equal(updated.buttonText, 'Ir al evento'); assert.equal(updated.buttonUrl, '/eventos/carteroreal'); assert.equal(updated.published, true);
  response = await put(buttonArticle.id, { ...initial, published: true, buttonText: '', buttonUrl: '' });
  updated = (await response.json()).announcement; assert.equal(updated.buttonText, null); assert.equal(updated.buttonUrl, null);
  response = await put(buttonArticle.id, { ...initial, published: true, buttonText: 'De nuevo', buttonUrl: '/noticias' });
  assert.equal(response.status, 200);
  response = await put(buttonArticle.id, { ...initial, published: true, buttonText: null, buttonUrl: null });
  updated = (await response.json()).announcement; assert.equal(updated.buttonText, null); assert.equal(updated.buttonUrl, null);
  assert.equal((await fetch(`${base}/admin/announcements/${buttonArticle.id}`, { method: 'DELETE', headers })).status, 200);
  const pdf = Buffer.from('%PDF-1.4\ncontenido sintético\n%%EOF\n');
  const upload = (name, bytes, extra = {}) => fetch(`${base}/admin/announcements/${article.id}/attachments`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), ...extra }, body: bytes });
  assert.equal((await upload('prueba.pdf', pdf, { Origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await upload('archivo.html', Buffer.from('<script/>'))).status, 415);
  response = await upload('prueba.pdf', pdf); assert.equal(response.status, 201); const first = (await response.json()).attachment;
  response = await upload('segundo.txt', Buffer.from('Contenido de prueba')); assert.equal(response.status, 201); const second = (await response.json()).attachment;
  const directory = path.join(uploads, 'announcements'); assert.equal((await fs.readdir(directory)).length, 2);
  assert.equal((await fetch(`${base}/public/announcements/attachments/${first.id}`)).status, 404);
  response = await fetch(`${base}/admin/announcements/${article.id}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ title: article.title, body: article.body, published: true }) });
  assert.equal(response.status, 200);
  assert.equal((await (await fetch(`${base}/public/announcements`)).json()).announcements.length, 1);
  response = await fetch(`${base}/public/announcements/attachments/${first.id}`); assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /^inline/i); assert.match(response.headers.get('content-type'), /^application\/pdf/i);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
  response = await fetch(`${base}/public/announcements/attachments/${second.id}`); assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /^attachment/i);
  response = await post({ title: 'Actual sintética', body: 'Texto', published: true, displayDate: '2025-06-15', archived: false });
  assert.equal(response.status, 201); const current = (await response.json()).announcement;
  response = await post({ title: 'Antigua sintética', body: 'Texto', published: true, displayDate: '2001-03-22', archived: true });
  assert.equal(response.status, 201); const old = (await response.json()).announcement;
  // Metadatos anteriores a esta versión, que todavía no contienen botón.
  await pool.execute('UPDATE settings SET setting_value=? WHERE setting_key=?', [JSON.stringify({ displayDate: '2001-03-22', archived: true }), `announcement_meta:${old.id}`]);
  const publicList = (await (await fetch(`${base}/public/announcements`)).json()).announcements;
  assert.ok(!publicList.some(row => row.id === old.id));
  assert.ok(publicList.findIndex(row => row.id === article.id) < publicList.findIndex(row => row.id === current.id));
  let archive = (await (await fetch(`${base}/public/announcements?archived=1`)).json()).announcements;
  assert.deepEqual(archive.map(row => row.id), [old.id]);
  assert.equal(archive[0].displayDate, '2001-03-22');
  assert.equal(archive[0].buttonText, null); assert.equal(archive[0].buttonUrl, null);
  response = await fetch(`${base}/admin/announcements/${old.id}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ title: old.title, body: old.body, published: true }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).announcement.archived, true);
  response = await post({ title: 'Fecha imposible', body: 'Texto', published: false, displayDate: '2025-02-30', archived: false });
  assert.equal(response.status, 400);
  response = await fetch(`${base}/admin/announcements/${old.id}`, { method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ title: old.title, body: old.body, published: true, displayDate: '2001-03-22', archived: false }) });
  assert.equal(response.status, 200);
  archive = (await (await fetch(`${base}/public/announcements?archived=1`)).json()).announcements;
  assert.deepEqual(archive, []);
  assert.equal((await (await fetch(`${base}/public/announcements`)).json()).announcements.at(-1).id, old.id);
  response = await fetch(`${base}/admin/announcements/${article.id}/attachments/${first.id}`, { method: 'DELETE', headers }); assert.equal(response.status, 200);
  assert.equal((await fs.readdir(directory)).length, 1);
  assert.equal((await fetch(`${base}/public/announcements/attachments/${first.id}`)).status, 404);
  response = await fetch(`${base}/admin/announcements/${article.id}`, { method: 'DELETE', headers }); assert.equal(response.status, 200);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal((await fetch(`${base}/public/announcements/attachments/${second.id}`)).status, 404);
});
