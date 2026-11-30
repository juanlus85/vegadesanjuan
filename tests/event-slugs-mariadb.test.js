import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import express from 'express';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { assertEventSlugSchema, eventSlugColumns, eventSlugJoins, isEventSlug, setEventSlug, slugTransaction, withEventSlug } from '../server/lib/event-slugs.js';

const socket = process.env.EVENT_SLUG_SYNTHETIC_SOCKET;
const enabled = typeof socket === 'string' && /^\/tmp\/vega-slug-[A-Za-z0-9]+\/mysql\.sock$/.test(socket);

test('direcciones únicas, transacciones y acceso público en MariaDB aislada', { skip: !enabled, timeout: 60000 }, async () => {
  assert.equal(isEventSlug('carteroreal'), true);
  for (const invalid of ['123', 'UPPER', 'a--b', '-a', 'a-', 'a\n', 'a'.repeat(61)]) assert.equal(isEventSlug(invalid), false);
  process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/synthetic';
  const { default: db } = await import('../server/lib/db.js');
  const { default: router } = await import('../server/routes/event-images.js');
  const pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'event_slug_synthetic', connectionLimit: 8, dateStrings: true });
  const originalExecute = db.execute;
  db.execute = pool.execute.bind(pool);
  const dir = await mkdtemp('/tmp/vega-slug-http-');
  const app = express();
  app.use('/api', router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const httpSocket = join(dir, 'server.sock');
  const server = await new Promise((resolve, reject) => { const s = app.listen(httpSocket, () => resolve(s)); s.on('error', reject); });
  const get = path => new Promise((resolve, reject) => {
    const request = http.request({ socketPath: httpSocket, method: 'GET', path }, response => {
      let body = ''; response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    });
    request.on('error', reject); request.end();
  });
  const assign = (id, slug) => slugTransaction(pool, async conn => {
    await assertEventSlugSchema(conn);
    await conn.execute('SELECT id FROM events WHERE id=? FOR UPDATE', [id]);
    await setEventSlug(conn, id, slug);
  });
  try {
    await pool.query(`CREATE TABLE events (id BIGINT UNSIGNED NOT NULL PRIMARY KEY, title VARCHAR(255) NOT NULL, description TEXT NOT NULL,
      location VARCHAR(255) NOT NULL DEFAULT '', starts_at DATETIME NOT NULL, published BOOLEAN NOT NULL,
      tickets_enabled BOOLEAN NOT NULL DEFAULT FALSE, price_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      member_price_cents INT NOT NULL DEFAULT 250, guest_price_cents INT NOT NULL DEFAULT 400) ENGINE=InnoDB`);
    await pool.query('CREATE TABLE settings (setting_key VARCHAR(100) NOT NULL PRIMARY KEY, setting_value TEXT NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    await pool.query('CREATE TABLE event_payment_config (event_id BIGINT UNSIGNED PRIMARY KEY, public_cartero BOOLEAN NOT NULL DEFAULT FALSE, transfer_allowed BOOLEAN NOT NULL DEFAULT FALSE, bizum_allowed BOOLEAN NOT NULL DEFAULT FALSE, bizum_destination VARCHAR(255)) ENGINE=InnoDB');
    await pool.query("INSERT INTO events (id,title,description,starts_at,published) VALUES (1,'Publicado','Detalle','2099-01-01 12:00:00',1),(2,'Borrador','Detalle','2099-01-01 12:00:00',0),(3,'Publicado 3','Detalle','2099-01-01 12:00:00',1),(4,'Publicado 4','Detalle','2099-01-01 12:00:00',1)");
    await assign(1, 'carteroreal');
    await assign(2, 'privado');
    const numeric = await get('/api/public/events/1');
    const named = await get('/api/public/events/carteroreal');
    assert.equal(numeric.status, 200); assert.equal(named.status, 200);
    assert.equal(numeric.body.event.id, 1); assert.deepEqual(named.body.event, numeric.body.event);
    assert.equal((await get('/api/public/events/2')).status, 404);
    assert.equal((await get('/api/public/events/privado')).status, 404);
    const [rows] = await pool.execute(`SELECT e.id, ${eventSlugColumns} FROM events e ${eventSlugJoins} ORDER BY e.id`);
    assert.deepEqual(rows.map(withEventSlug).map(row => row.slug), ['carteroreal', 'privado', null, null]);
    await assert.rejects(assign(3, 'carteroreal'), error => error.status === 409);
    await assert.rejects(slugTransaction(pool, async conn => {
      await assertEventSlugSchema(conn);
      await conn.execute('SELECT id FROM events WHERE id=1 FOR UPDATE');
      await setEventSlug(conn, 1, 'otro');
      throw new Error('revertir operación sintética');
    }), /revertir operación sintética/);
    assert.equal((await get('/api/public/events/carteroreal')).status, 200);
    assert.equal((await get('/api/public/events/otro')).status, 404);
    const race = await Promise.allSettled([assign(3, 'unico'), assign(4, 'unico')]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(race.filter(result => result.status === 'rejected' && result.reason.status === 409).length, 1);
    assert.equal((await pool.execute("SELECT COUNT(*) AS n FROM settings WHERE setting_key='event_slug:unico'"))[0][0].n, 1);
    await assign(1, 'nueva');
    assert.equal((await get('/api/public/events/carteroreal')).status, 404);
    assert.equal((await get('/api/public/events/nueva')).status, 200);
    await assign(1, null);
    assert.equal((await get('/api/public/events/nueva')).status, 404);
    assert.equal((await get('/api/public/events/1')).status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = originalExecute;
    await pool.end(); await db.end();
    await rm(dir, { recursive: true, force: true });
  }
});
