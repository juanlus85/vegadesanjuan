import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import mysql from 'mysql2/promise';

/*
 * Integración del montaje SIN modificar ni importar una copia del servidor:
 * node --test tests/app-event-wiring.test.js
 * Requiere Linux, /proc y mariadbd/mariadb-install-db en las rutas indicadas.
 * Cada ejecución inicializa un datadir y socket nuevos, con autenticación local
 * por socket, una base y usuario TCP sintéticos, y UPLOADS_DIR privado. Nunca
 * acepta DATABASE_URL, puertos, sockets o credenciales del entorno llamador.
 * Solo la primera migración exitosa se repite para comprobar idempotencia; si
 * falla cualquiera de ellas, se aborta y se destruye la instancia privada.
 * No se configura SMTP ni Stripe. No prueba entregas reales, Stripe habilitado,
 * concurrencia distribuida, producción, el navegador ni retención a largo plazo.
 * server/index.js escucha en 0.0.0.0: el cliente usa únicamente 127.0.0.1;
 * la aplicación no permite seleccionar host ni PORT=0 en su contrato actual.
 */
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const delay = ms => new Promise(done => setTimeout(done, ms));

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
  const port = server.address().port;
  await new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()));
  return port;
}

function child(command, args, env) {
  const p = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.output = '';
  const collect = data => { p.output = (p.output + data.toString('utf8')).slice(-30000); };
  p.stdout.on('data', collect);
  p.stderr.on('data', collect);
  p.spawnError = null;
  p.on('error', error => { p.spawnError = error; });
  return p;
}

async function stopped(p) {
  if (!p || p.exitCode !== null || p.signalCode !== null || p.spawnError) return;
  p.kill('SIGTERM');
  for (let n = 0; n < 100 && p.exitCode === null && p.signalCode === null; n++) await delay(50);
  if (p.exitCode === null && p.signalCode === null) {
    p.kill('SIGKILL');
    for (let n = 0; n < 100 && p.exitCode === null && p.signalCode === null; n++) await delay(50);
  }
  if (p.exitCode === null && p.signalCode === null) throw new Error('No se pudo detener un proceso de prueba.');
}

async function waitFor(p, predicate, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (p.spawnError) throw new Error(`${label}: ${p.spawnError.message}`);
    if (p.exitCode !== null || p.signalCode !== null) throw new Error(`${label} terminó antes de estar listo:\n${p.output}`);
    if (predicate(p.output)) return;
    await delay(50);
  }
  throw new Error(`${label} no estuvo listo a tiempo:\n${p.output}`);
}

async function run(command, args, env, label, timeout = 90000) {
  const p = child(command, args, env);
  try {
    const deadline = Date.now() + timeout;
    while (p.exitCode === null && p.signalCode === null && !p.spawnError && Date.now() < deadline) await delay(50);
    if (p.spawnError) throw new Error(`${label}: ${p.spawnError.message}`);
    if (p.exitCode !== 0) throw new Error(`${label} falló o agotó el tiempo; no se reintenta.\n${p.output}`);
    return p.output;
  } finally { await stopped(p); }
}

async function waitForSessions(sql) {
  for (let i = 0; i < 120; i++) {
    const [rows] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='sessions'");
    if (Number(rows[0].n) === 1) return;
    await delay(50);
  }
  throw new Error('El almacén real de sesiones no se inicializó.');
}

async function schemaSnapshot(sql) {
  const names = ['event_notification_templates', 'event_notice_outbox', 'event_ticket_deliveries',
    'event_manual_orders', 'event_ticket_order_details', 'event_card_attempts', 'event_card_pi_locks',
    'event_card_webhook_events', 'transfer_proof_payment_links'];
  const result = {};
  for (const name of names) {
    const [rows] = await sql.query(`SHOW CREATE TABLE \`${name}\``);
    result[name] = rows[0]['Create Table'];
    assert.match(result[name], /ENGINE=InnoDB/i, `${name} debe ser InnoDB`);
  }
  assert.match(result.event_notice_outbox, /UNIQUE KEY[^\n]*\(`order_id`,`kind`,`recipient_key`\)/i);
  assert.match(result.event_manual_orders, /UNIQUE KEY[^\n]*\(`family_id`,`request_key`\)/i);
  assert.match(result.event_card_pi_locks, /PRIMARY KEY\s*\(`payment_intent_id`\)/i);
  assert.match(result.event_card_webhook_events, /PRIMARY KEY\s*\(`event_id`\)/i);
  return result;
}

