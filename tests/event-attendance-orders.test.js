import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';

// Instancia efímera aislada, sin leer DATABASE_URL ni conexiones reales.
const haveDb = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { encoding: 'utf8' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function unusedPort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
test('RSVP y pedidos manuales sobre una base temporal aislada', { skip: !haveDb && 'MariaDB no está instalado', timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vega-event-test-'));
  const port = await unusedPort();
  let processDb, appServer, sql, pool;
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  processDb = spawn('mariadbd', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  t.after(async () => {
    if (appServer) await new Promise(resolve => appServer.close(resolve));
    if (pool) await pool.end();
    if (sql) await sql.end().catch(() => {});
    if (processDb && processDb.exitCode === null) { processDb.kill('SIGTERM'); await Promise.race([new Promise(resolve => processDb.once('exit', resolve)), sleep(5000)]); }
    await rm(dir, { recursive: true, force: true });
  });
  let lastError;
  for (let i = 0; i < 150; i++) {
    try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; }
    catch (error) { lastError = error; await sleep(100); }
  }
  assert.ok(sql, `No arrancó la base temporal: ${lastError?.message}`);
  await sql.query('CREATE DATABASE event_test');
  await sql.query('USE event_test');
  for (const file of ['schema.sql', 'event_attendance_details.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'proof_payment_links.sql', 'manual_bank_references.sql', 'event_communications.sql', 'event_card_checkout.sql']) {
    await sql.query(await readFile(new URL(`../database/${file}`, import.meta.url), 'utf8'));
  }
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'Casa 1','active'),(2,'Casa 2','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES
      (11,1,'Una','a@example.invalid','x','member',1),(22,2,'Dos','b@example.invalid','x','member',1),
      (33,NULL,'Admin','c@example.invalid','x','admin',1);
    INSERT INTO family_members (family_id,name) VALUES (1,'A'),(1,'B'),(2,'C'),(2,'D');
    INSERT INTO events (id,title,description,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity)
      VALUES (41,'Declaración','','2099-01-01 12:00:00',1,1,1,250,400,2),
             (42,'Competencia','','2099-01-01 12:00:00',1,1,1,250,400,2),
             (43,'Histórico','','2099-01-01 12:00:00',1,1,1,250,400,5),
             (44,'No publicado','','2099-01-01 12:00:00',0,1,1,250,400,5),
             (45,'Pasado','','2000-01-01 12:00:00',1,1,1,250,400,5),
             (46,'Pestañas','','2099-01-01 12:00:00',1,1,1,250,400,20);
    INSERT INTO event_rsvps (event_id,family_id,attending) VALUES (43,1,1);`);
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/event_test`;
  process.env.NODE_ENV = 'test';
  const { default: db } = await import('../server/lib/db.js'); pool = db;
  const { default: router } = await import('../server/routes/events.js');
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || null, destroy(cb) { cb(); } }; next(); });
  app.use('/api', router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: 'Error sintético' }));
  appServer = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  const base = `http://127.0.0.1:${appServer.address().port}/api`;
  async function request(path, { user = 11, family = user === 22 ? 2 : 1, method = 'GET', body, headers = {} } = {}) {
    const requestHeaders = { 'X-Test-User': String(user), 'X-Expected-User-Id': String(user), 'X-Expected-Family-Id': String(family), 'Content-Type': 'application/json', ...headers };
    for (const [name, value] of Object.entries(requestHeaders)) if (value === null) delete requestHeaders[name];
    const response = await fetch(base + path, { method, headers: requestHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, json: await response.json(), headers: response.headers };
  }
  const rsvp = (id, body, extra = {}) => request(`/member/events/${id}/rsvp/v3`, { method: 'POST', body, ...extra });
  const order = (id, key, quantities, extra = {}) => request(`/member/events/${id}/orders/manual/v3`, { method: 'POST', body: { requestKey: key, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400, ...quantities }, ...extra });
  const key1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', key2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', key3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const silence = t.mock.method(console, 'error', () => {});

  await t.test('histórico desconocido, cantidades explícitas y administración', async () => {
    const before = await request('/member/events/rsvps/v3');
    assert.equal(before.status, 200); assert.equal(before.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(before.json.rsvps.find(x => x.eventId === 43), { eventId: 43, attending: true, details: null });
    assert.equal((await rsvp(41, { attending: true, adultQty: 1, childQty: 2, guestQty: 0 })).status, 422);
    for (const body of [{ attending: true, adultQty: 0, childQty: 0, guestQty: 0 }, { attending: true, adultQty: 1.2, childQty: 0, guestQty: 0 }, { attending: true, adultQty: '1', childQty: 0, guestQty: 0 }, { attending: false, adultQty: 1 }]) assert.equal((await rsvp(41, body)).status, 400);
    assert.equal((await rsvp(44, { attending: true, adultQty: 1, childQty: 0, guestQty: 0 })).status, 404);
    assert.equal((await rsvp(45, { attending: true, adultQty: 1, childQty: 0, guestQty: 0 })).status, 409);
    const saved = await rsvp(41, { attending: true, adultQty: 1, childQty: 1, guestQty: 2 });
    assert.equal(saved.status, 200); assert.deepEqual(saved.json.details, { adultQty: 1, childQty: 1, guestQty: 2 });
    const admin = await request('/admin/events/41/attendees', { user: 33 });
    assert.equal(admin.status, 200); assert.deepEqual([admin.json.rsvps[0].adultQty, admin.json.rsvps[0].childQty, admin.json.rsvps[0].guestQty], [1, 1, 2]);
    assert.equal((await sql.query('SELECT COUNT(*) n FROM ticket_orders'))[0][0].n, 0, 'RSVP no reserva aforo');
    const old = await request('/member/events/41/rsvp/v2', { method: 'POST', body: { attending: true } });
    assert.equal(old.status, 200); assert.equal((await request('/member/events/rsvps/v3')).json.rsvps.find(x => x.eventId === 41).details, null);
    assert.equal((await rsvp(41, { attending: true, adultQty: 2, childQty: 0, guestQty: 0 })).status, 200);
    assert.equal((await rsvp(41, { attending: false })).status, 200);
    assert.deepEqual((await request('/member/events/rsvps/v3')).json.rsvps.find(x => x.eventId === 41), { eventId: 41, attending: false, details: null });
  });
  await t.test('precondiciones y familia activa se comprueban bajo bloqueo', async () => {
    assert.equal((await rsvp(41, { attending: true, adultQty: 1, childQty: 0, guestQty: 0 }, { headers: { 'X-Expected-User-Id': '22' } })).status, 409);
    const other = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', database: 'event_test' });
    await other.beginTransaction(); await other.execute("UPDATE families SET status='inactive' WHERE id=1");
    const pending = rsvp(41, { attending: true, adultQty: 1, childQty: 0, guestQty: 0 });
    await sleep(100); await other.commit(); await other.end();
    assert.equal((await pending).status, 403);
    await sql.execute("UPDATE families SET status='active' WHERE id=1");
  });
  await t.test('idempotencia, importes congelados y pago manual verificado solo por administración', async () => {
    const qty = { adultQty: 1, childQty: 0, guestQty: 1 };
    const responses = await Promise.all(Array.from({ length: 5 }, () => order(41, key1, qty)));
    assert.ok(responses.every(r => [200, 201].includes(r.status))); assert.equal(new Set(responses.map(r => r.json.order.id)).size, 1);
    const created = responses[0].json.order;
    assert.equal(created.amountCents, 650); assert.equal(created.status, 'pending');
    assert.equal((await order(41, key1, { adultQty: 0, childQty: 1, guestQty: 1 })).status, 409);
    const [dbOrders] = await sql.execute('SELECT * FROM ticket_orders WHERE id=?', [created.id]);
    assert.equal(dbOrders.length, 1); assert.equal(dbOrders[0].expires_at, null); assert.equal(dbOrders[0].stripe_session_id, null);
    assert.equal((await sql.query('SELECT COUNT(*) n FROM payments'))[0][0].n, 0);
    const verifyPath = `/admin/events/41/orders/${created.id}/verify-manual/v1`;
    assert.equal((await request(verifyPath, { user: 11, method: 'POST', body: { amountCents: 650, reference: 'TRF-1' } })).status, 403);
    for (const [expected, status] of [[null, 400], ['', 400], ['22', 409]]) {
      assert.equal((await request(verifyPath, { user: 33, method: 'POST', headers: { 'X-Expected-User-Id': expected }, body: { amountCents: 650, reference: 'TRF-1' } })).status, status);
    }
    assert.equal((await sql.query('SELECT COUNT(*) n FROM payments'))[0][0].n, 0);
    assert.equal((await request(verifyPath, { user: 33, method: 'POST', body: { amountCents: 650, reference: '' } })).status, 400);
    assert.equal((await request(verifyPath, { user: 33, method: 'POST', body: { amountCents: 651, reference: 'TRF-1' } })).status, 409);
    const verified = await Promise.all(Array.from({ length: 3 }, () => request(verifyPath, { user: 33, method: 'POST', body: { amountCents: 650, reference: 'TRF-1' } })));
    assert.ok(verified.every(r => r.status === 200)); assert.equal(verified.filter(r => !r.json.replay).length, 1);
    assert.equal((await sql.query('SELECT COUNT(*) n FROM payments'))[0][0].n, 1);
    assert.equal((await sql.query("SELECT COUNT(*) n FROM audit_log WHERE action='ticket_manual_verified'"))[0][0].n, 1);
    assert.equal((await request(verifyPath, { user: 33, method: 'POST', body: { amountCents: 650, reference: 'OTRA' } })).status, 409);
    assert.equal((await order(41, key1, qty)).json.order.status, 'paid');
  });
  await t.test('competencia por aforo y precios alterados se rechazan sin reserva adicional', async () => {
    const [a,b] = await Promise.all([order(42, key2, { adultQty: 1, childQty: 0, guestQty: 1 }), order(42, key3, { adultQty: 1, childQty: 0, guestQty: 1 }, { user: 22, family: 2 })]);
    assert.deepEqual([a.status, b.status].sort(), [201, 422]);
    const [[count]] = await sql.query('SELECT COUNT(*) n, SUM(member_qty+guest_qty) places FROM ticket_orders WHERE event_id=42');
    assert.equal(count.n, 1); assert.equal(Number(count.places), 2);
    await sql.execute('UPDATE events SET member_price_cents=300 WHERE id=43');
    assert.equal((await order(43, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', { adultQty: 1, childQty: 0, guestQty: 0 })).status, 422);
    assert.equal((await sql.query('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=43'))[0][0].n, 0);
  });
  await t.test('el aforo pendiente solo se libera por decisión administrativa explícita', async () => {
    const [[row]] = await sql.execute("SELECT id, amount_cents FROM ticket_orders WHERE event_id=42 AND status='pending'");
    const path = `/admin/events/42/orders/${row.id}/cancel-manual/v1`;
    assert.equal((await request(path, { user: 11, method: 'POST', body: { confirmNoPayment: true, reason: 'Sin transferencia' } })).status, 403);
    for (const [expected, status] of [[null, 400], ['', 400], ['22', 409]]) {
      assert.equal((await request(path, { user: 33, method: 'POST', headers: { 'X-Expected-User-Id': expected }, body: { confirmNoPayment: true, reason: 'Sin transferencia' } })).status, status);
    }
    assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [row.id]))[0][0].status, 'pending');
    assert.equal((await request(path, { user: 33, method: 'POST', body: { confirmNoPayment: false, reason: 'Sin transferencia' } })).status, 400);
    assert.equal((await request(path, { user: 33, method: 'POST', body: { confirmNoPayment: true, reason: '' } })).status, 400);
    const verify = `/admin/events/42/orders/${row.id}/verify-manual/v1`;
    const [cancelled, paid] = await Promise.all([
      request(path, { user: 33, method: 'POST', body: { confirmNoPayment: true, reason: 'Revisado sin pago' } }),
      request(verify, { user: 33, method: 'POST', body: { amountCents: Number(row.amount_cents), reference: 'TRANSFERENCIA' } }),
    ]);
    assert.deepEqual([cancelled.status, paid.status].sort(), [200, 409]);
    const [[final]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [row.id]);
    assert.ok(['cancelled', 'paid'].includes(final.status));
    const [[payments]] = await sql.execute('SELECT COUNT(*) AS n FROM payments WHERE ticket_order_id=?', [row.id]);
    assert.equal(Number(payments.n), final.status === 'paid' ? 1 : 0);
  });
  await t.test('dos claves distintas no crean pedidos pendientes duplicados de la misma familia', async () => {
    const keys = ['eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'ffffffff-ffff-4fff-8fff-ffffffffffff'];
    const outcomes = await Promise.all(keys.map(key => order(46, key, { adultQty: 0, childQty: 0, guestQty: 1 })));
    assert.deepEqual(outcomes.map(x => x.status).sort(), [201, 422]);
    const [[count]] = await sql.execute("SELECT COUNT(*) AS n FROM ticket_orders WHERE event_id=46 AND family_id=1 AND status='pending'");
    assert.equal(Number(count.n), 1);
  });
  await t.test('esquema previo: rutas heredadas funcionan y v3 falla sin cambios parciales', async () => {
    await sql.query('DROP TABLE event_rsvp_details');
    const before = await sql.execute('SELECT attending FROM event_rsvps WHERE event_id=43 AND family_id=1');
    const modern = await rsvp(43, { attending: true, adultQty: 1, childQty: 0, guestQty: 0 });
    assert.equal(modern.status, 500);
    assert.deepEqual((await sql.execute('SELECT attending FROM event_rsvps WHERE event_id=43 AND family_id=1'))[0], before[0]);
    const legacy = await request('/member/events/43/rsvp/v2', { method: 'POST', body: { attending: false } });
    assert.equal(legacy.status, 200);
    const admin = await request('/admin/events/43/attendees', { user: 33 });
    assert.equal(admin.status, 200); assert.equal(admin.json.rsvps[0].adultQty, null);
  });
  silence.mock.restore();
});
