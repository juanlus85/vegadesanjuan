import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';

// Servidor efímero propio; no leer DATABASE_URL ni usar datos o credenciales reales.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const portOf = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const madrid = ms => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(ms));

test('eventos y cargos: transacciones reales en MariaDB sintético aislado', { skip: !available && 'MariaDB no está instalado', timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'event-safety-')), port = await portOf();
  let proc, sql, pool, server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end();
    if (sql) await sql.end().catch(() => {});
    if (proc && proc.exitCode === null) { proc.kill('SIGTERM'); await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]); }
    await rm(dir, { recursive: true, force: true });
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  proc = spawn('mariadbd', ['--no-defaults', `--tmpdir=${dir}`, `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  let last;
  for (let i = 0; i < 150; i++) {
    try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; }
    catch (e) { last = e; await sleep(100); }
  }
  assert.ok(sql, `No arrancó MariaDB temporal: ${last?.message}`);
  await sql.query('CREATE DATABASE event_synthetic; USE event_synthetic');
  for (const name of ['schema.sql', 'event_attendance_details.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'proof_payment_links.sql', 'subscriptions.sql', 'stripe_manual_intents.sql', 'manual_bank_references.sql', 'birth_dates.sql', 'registration_details.sql', 'payment_preferences.sql', 'admin_family_contacts.sql', 'event_communications.sql', 'event_card_checkout.sql']) {
    await sql.query(await readFile(new URL(`../database/${name}`, import.meta.url), 'utf8'));
  }
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'Ficticia 1','active'),(2,'Ficticia 2','active'),(3,'Ficticia 3','active'),(4,'Ficticia 4','active'),(5,'Ficticia 5','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES
    (11,1,'Socio 1','uno@example.invalid','x','member',1),(12,2,'Socio 2','dos@example.invalid','x','member',1),
    (13,3,'Socio 3','tres@example.invalid','x','member',1),(14,4,'Socio 4','cuatro@example.invalid','x','member',1),
    (15,5,'Socio 5','cinco@example.invalid','x','member',1),(33,NULL,'Admin 1','admin1@example.invalid','x','admin',1),
    (34,NULL,'Admin 2','admin2@example.invalid','x','admin',1);
    INSERT INTO family_members (family_id,name) VALUES (1,'Uno'),(2,'Dos'),(3,'Tres'),(4,'Cuatro'),(5,'Cinco');`);
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/event_synthetic`;
  process.env.APP_ORIGIN = 'http://localhost:3333'; process.env.NODE_ENV = 'test';
  const { default: db } = await import('../server/lib/db.js'); pool = db;
  const { default: core } = await import('../server/routes/core.js');
  const { default: events } = await import('../server/routes/events.js');
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: Number(req.get('x-test-user')) || undefined, destroy(cb) { cb(); } }; next(); });
  app.use(core, events);
  app.use((e, _req, res, _next) => res.status(e.status || 500).json({ ok: false, error: 'Error sintético' }));
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (path, data, user = 11, family = user - 10) => {
    const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(user), 'x-expected-user-id': String(user), 'x-expected-family-id': String(family) }, body: JSON.stringify(data) });
    return { status: response.status, json: await response.json() };
  };
  const addEvent = async (id, startsAt = '2099-01-01 12:00:00') => sql.execute(`INSERT INTO events (id,title,description,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity) VALUES (?,'Ficticio','',?,1,1,1,250,400,20)`, [id, startsAt]);
  const addOrder = async (event, family, key) => {
    const [r] = await sql.execute("INSERT INTO ticket_orders (event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES (?,?,1,0,250,'pending',NULL)", [event, family]);
    await sql.execute('INSERT INTO event_manual_orders (order_id,family_id,request_key,adult_qty,child_qty,member_price_cents,guest_price_cents,amount_cents) VALUES (?,?,?,1,0,250,400,250)', [r.insertId, family, key]);
    return Number(r.insertId);
  };
  const key = n => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const verify = (event, order, reference, admin = 33) => req(`/admin/events/${event}/orders/${order}/verify-manual/v1`, { amountCents: 250, reference }, admin);
  const cancel = (event, order, data, admin = 33) => req(`/admin/events/${event}/orders/${order}/cancel-manual/v1`, data, admin);
  const waitForLock = async () => {
    for (let i = 0; i < 100; i++) {
      const [processes] = await sql.query('SHOW FULL PROCESSLIST');
      if (processes.some(row => row.Command !== 'Sleep' && /SELECT id, status FROM families WHERE id = .* FOR UPDATE/i.test(row.Info || ''))) return;
      await sleep(20);
    }
    assert.fail('La petición no llegó a esperar un bloqueo');
  };
  const errors = [];
  const silent = t.mock.method(console, 'error', (...args) => { errors.push(args); });

  await t.test('revalidar hora tras los bloqueos de evento, familia, cuenta y RSVP', async () => {
    const start = madrid(Date.now() + 3500);
    for (const id of [50, 51, 52, 53, 54]) await addEvent(id, start);
    await sql.execute('INSERT INTO event_rsvps (event_id,family_id,attending) VALUES (53,4,0)');
    const lockers = [];
    for (const statement of ['SELECT id FROM events WHERE id=50 FOR UPDATE', 'SELECT id FROM families WHERE id=2 FOR UPDATE', 'SELECT id FROM users WHERE id=13 FOR UPDATE', 'SELECT id FROM event_rsvps WHERE event_id=53 AND family_id=4 FOR UPDATE', 'SELECT id FROM families WHERE id=5 FOR UPDATE']) {
      const c = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', database: 'event_synthetic' }); await c.beginTransaction(); await c.query(statement); lockers.push(c);
    }
    const calls = [
      req('/member/events/50/rsvp', { attending: true }, 11, 1),
      req('/member/events/51/rsvp/v2', { attending: true }, 12, 2),
      req('/member/events/52/rsvp/v3', { attending: true, adultQty: 1, childQty: 0, guestQty: 0 }, 13, 3),
      req('/member/events/53/rsvp/v3', { attending: true, adultQty: 1, childQty: 0, guestQty: 0 }, 14, 4),
      req('/member/events/54/orders/manual/v3', { requestKey: key(54), adultQty: 1, childQty: 0, guestQty: 0, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400 }, 15, 5),
    ];
    try {
      await sleep(500);
      assert.equal(await Promise.race([Promise.all(calls).then(() => 'done'), sleep(100).then(() => 'blocked')]), 'blocked');
      // Al pasar el inicio con hora de verano/invierno, comparar la hora de pared Madrid.
      while (madrid(Date.now()) <= start) await sleep(100);
    } finally { for (const c of lockers) { await c.commit(); await c.end(); } }
    const results = await Promise.all(calls); assert.deepEqual(results.map(x => x.status), [409,409,409,409,409]);
    const [[rows]] = await sql.query('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=54'); assert.equal(Number(rows.n), 0);
    const [[rsvps]] = await sql.query('SELECT COUNT(*) n FROM event_rsvps WHERE event_id IN (50,51,52)'); assert.equal(Number(rsvps.n), 0);
    const [[rsvp]] = await sql.query('SELECT attending FROM event_rsvps WHERE event_id=53'); assert.equal(Number(rsvp.attending), 0);
  });

  await t.test('repetición idempotente tras el inicio y hora repetida de otoño', async child => {
    await addEvent(55);
    const order = { requestKey: key(55), adultQty: 1, childQty: 0, guestQty: 0, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400 };
    const created = await req('/member/events/55/orders/manual/v3', order, 11, 1); assert.equal(created.status, 201);
    await sql.execute("UPDATE events SET starts_at='2000-01-01 12:00:00' WHERE id=55");
    const replay = await req('/member/events/55/orders/manual/v3', order, 11, 1); assert.equal(replay.status, 200); assert.equal(replay.json.replay, true); assert.equal(replay.json.order.id, created.json.order.id);
    await addEvent(56, '2026-10-25 02:30:00');
    child.mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-25T01:15:00Z') });
    try {
      // 02:15 CET es la segunda hora: las 02:30 CEST ya pasaron.
      assert.equal((await req('/member/events/56/rsvp/v3', { attending: true, adultQty: 1, childQty: 0, guestQty: 0 }, 12, 2)).status, 409);
      const [[rows]] = await sql.query('SELECT COUNT(*) n FROM event_rsvps WHERE event_id=56'); assert.equal(Number(rows.n), 0);
    } finally { child.mock.timers.reset(); }
  });

  await t.test('referencia idéntica, normalización y concurrencia entre pedidos distintos', async () => {
    await addEvent(60); await addEvent(61); await addEvent(62);
    const a = await addOrder(60, 1, key(60)), b = await addOrder(61, 2, key(61)), c = await addOrder(62, 3, key(62));
    assert.equal((await verify(60, a, 'TRF-X', 11)).status, 403);
    for (const [header, expected] of [[{}, 400], [{'x-expected-user-id': '34'}, 409]]) {
      const response = await fetch(`${base}/admin/events/60/orders/${a}/verify-manual/v1`, { method: 'POST', headers: { 'content-type':'application/json', 'x-test-user':'33', ...header }, body: JSON.stringify({ amountCents: 250, reference:'TRF-X' }) });
      assert.equal(response.status, expected);
    }
    const [x,y] = await Promise.all([verify(60, a, 'TRF-x 123', 33), verify(61, b, 'trf-X-123', 34)]);
    assert.deepEqual([x.status,y.status].sort(), [200,409], JSON.stringify(errors));
    const winner = x.status === 200 ? { event: 60, order: a, ref: 'TRF-x 123' } : { event: 61, order: b, ref: 'trf-X-123' };
    assert.equal((await verify(winner.event, winner.order, winner.ref)).json.replay, true);
    assert.equal((await verify(62, c, 'TRF X 123')).status, 409);
    const [[p]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id IN (?,?,?)', [a,b,c]); assert.equal(Number(p.n), 1);
    const [[r]] = await sql.query('SELECT COUNT(*) n FROM manual_bank_references'); assert.equal(Number(r.n), 1);
  });

  await t.test('cotejar pagos históricos y compartir la clave con cargos', async () => {
    await addEvent(63); await addEvent(64); await addEvent(65);
    const old = await addOrder(63, 1, key(63)), fresh = await addOrder(64, 2, key(64)), concurrent = await addOrder(65, 4, key(65));
    await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=?", [old]);
    await sql.execute("INSERT INTO payments (family_id,ticket_order_id,amount_cents,provider,status,reference) VALUES (1,?,250,'manual','paid','BANCO-HISTÓRICO 99')", [old]);
    assert.equal((await verify(64, fresh, 'banco histórico-99')).status, 409);
    let [[r]] = await sql.query('SELECT COUNT(*) n FROM manual_bank_references'); assert.equal(Number(r.n), 1);
    await sql.execute("INSERT INTO charges (family_id,kind,description,amount_cents,due_date,status,paid_reference) VALUES (1,'extra','Ficticio',250,'2025-01-01','paid','CARGO ANTIGUO 77')");
    assert.equal((await verify(64, fresh, 'cargo-antiguo-77')).status, 409);
    const [charge] = await sql.execute("INSERT INTO charges (family_id,kind,description,amount_cents,due_date,status) VALUES (3,'extra','Ficticio',250,'2025-01-01','pending')");
    const [x,y] = await Promise.all([verify(65, concurrent, 'BANCO-CROSS-1', 33), req(`/admin/charges/${charge.insertId}/mark-paid`, { reference: 'banco cross 1' }, 34)]);
    assert.deepEqual([x.status,y.status].sort(), [200,409]);
    const [[p]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=? OR charge_id=?', [concurrent, charge.insertId]); assert.equal(Number(p.n), 1);
    const [historical] = await req('/admin/charges/historical', { familyId: 5, year: 2024, amountCents: 250, reference: 'BANCO CROSS 1', dueDate: '2024-01-01' }, 34).then(x => [x]);
    assert.equal(historical.status, 409);
    const [[h]] = await sql.query('SELECT COUNT(*) n FROM charges WHERE family_id=5 AND year=2024'); assert.equal(Number(h.n), 0);
  });

  await t.test('confirmación adicional para justificante y revisión del pago tardío', async () => {
    await addEvent(70); await addEvent(71); await addEvent(72);
    const a = await addOrder(70, 1, key(70)), b = await addOrder(71, 2, key(71)), c = await addOrder(72, 3, key(72));
    const proof = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await sql.execute("INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES (?,1,11,'sintetico.pdf',?,'application/pdf',5)", [proof, 'a'.repeat(64)]);
    await sql.execute('INSERT INTO transfer_proof_payment_links (proof_id,family_id,ticket_order_id) VALUES (?,1,?)', [proof,a]);
    const data = { reason: 'Comprobado en banco', confirmNoPayment: true };
    assert.equal((await cancel(70,a,data,11)).status, 403);
    const blocked = await cancel(70,a,data); assert.equal(blocked.status, 409); assert.match(blocked.json.error, /confirmProofNoPayment/);
    assert.equal((await cancel(70,a,{...data, confirmProofNoPayment:false})).status, 409);
    const done = await cancel(70,a,{...data, confirmProofNoPayment:true}); assert.equal(done.status, 200); assert.match(done.json.warning, /reembolso.*no garantiza plaza/);
    assert.equal((await cancel(70,a,data)).json.replay, true);
    assert.equal((await verify(70,a,'TARDIA-1')).status, 409);
    assert.equal((await cancel(71,b,data)).status, 200);
    const unlinked = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await sql.execute("INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES (?,3,13,'sintetico.pdf',?,'application/pdf',5)", [unlinked, 'b'.repeat(64)]);
    assert.equal((await cancel(72,c,data)).status, 409);
    assert.equal((await cancel(72,c,{...data,confirmProofNoPayment:true})).status, 200);
  });

  await t.test('un justificante confirmado mientras se espera el bloqueo familiar se ve antes de cancelar', async () => {
    await addEvent(73); const order = await addOrder(73, 4, key(73));
    const c = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', database: 'event_synthetic' });
    await c.beginTransaction(); await c.execute('SELECT id FROM families WHERE id=4 FOR UPDATE');
    const proof = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await c.execute("INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES (?,4,14,'sintetico.pdf',?,'application/pdf',5)", [proof, 'c'.repeat(64)]);
    await c.execute('INSERT INTO transfer_proof_payment_links (proof_id,family_id,ticket_order_id) VALUES (?,4,?)', [proof,order]);
    const pending = cancel(73,order,{reason:'Comprobado',confirmNoPayment:true});
    try { await waitForLock(); } finally { await c.commit(); await c.end(); }
    assert.equal((await pending).status, 409);
    const [[row]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [order]); assert.equal(row.status, 'pending');
  });

  await t.test('se revalida el rol del administrador después de esperar', async () => {
    await addEvent(74); const order = await addOrder(74, 5, key(74));
    const c = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', database: 'event_synthetic' });
    await c.beginTransaction(); await c.execute('SELECT id FROM families WHERE id=5 FOR UPDATE');
    const pending = verify(74,order,'CAMBIO-ROL-1',34);
    try {
      await waitForLock();
      await sql.execute("UPDATE users SET role='member' WHERE id=34");
    } finally { await c.commit(); await c.end(); }
    assert.equal((await pending).status, 403);
    await sql.execute("UPDATE users SET role='admin' WHERE id=34");
    const [[row]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [order]); assert.equal(row.status, 'pending');
  });

  await t.test('error posterior al pago revierte también la reserva de referencia', async () => {
    await addEvent(75); const order = await addOrder(75, 5, key(75));
    const [[before]] = await sql.query('SELECT COUNT(*) n FROM manual_bank_references');
    await sql.query("CREATE TRIGGER synthetic_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='error sintetico'");
    try { assert.equal((await verify(75,order,'ROLLBACK-1')).status, 500); }
    finally { await sql.query('DROP TRIGGER synthetic_audit_failure'); }
    const [[row]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [order]); assert.equal(row.status, 'pending');
    const [[payments]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?', [order]); assert.equal(Number(payments.n), 0);
    const [[after]] = await sql.query('SELECT COUNT(*) n FROM manual_bank_references'); assert.equal(Number(after.n), Number(before.n));
    assert.equal((await verify(75,order,'ROLLBACK-1')).status, 200);
  });

  await t.test('tabla de referencias o justificantes ausente falla cerrada sin efectos', async () => {
    await addEvent(80); await addEvent(81); const a = await addOrder(80, 4, key(80)), b = await addOrder(81, 5, key(81));
    await sql.query("CREATE TRIGGER synthetic_reference_corruption BEFORE INSERT ON manual_bank_references FOR EACH ROW SET NEW.reference_hash=REPEAT(CHAR(0),32)");
    try { assert.equal((await verify(80,a,'TRIGGER-1')).status, 500); }
    finally { await sql.query('DROP TRIGGER synthetic_reference_corruption'); }
    await sql.query('ALTER TABLE manual_bank_references ENGINE=MyISAM');
    assert.equal((await verify(80,a,'MOTOR-1')).status, 500);
    await sql.query('ALTER TABLE manual_bank_references ENGINE=InnoDB');
    await sql.query('DROP TABLE manual_bank_references');
    assert.equal((await verify(80,a,'FALTA-1')).status, 500);
    const [[p]] = await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?', [a]); assert.equal(Number(p.n), 0);
    const [[o]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [a]); assert.equal(o.status, 'pending');
    await sql.query('DROP TABLE transfer_proof_payment_links');
    assert.equal((await cancel(81,b,{reason:'Comprobado',confirmNoPayment:true})).status, 500);
    const [[o2]] = await sql.execute('SELECT status FROM ticket_orders WHERE id=?', [b]); assert.equal(o2.status, 'pending');
  });

  await t.test('alta administrativa v2 rechaza teléfono titular inválido antes de insertar', async () => {
    const before = (await sql.query('SELECT COUNT(*) n FROM families'))[0][0].n;
    const invalid = { name: 'Titular ficticio', contactEmail: 'test@example.invalid', phone: 'no-es-telefono', address: 'Ficticia', birthDate: '1980-01-01', paymentPreference: 'manual', secondAssociate: { enabled: false }, children: [] };
    const denied = await req('/admin/families/v2', invalid, 11); assert.equal(denied.status, 403);
    const result = await req('/admin/families/v2', invalid, 33); assert.equal(result.status, 400); assert.equal(result.json.familyCreateRejected, true);
    assert.equal((await sql.query('SELECT COUNT(*) n FROM families'))[0][0].n, before);
    for (const phone of ['++++++', '123', '(34 600 111 222', '+34 600 111 222 texto']) {
      const rejected = await req('/admin/families/v2', {...invalid, phone}, 33); assert.equal(rejected.status, 400, phone);
    }
    const accepted = await req('/admin/families/v2', {...invalid, phone: '+34 600 111 222'}, 33);
    assert.equal(accepted.status, 201);
    const [[created]] = await sql.execute('SELECT phone FROM families WHERE id=?', [accepted.json.id]); assert.equal(created.phone, '+34 600 111 222');
  });
  silent.mock.restore();
});
