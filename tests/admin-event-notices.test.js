import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';
import nodemailer from 'nodemailer';

// Base efímera propia; jamás usa la base ni SMTP del entorno.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

test('avisos administrativos: consulta aislada, permisos y sin SMTP', { skip: !available && 'MariaDB no instalado', timeout: 90000 }, async t => {
  const oldUrl = process.env.DATABASE_URL;
  const dir = await mkdtemp(join(tmpdir(), 'vega-admin-notice-'));
  const port = await freePort();
  let proc, sql, pool, server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end().catch(() => {});
    if (sql) await sql.end().catch(() => {});
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM'); await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    await rm(dir, { recursive: true, force: true });
    if (oldUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldUrl;
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  proc = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  for (let i = 0; i < 150; i++) { try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; } catch { await sleep(100); } }
  assert.ok(sql, 'No arrancó MariaDB sintética');
  await sql.query('CREATE DATABASE notices_admin_test; USE notices_admin_test');
  for (const name of ['schema.sql', 'event_communications.sql']) await sql.query(await readFile(new URL(`../database/${name}`, import.meta.url), 'utf8'));
  await sql.query(`INSERT INTO families(id,address,status) VALUES (1,'Ficticia','active');
    INSERT INTO users(id,family_id,name,email,password_hash,role,active) VALUES
      (11,NULL,'Administradora','admin@example.invalid','x','admin',1),
      (12,1,'Socio','member@example.invalid','x','member',1);
    INSERT INTO events(id,title,description,location,starts_at,published) VALUES
      (101,'Ficticio','','','2099-01-01 10:00:00',0),(102,'Otro','','','2099-01-01 10:00:00',1);
    INSERT INTO ticket_orders(id,event_id,family_id,member_qty,guest_qty,amount_cents,status) VALUES
      (501,101,1,1,0,100,'pending'),(502,102,1,1,0,100,'pending'),(9007199254740995,101,1,1,0,100,'paid');`);
  const states = ['queued', 'sending', 'accepted', 'rejected', 'unknown', 'needs_review', 'superseded', 'needs_review'];
  const reasons = [null, null, null, 'smtp_rejected', 'smtp_uncertain', 'smtp_not_configured', 'order_paid', 'secreto@example.invalid'];
  for (let i = 0; i < states.length; i++) {
    await sql.execute(`INSERT INTO event_notice_outbox
      (id,event_id,order_id,family_id,recipient_user_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state,reason,created_at,claimed_at,completed_at)
      VALUES (?,101,?,1,12,?,?,?,?,?,?,?,?, '2026-01-02 03:04:05','2026-01-02 04:05:06','2026-01-02 05:06:07')`,
      [1001 + i, i === 7 ? '9007199254740995' : 501, i % 2 ? 'confirmed' : 'pending', i % 2 ? 'organization' : 'member', `key-${i}`,
        'direccion-secreta@example.invalid', 'asunto privado', 'contenido privado y contraseña', states[i], reasons[i]]);
  }
  await sql.query("INSERT INTO event_notice_outbox (id,event_id,order_id,family_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state) VALUES (2001,102,502,1,'pending','member','member','otro@example.invalid','privado','privado','queued')");
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/notices_admin_test`;
  pool = (await import('../server/lib/db.js')).default;
  const { createAdminEventNoticesRouter } = await import('../server/routes/admin-event-notices.js');
  let smtpCalls = 0;
  const transportMock = t.mock.method(nodemailer, 'createTransport', () => { smtpCalls++; throw new Error('SMTP prohibido'); });
  t.after(() => transportMock.mock.restore());
  const app = express();
  app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || null, destroy(cb) { cb(); } }; next(); });
  app.use('/api', createAdminEventNoticesRouter());
  app.use((_error, _req, res, _next) => res.status(500).json({ ok: false, error: 'Error genérico' }));
  server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path = '/admin/events/101/notices', { user = 11, expected = '11', method = 'GET' } = {}) {
    const headers = { 'X-Test-User': String(user) };
    if (expected !== null) headers['X-Expected-User-Id'] = expected;
    const response = await fetch(base + path, { method, headers }); const text = await response.text();
    let json; try { json = JSON.parse(text); } catch {}
    return { status: response.status, headers: response.headers, text, json };
  }

  await t.test('permisos y parámetros fallan cerrados con no-store', async () => {
    for (const [options, status] of [[{ user: 0 }, 401], [{ user: 12, expected: '12' }, 403], [{ expected: null }, 400], [{ expected: '12' }, 409], [{ expected: '11.0' }, 400]]) {
      const result = await request(undefined, options); assert.equal(result.status, status); assert.match(result.headers.get('cache-control'), /no-store/);
    }
    for (const path of ['/admin/events/0/notices', '/admin/events/1%0A/notices', '/admin/events/9007199254740992/notices', '/admin/events/101/notices?limit=0', '/admin/events/101/notices?limit=101', '/admin/events/101/notices?limit=1&limit=2', '/admin/events/101/notices?before=0', '/admin/events/101/notices?before=18446744073709551616', '/admin/events/101/notices?before=1%0A', '/admin/events/101/notices?unexpected=1']) {
      assert.equal((await request(path)).status, 400, path);
    }
    assert.equal((await request('/admin/events/999/notices')).status, 404);
  });
  await t.test('solo campos permitidos, todos los estados y precisión BIGINT', async () => {
    const result = await request();
    assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(result.json.eventId, 101); assert.deepEqual(result.json.identity, { userId: 11 });
    assert.equal(result.json.notices.length, 8); assert.equal(result.json.nextBefore, null);
    assert.deepEqual(new Set(result.json.notices.map(r => r.state)), new Set(states));
    const first = result.json.notices[0]; assert.equal(first.orderId, '9007199254740995');
    assert.equal(first.reason, 'other'); assert.match(first.reasonText, /motivo no reconocido/i);
    assert.equal(first.createdAt, '2026-01-02 03:04:05'); assert.equal(first.claimedAt, '2026-01-02 04:05:06'); assert.equal(first.completedAt, '2026-01-02 05:06:07');
    const review = result.json.notices.find(r => r.reason === 'smtp_not_configured');
    assert.equal(review.state, 'needs_review'); assert.match(review.reasonText, /no lo enviará automáticamente/);
    assert.match(result.json.message, /no garantiza la entrega/i); assert.match(result.json.message, /incierto no confirma/i);
    assert.doesNotMatch(result.text, /direccion-secreta|secreto@example|otro@example|asunto privado|contenido privado|contraseña|recipient|family_id|recipient_key/i);
    const other = await request('/admin/events/102/notices'); assert.deepEqual(other.json.notices.map(r => r.id), ['2001']);
  });
  await t.test('cursor estable, límite y consultas estrictamente de lectura', async () => {
    const before = await sql.query('SELECT id,state,reason,attempts FROM event_notice_outbox ORDER BY id');
    const ids = []; let cursor = null;
    do {
      const query = `?limit=3${cursor ? `&before=${cursor}` : ''}`;
      const result = await request('/admin/events/101/notices' + query);
      assert.equal(result.status, 200); assert.ok(result.json.notices.length <= 3);
      ids.push(...result.json.notices.map(r => r.id)); cursor = result.json.nextBefore;
    } while (cursor);
    assert.deepEqual(ids, ['1008','1007','1006','1005','1004','1003','1002','1001']);
    assert.deepEqual((await sql.query('SELECT id,state,reason,attempts FROM event_notice_outbox ORDER BY id'))[0], before[0]);
    assert.equal((await request('/admin/events/101/notices', { method: 'POST' })).status, 404);
    assert.equal(smtpCalls, 0);
  });
  await t.test('revocación concurrente se revalida bajo el bloqueo de cuenta', async () => {
    const locker = await pool.getConnection(); await locker.beginTransaction();
    try {
      await locker.execute("UPDATE users SET role='member' WHERE id=11");
      let settled = false;
      const inFlight = request().then(result => { settled = true; return result; });
      await sleep(200); assert.equal(settled, false, 'espera el bloqueo de la cuenta');
      await locker.commit();
      const result = await inFlight; assert.equal(result.status, 409); assert.ok(!result.json.notices);
    } finally { try { await locker.rollback(); } catch {} locker.release(); await sql.execute("UPDATE users SET role='admin' WHERE id=11"); }
  });
  await t.test('migración ausente y errores de BD no filtran detalles', async () => {
    await sql.query('RENAME TABLE event_notice_outbox TO synthetic_saved_outbox');
    try { const result = await request(); assert.equal(result.status, 503); assert.match(result.headers.get('cache-control'), /no-store/); assert.doesNotMatch(result.text, /synthetic|sql|root|127\.0\.0\.1/i); }
    finally { await sql.query('RENAME TABLE synthetic_saved_outbox TO event_notice_outbox'); }
  });
  await t.test('límite de solicitudes conserva no-store', async () => {
    let limited;
    for (let i = 0; i < 130; i++) { limited = await request(); if (limited.status === 429) break; }
    assert.equal(limited.status, 429); assert.match(limited.headers.get('cache-control'), /no-store/); assert.equal(smtpCalls, 0);
  });
});