function expectStatus(response, status) {
  assert.equal(response.status, status, `HTTP ${response.status}, esperado ${status}: ${response.text.slice(0, 1500)}`);
}

test('server/index.js: montaje real, eventos, avisos, justificantes y Stripe cerrado en MariaDB privado', { timeout: 180000 }, async t => {
  let sandbox, maria, app, sql, adminSocket;
  try {
    sandbox = await mkdtemp('/tmp/vega-wiring-owned-'); // Nombre nuevo y exclusivo en cada ejecución.
    const data = join(sandbox, 'data'), uploads = join(sandbox, 'uploads'), temp = join(sandbox, 'work');
    await Promise.all([data, uploads, temp].map(dir => mkdir(dir, { mode: 0o700 })));
    assert.equal((await stat(uploads)).mode & 0o777, 0o700);
    const username = userInfo().username;
    assert.match(username, /^[a-z_][a-z0-9_-]*[$]?$/i);
    const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: sandbox, TMPDIR: temp,
      USER: username, LOGNAME: username, LANG: 'C.UTF-8', TZ: 'UTC' };
    const socket = join(sandbox, 'maria.sock');
    await run('/usr/bin/mariadb-install-db', ['--no-defaults', `--datadir=${data}`,
      `--tmpdir=${temp}`, '--skip-test-db', '--auth-root-authentication-method=socket',
      `--auth-root-socket-user=${username}`], env, 'Inicialización de MariaDB privado');
    const dbPort = await freePort();
    maria = child('/usr/sbin/mariadbd', ['--no-defaults', `--datadir=${data}`, `--socket=${socket}`,
      `--pid-file=${join(sandbox, 'maria.pid')}`, `--tmpdir=${temp}`, '--bind-address=127.0.0.1',
      `--port=${dbPort}`, '--skip-name-resolve', '--max-allowed-packet=32M', '--console'], env);
    // No conectar por TCP hasta que ESTE proceso haya confirmado su propio bind.
    await waitFor(maria, output => /ready for connections/i.test(output), 'MariaDB privado');
    adminSocket = await mysql.createConnection({ socketPath: socket, user: username, connectTimeout: 5000 });
    const database = `wiring_${randomBytes(8).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    await adminSocket.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await adminSocket.query(`CREATE USER 'wiring_synthetic'@'127.0.0.1' IDENTIFIED BY '${password}'`);
    await adminSocket.query(`GRANT ALL PRIVILEGES ON \`${database}\`.* TO 'wiring_synthetic'@'127.0.0.1'`);
    await adminSocket.end(); adminSocket = null;
    const databaseUrl = `mysql://wiring_synthetic:${password}@127.0.0.1:${dbPort}/${database}`;
    const appEnv = { ...env, NODE_ENV: 'test', DATABASE_URL: databaseUrl,
      SESSION_SECRET: randomBytes(32).toString('hex'), UPLOADS_DIR: uploads, PROOF_STORAGE: 'filesystem' };
    sql = await mysql.createConnection({ host: '127.0.0.1', port: dbPort, user: 'wiring_synthetic', password,
      database, dateStrings: true, connectTimeout: 5000 });
    const [identity] = await sql.query('SELECT DATABASE() AS name, @@port AS port, @@datadir AS datadir');
    assert.equal(identity[0].name, database);
    assert.equal(Number(identity[0].port), dbPort);
    assert.equal(resolve(identity[0].datadir), data);

    await run(process.execPath, ['scripts/migrate.js'], appEnv, 'Migrador inicial');
    const beforeSchema = await schemaSnapshot(sql);
    const [draftBefore] = await sql.query('SELECT id, title, published FROM events ORDER BY id');
    const [migrationBefore] = await sql.query('SELECT migration_key, applied_at FROM app_migrations ORDER BY migration_key');
    const retained = 'pi_synthetic_retention_only';
    await sql.execute('INSERT INTO event_card_pi_locks(payment_intent_id) VALUES (?)', [retained]);
    const retainedEvent = 'evt_synthetic_retained';
    const privateObject = 'cs_synthetic_private_object', privateReference = 'R'.repeat(43);
    const privateReason = 'persona-sintetica@example.invalid';
    await sql.execute(`INSERT INTO event_card_webhook_events
      (event_id,event_type,payload_sha256,livemode,object_id,reference,amount_cents,currency,order_id,result,reason,created_at_utc)
      VALUES (?,?,?,0,?,?,73991,'zzz',NULL,'needs_review',?,UTC_TIMESTAMP())`,
    [retainedEvent, 'charge.refunded', Buffer.alloc(32, 0x21), privateObject, privateReference, privateReason]);
    const [retainedBefore] = await sql.execute('SELECT event_id, event_type, HEX(payload_sha256) AS hash, result, reason, created_at_utc FROM event_card_webhook_events WHERE event_id=?', [retainedEvent]);
    await assert.rejects(sql.execute('INSERT INTO event_card_pi_locks(payment_intent_id) VALUES (?)', [retained]), { code: 'ER_DUP_ENTRY' });
    // La segunda ejecución solo ocurre tras una primera ejecución terminada correctamente,
    // antes de arrancar el servidor, sin otros escritores y en la misma BD privada.
    await run(process.execPath, ['scripts/migrate.js'], appEnv, 'Migrador de idempotencia');
    assert.deepEqual(await schemaSnapshot(sql), beforeSchema);
    assert.deepEqual((await sql.query('SELECT id, title, published FROM events ORDER BY id'))[0], draftBefore);
    assert.deepEqual((await sql.query('SELECT migration_key, applied_at FROM app_migrations ORDER BY migration_key'))[0], migrationBefore);
    assert.equal((await sql.execute('SELECT payment_intent_id FROM event_card_pi_locks WHERE payment_intent_id=?', [retained]))[0].length, 1);
    assert.deepEqual((await sql.execute('SELECT event_id, event_type, HEX(payload_sha256) AS hash, result, reason, created_at_utc FROM event_card_webhook_events WHERE event_id=?', [retainedEvent]))[0], retainedBefore);
    t.diagnostic('Migrador real repetido sin escritores: esquema, bloqueo e incidencia sintéticos conservados.');

    const passwordLogin = `Sintetica-${randomBytes(12).toString('hex')}`;
    const hash = await bcrypt.hash(passwordLogin, 8);
    const adminEmail = 'admin-wiring@example.invalid', memberEmail = 'socio-wiring@example.invalid';
    const [administrator] = await sql.execute("INSERT INTO users(family_id,name,email,password_hash,role,active) VALUES (NULL,?,?,?,'admin',1)", ['Admin sintético', adminEmail, hash]);
    const [family] = await sql.execute("INSERT INTO families(address,status) VALUES (?, 'active')", ['Vivienda sintética']);
    const [member] = await sql.execute("INSERT INTO users(family_id,name,email,password_hash,role,active) VALUES (?,?,?,?,'member',1)", [family.insertId, 'Socio sintético', memberEmail, hash]);
    await sql.execute("INSERT INTO family_members(family_id,name,relationship) VALUES (?,?,'Titular')", [family.insertId, 'Socio sintético']);
    const appPort = await freePort();
    const origin = `http://127.0.0.1:${appPort}`;
    app = child(process.execPath, ['server/index.js'], { ...appEnv, PORT: String(appPort), APP_ORIGIN: origin });
    await waitFor(app, output => output.includes(`Aplicación lista en el puerto ${appPort}.`), 'Servidor Node real');
    await waitForSessions(sql);
    async function request(path, { method = 'GET', cookie, headers = {}, json, bytes } = {}) {
      assert.ok(path.startsWith('/api/'));
      const h = { ...headers };
      if (cookie) h.cookie = cookie;
      if (method !== 'GET') h.origin = origin;
      if (json !== undefined) h['content-type'] = 'application/json';
      const response = await fetch(origin + path, { method, headers: h,
        body: json !== undefined ? JSON.stringify(json) : bytes, redirect: 'manual', signal: AbortSignal.timeout(12000) });
      const raw = Buffer.from(await response.arrayBuffer());
      const text = raw.toString('utf8');
      let body; try { body = JSON.parse(text); } catch { body = null; }
      return { status: response.status, headers: response.headers, raw, text, body };
    }
    async function login(email) {
      const r = await request('/api/auth/login', { method: 'POST', json: { email, password: passwordLogin } });
      expectStatus(r, 200);
      const cookie = r.headers.getSetCookie().find(value => value.startsWith('vega.sid='))?.split(';', 1)[0];
      assert.ok(cookie, 'el login debe establecer la cookie de sesión real');
      return { cookie, user: r.body.user };
    }
    let r = await request('/api/health'); expectStatus(r, 200); assert.deepEqual(r.body, { ok: true });
    r = await request('/api/public/config'); expectStatus(r, 200); assert.equal(r.body.ok, true);
    r = await request('/api/admin/family-import/template'); expectStatus(r, 401);
    r = await request('/api/admin/events/1/notices'); expectStatus(r, 401);
    const incidentsPath = '/api/admin/event-card/incidents';
    const [incidentsBefore] = await sql.query('SELECT * FROM event_card_webhook_events ORDER BY event_id');
    assert.equal(incidentsBefore.length, 1);
    assert.equal(incidentsBefore[0].result, 'needs_review');
    assert.equal(incidentsBefore[0].order_id, null);
    assert.equal(incidentsBefore[0].payment_intent_id, null);
    r = await request(incidentsPath); expectStatus(r, 401);
    assert.equal(r.body.ok, false); assert.equal(r.body.incidents, undefined);
    r = await request(incidentsPath, { headers: { 'X-Expected-User-Id': String(administrator.insertId) } });
    expectStatus(r, 401); assert.equal(r.body.incidents, undefined);
    const admin = await login(adminEmail);
    assert.equal(admin.user.id, administrator.insertId); assert.equal(admin.user.role, 'admin');
    const adminHeader = { 'X-Expected-User-Id': String(admin.user.id) };
    r = await request(incidentsPath, { cookie: admin.cookie }); expectStatus(r, 400);
    assert.equal(r.body.incidents, undefined);
    r = await request(incidentsPath, { cookie: admin.cookie, headers: { 'X-Expected-User-Id': String(admin.user.id + 1) } });
    expectStatus(r, 409); assert.equal(r.body.incidents, undefined);
    r = await request(incidentsPath, { cookie: admin.cookie, headers: adminHeader });
    expectStatus(r, 200);
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(r.body, { ok: true, identity: { userId: admin.user.id }, incidents: [{
      eventId: retainedEvent, eventType: 'charge.refunded', createdAt: retainedBefore[0].created_at_utc,
      reason: 'other', orderId: null, paymentIntentId: null,
    }], nextCursor: null });
    for (const secret of [privateObject, privateReference, privateReason, retainedBefore[0].hash, '73991', 'zzz']) {
      assert.ok(!r.text.includes(secret), 'la incidencia no debe exponer datos sensibles sintéticos');
    }
    r = await request('/api/admin/family-import/template', { cookie: admin.cookie, headers: adminHeader });
    expectStatus(r, 200); assert.match(r.headers.get('content-type'), /^text\/csv/i);
    assert.match(r.headers.get('content-disposition'), /attachment.*plantilla-familias\.csv/i);
    assert.match(r.text, /"fuente";"nombre_titular";"correo_contacto"/);
    assert.match(r.headers.get('cache-control'), /no-store/);
    r = await request('/api/admin/family-import/template', { cookie: admin.cookie, headers: { 'X-Expected-User-Id': String(admin.user.id + 1) } });
    expectStatus(r, 409);

    const start = `${new Date().getUTCFullYear() + 2}-06-15T12:00:00`;
    r = await request('/api/admin/events', { method: 'POST', cookie: admin.cookie, json: {
      title: 'Evento de prueba aislado', description: 'Sin datos reales', startsAt: start, location: 'Lugar sintético',
      published: true, ticketsEnabled: true, priceConfirmed: true, memberPriceCents: 250, guestPriceCents: 400, capacity: 10,
    } });
    expectStatus(r, 201); const eventId = r.body.id; assert.ok(Number.isSafeInteger(eventId));
    r = await request('/api/public/config'); expectStatus(r, 200); assert.ok(r.body.upcomingEvents.some(event => Number(event.id) === eventId));
    r = await request(`/api/admin/events/${eventId}/notices`, { cookie: admin.cookie, headers: adminHeader });
    expectStatus(r, 200); assert.deepEqual(r.body.notices, []);
    const memberSession = await login(memberEmail);
    assert.equal(memberSession.user.id, member.insertId); assert.equal(memberSession.user.familyId, family.insertId);
    const memberHeaders = { 'X-Expected-User-Id': String(member.insertId), 'X-Expected-Family-Id': String(family.insertId) };
    r = await request(incidentsPath, { cookie: memberSession.cookie, headers: { 'X-Expected-User-Id': String(member.insertId) } });
    expectStatus(r, 403); assert.equal(r.body.incidents, undefined);
    assert.deepEqual((await sql.query('SELECT * FROM event_card_webhook_events ORDER BY event_id'))[0], incidentsBefore,
      'las consultas de incidencias no deben modificar ninguna fila ni columna de la tabla');
    t.diagnostic('Incidencias en servidor real: sesión e identidad exigidas, riesgo sin pedido y sin datos sensibles, tabla intacta.');
    r = await request(`/api/admin/events/${eventId}/notices`, { cookie: memberSession.cookie, headers: adminHeader }); expectStatus(r, 403);
    const orderBody = { requestKey: randomUUID(), adultQty: 1, childQty: 0, guestQty: 1, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400 };
    const orderPath = `/api/member/events/${eventId}/orders/manual/v3`;
    r = await request(orderPath, { method: 'POST', cookie: memberSession.cookie, headers: memberHeaders, json: orderBody });
    expectStatus(r, 201); assert.equal(r.body.replay, false); assert.equal(r.body.order.status, 'pending');
    assert.equal(r.body.order.amountCents, 650); const orderId = r.body.order.id;
    r = await request(orderPath, { method: 'POST', cookie: memberSession.cookie, headers: memberHeaders, json: orderBody });
    expectStatus(r, 200); assert.equal(r.body.replay, true); assert.equal(r.body.order.id, orderId);
    r = await request(orderPath, { method: 'POST', cookie: memberSession.cookie, headers: memberHeaders, json: { ...orderBody, guestQty: 2 } });
    expectStatus(r, 409);
    const [orders] = await sql.execute(`SELECT t.status,t.expires_at,t.stripe_session_id,t.amount_cents,m.request_key,d.adult_qty,d.child_qty,d.guest_qty
      FROM ticket_orders t JOIN event_manual_orders m ON m.order_id=t.id
      JOIN event_ticket_order_details d ON d.order_id=t.id WHERE t.event_id=? AND t.family_id=?`, [eventId, family.insertId]);
    assert.equal(orders.length, 1); assert.equal(orders[0].status, 'pending'); assert.equal(orders[0].expires_at, null);
    assert.equal(orders[0].stripe_session_id, null); assert.equal(Number(orders[0].amount_cents), 650);
    assert.equal(orders[0].request_key, orderBody.requestKey);
    assert.deepEqual([orders[0].adult_qty, orders[0].child_qty, orders[0].guest_qty].map(Number), [1, 0, 1]);
    r = await request(`/api/admin/events/${eventId}/notices`, { cookie: admin.cookie, headers: adminHeader });
    expectStatus(r, 200); assert.equal(r.body.eventId, eventId); assert.equal(r.body.notices.length, 2);
    assert.ok(r.body.notices.every(n => n.kind === 'pending' && n.state === 'needs_review' && n.orderId === String(orderId)));
    assert.ok(r.body.notices.some(n => n.reason === 'smtp_not_configured'));
    assert.ok(r.body.notices.some(n => n.reason === 'organization_missing'));
    assert.ok(!r.text.includes(memberEmail), 'la consulta administrativa no debe filtrar el correo ni los textos');
    assert.ok(!r.text.includes('Reserva pendiente'));
    const [notices] = await sql.execute('SELECT recipient_role,state,reason,attempts FROM event_notice_outbox WHERE order_id=?', [orderId]);
    assert.equal(notices.length, 2); assert.ok(notices.every(row => row.state === 'needs_review' && Number(row.attempts) === 0));
    t.diagnostic('Evento y reserva manual: instantánea retenida, reintento idempotente, conflictos y avisos sin envío SMTP comprobados.');

    const pdf = Buffer.from('%PDF-1.4\n% justificante completamente sintetico\n%%EOF\n');
    r = await request('/api/member/transfer-proof/v3', { method: 'POST', cookie: memberSession.cookie,
      headers: { ...memberHeaders, 'Content-Type': 'application/octet-stream', 'X-Requested-With': 'XMLHttpRequest',
        'X-File-Name': 'justificante-sintetico.pdf', 'X-Proof-Target-Type': 'ticket_order', 'X-Proof-Target-Id': String(orderId) }, bytes: pdf });
    expectStatus(r, 201); const proofId = r.body.id; assert.match(proofId, /^[a-f0-9-]{36}$/);
    const [proofRows] = await sql.execute('SELECT stored_name, size_bytes FROM transfer_proofs WHERE id=?', [proofId]);
    assert.equal(proofRows.length, 1); assert.match(proofRows[0].stored_name, /^[a-f0-9]{64}$/);
    assert.equal((await stat(join(uploads, proofRows[0].stored_name))).mode & 0o777, 0o600);
    r = await request(`/api/admin/transfer-proofs/${proofId}/view`); expectStatus(r, 401);
    for (const action of ['view', 'download']) {
      r = await request(`/api/admin/transfer-proofs/${proofId}/${action}`, { cookie: admin.cookie });
      expectStatus(r, 200); assert.deepEqual(r.raw, pdf); assert.match(r.headers.get('content-type'), /^application\/pdf/i);
      assert.match(r.headers.get('cache-control'), /no-store/); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.match(r.headers.get('content-security-policy'), /sandbox/);
      assert.match(r.headers.get('content-disposition'), action === 'view' ? /^inline/ : /^attachment/);
    }
    assert.equal((await sql.execute('SELECT ticket_order_id FROM transfer_proof_payment_links WHERE proof_id=?', [proofId]))[0][0].ticket_order_id, orderId);
    t.diagnostic('Justificante sintético: subida vinculada, fichero privado 0600, vista y descarga autorizadas con cabeceras.');

    r = await request('/api/member/events/card-orders/v1/availability', { cookie: memberSession.cookie, headers: memberHeaders });
    expectStatus(r, 200); assert.equal(r.body.available, false);
    r = await request(`/api/member/events/${eventId}/card-orders/v1`, { method: 'POST', cookie: memberSession.cookie, headers: memberHeaders, json: { ...orderBody, requestKey: randomUUID() } });
    expectStatus(r, 503);
    r = await request(`/api/member/events/${eventId}/checkout`, { method: 'POST', cookie: memberSession.cookie, json: { memberQty: 1, guestQty: 0 } });
    expectStatus(r, 503);
    const fakeEvent = { id: 'evt_synthetic_only', type: 'checkout.session.completed', livemode: false,
      data: { object: { id: 'cs_test_synthetic', mode: 'payment', status: 'complete', payment_status: 'paid',
        metadata: { kind: 'ticket', event_id: String(eventId), order_id: String(orderId), family_id: String(family.insertId) } } } };
    for (const webhook of ['/api/stripe/webhook', '/api/event-card/webhook']) {
      r = await request(webhook, { method: 'POST', headers: { 'Stripe-Signature': 't=1,v1=synthetic' }, json: fakeEvent });
      expectStatus(r, 503);
    }
    const [afterOrder] = await sql.execute('SELECT status, stripe_session_id FROM ticket_orders WHERE id=?', [orderId]);
    assert.equal(afterOrder[0].status, 'pending'); assert.equal(afterOrder[0].stripe_session_id, null);
    for (const table of ['payments', 'stripe_events', 'event_card_attempts']) {
      const [rows] = await sql.query(`SELECT COUNT(*) AS n FROM \`${table}\``); assert.equal(Number(rows[0].n), 0, `${table} debe permanecer vacío`);
    }
    assert.deepEqual((await sql.execute('SELECT event_id, event_type, HEX(payload_sha256) AS hash, result, reason, created_at_utc FROM event_card_webhook_events WHERE event_id=?', [retainedEvent]))[0], retainedBefore);
    assert.equal(Number((await sql.query('SELECT COUNT(*) AS n FROM event_card_webhook_events'))[0][0].n), 1);
    t.diagnostic('Stripe no configurado: disponibilidad falsa, creación y ambos webhooks rechazados, sin acreditar pagos.');
    const [cardOrder] = await sql.execute("INSERT INTO ticket_orders(event_id,family_id,member_qty,guest_qty,amount_cents,status) VALUES (?,?,1,0,250,'pending')", [eventId, family.insertId]);
    await sql.execute(`INSERT INTO event_card_attempts(order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,created_at_utc,updated_at_utc)
      VALUES (?,?,?,?,?,?,'test',1,0,0,250,400,250,'created',UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [cardOrder.insertId,eventId,family.insertId,member.insertId,randomUUID(),'Z'.repeat(43)]);
    r = await request(`/api/admin/events/${eventId}`, {method:'PUT',cookie:admin.cookie,json:{startsAt:start}}); expectStatus(r,200);
    const changedStart = `${new Date().getUTCFullYear() + 2}-06-16T12:00:00`;
    r = await request(`/api/admin/events/${eventId}`, {method:'PUT',cookie:admin.cookie,json:{startsAt:changedStart}}); expectStatus(r,409);
    await sql.execute("UPDATE event_card_attempts SET state='failed' WHERE order_id=?",[cardOrder.insertId]);
    await sql.execute("UPDATE ticket_orders SET status='cancelled' WHERE id=?",[cardOrder.insertId]);
    r = await request(`/api/admin/events/${eventId}`, {method:'PUT',cookie:admin.cookie,json:{startsAt:changedStart}}); expectStatus(r,200);
    t.diagnostic('Fecha: el servidor bloquea cambios con tarjeta abierta y permite el cambio una vez cerrada sin pago.');
  } finally {
    // Parar primero la aplicación para impedir escrituras durante el cierre del motor.
    try { await stopped(app); } finally {
      try { if (adminSocket) await adminSocket.end().catch(() => {}); if (sql) await sql.end().catch(() => {}); }
      finally { try { await stopped(maria); } finally { if (sandbox) await rm(sandbox, { recursive: true, force: true }); } }
    }
  }
});
