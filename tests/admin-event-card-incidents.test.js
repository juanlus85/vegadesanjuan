import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';

// Instancia propia en /tmp y puerto aleatorio, sin leer DATABASE_URL del entorno.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

test('incidencias: MariaDB y sesiones efímeras, sin Stripe', { skip: !available && 'MariaDB no instalado', timeout: 90000 }, async t => {
  const old = Object.fromEntries(['DATABASE_URL', 'SESSION_SECRET', 'APP_ORIGIN'].map(k => [k, process.env[k]]));
  const dir = await mkdtemp(join(tmpdir(), 'vega-incidents-test-')); const port = await freePort();
  let proc, sql, pool, server, sessionStore;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (sessionStore) await sessionStore.close().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (sql) await sql.end().catch(() => {});
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise(resolve => proc.once('exit', resolve));
      const wait = async () => {
        let timer;
        try { await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
        finally { clearTimeout(timer); }
      };
      proc.kill('SIGTERM'); await wait();
      if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await wait(); }
      assert.ok(proc.exitCode !== null || proc.signalCode !== null, 'MariaDB sintética no terminó');
    }
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(old)) value === undefined ? delete process.env[key] : process.env[key] = value;
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  proc = spawn('mariadbd', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  for (let i = 0; i < 150; i++) { try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; } catch { await sleep(100); } }
  assert.ok(sql, 'No arrancó MariaDB sintética');
  await sql.query('CREATE DATABASE synthetic_incidents; USE synthetic_incidents');
  for (const name of ['schema.sql', 'event_card_checkout.sql']) await sql.query(await readFile(new URL(`../database/${name}`, import.meta.url), 'utf8'));
  await sql.query(`INSERT INTO families(id,address,status) VALUES (1,'Ficticia','active');
    INSERT INTO users(id,family_id,name,email,password_hash,role,active) VALUES
      (11,NULL,'Admin sintética','admin@example.invalid','x','admin',1),
      (12,1,'Socio sintético','member@example.invalid','x','member',1),
      (13,NULL,'Segunda admin','admin2@example.invalid','x','admin',1);
    INSERT INTO events(id,title,description,location,starts_at,published) VALUES (101,'Ficticio','','','2099-01-01 10:00:00',1);
    INSERT INTO ticket_orders(id,event_id,family_id,member_qty,guest_qty,amount_cents,status) VALUES (9007199254740995,101,1,1,0,100,'pending');`);
  const insert = `INSERT INTO event_card_webhook_events
    (event_id,event_type,payload_sha256,livemode,object_id,payment_intent_id,reference,amount_cents,currency,order_id,result,reason,created_at_utc)
    VALUES (?,?,UNHEX(REPEAT('aa',32)),1,'secret_object',?,'secret_reference',100,'eur',?,?,?,?)`;
  const entries = [
    ['evt_risk', 'charge.refunded', 'pi_Risk', null, 'needs_review', 'risk_unmatched', '2026-02-01 00:00:00'],
    ['evt_order', 'checkout.session.completed', 'pi_Order', '9007199254740995', 'needs_review', 'late_or_conflict', '2026-02-01 00:00:00'],
    ['evt_secret', 'sk_live_secret', 'not a valid pi', null, 'needs_review', 'secret@example.invalid', '2026-02-01 00:00:00'],
    ['evt_done', 'charge.refunded', 'pi_Done', null, 'handled', null, '2026-03-01 00:00:00'],
    ['evt_ignored', 'refund.created', null, null, 'ignored', null, '2026-03-01 00:00:00'],
  ];
  for (const row of entries) await sql.execute(insert, row);
  for (let i = 0; i < 105; i++) await sql.execute(insert, [`evt_${String(i).padStart(3, '0')}`, 'refund.created', null, null, 'needs_review', null, '2026-01-01 00:00:00']);
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/synthetic_incidents`;
  process.env.SESSION_SECRET = 'synthetic-session-secret-not-used-in-production'; process.env.APP_ORIGIN = 'http://localhost';
  pool = (await import('../server/lib/db.js')).default;
  const { createSessionMiddleware } = await import('../server/lib/auth.js');
  const { createAdminEventCardIncidentsRouter } = await import('../server/routes/admin-event-card-incidents.js');
  const app = express();
  app.use('/api', createSessionMiddleware());
  app.use('/api', (req, _res, next) => { sessionStore = req.sessionStore; next(); });
  // El almacén crea la tabla de sesiones de forma asíncrona. No hacer login
  // hasta que haya terminado, especialmente al ejecutar pruebas en paralelo.
  app.get('/api/test-session-ready', async (req, res, next) => {
    try { await req.sessionStore.onReady(); res.sendStatus(204); } catch (error) { next(error); }
  });
  app.get('/api/test-login/:id', async (req, res, next) => {
    try {
      const [rows] = await pool.execute('SELECT id,role FROM users WHERE id=?', [req.params.id]);
      if (!rows.length) return res.sendStatus(404);
      req.session.regenerate(error => {
        if (error) return next(error);
        req.session.userId = Number(rows[0].id); req.session.role = rows[0].role;
        req.session.save(error2 => error2 ? next(error2) : res.json({ ok: true, sid: req.sessionID }));
      });
    } catch (error) { next(error); }
  });
  app.use('/api', createAdminEventCardIncidentsRouter());
  app.use((_req, res) => res.status(404).json({ ok: false }));
  app.use((_err, _req, res, _next) => res.status(500).json({ ok: false }));
  server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const ready = await fetch(`${base}/test-session-ready`);
  assert.equal(ready.status, 204, 'El almacén de sesiones debe estar listo antes del primer login');
  async function login(id) {
    const res = await fetch(`${base}/test-login/${id}`); const data = await res.json();
    assert.equal(res.status, 200, `Falló el login sintético de ${id}`);
    assert.equal(data.ok, true); assert.match(data.sid, /^[A-Za-z0-9_-]+$/);
    const setCookie = res.headers.get('set-cookie'); assert.match(setCookie || '', /^vega\.sid=/);
    const [[row]] = await sql.execute('SELECT data, expires FROM sessions WHERE session_id=?', [data.sid]);
    assert.ok(row, `La sesión sintética de ${id} no se persistió`);
    const stored = JSON.parse(row.data);
    assert.equal(stored.userId, id); assert.equal(stored.role, id === 12 ? 'member' : 'admin');
    assert.ok(Number(row.expires) > Math.round(Date.now() / 1000) + 3600, 'Sesión sintética ya vencida');
    return { cookie: setCookie.split(';')[0], sid: data.sid };
  }
  const admin = await login(11), member = await login(12), admin2 = await login(13);
  async function request(query = '', { session = admin, expected = '11', method = 'GET' } = {}) {
    const headers = {}; if (session) headers.Cookie = session.cookie; if (expected !== null) headers['X-Expected-User-Id'] = expected;
    const response = await fetch(`${base}/admin/event-card/incidents${query}`, { method, headers });
    const text = await response.text(); let json; try { json = JSON.parse(text); } catch {}
    return { status: response.status, headers: response.headers, text, json };
  }
  async function waitForAccountLock() {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const [processes] = await sql.query('SHOW FULL PROCESSLIST');
      if (processes.some(row => row.Command === 'Execute' &&
        /SELECT id, role, active FROM users WHERE id = (?:11|\?) FOR UPDATE/i.test(row.Info || ''))) return;
      await sleep(20);
    }
    assert.fail('La petición no llegó a esperar el bloqueo de la cuenta');
  }
  await t.test('autorización, identidad y parámetros estrictos', async () => {
    for (const [opts, status] of [[{ session: null }, 401], [{ session: member, expected: '12' }, 403], [{ expected: null }, 400], [{ expected: '13' }, 409], [{ session: admin2, expected: '11' }, 409], [{ expected: '11.0' }, 400]]) {
      const result = await request('', opts); assert.equal(result.status, status); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    }
    for (const query of ['?limit=0','?limit=101','?limit=1&limit=2','?limit=1%0A','?beforeDate=2026-01-01%2000:00:00','?beforeEvent=evt_123',
      '?beforeDate=2026-02-30%2000:00:00&beforeEvent=evt_123','?beforeDate=2026-01-01%2000:00:00&beforeEvent=evt_123%0A','?unexpected=1']) {
      assert.equal((await request(query)).status, 400, query);
    }
    assert.equal((await request('', { method: 'POST' })).status, 404);
  });
  await t.test('solo columnas mínimas: riesgos sin pedido, motivos, ids y fechas', async () => {
    const result = await request('?limit=5'); assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store'); assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(result.json.identity, { userId: 11 });
    assert.deepEqual(result.json.incidents.map(r => r.eventId), ['evt_secret','evt_risk','evt_order','evt_104','evt_103']);
    const [secret, risk, order] = result.json.incidents;
    assert.equal(secret.reason, 'other'); assert.equal(secret.eventType, 'other'); assert.equal(secret.paymentIntentId, null);
    assert.equal(risk.reason, 'risk_unmatched'); assert.equal(risk.orderId, null); assert.equal(risk.paymentIntentId, 'pi_Risk');
    assert.equal(order.orderId, '9007199254740995'); assert.equal(order.createdAt, '2026-02-01 00:00:00');
    assert.deepEqual(Object.keys(risk).sort(), ['createdAt','eventId','eventType','orderId','paymentIntentId','reason'].sort());
    assert.doesNotMatch(result.text, /secret_object|sk_live_secret|secret@example|payload|reference|amount|currency/i);
  });
  await t.test('paginación compuesta sin huecos con fechas iguales y límites', async () => {
    const before = (await sql.query('SELECT * FROM event_card_webhook_events ORDER BY event_id'))[0];
    let cursor = null; const ids = [];
    do {
      const query = new URLSearchParams({ limit: '7' });
      if (cursor) { query.set('beforeDate', cursor.createdAt); query.set('beforeEvent', cursor.eventId); }
      const result = await request('?' + query); assert.equal(result.status, 200); assert.ok(result.json.incidents.length <= 7);
      ids.push(...result.json.incidents.map(i => i.eventId)); cursor = result.json.nextCursor;
    } while (cursor);
    assert.equal(ids.length, 108); assert.equal(new Set(ids).size, 108); assert.ok(ids.includes('evt_risk')); assert.ok(!ids.includes('evt_done'));
    assert.deepEqual((await sql.query('SELECT * FROM event_card_webhook_events ORDER BY event_id'))[0], before);
  });
  await t.test('revocación de cuenta se revalida después de esperar su bloqueo', async () => {
    const locker = await pool.getConnection(); await locker.beginTransaction();
    try {
      await locker.execute("UPDATE users SET role='member' WHERE id=11");
      let settled = false; const flight = request().then(r => { settled = true; return r; });
      await waitForAccountLock(); assert.equal(settled, false); await locker.commit();
      const result = await flight; assert.equal(result.status, 409); assert.equal(result.json.incidents, undefined);
    } finally { await locker.rollback().catch(() => {}); locker.release(); await sql.execute("UPDATE users SET role='admin' WHERE id=11"); }
  });
  await t.test('sesión cerrada mientras se espera la cuenta no revela incidencias', async () => {
    const fresh = await login(11); const locker = await pool.getConnection(); await locker.beginTransaction();
    try {
      await locker.execute('SELECT id FROM users WHERE id=11 FOR UPDATE');
      let settled = false; const flight = request('', { session: fresh }).then(r => { settled = true; return r; });
      await waitForAccountLock(); assert.equal(settled, false);
      await sql.execute('DELETE FROM sessions WHERE session_id=?', [fresh.sid]);
      await locker.commit(); const result = await flight;
      assert.equal(result.status, 409); assert.equal(result.json.incidents, undefined);
    } finally { await locker.rollback().catch(() => {}); locker.release(); }
  });
  await t.test('identidad persistida sustituida no revela incidencias', async () => {
    const fresh = await login(11); const locker = await pool.getConnection(); await locker.beginTransaction();
    try {
      await locker.execute('SELECT id FROM users WHERE id=11 FOR UPDATE');
      const flight = request('', { session: fresh }); await waitForAccountLock();
      const [[row]] = await sql.execute('SELECT data FROM sessions WHERE session_id=?', [fresh.sid]);
      const data = JSON.parse(row.data); data.userId = 13;
      await sql.execute('UPDATE sessions SET data=? WHERE session_id=?', [JSON.stringify(data), fresh.sid]);
      await locker.commit(); assert.equal((await flight).status, 409);
    } finally { await locker.rollback().catch(() => {}); locker.release(); }
  });
  await t.test('tabla ausente produce error seguro y no-store', async () => {
    await sql.query('RENAME TABLE event_card_webhook_events TO synthetic_saved_webhook');
    try { const result = await request(); assert.equal(result.status, 503); assert.match(result.headers.get('cache-control'), /no-store/); assert.doesNotMatch(result.text, /synthetic|sql|root|127\.0\.0\.1/i); }
    finally { await sql.query('RENAME TABLE synthetic_saved_webhook TO event_card_webhook_events'); }
  });
  await t.test('rate limit falla con no-store', async () => {
    assert.equal((await request()).status, 200, 'La limitación debe probarse con una sesión válida');
    let result; for (let i = 0; i < 130; i++) { result = await request(); if (result.status === 429) break; }
    assert.equal(result.status, 429); assert.equal(result.headers.get('cache-control'), 'private, no-store');
  });
});
