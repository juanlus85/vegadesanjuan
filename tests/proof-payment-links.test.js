import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import mysql from 'mysql2/promise';

// Nunca apunta a una base existente. El único servidor creado abajo usa un
// datadir y socket temporales, --skip-networking y una base sintética propia.
process.env.DATABASE_URL = 'mysql://unit:unit@127.0.0.1:1/no_database';
const { default: db } = await import('../server/lib/db.js');
const { checkOrigin } = await import('../server/lib/auth.js');
const { installTransferProofBodyPolicy } = await import('../server/lib/body-policy.js');
const { createTransferProofRouter, MAX_PROOF_BYTES } = await import('../server/routes/transfer-proofs.js');
const origin = 'https://example.org';
const pdf = Buffer.from('%PDF-1.7\ncontenido estrictamente sintético');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const savedEnv = { APP_ORIGIN: process.env.APP_ORIGIN, PROOF_STORAGE: process.env.PROOF_STORAGE, UPLOADS_DIR: process.env.UPLOADS_DIR };
const originalGet = db.getConnection, originalExecute = db.execute;

async function startDatabase() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vega-proof-isolated-'));
  const data = path.join(root, 'data'), uploads = path.join(root, 'uploads'), socket = path.join(root, 'db.sock');
  await fs.mkdir(data); await fs.mkdir(uploads, { mode: 0o700 });
  const setup = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${data}`, '--auth-root-authentication-method=normal', '--skip-test-db'],
    { encoding: 'utf8', timeout: 60_000 });
  if (setup.status !== 0) { await fs.rm(root, { recursive: true, force: true }); throw new Error(`No se pudo iniciar la base temporal: ${setup.stderr}`); }
  const child = spawn('mariadbd', ['--no-defaults', `--datadir=${data}`, `--socket=${socket}`,
    `--pid-file=${root}/db.pid`, `--log-error=${root}/db.log`, '--skip-networking', '--max-allowed-packet=32M',
    '--innodb-buffer-pool-size=32M', '--performance-schema=OFF'], { stdio: 'ignore' });
  let connection;
  try {
    for (let n = 0; n < 150; n++) {
      if (child.exitCode !== null) throw new Error(`Servidor temporal terminó: ${await fs.readFile(`${root}/db.log`, 'utf8').catch(() => '')}`);
      try { connection = await mysql.createConnection({ socketPath: socket, user: 'root', multipleStatements: true }); break; }
      catch { await sleep(100); }
    }
    if (!connection) throw new Error('No respondió el servidor SQL temporal.');
    await connection.query('CREATE DATABASE isolated_proofs CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    await connection.query('USE isolated_proofs');
    for (const name of ['schema.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'event_attendance_details.sql', 'proof_payment_links.sql']) {
      await connection.query(await fs.readFile(new URL(`../database/${name}`, import.meta.url), 'utf8'));
    }
    await connection.query(await fs.readFile(new URL('../database/proof_payment_links.sql', import.meta.url), 'utf8'));
    await connection.end(); connection = undefined;
    const pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'isolated_proofs', dateStrings: true, connectionLimit: 8 });
    return { root, uploads, pool, child };
  } catch (error) {
    if (connection) await connection.end().catch(() => {});
    child.kill('SIGTERM');
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    await fs.rm(root, { recursive: true, force: true });
    throw error;
  }
}

async function seed(pool, uploads) {
  for (const table of ['transfer_proof_purges', 'transfer_proofs', 'payments', 'event_manual_orders', 'ticket_orders', 'event_rsvps', 'events', 'charges', 'users', 'families']) {
    await pool.query(`DELETE FROM ${table}`);
  }
  for (const name of await fs.readdir(uploads)) await fs.unlink(path.join(uploads, name));
  await pool.query("INSERT INTO families (id,address,status) VALUES (21,'familia ficticia A','active'),(22,'familia ficticia B','active')");
  await pool.query("INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES (11,21,'Socio A','a@example.test','x','member',1),(12,NULL,'Admin','admin@example.test','x','admin',1),(16,22,'Socio B','b@example.test','x','member',1)");
  await pool.query("INSERT INTO charges (id,family_id,kind,description,amount_cents,due_date,status) VALUES (31,21,'extra','ficticio A',2000,'2030-01-01','pending'),(32,22,'extra','ficticio B',2000,'2030-01-01','pending')");
  await pool.query("INSERT INTO events (id,title,description,starts_at) VALUES (41,'Evento ficticio','','2030-01-01')");
  await pool.query("INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES (51,41,21,1,0,500,'pending',NULL),(52,41,22,1,0,500,'pending',NULL)");
  await pool.query(`INSERT INTO event_manual_orders (order_id,family_id,request_key,adult_qty,child_qty,member_price_cents,guest_price_cents,amount_cents)
    VALUES (51,21,'11111111-1111-4111-8111-111111111111',1,0,500,0,500),
      (52,22,'22222222-2222-4222-8222-222222222222',1,0,500,0,500)`);
}

async function fixture(pool, uploads, mode, run) {
  await seed(pool, uploads);
  process.env.APP_ORIGIN = origin; process.env.UPLOADS_DIR = uploads; process.env.PROOF_STORAGE = mode;
  const app = express();
  installTransferProofBodyPolicy(app);
  app.use(express.json({ limit: '128kb' }));
  app.use('/api', (req, _res, next) => {
    req.session = { userId: Number(req.get('X-Test-User')), destroy: cb => cb() }; next();
  });
  app.use('/api', checkOrigin, createTransferProofRouter());
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;
    const status = error.status || 500;
    res.status(status).json({ ok: false, error: status < 500 ? error.message : 'Error de prueba', code: error.code, reference: error.proofId });
  });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (url, options = {}) => fetch(base + url, options);
  const identity = { 'X-Test-User': '11', 'X-Expected-User-Id': '11', 'X-Expected-Family-Id': '21' };
  const upload = (type = 'charge', targetId = '31', options = {}) => call('/api/member/transfer-proof/v3', {
    method: 'POST', body: options.body ?? pdf, headers: { ...identity, Origin: origin, 'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/octet-stream', 'X-File-Name': 'ficticio.pdf', 'X-Proof-Target-Type': type,
      'X-Proof-Target-Id': targetId, ...options.headers },
  });
  const remove = (id, headers = {}) => call(`/api/member/transfer-proof/${id}`, { method: 'DELETE', headers: {
    ...identity, Origin: origin, 'X-Requested-With': 'XMLHttpRequest', ...headers,
  } });
  const own = (type, targetId, headers = {}) => call(`/api/member/transfer-proof/v3?targetType=${type}&targetId=${targetId}`, {
    headers: { ...identity, ...headers },
  });
  try { await run({ call, upload, remove, own, pool, uploads, base }); }
  finally { await new Promise(resolve => server.close(resolve)); db.getConnection = pool.getConnection.bind(pool); db.execute = pool.execute.bind(pool); }
}

function observeQuery(pool, pattern) {
  let notify;
  const reached = new Promise(resolve => { notify = resolve; });
  db.getConnection = async () => {
    const connection = await pool.getConnection();
    const execute = connection.execute.bind(connection);
    connection.execute = (sql, args) => {
      if (pattern.test(sql)) notify();
      return execute(sql, args);
    };
    return connection;
  };
  return reached;
}

async function mustRemainBlocked(reached, response) {
  await Promise.race([reached, sleep(3000).then(() => { throw new Error('No se alcanzó la consulta bloqueante.'); })]);
  assert.equal(await Promise.race([response.then(() => 'finished'), sleep(75).then(() => 'waiting')]), 'waiting');
}

function injectCommit(pool, targetNumber, behavior) {
  let n = 0;
  db.getConnection = async () => {
    const connection = await pool.getConnection();
    if (++n === targetNumber) {
      const commit = connection.commit.bind(connection);
      connection.commit = async () => {
        if (behavior === 'accepted') await commit();
        throw new Error('respuesta de COMMIT sintéticamente perdida');
      };
    }
    return connection;
  };
}

const available = existsSync('/usr/bin/mariadb-install-db') && existsSync('/usr/sbin/mariadbd');
test('asociación y borrado v3 con InnoDB aislado, sin red ni datos reales', { skip: !available, timeout: 120_000 }, async t => {
  const { root, uploads, pool, child } = await startDatabase();
  db.execute = pool.execute.bind(pool); db.getConnection = pool.getConnection.bind(pool);
  try {
    for (const mode of ['filesystem', 'mysql']) {
      await t.test(`${mode}: autenticación, identidad, origen y asociación exclusivamente familiar`, () => fixture(pool, uploads, mode, async ({ call, upload, own }) => {
        for (const [type, id, options, status] of [
          ['charge', '32', {}, 404], ['ticket_order', '52', {}, 404], ['charge', '999', {}, 404],
          ['charges', '31', {}, 400], ['charge', '01', {}, 400], ['charge', '9007199254740992', {}, 400],
          ['charge', '31', { headers: { 'X-Expected-Family-Id': '22' } }, 409],
          ['charge', '31', { headers: { 'X-Expected-User-Id': '' } }, 400],
          ['charge', '31', { headers: { 'X-Test-User': '12' } }, 403],
          ['charge', '31', { headers: { 'X-Test-User': '' } }, 401],
          ['charge', '31', { headers: { Origin: 'https://malvado.example' } }, 403],
          ['charge', '31', { headers: { 'X-Requested-With': '' } }, 403],
          ['charge', '31', { headers: { 'Content-Type': 'application/json' }, body: '{}' }, 415],
        ]) assert.equal((await upload(type, id, options)).status, status, `${type}/${id}`);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
        // Nuevo router en la siguiente petición evitaría el límite; aquí el
        // limite compartido también verifica que rechazos consumen cuota.
      }));
      await t.test(`${mode}: alta, listado, FK y estados sin modificar pagos`, () => fixture(pool, uploads, mode, async ({ call, upload, own }) => {
        const first = await upload(); assert.equal(first.status, 201); const a = (await first.json()).id; assert.match(a, idPattern);
        const second = await upload('ticket_order', '51'); assert.equal(second.status, 201); const b = (await second.json()).id;
        const charge = await own('charge', '31'); assert.equal(charge.status, 200); assert.deepEqual((await charge.json()).proofs.map(x => x.id), [a]);
        const order = await own('ticket_order', '51'); assert.deepEqual((await order.json()).proofs.map(x => x.id), [b]);
        assert.deepEqual((await (await own('charge', '32')).json()).proofs, []);
        assert.equal((await own('charge', '31', { 'X-Expected-Family-Id': '22' })).status, 409);
        assert.equal((await call('/api/admin/transfer-proofs', { headers: { 'X-Test-User': '11' } })).status, 403);
        const list = await (await call('/api/admin/transfer-proofs', { headers: { 'X-Test-User': '12' } })).json();
        assert.equal(Number(list.proofs.find(x => x.id === a).charge_id), 31);
        assert.equal(Number(list.proofs.find(x => x.id === b).ticket_order_id), 51);
        assert.equal(Object.hasOwn(list.proofs[0], 'stored_name'), false);
        const [links] = await pool.query('SELECT * FROM transfer_proof_payment_links ORDER BY charge_id DESC');
        assert.equal(links.length, 2);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM payments'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT status FROM charges WHERE id=31'))[0][0].status, 'pending');
        assert.equal((await pool.query('SELECT status FROM ticket_orders WHERE id=51'))[0][0].status, 'pending');
        await assert.rejects(pool.query('INSERT INTO transfer_proof_payment_links VALUES (?,21,31,51)', ['ffffffff-ffff-4fff-8fff-ffffffffffff']));
        await assert.rejects(pool.execute('UPDATE transfer_proof_payment_links SET charge_id=32 WHERE proof_id=?', [a]));
        await assert.rejects(pool.execute('UPDATE transfer_proof_payment_links SET family_id=22 WHERE proof_id=?', [a]));
        await assert.rejects(pool.execute('UPDATE charges SET family_id=22 WHERE id=31'));
        await assert.rejects(pool.execute('UPDATE transfer_proof_payment_links SET charge_id=NULL WHERE proof_id=?', [a]));
        await assert.rejects(pool.execute('UPDATE transfer_proof_payment_links SET ticket_order_id=51 WHERE proof_id=?', [a]));
      }));
      await t.test(`${mode}: estado y caducidad se revalidan tras adquirir el bloqueo`, () => fixture(pool, uploads, mode, async ({ upload }) => {
        const locked = await pool.getConnection(); await locked.beginTransaction();
        await locked.query("UPDATE charges SET status='paid' WHERE id=31");
        const response = upload(); await sleep(100); await locked.commit(); locked.release();
        assert.equal((await response).status, 409);
        await pool.query("UPDATE charges SET status='pending', amount_cents=0 WHERE id=31");
        assert.equal((await upload()).status, 409);
        await pool.query("UPDATE ticket_orders SET expires_at='2000-01-01' WHERE id=51");
        assert.equal((await upload('ticket_order', '51')).status, 409);
        await pool.query("UPDATE ticket_orders SET status='cancelled', expires_at=NULL WHERE id=51");
        assert.equal((await upload('ticket_order', '51')).status, 409);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
      }));
      await t.test(`${mode}: solo pedidos manuales de transferencia aceptan nuevas asociaciones`, () => fixture(pool, uploads, mode, async ({ upload }) => {
        await pool.query("INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,stripe_session_id,expires_at) VALUES (53,41,21,1,0,500,'pending','cs_test_stripe','2099-01-01'),(54,41,21,1,0,500,'pending',NULL,NULL)");
        assert.equal((await upload('ticket_order', '53')).status, 404);
        assert.equal((await upload('ticket_order', '54')).status, 404);
        await pool.query("UPDATE ticket_orders SET stripe_session_id='cs_test_incoherente' WHERE id=51");
        assert.equal((await upload('ticket_order', '51')).status, 409);
        await pool.query("UPDATE ticket_orders SET stripe_session_id=NULL, expires_at='2099-01-01' WHERE id=51");
        assert.equal((await upload('ticket_order', '51')).status, 409);
        await pool.query('UPDATE ticket_orders SET expires_at=NULL WHERE id=51');
        await pool.query('UPDATE event_manual_orders SET family_id=22 WHERE order_id=51');
        assert.equal((await upload('ticket_order', '51')).status, 404);
        await pool.query('UPDATE event_manual_orders SET family_id=21 WHERE order_id=51');
        assert.equal((await upload('ticket_order', '51')).status, 201);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 1);
      }));
      for (const [kind, mutation, query, expected] of [
        ['método', 'DELETE FROM event_manual_orders WHERE order_id=51', /SELECT order_id, family_id FROM event_manual_orders/, 404],
        ['familia del método', 'UPDATE event_manual_orders SET family_id=22 WHERE order_id=51', /SELECT order_id, family_id FROM event_manual_orders/, 404],
        ['Stripe', "UPDATE ticket_orders SET stripe_session_id='cs_test_tardia' WHERE id=51", /SELECT id, family_id, status, amount_cents, expires_at, stripe_session_id/, 409],
        ['estado', "UPDATE ticket_orders SET status='paid' WHERE id=51", /SELECT id, family_id, status, amount_cents, expires_at, stripe_session_id/, 409],
        ['familia del pedido', 'UPDATE ticket_orders SET family_id=22 WHERE id=51', /SELECT id, family_id, status, amount_cents, expires_at, stripe_session_id/, 404],
      ]) {
        await t.test(`${mode}: cambio concurrente de ${kind} se revalida bajo bloqueo`, () => fixture(pool, uploads, mode, async ({ upload }) => {
          const locked = await pool.getConnection(); await locked.beginTransaction();
          let pending;
          try {
            await locked.query(mutation);
            const reached = observeQuery(pool, query);
            pending = upload('ticket_order', '51');
            await mustRemainBlocked(reached, pending);
            await locked.commit();
          } finally { await locked.rollback().catch(() => {}); locked.release(); }
          assert.equal((await pending).status, expected);
          assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
          assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links'))[0][0].n, 0);
        }));
      }
      await t.test(`${mode}: error al comprobar el método no crea ni filtra justificantes`, () => fixture(pool, uploads, mode, async ({ upload }) => {
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = (sql, args) => {
            if (/FROM event_manual_orders/.test(sql)) throw new Error('detalle SQL privado');
            return execute(sql, args);
          };
          return connection;
        };
        const response = await upload('ticket_order', '51');
        assert.ok([500, 503].includes(response.status));
        assert.doesNotMatch(JSON.stringify(await response.json()), /detalle SQL privado/);
        db.getConnection = pool.getConnection.bind(pool);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_data'))[0][0].n, 0);
        assert.deepEqual(await fs.readdir(uploads), []);
      }));
      await t.test(`${mode}: mantiene bloqueado el método manual hasta confirmar la asociación`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
        let reachedInsert, releaseInsert;
        const reached = new Promise(resolve => { reachedInsert = resolve; });
        const gate = new Promise(resolve => { releaseInsert = resolve; });
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = async (sql, args) => {
            if (/INSERT INTO transfer_proofs\s/.test(sql)) { reachedInsert(); await gate; }
            return execute(sql, args);
          };
          return connection;
        };
        const posting = upload('ticket_order', '51');
        let change;
        try {
          await Promise.race([reached, sleep(3000).then(() => { throw new Error('No se alcanzó el INSERT.'); })]);
          change = pool.query('DELETE FROM event_manual_orders WHERE order_id=51');
          await mustRemainBlocked(Promise.resolve(), change);
        } finally { releaseInsert(); }
        const post = await posting;
        assert.equal(post.status, 201); const id = (await post.json()).id;
        await change;
        db.getConnection = pool.getConnection.bind(pool);
        assert.deepEqual((await (await own('ticket_order', '51')).json()).proofs.map(row => row.id), [id]);
      }));
      for (const [kind, mutation, query] of [
        ['estado familiar', "UPDATE families SET status='inactive' WHERE id=21", /SELECT id, status FROM families WHERE id = \? FOR UPDATE/],
        ['cuenta familiar', 'UPDATE users SET family_id=22 WHERE id=11', /SELECT id FROM users WHERE id = \? AND family_id = \?/],
      ]) {
        await t.test(`${mode}: POST espera cambio concurrente de ${kind} y no guarda`, () => fixture(pool, uploads, mode, async ({ upload }) => {
          const locked = await pool.getConnection(); await locked.beginTransaction();
          let pending;
          try {
            await locked.query(mutation);
            const reached = observeQuery(pool, query);
            pending = upload('ticket_order', '51');
            await mustRemainBlocked(reached, pending);
            await locked.commit();
          } finally { await locked.rollback().catch(() => {}); locked.release(); }
          assert.equal((await pending).status, 409);
          assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
          assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links'))[0][0].n, 0);
        }));
      }
      await t.test(`${mode}: lectura familiar admite pending/active y preserva el permiso histórico`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
        const chargeId = (await (await upload()).json()).id;
        const orderId = (await (await upload('ticket_order', '51')).json()).id;
        for (const status of ['pending', 'active']) {
          await pool.execute('UPDATE families SET status=? WHERE id=21', [status]);
          const response = await own('charge', '31');
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('cache-control'), 'private, no-store');
          assert.deepEqual((await response.json()).proofs.map(row => row.id), [chargeId]);
        }
        await pool.query("UPDATE charges SET status='paid' WHERE id=31");
        await pool.query("UPDATE ticket_orders SET status='cancelled',stripe_session_id='cs_test_cambio' WHERE id=51");
        await pool.query('DELETE FROM event_manual_orders WHERE order_id=51');
        assert.deepEqual((await (await own('charge', '31')).json()).proofs.map(row => row.id), [chargeId]);
        assert.deepEqual((await (await own('ticket_order', '51')).json()).proofs.map(row => row.id), [orderId]);
        const other = await own('charge', '31', { 'X-Test-User': '16', 'X-Expected-User-Id': '16', 'X-Expected-Family-Id': '22' });
        assert.equal(other.status, 200); assert.deepEqual((await other.json()).proofs, []);
        const mismatch = await own('charge', '31', { 'X-Expected-Family-Id': '22' });
        assert.equal(mismatch.status, 409); assert.equal(mismatch.headers.get('cache-control'), 'private, no-store');
        const admin = await own('charge', '31', { 'X-Test-User': '12' });
        assert.equal(admin.status, 403); assert.equal(admin.headers.get('cache-control'), 'private, no-store');
        await pool.query("UPDATE families SET status='inactive' WHERE id=21");
        const inactive = await own('charge', '31');
        assert.equal(inactive.status, 409); assert.equal(inactive.headers.get('cache-control'), 'private, no-store');
        assert.equal(Object.hasOwn(await inactive.json(), 'proofs'), false);
      }));
      await t.test(`${mode}: la barrera familiar se mantiene hasta terminar la lectura`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
        assert.equal((await upload()).status, 201);
        let reachedRead, releaseRead;
        const reached = new Promise(resolve => { reachedRead = resolve; });
        const gate = new Promise(resolve => { releaseRead = resolve; });
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = async (sql, args) => {
            if (/SELECT p.id, p.original_name/.test(sql)) { reachedRead(); await gate; }
            return execute(sql, args);
          };
          return connection;
        };
        const reading = own('charge', '31');
        let change;
        try {
          await Promise.race([reached, sleep(3000).then(() => { throw new Error('No se alcanzó la lectura.'); })]);
          change = pool.query("UPDATE families SET status='inactive' WHERE id=21");
          await mustRemainBlocked(Promise.resolve(), change);
        } finally { releaseRead(); }
        const response = await reading;
        assert.equal(response.status, 200); assert.equal((await response.json()).proofs.length, 1);
        await change;
        db.getConnection = pool.getConnection.bind(pool);
        assert.equal((await own('charge', '31')).status, 409);
      }));
      for (const [kind, mutation, query] of [
        ['familia', "UPDATE families SET status='inactive' WHERE id=21", /SELECT id, status FROM families WHERE id = \? FOR UPDATE/],
        ['cuenta', 'UPDATE users SET family_id=22 WHERE id=11', /SELECT id FROM users WHERE id = \? AND family_id = \?/],
      ]) {
        await t.test(`${mode}: GET espera cambio concurrente de ${kind} y no filtra metadatos`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
          assert.equal((await upload()).status, 201);
          const locked = await pool.getConnection(); await locked.beginTransaction();
          let pending;
          try {
            await locked.query(mutation);
            const reached = observeQuery(pool, query);
            pending = own('charge', '31');
            await mustRemainBlocked(reached, pending);
            await locked.commit();
          } finally { await locked.rollback().catch(() => {}); locked.release(); }
          const response = await pending;
          assert.equal(response.status, 409);
          assert.equal(response.headers.get('cache-control'), 'private, no-store');
          assert.equal(Object.hasOwn(await response.json(), 'proofs'), false);
        }));
      }
      await t.test(`${mode}: fallo SQL en GET no devuelve metadatos y libera el bloqueo`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
        assert.equal((await upload()).status, 201);
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = (sql, args) => {
            if (/SELECT p.id, p.original_name/.test(sql)) throw new Error('fallo sintético');
            return execute(sql, args);
          };
          return connection;
        };
        const result = await own('charge', '31');
        assert.equal(result.status, 500);
        assert.equal(result.headers.get('cache-control'), 'private, no-store');
        assert.equal(Object.hasOwn(await result.json(), 'proofs'), false);
        db.getConnection = pool.getConnection.bind(pool);
        await pool.query("UPDATE families SET status='pending' WHERE id=21");
        assert.equal((await own('charge', '31')).status, 200);
      }));
      await t.test(`${mode}: GET vacío no impide la llegada posterior de un POST ya iniciado`, () => fixture(pool, uploads, mode, async ({ base, own }) => {
        let request;
        const response = new Promise((resolve, reject) => {
          request = http.request(`${base}/api/member/transfer-proof/v3`, { method: 'POST', headers: {
            'X-Test-User': '11', 'X-Expected-User-Id': '11', 'X-Expected-Family-Id': '21', Origin: origin,
            'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', 'X-File-Name': 'tardio.pdf',
            'X-Proof-Target-Type': 'charge', 'X-Proof-Target-Id': '31', 'Content-Length': pdf.length,
          } }, res => {
            let body = ''; res.setEncoding('utf8'); res.on('data', part => { body += part; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
          });
          request.on('error', reject); request.flushHeaders(); request.write(pdf.subarray(0, 1));
        });
        try {
          const before = await own('charge', '31');
          assert.equal(before.status, 200); assert.deepEqual((await before.json()).proofs, []);
        } finally { request.end(pdf.subarray(1)); }
        const afterPost = await response;
        assert.equal(afterPost.status, 201);
        assert.deepEqual((await (await own('charge', '31')).json()).proofs.map(row => row.id), [afterPost.body.id]);
      }));
      await t.test(`${mode}: 8 MiB, firma, compresión y compatibilidad v1/v2`, () => fixture(pool, uploads, mode, async ({ call, upload }) => {
        assert.equal((await upload('charge', '31', { body: Buffer.from('no es pdf') })).status, 415);
        assert.equal((await upload('charge', '31', { headers: { 'Content-Encoding': 'gzip' } })).status, 415);
        const exact = Buffer.alloc(MAX_PROOF_BYTES); pdf.copy(exact);
        assert.equal((await upload('charge', '31', { body: exact })).status, 201);
        const large = Buffer.alloc(MAX_PROOF_BYTES + 1); pdf.copy(large);
        assert.equal((await upload('charge', '31', { body: large })).status, 413);
        const legacy = await call('/api/member/transfer-proof/v2', { method: 'POST', body: pdf, headers: {
          'X-Test-User': '11', 'X-Expected-User-Id': '11', 'X-Expected-Family-Id': '21', Origin: origin,
          'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', 'X-File-Name': 'alta.pdf',
        } });
        assert.equal(legacy.status, 201);
        const legacyV1 = await call('/api/member/transfer-proof', { method: 'POST', body: pdf, headers: {
          'X-Test-User': '11', Origin: origin, 'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/octet-stream', 'X-File-Name': 'alta-v1.pdf',
        } });
        assert.equal(legacyV1.status, 201);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links'))[0][0].n, 1);
      }));
      await t.test(`${mode}: borrar solo la propia familia y conservar aviso de backups`, () => fixture(pool, uploads, mode, async ({ upload, remove, call }) => {
        const id = (await (await upload()).json()).id;
        assert.equal((await remove(id, { 'X-Test-User': '16', 'X-Expected-User-Id': '16', 'X-Expected-Family-Id': '22' })).status, 404);
        assert.equal((await remove(id, { Origin: '' })).status, 403);
        assert.equal((await remove(id, { 'X-Requested-With': '' })).status, 403);
        assert.equal((await remove(id, { 'X-Expected-User-Id': '16' })).status, 409);
        const deleted = await remove(id); assert.equal(deleted.status, 200); const body = await deleted.json();
        assert.equal(body.purgePending, false); assert.match(body.backupNotice, /copias de seguridad/);
        assert.equal((await remove(id)).status, 200);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_data'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT status FROM transfer_proof_purges'))[0][0].status, 'done');
        assert.equal((await call(`/api/admin/transfer-proofs/${id}/download`, { headers: { 'X-Test-User': '12' } })).status, 404);
      }));
      for (const behavior of ['accepted', 'rejected']) {
        await t.test(`${mode}: COMMIT incierto en marcado (${behavior}) no realiza una purga insegura`, () => fixture(pool, uploads, mode, async ({ upload, remove }) => {
          const id = (await (await upload()).json()).id;
          const [before] = await pool.query('SELECT stored_name FROM transfer_proofs WHERE id=?', [id]);
          injectCommit(pool, 1, behavior);
          const result = await remove(id); assert.equal(result.status, 503); assert.equal((await result.json()).purgePending, null);
          db.getConnection = pool.getConnection.bind(pool);
          if (mode === 'filesystem') {
            assert.deepEqual(await fs.readFile(path.join(uploads, before[0].stored_name)), pdf);
            assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs WHERE id=?', [id]))[0][0].n, 1);
          } else if (behavior === 'rejected') {
            assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_data WHERE proof_id=?', [id]))[0][0].n, 1);
          }
          assert.equal((await remove(id)).status, 200);
          assert.equal((await pool.query('SELECT status FROM transfer_proof_purges WHERE proof_id=?', [id]))[0][0].status, 'done');
        }));
      }
      await t.test(`${mode}: COMMIT de subida perdido se reconcilia incluyendo la asociación`, () => fixture(pool, uploads, mode, async ({ upload, own }) => {
        injectCommit(pool, 1, 'accepted');
        const response = await upload(); assert.equal(response.status, 201); const id = (await response.json()).id;
        db.getConnection = pool.getConnection.bind(pool);
        assert.equal((await (await own('charge', '31')).json()).proofs[0].id, id);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links WHERE proof_id=?', [id]))[0][0].n, 1);
      }));
      await t.test(`${mode}: fallo de INSERT de asociación revierte metadatos y bytes`, () => fixture(pool, uploads, mode, async ({ upload }) => {
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          const execute = connection.execute.bind(connection);
          connection.execute = async (sql, args) => {
            if (/INSERT INTO transfer_proof_payment_links/.test(sql)) throw new Error('fallo sintético de asociación');
            return execute(sql, args);
          };
          return connection;
        };
        assert.ok([500, 503].includes((await upload()).status));
        db.getConnection = pool.getConnection.bind(pool);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_data'))[0][0].n, 0);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_payment_links'))[0][0].n, 0);
        assert.deepEqual(await fs.readdir(uploads), []);
      }));
      await t.test(`${mode}: asociación discordante tras COMMIT perdido no se declara subida correcta`, () => fixture(pool, uploads, mode, async ({ upload }) => {
        let n = 0;
        db.getConnection = async () => {
          const connection = await pool.getConnection();
          if (++n === 1) {
            const commit = connection.commit.bind(connection);
            connection.commit = async () => {
              await commit();
              await pool.query('DELETE FROM transfer_proof_payment_links'); // corrupción sintética posterior al COMMIT
              throw new Error('respuesta perdida');
            };
          }
          return connection;
        };
        const response = await upload(); assert.equal(response.status, 503);
        const result = await response.json(); assert.match(result.reference, idPattern);
        db.getConnection = pool.getConnection.bind(pool);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 1);
        if (mode === 'filesystem') assert.equal((await fs.readdir(uploads)).length, 1);
        else assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proof_data'))[0][0].n, 1);
      }));
      await t.test(`${mode}: v3 comparte la cuota familiar con alta v2`, () => fixture(pool, uploads, mode, async ({ upload, call }) => {
        // La prueba de incertidumbre anterior deja una cuarentena conservadora
        // por proceso en disco; en MySQL no existe esa reserva local.
        const existing = mode === 'filesystem' ? 48 : 49;
        for (let i = 0; i < existing; i++) {
          await pool.execute(`INSERT INTO transfer_proofs
            (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES (?,21,11,'simulado',?,'application/pdf',1)`,
          [randomUUID(), randomBytes(32).toString('hex')]);
        }
        assert.equal((await upload()).status, 201);
        const legacy = await call('/api/member/transfer-proof/v2', { method: 'POST', body: pdf, headers: {
          'X-Test-User': '11', 'X-Expected-User-Id': '11', 'X-Expected-Family-Id': '21', Origin: origin,
          'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', 'X-File-Name': 'alta.pdf',
        } });
        assert.equal(legacy.status, 409);
        assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs WHERE family_id=21'))[0][0].n, existing + 1);
      }));
    }
    await t.test('filesystem: unlink fallido conserva lápida, fila de cuota y permite reintento por administración', () => fixture(pool, uploads, 'filesystem', async ({ upload, own, remove, call }) => {
      const id = (await (await upload()).json()).id;
      const [proof] = await pool.query('SELECT stored_name FROM transfer_proofs WHERE id=?', [id]);
      const unlink = fs.unlink;
      fs.unlink = async file => { if (String(file).startsWith('/proc/self/fd/')) throw Object.assign(new Error('fallo sintético'), { code: 'EIO' }); return unlink(file); };
      try {
        const result = await remove(id); assert.equal(result.status, 202); assert.equal((await result.json()).purgePending, true);
      } finally { fs.unlink = unlink; }
      assert.deepEqual(await fs.readFile(path.join(uploads, proof[0].stored_name)), pdf);
      assert.equal((await pool.query('SELECT COUNT(*) AS n FROM transfer_proofs'))[0][0].n, 1);
      assert.equal((await pool.query('SELECT status FROM transfer_proof_purges'))[0][0].status, 'pending');
      assert.deepEqual((await (await own('charge', '31')).json()).proofs, []);
      assert.equal((await call(`/api/admin/transfer-proofs/${id}/download`, { headers: { 'X-Test-User': '12' } })).status, 404);
      const queue = await (await call('/api/admin/transfer-proofs/purges', { headers: { 'X-Test-User': '12' } })).json();
      assert.equal(queue.purges[0].proof_id, id);
      assert.equal((await call(`/api/admin/transfer-proofs/${id}/purge`, { method: 'POST', headers: { 'X-Test-User': '11', Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
      const retry = await call(`/api/admin/transfer-proofs/${id}/purge`, { method: 'POST', headers: { 'X-Test-User': '12', Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(retry.status, 200); assert.equal((await retry.json()).purgePending, false);
      assert.equal((await pool.query('SELECT status FROM transfer_proof_purges'))[0][0].status, 'done');
      await assert.rejects(fs.stat(path.join(uploads, proof[0].stored_name)), { code: 'ENOENT' });
    }));
    for (const kind of ['symlink', 'hardlink']) {
      await t.test(`filesystem: ${kind} no permite borrar un documento externo`, () => fixture(pool, uploads, 'filesystem', async ({ upload, remove }) => {
        const id = (await (await upload()).json()).id;
        const [proof] = await pool.query('SELECT stored_name FROM transfer_proofs WHERE id=?', [id]);
        const file = path.join(uploads, proof[0].stored_name);
        const original = path.join(path.dirname(uploads), `${kind}-original`);
        const outside = path.join(path.dirname(uploads), `${kind}-outside`);
        await fs.rename(file, original);
        await fs.writeFile(outside, 'contenido externo sintético', { mode: 0o600 });
        if (kind === 'symlink') await fs.symlink(outside, file); else await fs.link(outside, file);
        const result = await remove(id); assert.equal(result.status, 202); assert.equal((await result.json()).purgePending, true);
        assert.equal(await fs.readFile(outside, 'utf8'), 'contenido externo sintético');
        assert.equal((await pool.query('SELECT status FROM transfer_proof_purges WHERE proof_id=?', [id]))[0][0].status, 'pending');
        await fs.unlink(file); await fs.rename(original, file);
        assert.equal((await remove(id)).status, 200);
        assert.equal(await fs.readFile(outside, 'utf8'), 'contenido externo sintético');
      }));
    }
    for (const behavior of ['accepted', 'rejected']) {
      await t.test(`filesystem: COMMIT incierto después de unlink (${behavior}) conserva o confirma el diario`, () => fixture(pool, uploads, 'filesystem', async ({ upload, remove }) => {
        const id = (await (await upload()).json()).id;
        const [proof] = await pool.query('SELECT stored_name FROM transfer_proofs WHERE id=?', [id]);
        injectCommit(pool, 2, behavior);
        const response = await remove(id); assert.equal(response.status, 202); assert.equal((await response.json()).purgePending, true);
        db.getConnection = pool.getConnection.bind(pool);
        await assert.rejects(fs.stat(path.join(uploads, proof[0].stored_name)), { code: 'ENOENT' });
        const [journal] = await pool.query('SELECT status FROM transfer_proof_purges WHERE proof_id=?', [id]);
        assert.equal(journal[0].status, behavior === 'accepted' ? 'done' : 'pending');
        assert.equal((await remove(id)).status, 200);
        assert.equal((await pool.query('SELECT status FROM transfer_proof_purges WHERE proof_id=?', [id]))[0][0].status, 'done');
      }));
    }
  } finally {
    db.getConnection = originalGet; db.execute = originalExecute;
    await pool.end(); child.kill('SIGTERM');
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    await fs.rm(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test.after(async () => { await db.end(); });
