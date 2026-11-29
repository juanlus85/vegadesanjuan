import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';

// Base efímera completamente sintética. No se usa DATABASE_URL ni SMTP del entorno.
const haveDb = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { encoding: 'utf8' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function unusedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer(); server.on('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
  });
}

test('Comunicaciones y entregas de eventos: rutas, transacciones y concurrencia', { skip: !haveDb && 'MariaDB no disponible', timeout: 90000 }, async t => {
  const previousEnv = Object.fromEntries(['DATABASE_URL', 'NODE_ENV', 'SMTP_PASSWORD', 'APP_ORIGIN'].map(k => [k, process.env[k]]));
  const dir = await mkdtemp(join(tmpdir(), 'vega-events-communications-'));
  const port = await unusedPort();
  let processDb, sql, pool, appServer;
  t.after(async () => {
    if (appServer) await new Promise(resolve => appServer.close(resolve));
    if (pool) await pool.end();
    if (sql) await sql.end().catch(() => {});
    if (processDb && processDb.exitCode === null) { processDb.kill('SIGTERM'); await Promise.race([new Promise(resolve => processDb.once('exit', resolve)), sleep(5000)]); }
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previousEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  processDb = spawn('mariadbd', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  let lastError;
  for (let i = 0; i < 150; i++) {
    try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; }
    catch (error) { lastError = error; await sleep(100); }
  }
  assert.ok(sql, `No arrancó MariaDB sintética: ${lastError?.message}`);
  await sql.query('CREATE DATABASE event_communications_test');
  await sql.query('USE event_communications_test');
  for (const file of ['schema.sql', 'event_attendance_details.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'proof_payment_links.sql', 'manual_bank_references.sql', 'event_communications.sql', 'event_card_checkout.sql']) {
    await sql.query(await readFile(new URL(`../database/${file}`, import.meta.url), 'utf8'));
  }
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'Casa ficticia','active'),(2,'Casa ficticia 2','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES
      (11,1,'Socio ficticio','member@example.invalid','x','member',1),
      (22,2,'Otro socio','other@example.invalid','x','member',1),
      (33,NULL,'Administración','admin@example.invalid','x','admin',1);
    INSERT INTO family_members (family_id,name) VALUES (1,'Una'),(1,'Dos'),(1,'Tres'),(2,'Otra');
    INSERT INTO events (id,title,description,location,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity)
      VALUES (101,'Fiesta ficticia','','Salón','2099-01-01 12:00:00',1,1,1,250,400,20),
             (102,'Fiesta dos','','Salón','2099-01-01 12:00:00',1,1,1,250,400,20),
             (103,'Fiesta tres','','Salón','2099-01-01 12:00:00',1,1,1,250,400,20),
             (104,'Fiesta cuatro','','Salón','2099-01-01 12:00:00',1,1,1,250,400,20),
             (105,'Fiesta cinco','','Salón','2099-01-01 12:00:00',1,1,1,250,400,20);
    INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status) VALUES
      (501,101,1,1,0,250,'paid'),(502,101,2,1,0,250,'pending'),(503,102,2,1,0,250,'paid');`);
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/event_communications_test`;
  process.env.NODE_ENV = 'test'; process.env.APP_ORIGIN = 'http://localhost:3333'; delete process.env.SMTP_PASSWORD;
  const { default: db } = await import('../server/lib/db.js'); pool = db;
  const { default: router } = await import('../server/routes/events.js');
  const { checkOrigin } = await import('../server/lib/auth.js');
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || null, destroy(cb) { cb(); } }; next(); });
  app.use('/api', checkOrigin, router);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: error.status && error.status < 500 ? error.message : 'Error sintético' }));
  appServer = await new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  const base = `http://127.0.0.1:${appServer.address().port}/api`;
  async function request(path, { user = 33, method = 'GET', body, headers = {} } = {}) {
    const allHeaders = { Origin: 'http://localhost:3333', 'X-Test-User': String(user), 'X-Expected-User-Id': String(user), 'X-Expected-Family-Id': user === 22 ? '2' : '1', 'Content-Type': 'application/json', ...headers };
    for (const [key, value] of Object.entries(allHeaders)) if (value === null) delete allHeaders[key];
    const response = await fetch(base + path, { method, headers: allHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, json: await response.json(), headers: response.headers };
  }
  const settings = '/admin/events/101/notification-settings';
  const delivery = (order = 501, event = 101) => `/admin/events/${event}/orders/${order}/delivery/v1`;
  const deliver = (value, opts = {}, order = 501, event = 101) => request(delivery(order, event), { method: 'POST', body: { delivered: value }, ...opts });
  const key = n => `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
  const reserve = (event, n, extra = {}) => request(`/member/events/${event}/orders/manual/v3`, { user: 11, method: 'POST', body: { requestKey: key(n), adultQty: 1, childQty: 0, guestQty: 1, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400 }, ...extra });
  const verify = (event, order, reference, extra = {}) => request(`/admin/events/${event}/orders/${order}/verify-manual/v1`, { method: 'POST', body: { amountCents: 650, reference }, ...extra });
  const silence = t.mock.method(console, 'error', () => {});
  t.after(() => silence.mock.restore());

  await t.test('un pedido pendiente o bajo revisión bloquea otro pedido manual de la familia', async () => {
    for (const status of ['pending', 'needs_review']) {
      await sql.execute("UPDATE ticket_orders SET status=?, stripe_session_id='cs_test_sintetica' WHERE id=502", [status]);
      const response = await reserve(101, 99, { user: 22 });
      assert.equal(response.status, 422, status);
      assert.match(response.json.error, /Ya existe un pedido pendiente o en revisión/);
      const [[count]] = await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=101 AND family_id=2');
      assert.equal(count.n, 1);
    }
    await sql.execute("UPDATE ticket_orders SET status='pending', stripe_session_id=NULL WHERE id=502");
  });
  await t.test('asistentes muestra tarjeta en revisión y manual histórico sin inventar desgloses', async () => {
    await sql.query(`INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES
      (504,101,2,2,2,1300,'pending',NULL), (505,101,2,1,1,650,'pending',NULL),
      (506,101,2,1,0,250,'pending',NULL), (507,101,2,1,1,650,'paid',NULL);
      INSERT INTO event_ticket_order_details (order_id,adult_qty,child_qty,guest_qty) VALUES (504,1,1,2),(506,1,0,0);
      INSERT INTO event_manual_orders (order_id,family_id,request_key,adult_qty,child_qty,member_price_cents,guest_price_cents,amount_cents) VALUES
      (505,2,'55555555-5555-4555-8555-555555555555',0,1,250,400,650),
      (506,2,'66666666-6666-4666-8666-666666666666',1,0,250,400,250);
      INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,review_reason,created_at_utc,updated_at_utc) VALUES
      (504,101,2,22,'44444444-4444-4444-8444-444444444444',REPEAT('A',43),'test',1,1,2,250,400,1300,'needs_review','amount_mismatch',UTC_TIMESTAMP(),UTC_TIMESTAMP()),
      (506,101,2,22,'77777777-7777-4777-8777-777777777777',REPEAT('B',43),'test',1,0,0,250,400,250,'created','creation_uncertain',UTC_TIMESTAMP(),UTC_TIMESTAMP());`);
    assert.equal((await request('/admin/events/101/attendees', { user: 11 })).status, 403);
    const listing = await request('/admin/events/101/attendees');
    assert.equal(listing.status, 200); assert.equal(listing.json.cardAttemptTrackingAvailable, true);
    assert.equal(listing.headers.get('cache-control'), 'private, no-store');
    const card = listing.json.orders.find(row => row.id === 504);
    assert.deepEqual([card.orderMethod, card.status, card.cardAttemptState, card.cardAttemptReason, card.adultQty, card.childQty, card.guestQty],
      ['card', 'pending', 'needs_review', 'amount_mismatch', 1, 1, 2]);
    const manual = listing.json.orders.find(row => row.id === 505);
    assert.deepEqual([manual.orderMethod, manual.adultQty, manual.childQty, manual.guestQty], ['manual', 0, 1, 1]);
    const unknown = listing.json.orders.find(row => row.id === 507);
    assert.deepEqual([unknown.orderMethod, unknown.adultQty, unknown.childQty], [null, null, null]);
    const inconsistent = listing.json.orders.find(row => row.id === 506);
    assert.equal(inconsistent.orderMethod, 'card'); assert.equal(inconsistent.cardAttemptMismatch, true);
    await sql.execute('UPDATE event_card_attempts SET child_qty=0 WHERE order_id=504');
    assert.equal((await request('/admin/events/101/attendees')).json.orders.find(row => row.id === 504).cardAttemptMismatch, true);
    await sql.execute('UPDATE event_card_attempts SET child_qty=1 WHERE order_id=504');
    const verifyCard = await request('/admin/events/101/orders/506/verify-manual/v1', { method: 'POST', body: { amountCents: 250, reference: 'CARD-506' } });
    const cancelCard = await request('/admin/events/101/orders/506/cancel-manual/v1', { method: 'POST', body: { confirmNoPayment: true, reason: 'Revisado' } });
    assert.equal(verifyCard.status, 409); assert.equal(cancelCard.status, 409);
    assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=506'))[0][0].status, 'pending');
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=506'))[0][0].n, 0);
    await sql.query('RENAME TABLE event_manual_orders TO synthetic_saved_manual');
    try {
      const legacy = await request('/admin/events/101/attendees'); assert.equal(legacy.status, 200);
      assert.equal(legacy.json.orders.find(row => row.id === 504).orderMethod, 'card');
      assert.equal(legacy.json.orders.find(row => row.id === 505).orderMethod, null);
      assert.equal(legacy.json.orders.find(row => row.id === 505).adultQty, null);
      assert.equal(legacy.json.orders.find(row => row.id === 506).adultQty, 1);
    } finally { await sql.query('RENAME TABLE synthetic_saved_manual TO event_manual_orders'); }
  });
  await t.test('textos planos, predeterminados, permisos, CSRF y auditoría', async () => {
    const initial = await request(settings); assert.equal(initial.status, 200); assert.deepEqual(initial.json, { ok: true, pendingText: '', confirmedText: '' });
    assert.equal(initial.headers.get('cache-control'), 'private, no-store');
    assert.equal((await request(settings, { user: 11 })).status, 403);
    assert.equal((await request('/admin/events/999/notification-settings')).status, 404);
    const valid = { pendingText: 'Pendiente\nInformación adicional', confirmedText: 'Confirmación personalizada' };
    for (const body of [{ ...valid, other: true }, { ...valid, pendingText: 'x'.repeat(4001) }, { ...valid, pendingText: 1 }, { ...valid, pendingText: '<b>HTML</b>' }, { ...valid, confirmedText: 'mal\u0000' }, { pendingText: 'falta' }]) {
      assert.equal((await request(settings, { method: 'PUT', body })).status, 400);
    }
    assert.equal((await request(settings, { method: 'PUT', body: valid, headers: { 'X-Expected-User-Id': '22' } })).status, 409);
    assert.equal((await request(settings, { method: 'PUT', body: valid, headers: { 'X-Expected-User-Id': null } })).status, 400);
    assert.equal((await request(settings, { method: 'PUT', body: valid, headers: { Origin: 'https://evil.invalid' } })).status, 403);
    assert.equal((await request(settings, { method: 'PUT', body: valid })).status, 200);
    assert.deepEqual((await request(settings)).json, { ok: true, ...valid });
    assert.equal((await request(settings, { method: 'PUT', body: { pendingText: 'x'.repeat(4000), confirmedText: '' } })).status, 200);
    assert.equal((await request(settings, { method: 'PUT', body: valid })).status, 200);
    const [audit] = await sql.execute("SELECT user_id,entity_type,entity_id,details FROM audit_log WHERE action='event_notification_settings_updated'");
    assert.equal(audit.length, 3); assert.ok(audit.every(row => Number(row.user_id) === 33 && row.entity_type === 'event' && row.entity_id === '101' && row.details === null));
  });
  await t.test('cuenta administradora revalidada bajo bloqueo', async () => {
    const original = db.getConnection;
    db.getConnection = async function () {
      const conn = await original.call(db);
      return new Proxy(conn, { get(target, property) {
        if (property === 'execute') return async (statement, args) => {
          const result = await target.execute(statement, args);
          if (/SELECT id, family_id, role, active FROM users WHERE id = \? FOR UPDATE/.test(statement)) result[0][0].active = 0;
          return result;
        };
        const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    try {
      assert.equal((await request(settings, { method: 'PUT', body: { pendingText: 'no', confirmedText: 'no' } })).status, 403);
      assert.equal((await deliver(true)).status, 403);
    } finally { db.getConnection = original; }
    assert.equal((await request(settings)).json.pendingText, 'Pendiente\nInformación adicional');
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_ticket_deliveries'))[0][0].n, 0);
  });
  await t.test('fallo de auditoría revierte la plantilla y el registro de entrega', async () => {
    await sql.query("CREATE TRIGGER synthetic_event_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fallo sintético'");
    try {
      assert.equal((await request(settings, { method: 'PUT', body: { pendingText: 'no persistir', confirmedText: 'no persistir' } })).status, 500);
      assert.equal((await deliver(true)).status, 500);
      assert.equal((await request(settings)).json.pendingText, 'Pendiente\nInformación adicional');
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_ticket_deliveries WHERE order_id=501'))[0][0].n, 0);
    } finally { await sql.query('DROP TRIGGER synthetic_event_audit_failure'); }
  });
  await t.test('entrega serializada, idempotente, auditable e independiente del pago', async () => {
    assert.equal((await deliver(true, { user: 11 })).status, 403);
    assert.equal((await deliver(true, { headers: { 'X-Expected-User-Id': '22' } })).status, 409);
    assert.equal((await request(delivery(), { method: 'POST', body: { delivered: 1 } })).status, 400);
    assert.equal((await request(delivery(), { method: 'POST', body: { delivered: true, surprise: 1 } })).status, 400);
    assert.equal((await deliver(true, {}, 502)).status, 409);
    assert.equal((await deliver(true, {}, 503, 101)).status, 404);
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => deliver(true)));
    assert.ok(outcomes.every(x => x.status === 200)); assert.equal(outcomes.filter(x => !x.json.replay).length, 1);
    assert.equal(new Set(outcomes.map(x => x.json.deliveredAt)).size, 1, 'repetir no cambia la fecha original');
    const [[record]] = await sql.execute('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries WHERE order_id=501');
    assert.equal(Number(record.delivered), 1); assert.ok(record.delivered_at); assert.equal(Number(record.delivered_by), 33);
    const listing = await request('/admin/events/101/attendees');
    assert.equal(listing.status, 200); assert.equal(listing.json.deliveryTrackingAvailable, true);
    assert.equal(listing.json.orders.find(x => Number(x.id) === 501).ticketsDelivered, true);
    const absent = listing.json.orders.find(x => Number(x.id) === 502); assert.equal(absent.ticketsDelivered, null); assert.equal(absent.deliveredAt, null);
    const first = await deliver(false); assert.equal(first.status, 200); assert.equal(first.json.replay, false); assert.equal(first.json.deliveredAt, null);
    const again = await deliver(false); assert.equal(again.json.replay, true);
    const [[cleared]] = await sql.execute('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries WHERE order_id=501');
    assert.equal(Number(cleared.delivered), 0); assert.equal(cleared.delivered_at, null); assert.equal(cleared.delivered_by, null);
    const [[count]] = await sql.execute("SELECT COUNT(*) n FROM audit_log WHERE action='ticket_delivery_changed' AND entity_id='501'"); assert.equal(count.n, 2);
    const [[unchanged]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=501'); assert.equal(unchanged.status, 'paid');
    const [[payments]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=501'); assert.equal(payments.n, 0);
  });
  await t.test('Stripe exige revisión del Dashboard y de riesgos no asociados; transferencia no cambia', async () => {
    await sql.query(`INSERT INTO events (id,title,description,location,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity)
      VALUES (106,'Entrega sintética','','','2099-01-01 12:00:00',1,1,1,250,400,20);
      INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,stripe_session_id) VALUES
      (601,106,1,1,0,250,'paid','cs_test_sintetica601'), (602,106,1,1,0,250,'paid',NULL),
      (603,106,1,1,0,250,'paid',NULL), (604,106,1,1,0,250,'paid',NULL),
      (605,106,1,1,0,250,'paid','cs_test_sintetica605');
      INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,created_at_utc,updated_at_utc)
      VALUES (602,106,1,11,'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',REPEAT('Z',43),'test',1,0,0,250,400,250,'paid',UTC_TIMESTAMP(),UTC_TIMESTAMP());
      INSERT INTO payments (family_id,ticket_order_id,amount_cents,provider,status) VALUES (1,603,250,'stripe','paid'),(1,604,250,'manual','paid');`);
    const mark = (order, body) => request(delivery(order, 106), { method: 'POST', body });
    const listed = await request('/admin/events/106/attendees');
    for (const id of [601, 602, 603]) assert.equal(listed.json.orders.find(row => row.id === id).orderMethod, 'card');
    for (const id of [601, 602, 603]) {
      const missing = await mark(id, { delivered: true });
      assert.equal(missing.status, 409); assert.match(missing.json.error, /Dashboard.*reembolsos y disputas/);
      assert.equal((await mark(id, { delivered: true, confirmStripeDashboard: false })).status, 409);
      assert.equal((await mark(id, { delivered: true, confirmStripeDashboard: 'true' })).status, 400);
    }
    assert.equal((await mark(601, { delivered: true, confirmStripeDashboard: true })).status, 200);
    const [[firstAudit]] = await sql.execute("SELECT user_id,details FROM audit_log WHERE action='ticket_delivery_changed' AND entity_id='601'");
    assert.equal(Number(firstAudit.user_id), 33);
    assert.deepEqual(JSON.parse(firstAudit.details), { eventId: 106, delivered: true, stripeDashboardReviewDeclared: true, stripeUnmatchedRisksDeclaration: 'none' });
    await sql.query(`INSERT INTO event_card_webhook_events (event_id,event_type,payload_sha256,livemode,object_id,payment_intent_id,reference,order_id,result,reason,created_at_utc)
      VALUES ('evt_unmatchedSynthetic','refund.updated',UNHEX(REPEAT('01',32)),0,'re_synthetic',NULL,NULL,NULL,'needs_review','risk_unmatched',UTC_TIMESTAMP())`);
    for (const id of [602, 603]) {
      const blocked = await mark(id, { delivered: true, confirmStripeDashboard: true });
      assert.equal(blocked.status, 409); assert.match(blocked.json.error, /riesgos Stripe sin asociar/i);
      assert.equal((await mark(id, { delivered: true, confirmStripeDashboard: true, confirmStripeUnmatchedRisks: false })).status, 409);
      assert.equal((await mark(id, { delivered: true, confirmStripeDashboard: true, confirmStripeUnmatchedRisks: true })).status, 200);
    }
    const [[audit]] = await sql.execute("SELECT user_id,details FROM audit_log WHERE action='ticket_delivery_changed' AND entity_id='603'");
    assert.equal(Number(audit.user_id), 33);
    assert.deepEqual(JSON.parse(audit.details), { eventId: 106, delivered: true, stripeDashboardReviewDeclared: true, stripeUnmatchedRisksDeclaration: 'human_review_without_event_set_or_version' });
    const confirmations = { delivered: true, confirmStripeDashboard: true, confirmStripeUnmatchedRisks: true };
    await sql.query('RENAME TABLE event_card_webhook_events TO synthetic_saved_events');
    try {
      assert.equal((await mark(605, confirmations)).status, 503, 'no entrega Stripe si el registro de incidencias no está disponible');
      assert.equal((await mark(604, { delivered: true })).status, 200, 'transferencia no requiere incidencias ni confirmaciones Stripe');
    }
    finally { await sql.query('RENAME TABLE synthetic_saved_events TO event_card_webhook_events'); }
    await sql.query("CREATE TRIGGER synthetic_stripe_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fallo sintético'");
    try {
      assert.equal((await mark(605, confirmations)).status, 500);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_ticket_deliveries WHERE order_id=605'))[0][0].n, 0, 'la auditoría fallida revierte la entrega');
    } finally { await sql.query('DROP TRIGGER synthetic_stripe_audit_failure'); }
    assert.equal((await mark(605, confirmations)).status, 200);
    const [[incident]] = await sql.execute("SELECT order_id,result,reason FROM event_card_webhook_events WHERE event_id='evt_unmatchedSynthetic'");
    assert.deepEqual(incident, { order_id: null, result: 'needs_review', reason: 'risk_unmatched' });
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id IN (601,602)'))[0][0].n, 0, 'no se inventan pagos');
    assert.equal((await sql.execute("SELECT COUNT(*) n FROM ticket_orders WHERE id BETWEEN 601 AND 604 AND status='paid'"))[0][0].n, 4);
  });
  let orderId;
  await t.test('reserva y confirmación persisten los avisos sin duplicar en reintentos', async () => {
    assert.equal((await reserve(101, 1, { body: { requestKey: key(1), adultQty: 1, childQty: 0, guestQty: 1, expectedMemberPriceCents: 1, expectedGuestPriceCents: 400 } })).status, 422);
    const created = await reserve(101, 1); assert.equal(created.status, 201); orderId = created.json.order.id;
    assert.equal((await reserve(101, 1)).json.replay, true);
    const [details] = await sql.execute('SELECT adult_qty,child_qty,guest_qty FROM event_ticket_order_details WHERE order_id=?', [orderId]);
    assert.equal(details.length, 1); assert.deepEqual([details[0].adult_qty, details[0].child_qty, details[0].guest_qty], [1, 0, 1]);
    const [[initialDelivery]] = await sql.execute('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries WHERE order_id=?', [orderId]);
    assert.equal(Number(initialDelivery.delivered), 0); assert.equal(initialDelivery.delivered_at, null); assert.equal(initialDelivery.delivered_by, null);
    const [pending] = await sql.execute("SELECT recipient_user_id,recipient_role,body,state FROM event_notice_outbox WHERE order_id=? AND kind='pending'", [orderId]);
    assert.ok(pending.length >= 1); const member = pending.find(r => r.recipient_role === 'member');
    assert.equal(Number(member.recipient_user_id), 11); assert.match(member.body, new RegExp(String(orderId))); assert.match(member.body, /pendiente/i); assert.match(member.body, /6[.,]50/); assert.equal(member.state, 'needs_review');
    const result = await verify(101, orderId, 'BANCO-TEST-101'); assert.equal(result.status, 200); assert.equal(result.json.replay, false);
    const replay = await verify(101, orderId, 'BANCO-TEST-101'); assert.equal(replay.status, 200); assert.equal(replay.json.replay, true);
    const [confirmed] = await sql.execute("SELECT recipient_user_id,recipient_role,body,state FROM event_notice_outbox WHERE order_id=? AND kind='confirmed'", [orderId]);
    assert.ok(confirmed.length >= 1); const confirmedMember = confirmed.find(r => r.recipient_role === 'member');
    assert.equal(Number(confirmedMember.recipient_user_id), 11); assert.match(confirmedMember.body, new RegExp(String(orderId))); assert.match(confirmedMember.body, /6[.,]50/); assert.match(confirmedMember.body, /mostrar.*correo/i); assert.match(confirmedMember.body, /Confirmación personalizada/);
    const [[payment]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?', [orderId]); assert.equal(payment.n, 1);
    const [[counts]] = await sql.execute("SELECT COUNT(*) n FROM event_notice_outbox WHERE order_id=? AND kind='confirmed' AND recipient_role='member'", [orderId]); assert.equal(counts.n, 1);
  });
  await t.test('fallo al persistir intención revierte reserva o verificación', async () => {
    const pending = await reserve(102, 2); assert.equal(pending.status, 201); const pendingId = pending.json.order.id;
    await sql.query("CREATE TRIGGER synthetic_event_notice_failure BEFORE INSERT ON event_notice_outbox FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='fallo sintético'");
    try {
      const [[beforeDetails]] = await sql.query('SELECT COUNT(*) n FROM event_ticket_order_details');
      const [[beforeManual]] = await sql.query('SELECT COUNT(*) n FROM event_manual_orders');
      const [[beforeDelivery]] = await sql.query('SELECT COUNT(*) n FROM event_ticket_deliveries');
      assert.equal((await reserve(104, 4)).status, 500);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=104'))[0][0].n, 0);
      assert.equal((await sql.query('SELECT COUNT(*) n FROM event_ticket_order_details'))[0][0].n, beforeDetails.n);
      assert.equal((await sql.query('SELECT COUNT(*) n FROM event_manual_orders'))[0][0].n, beforeManual.n);
      assert.equal((await sql.query('SELECT COUNT(*) n FROM event_ticket_deliveries'))[0][0].n, beforeDelivery.n);
      assert.equal((await verify(102, pendingId, 'BANCO-TEST-102')).status, 500);
      assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [pendingId]))[0][0].status, 'pending');
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?', [pendingId]))[0][0].n, 0);
      assert.equal((await sql.execute("SELECT COUNT(*) n FROM audit_log WHERE action='ticket_manual_verified' AND entity_id=?", [String(pendingId)]))[0][0].n, 0);
    } finally { await sql.query('DROP TRIGGER synthetic_event_notice_failure'); }
  });
  await t.test('el detalle debe corresponder exactamente a las cantidades antes de confirmar', async () => {
    const [[before]] = await sql.query('SELECT COUNT(*) n FROM event_ticket_order_details');
    await sql.query('CREATE TRIGGER synthetic_detail_change BEFORE INSERT ON event_ticket_order_details FOR EACH ROW SET NEW.adult_qty=NEW.adult_qty+1');
    try {
      assert.equal((await reserve(105, 5)).status, 500);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
      assert.equal((await sql.query('SELECT COUNT(*) n FROM event_ticket_order_details'))[0][0].n, before.n);
    } finally { await sql.query('DROP TRIGGER synthetic_detail_change'); }
  });
  await t.test('tablas de detalle o de tarjeta ausentes mantienen lectura y fallan cerradas las escrituras', async () => {
    await sql.query('RENAME TABLE event_ticket_order_details TO synthetic_saved_details');
    try {
      const listing = await request('/admin/events/101/attendees'); assert.equal(listing.status, 200);
      const manual = listing.json.orders.find(row => row.id === 505), card = listing.json.orders.find(row => row.id === 504);
      assert.deepEqual([manual.adultQty, manual.childQty, manual.guestQty], [0, 1, 1]);
      assert.deepEqual([card.orderMethod, card.adultQty, card.childQty, card.cardAttemptState], ['card', 1, 1, 'needs_review']);
      assert.equal((await reserve(101, 1)).status, 200, 'replay histórico no crea el desglose');
      assert.equal((await reserve(105, 5)).status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
    } finally { await sql.query('RENAME TABLE synthetic_saved_details TO event_ticket_order_details'); }
    await sql.query('RENAME TABLE event_card_attempts TO synthetic_saved_attempts');
    try {
      const listing = await request('/admin/events/101/attendees'); assert.equal(listing.status, 200);
      assert.equal(listing.json.cardAttemptTrackingAvailable, false);
      const card = listing.json.orders.find(row => row.id === 504);
      assert.deepEqual([card.orderMethod, card.adultQty, card.childQty, card.cardAttemptState], [null, 1, 1, null]);
      assert.equal((await reserve(101, 1)).status, 200, 'un replay no intenta crear ni modificar desgloses');
      assert.equal((await reserve(105, 5)).status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
      assert.equal((await request('/admin/events/101/orders/505/verify-manual/v1', { method: 'POST', body: { amountCents: 650, reference: 'SIN-TABLA' } })).status, 503);
      assert.equal((await request('/admin/events/101/orders/505/cancel-manual/v1', { method: 'POST', body: { confirmNoPayment: true, reason: 'Revisado' } })).status, 503);
      assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=505'))[0][0].status, 'pending');
      assert.equal((await deliver(true, {}, 507)).status, 503, 'un pedido pagado sin origen identificable no se entrega');
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_ticket_deliveries WHERE order_id=507'))[0][0].n, 0);
      assert.equal((await sql.execute("SELECT COUNT(*) n FROM audit_log WHERE action='ticket_delivery_changed' AND entity_id='507'"))[0][0].n, 0);
    } finally { await sql.query('RENAME TABLE synthetic_saved_attempts TO event_card_attempts'); }
  });
  await t.test('esquema con motor no transaccional se rechaza antes de escribir', async () => {
    const original = db.getConnection;
    db.getConnection = async function () {
      const conn = await original.call(db);
      return new Proxy(conn, { get(target, property) {
        if (property === 'execute') return async (statement, args) => {
          const result = await target.execute(statement, args);
          if (/SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES/.test(statement)) {
            for (const row of result[0]) if (row.TABLE_NAME === 'event_card_attempts') row.ENGINE = 'MyISAM';
          }
          return result;
        };
        const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    try {
      assert.equal((await reserve(105, 5)).status, 503);
      assert.equal((await request('/admin/events/101/orders/505/cancel-manual/v1', { method: 'POST', body: { confirmNoPayment: true, reason: 'Revisado' } })).status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
      assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=505'))[0][0].status, 'pending');
    } finally { db.getConnection = original; }
  });
  await t.test('sin tabla nueva se rechaza antes de efectos; replay y lectura heredada siguen seguros', async () => {
    await sql.query('RENAME TABLE event_notice_outbox TO synthetic_saved_outbox');
    try {
      assert.equal((await reserve(101, 1)).status, 200, 'replay no requiere insertar avisos');
      const noNew = await reserve(105, 5); assert.equal(noNew.status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
      const [[pending]] = await sql.execute("SELECT id FROM ticket_orders WHERE event_id=102 AND status='pending'");
      assert.equal((await verify(102, pending.id, 'BANCO-TEST-102')).status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?', [pending.id]))[0][0].n, 0);
    } finally { await sql.query('RENAME TABLE synthetic_saved_outbox TO event_notice_outbox'); }
    await sql.query('RENAME TABLE event_ticket_deliveries TO synthetic_saved_deliveries');
    try {
      assert.equal((await deliver(true)).status, 503);
      assert.equal((await reserve(105, 5)).status, 503);
      const legacy = await request('/admin/events/101/attendees'); assert.equal(legacy.status, 200); assert.equal(legacy.json.deliveryTrackingAvailable, false);
      assert.ok(legacy.json.orders.every(row => row.ticketsDelivered === null && row.deliveredAt === null));
    } finally { await sql.query('RENAME TABLE synthetic_saved_deliveries TO event_ticket_deliveries'); }
    await sql.query('RENAME TABLE event_notification_templates TO synthetic_saved_templates');
    try {
      assert.equal((await request(settings)).status, 503);
      assert.equal((await request(settings, { method: 'PUT', body: { pendingText: '', confirmedText: '' } })).status, 503);
      assert.equal((await reserve(105, 5)).status, 503);
      assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=105'))[0][0].n, 0);
    } finally { await sql.query('RENAME TABLE synthetic_saved_templates TO event_notification_templates'); }
  });
  await t.test('COMMIT incierto no afirma que la reserva fue revertida ni crea otra en replay', async () => {
    const original = db.getConnection; let injected = false;
    db.getConnection = async function () {
      const conn = await original.call(db);
      return new Proxy(conn, { get(target, property) {
        if (property === 'commit') return async () => { await target.commit(); if (!injected) { injected = true; throw new Error('respuesta de COMMIT perdida'); } };
        const value = target[property]; return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    try {
      const uncertain = await reserve(103, 3); assert.equal(uncertain.status, 503); assert.match(uncertain.json.error, /incierto/i);
    } finally { db.getConnection = original; }
    const [[count]] = await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=103'); assert.equal(count.n, 1);
    const replay = await reserve(103, 3); assert.equal(replay.status, 200); assert.equal(replay.json.replay, true);
    const [[notice]] = await sql.execute("SELECT COUNT(*) n FROM event_notice_outbox WHERE order_id=? AND kind='pending' AND recipient_role='member'", [replay.json.order.id]); assert.equal(notice.n, 1);
  });
});
