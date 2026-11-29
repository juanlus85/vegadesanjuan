import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import mysql from 'mysql2/promise';
import nodemailer from 'nodemailer';

// Servidor MariaDB nuevo y efímero escuchando solo en loopback; SMTP siempre es
// un mock local. No se usa DATABASE_URL ni cuentas o servidores existentes.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const portOf = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

test('outbox de eventos: transacciones, identidad, SMTP y workers concurrentes aislados', { skip: !available && 'MariaDB no instalado', timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vega-event-notice-'));
  const port = await portOf();
  let proc, sql, pool, app; const timers = [];
  t.after(async () => {
    timers.forEach(clearInterval);
    if (app && app.exitCode === null) {
      app.kill('SIGTERM'); await Promise.race([new Promise(resolve => app.once('exit', resolve)), sleep(5000)]);
      if (app.exitCode === null) app.kill('SIGKILL');
    }
    if (pool) await pool.end().catch(() => {});
    if (sql) await sql.end().catch(() => {});
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM'); await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  proc = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${dir}/mysql.sock`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`, '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
  for (let i = 0; i < 150; i++) {
    try { sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', multipleStatements: true }); break; } catch { await sleep(100); }
  }
  assert.ok(sql, 'No arrancó el servidor temporal');
  await sql.query('CREATE DATABASE notice_test; USE notice_test');
  for (const name of ['schema.sql', 'event_attendance_details.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'proof_payment_links.sql', 'event_communications.sql']) {
    await sql.query(await readFile(new URL(`../database/${name}`, import.meta.url), 'utf8'));
  }
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'Ficticia','active'),(2,'Otra','active'),(3,'Baja','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES
      (11,1,'Creadora','member@example.invalid','x','member',1),
      (12,1,'Otro socio','other@example.invalid','x','member',1),
      (13,1,'Sin respuesta','timeout@example.invalid','x','member',1),
      (14,1,'Rechazo','reject@example.invalid','x','member',1),
      (15,1,'Admin con familia','admin-family@example.invalid','x','admin',1),
      (16,1,'Cambio','old@example.invalid','x','member',1),
      (17,1,'Familia cambiada','moved@example.invalid','x','member',1),
      (18,1,'Desactivada','inactive@example.invalid','x','member',1),
      (19,1,'Mayúsculas','Case@example.invalid','x','member',1),
      (20,3,'Familia inactiva','family-inactive@example.invalid','x','member',1),
      (21,1,'Cambio posterior','after-old@example.invalid','x','member',1),
      (22,1,'Carrera','race-old@example.invalid','x','member',1),
      (23,1,'Lectura actual','rr-old@example.invalid','x','member',1),
      (24,1,'SMTP iniciado','started@example.invalid','x','member',1);
    INSERT INTO events (id,title,description,starts_at,location) VALUES (41,'Fiesta\nTítulo','','2099-01-01 12:00:00','Plaza');
    INSERT INTO event_notification_templates (event_id,pending_text,confirmed_text) VALUES (41,'Texto pendiente\ninalterado','Texto confirmado\ninalterado');
    INSERT INTO settings (setting_key,setting_value) VALUES ('smtpHost','smtp.example.invalid'),('smtpPort','465'),('smtpSecure','true'),
      ('smtpUser','ficticio'),('smtpFrom','from@example.invalid'),('contactRecipients','org1@example.invalid, org2@example.invalid');
    INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status) VALUES
      (101,41,1,1,0,250,'pending'),(102,41,1,1,0,250,'pending'),
      (103,41,1,1,0,250,'paid'),(104,41,1,1,0,250,'paid'),(105,41,1,1,0,250,'paid'),
      (106,41,1,1,0,250,'pending'),(107,41,1,1,0,250,'pending'),
      (108,41,1,1,0,250,'pending'),(109,41,1,1,0,250,'pending'),
      (110,41,1,1,0,250,'pending'),(111,41,1,1,0,250,'pending'),
      (112,41,1,1,0,250,'pending'),(113,41,1,1,0,250,'pending'),
      (114,41,1,1,0,250,'pending'),(115,41,3,1,0,250,'pending'),
      (116,41,1,1,0,250,'pending'),(117,41,1,1,0,250,'pending'),
      (118,41,1,1,0,250,'pending'),(119,41,1,1,0,250,'pending'),
      (120,41,1,1,0,250,'pending'),(121,41,1,1,0,250,'pending'),
      (122,41,1,1,0,250,'pending'),(123,41,1,1,0,250,'pending'),
      (124,41,1,1,0,250,'pending'),(125,41,1,1,0,250,'pending');`);
  process.env.DATABASE_URL = `mysql://root@127.0.0.1:${port}/notice_test`;
  process.env.SMTP_PASSWORD = 'clave-exclusivamente-sintetica';
  pool = (await import('../server/lib/db.js')).default;
  const first = await import('../server/lib/event-notices.js?worker=first');
  const second = await import('../server/lib/event-notices.js?worker=second');
  const enqueue = async (orderId, kind, userId = null, commit = true, familyId = 1) => {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await first.enqueueEventNotice(conn, { eventId: 41, orderId, familyId, userId, kind });
      if (commit) await conn.commit(); else await conn.rollback();
    } catch (error) { await conn.rollback(); throw error; } finally { conn.release(); }
  };
  const outbox = async orderId => (await sql.execute('SELECT * FROM event_notice_outbox WHERE order_id=? ORDER BY id', [orderId]))[0];
  await enqueue(101, 'pending', 11);
  let rows = await outbox(101);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(x => x.recipient_email), ['member@example.invalid','org1@example.invalid','org2@example.invalid']);
  assert.ok(rows.every(x => x.state === 'queued' && x.subject === 'Reserva pendiente' && !/[\r\n]/.test(x.subject)));
  assert.match(rows[0].body, /no acredita ningún pago/); assert.match(rows[0].body, /Texto pendiente\ninalterado/);
  assert.match(rows[0].body, /mostrar el correo de confirmación en el evento/);
  assert.match(rows[0].body, /Pedido nº: 101/); assert.match(rows[0].body, /Fiesta Título/);
  await enqueue(101, 'pending', 11); assert.equal((await outbox(101)).length, 3);
  await enqueue(102, 'pending', 11, false); assert.equal((await outbox(102)).length, 0);
  await assert.rejects(enqueue(102, 'pending', 999), /creador/);
  assert.equal((await outbox(102)).length, 0);
  await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=101");
  await enqueue(101, 'confirmed'); await enqueue(101, 'confirmed');
  rows = await outbox(101);
  assert.equal(rows.filter(x => x.kind === 'pending' && x.state === 'queued').length, 3);
  const confirmed = rows.find(x => x.kind === 'confirmed');
  assert.equal(confirmed.recipient_user_id, 11); assert.equal(confirmed.recipient_email, 'member@example.invalid');
  assert.equal(confirmed.subject, 'Pedido confirmado'); assert.match(confirmed.body, /mostrar este correo en el evento para recibir las entradas/);
  assert.match(confirmed.body, /comprobará el estado actual del pedido antes de entregarlas/);
  assert.deepEqual(rows.filter(x => x.kind === 'confirmed').map(x => x.recipient_email), ['member@example.invalid', 'org1@example.invalid', 'org2@example.invalid']);
  assert.match(confirmed.body, /Texto confirmado\ninalterado/);
  await enqueue(103, 'confirmed');
  assert.equal((await outbox(103))[0].reason, 'creator_unknown');
  await sql.query(`INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,12,'f','${'a'.repeat(64)}','image/png',1),
    ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',1,11,'f','${'b'.repeat(64)}','image/png',1),
    ('cccccccc-cccc-4ccc-8ccc-cccccccccccc',1,12,'f','${'c'.repeat(64)}','image/png',1);
    INSERT INTO transfer_proof_payment_links (proof_id,family_id,ticket_order_id) VALUES
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',1,104),('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',1,105),('cccccccc-cccc-4ccc-8ccc-cccccccccccc',1,105)`);
  await enqueue(104, 'confirmed'); await enqueue(105, 'confirmed');
  assert.equal((await outbox(104))[0].reason, 'creator_unknown', 'quien subió un justificante no demuestra que sea el creador');
  assert.equal((await outbox(105))[0].reason, 'creator_unknown');
  await enqueue(110, 'pending', 15);
  await sql.query("UPDATE users SET role='member' WHERE id=15; UPDATE ticket_orders SET status='paid' WHERE id=110");
  await enqueue(110, 'confirmed');
  const adminCreator = (await outbox(110)).find(x => x.kind === 'confirmed' && x.recipient_role === 'member');
  assert.equal(adminCreator.recipient_user_id, 15); assert.equal(adminCreator.recipient_email, 'admin-family@example.invalid');
  assert.equal(adminCreator.state, 'queued');
  await enqueue(111, 'pending', 16);
  await sql.query("UPDATE users SET email='new@example.invalid' WHERE id=16; UPDATE ticket_orders SET status='paid' WHERE id=111");
  await enqueue(111, 'confirmed');
  const changedCreator = (await outbox(111)).find(x => x.kind === 'confirmed' && x.recipient_role === 'member');
  assert.equal(changedCreator.recipient_user_id, 16); assert.equal(changedCreator.recipient_email, 'old@example.invalid');
  assert.equal(changedCreator.state, 'needs_review'); assert.equal(changedCreator.reason, 'creator_account_changed');
  // Todos los cambios suceden tras encolar, antes de que arranquen los workers.
  await enqueue(112, 'pending', 17); await sql.execute('UPDATE users SET family_id=2 WHERE id=17');
  await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=112"); await enqueue(112, 'confirmed');
  await enqueue(113, 'pending', 18); await sql.execute('UPDATE users SET active=0 WHERE id=18');
  await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=113"); await enqueue(113, 'confirmed');
  await enqueue(114, 'pending', 19); await sql.execute("UPDATE users SET email='case@example.invalid' WHERE id=19");
  await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=114"); await enqueue(114, 'confirmed');
  await enqueue(115, 'pending', 20, true, 3); await sql.execute("UPDATE families SET status='inactive' WHERE id=3");
  await enqueue(116, 'pending', 21);
  await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=116");
  await enqueue(116, 'confirmed');
  await sql.execute("UPDATE users SET email='after-new@example.invalid' WHERE id=21");
  await enqueue(117, 'pending', 11); await sql.execute("UPDATE ticket_orders SET status='cancelled' WHERE id=117");
  await enqueue(118, 'pending', 11); await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=118");
  await enqueue(118, 'confirmed'); await sql.execute("UPDATE ticket_orders SET status='refunded' WHERE id=118");
  await enqueue(119, 'pending', 11); await sql.execute("UPDATE ticket_orders SET expires_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=119");
  await enqueue(120, 'pending', 11);
  await sql.execute("UPDATE ticket_orders SET status='paid',expires_at=UTC_TIMESTAMP()-INTERVAL 1 MINUTE WHERE id=120");
  await enqueue(120, 'confirmed');

  // Una transacción RR ya iniciada no puede conservar el correo de su vista
  // consistente antigua al encolar: accountFor debe hacer lectura actual.
  const oldView = await pool.getConnection();
  try {
    await oldView.beginTransaction();
    assert.equal((await oldView.execute('SELECT email FROM users WHERE id=23'))[0][0].email, 'rr-old@example.invalid');
    await sql.execute("UPDATE users SET email='rr-new@example.invalid' WHERE id=23");
    await first.enqueueEventNotice(oldView, { eventId: 41, orderId: 121, familyId: 1, userId: 23, kind: 'pending' });
    await oldView.commit();
  } finally { oldView.release(); }
  assert.equal((await outbox(121))[0].recipient_email, 'rr-new@example.invalid');

  // También el descubrimiento del creador y del replay debe ignorar una vista
  // anterior a la inserción concurrente del pending.
  await sql.execute("UPDATE users SET role='admin' WHERE id=15");
  const oldOutboxView = await pool.getConnection();
  try {
    await oldOutboxView.beginTransaction();
    assert.equal((await oldOutboxView.execute('SELECT id FROM event_notice_outbox WHERE order_id=122'))[0].length, 0);
    await enqueue(122, 'pending', 15);
    await sql.execute("UPDATE ticket_orders SET status='paid' WHERE id=122");
    await first.enqueueEventNotice(oldOutboxView, { eventId: 41, orderId: 122, familyId: 1, userId: null, kind: 'confirmed' });
    await oldOutboxView.commit();
  } finally { oldOutboxView.release(); }
  assert.equal((await outbox(122)).find(x => x.kind === 'confirmed' && x.recipient_role === 'member').recipient_user_id, 15);
  const oldReplayView = await pool.getConnection();
  try {
    await oldReplayView.beginTransaction();
    assert.equal((await oldReplayView.execute('SELECT id FROM event_notice_outbox WHERE order_id=125'))[0].length, 0);
    await enqueue(125, 'pending', 11);
    await first.enqueueEventNotice(oldReplayView, { eventId: 41, orderId: 125, familyId: 1, userId: 11, kind: 'pending' });
    await oldReplayView.commit();
  } finally { oldReplayView.release(); }
  assert.equal((await outbox(125)).length, 3, 'una vista antigua no duplica ni amplía el replay');
  delete process.env.SMTP_PASSWORD;
  await sql.execute("UPDATE settings SET setting_value='' WHERE setting_key='contactRecipients'");
  await enqueue(106, 'pending', 11);
  assert.deepEqual((await outbox(106)).map(x => x.reason), ['smtp_not_configured','organization_missing']);
  process.env.SMTP_PASSWORD = 'clave-exclusivamente-sintetica';
  await sql.execute("UPDATE settings SET setting_value='org1@example.invalid, org2@example.invalid' WHERE setting_key='contactRecipients'");
  await enqueue(107, 'pending', 11); await enqueue(108, 'pending', 13); await enqueue(109, 'pending', 14);
  await sql.execute("UPDATE settings SET setting_value='new-org@example.invalid' WHERE setting_key='contactRecipients'");
  // Un envío previamente reclamado nunca es reencolado ni reenviado.
  await sql.execute("UPDATE event_notice_outbox SET state='sending', claimed_at=UTC_TIMESTAMP()-INTERVAL 11 MINUTE, attempts=1 WHERE order_id=107 AND recipient_role='member'");
  const sent = [];
  let holdStartCommit = false;
  const mock = t.mock.method(nodemailer, 'createTransport', () => ({
    async sendMail(message) {
      assert.ok(Array.isArray(message.to) && message.to.length === 1);
      message = { ...message, to: message.to[0] };
      sent.push(message);
      if (message.to === 'started@example.invalid') holdStartCommit = true;
      await sleep(message.to === 'started@example.invalid' ? 250 : 30);
      if (message.to === 'timeout@example.invalid') throw Object.assign(new Error('respuesta secreta'), { code: 'ETIMEDOUT' });
      if (message.to === 'reject@example.invalid') throw Object.assign(new Error('respuesta secreta'), { rejected: [message.to] });
      return { accepted: [message.to], rejected: [] };
    }, close() {}
  }));
  timers.push(first.startEventNoticeWorker(), second.startEventNoticeWorker());
  for (let i = 0; i < 160; i++) {
    const [[left]] = await sql.query("SELECT COUNT(*) n FROM event_notice_outbox WHERE state IN ('queued','sending')");
    if (!Number(left.n)) break;
    await sleep(50);
  }
  const [[left]] = await sql.query("SELECT COUNT(*) n FROM event_notice_outbox WHERE state IN ('queued','sending')");
  assert.equal(Number(left.n), 0);
  assert.equal((await outbox(107)).find(x => x.recipient_role === 'member').reason, 'abandoned_sending');
  assert.equal((await outbox(108)).find(x => x.recipient_role === 'member').state, 'unknown');
  assert.equal((await outbox(109)).find(x => x.recipient_role === 'member').state, 'rejected');
  for (const orderId of [101, 120, 122]) {
    const delivered = await outbox(orderId);
    assert.equal(delivered.length, 6);
    assert.ok(delivered.every(x => x.state === 'accepted'), 'se transmiten ambos tipos a cada destinatario');
    assert.ok(delivered.every(x => Number(x.attempts) === 1));
    const matching = sent.filter(m => m.text.includes(`Pedido nº: ${orderId}\n`));
    assert.equal(matching.length, 6);
    assert.ok(matching.every(m => m.to !== 'new-org@example.invalid'), 'cada intención conserva sus destinatarios originales');
    const lastPending = Math.max(...matching.map((m, i) => m.subject === 'Reserva pendiente' ? i : -1));
    const firstConfirmed = matching.findIndex(m => m.subject === 'Pedido confirmado');
    assert.ok(lastPending < firstConfirmed, 'cada pending se inicia antes del primer confirmed, incluso con dos workers');
    assert.ok(matching.filter(m => m.subject === 'Reserva pendiente').every(m => /estado puede haber cambiado/.test(m.text)));
  }
  // La cuenta actual admin con familia es válida; no se exige role=member.
  assert.equal((await outbox(122)).find(x => x.kind === 'confirmed' && x.recipient_role === 'member').state, 'accepted');
  for (const orderId of [111, 112, 113, 114, 115, 116]) {
    const memberRows = (await outbox(orderId)).filter(x => x.recipient_role === 'member');
    assert.ok(memberRows.length >= 1 && memberRows.every(x => x.state === 'needs_review' && x.reason === 'creator_account_changed'));
    assert.ok(sent.every(m => !m.text.includes(`Pedido nº: ${orderId}\n`) || !memberRows.some(x => x.recipient_email === m.to)),
      'no transmitir ni al correo anterior ni a la cuenta modificada');
  }
  assert.ok(sent.every(m => !['old@example.invalid', 'new@example.invalid', 'moved@example.invalid', 'inactive@example.invalid',
    'Case@example.invalid', 'case@example.invalid', 'family-inactive@example.invalid', 'after-old@example.invalid', 'after-new@example.invalid'].includes(m.to)));
  for (const orderId of [117, 118, 119]) {
    assert.ok((await outbox(orderId)).every(x => x.state === 'superseded'));
    assert.ok(sent.every(m => !m.text.includes(`Pedido nº: ${orderId}\n`)));
  }
  assert.equal((await outbox(121)).find(x => x.recipient_role === 'member').state, 'accepted');
  assert.ok(sent.some(m => m.to === 'rr-new@example.invalid' && m.text.includes('Pedido nº: 121\n')));
  assert.ok(sent.every(m => typeof m.to === 'string' && !m.cc && !m.bcc && !/[\r\n]/.test(m.subject)));
  const keys = sent.map(m => `${m.to}|${m.subject}|${m.text}`);
  assert.equal(new Set(keys).size, sent.length, 'ninguna intención se manda dos veces entre workers');
  const numberBefore = sent.length;
  first.kickEventNotices(); second.kickEventNotices(); await sleep(150);
  assert.equal(sent.length, numberBefore, 'revisión e incertidumbre no se reintentan');

  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const within = (promise, message) => Promise.race([promise, sleep(5000).then(() => { throw new Error(message); })]);
  const waitMember = async (id, state) => {
    for (let i = 0; i < 200; i++) {
      const member = (await outbox(id)).find(x => x.recipient_role === 'member');
      if (member?.state === state) return member;
      await sleep(20);
    }
    throw new Error(`El aviso sintético ${id} no llegó a ${state}`);
  };

  // Pausar DESPUÉS del commit de la reclamación y cambiar el correo antes de
  // la segunda transacción: la revalidación debe evitar cualquier transmisión.
  await enqueue(123, 'pending', 22);
  const raceId = (await outbox(123)).find(x => x.recipient_role === 'member').id;
  const claimed = deferred(), continueClaim = deferred();
  const realGetConnection = pool.getConnection.bind(pool);
  const claimHook = t.mock.method(pool, 'getConnection', async () => {
    const conn = await realGetConnection();
    const execute = conn.execute.bind(conn), commit = conn.commit.bind(conn);
    let isClaim = false;
    conn.execute = async (query, params) => {
      const result = await execute(query, params);
      if (query.includes("SET state='sending', claimed_at=") && String(params?.[0]) === String(raceId)) isClaim = true;
      return result;
    };
    conn.commit = async () => {
      const result = await commit();
      if (isClaim) { isClaim = false; claimed.resolve(); await continueClaim.promise; }
      return result;
    };
    return conn;
  });
  try {
    first.kickEventNotices(); second.kickEventNotices();
    await within(claimed.promise, 'El worker no reclamó la intención sintética');
    await sql.execute("UPDATE users SET email='race-new@example.invalid' WHERE id=22");
  } finally { continueClaim.resolve(); claimHook.mock.restore(); }
  assert.equal((await waitMember(123, 'needs_review')).reason, 'creator_account_changed');
  assert.ok(sent.every(m => !['race-old@example.invalid', 'race-new@example.invalid'].includes(m.to)));

  // Justo al iniciar el transporte, mantener artificialmente abierto el COMMIT
  // y demostrar que una modificación del usuario espera al bloqueo de cuenta.
  // Una vez liberado el bloqueo el SMTP ya iniciado no puede cancelarse: esta
  // carrera residual se acepta explícitamente, sin reenviar la intención.
  await enqueue(124, 'pending', 24);
  const inStart = deferred(), continueStart = deferred();
  let intercepted = false, probe;
  const startHook = t.mock.method(pool, 'getConnection', async () => {
    const conn = await realGetConnection(), commit = conn.commit.bind(conn);
    conn.commit = async () => {
      if (holdStartCommit && !intercepted) {
        intercepted = true; inStart.resolve(); await continueStart.promise;
      }
      return commit();
    };
    return conn;
  });
  try {
    first.kickEventNotices(); second.kickEventNotices();
    await within(inStart.promise, 'No se inició el transporte sintético');
    probe = await realGetConnection();
    let changed = false;
    const change = probe.execute("UPDATE users SET email='started-new@example.invalid' WHERE id=24")
      .then(() => { changed = true; return null; }, error => error);
    await sleep(150);
    assert.equal(changed, false, 'el cambio no se confirma mientras el worker retiene el bloqueo');
    const [[waits]] = await sql.query('SELECT COUNT(*) n FROM information_schema.INNODB_LOCK_WAITS');
    assert.ok(Number(waits.n) > 0, 'MariaDB confirma la espera de bloqueo');
    continueStart.resolve();
    const error = await within(change, 'El cambio de correo no terminó al liberar el bloqueo');
    if (error) throw error;
    assert.equal(changed, true);
  } finally { continueStart.resolve(); startHook.mock.restore(); if (probe) probe.release(); }
  assert.equal((await waitMember(124, 'accepted')).attempts, 1);
  assert.equal(sent.filter(m => m.to === 'started@example.invalid').length, 1);
  assert.equal(sent.filter(m => m.to === 'started-new@example.invalid').length, 0);
  const finalCount = sent.length;
  first.kickEventNotices(); second.kickEventNotices(); await sleep(150);
  assert.equal(sent.length, finalCount, 'un envío iniciado o incierto no se vuelve a transmitir');
  mock.mock.restore();
  await sql.query('DROP TABLE event_ticket_deliveries');
  await assert.rejects(enqueue(102, 'pending', 11), error => error.status === 503 && error.code === 'EVENT_NOTICE_MIGRATION_REQUIRED');
  assert.equal((await outbox(102)).length, 0);
  // El CLI solo se apunta a bases recién creadas en este servidor de prueba.
  const migrate = database => spawnSync(process.execPath, ['scripts/migrate.js'], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30000,
    env: { ...process.env, DATABASE_URL: `mysql://root@127.0.0.1:${port}/${database}` },
  });
  await sql.query('CREATE DATABASE notice_migrate');
  for (let i = 0; i < 2; i++) {
    const result = migrate('notice_migrate');
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  const [[tables]] = await sql.query(`SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA='notice_migrate'
    AND TABLE_NAME IN ('event_notification_templates','event_ticket_deliveries','event_notice_outbox') AND ENGINE='InnoDB'`);
  assert.equal(Number(tables.n), 3);
  await sql.query('ALTER TABLE notice_migrate.event_notice_outbox ADD KEY test_order_fk (order_id), DROP INDEX uq_event_notice_recipient');
  const badIndex = migrate('notice_migrate');
  assert.notEqual(badIndex.status, 0); assert.match(badIndex.stderr, /UNIQUE completo/);
  await sql.query(`CREATE DATABASE notice_bad; CREATE TABLE notice_bad.event_notification_templates
    (event_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, pending_text INT NOT NULL) ENGINE=InnoDB`);
  const badTable = migrate('notice_bad');
  assert.notEqual(badTable.status, 0); assert.match(badTable.stderr, /columnas de event_notification_templates/i);
  const [[noDdl]] = await sql.query("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA='notice_bad' AND TABLE_NAME='families'");
  assert.equal(Number(noDdl.n), 0, 'el preflight falla antes de crear otras tablas');
  // El worker se arranca después de listen y captura la ausencia de migración;
  // la aplicación general sigue atendiendo, sin intentar ningún SMTP.
  await sql.query('DROP TABLE notice_migrate.event_notice_outbox, notice_migrate.event_ticket_deliveries, notice_migrate.event_notification_templates');
  const appPort = await portOf(); let output = '';
  app = spawn(process.execPath, ['server/index.js'], { cwd: new URL('..', import.meta.url),
    env: { ...process.env, DATABASE_URL: `mysql://root@127.0.0.1:${port}/notice_migrate`,
      PORT: String(appPort), PROOF_STORAGE: 'mysql', SESSION_SECRET: 'sesion-ficticia-para-pruebas-exclusivamente',
      APP_ORIGIN: 'http://localhost:3333', SMTP_PASSWORD: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', data => { output += data; }); app.stderr.on('data', data => { output += data; });
  let health;
  for (let i = 0; i < 100; i++) {
    try { health = await fetch(`http://127.0.0.1:${appPort}/api/health`); if (health.ok) break; } catch {}
    if (app.exitCode !== null) break;
    await sleep(100);
  }
  assert.equal(health?.status, 200, `La aplicación no arrancó: ${output}`);
  await sleep(100);
  assert.equal((await fetch(`http://127.0.0.1:${appPort}/`)).status, 200);
  assert.match(output, /Avisos de eventos: worker no disponible/);
  assert.doesNotMatch(output, /clave-exclusivamente-sintetica|member@example\.invalid/);
});
