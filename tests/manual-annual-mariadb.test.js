// Exclusivamente BD sintética y socket privado bajo /tmp; jamás Stripe ni datos reales.
// Crear database stripe_manual_synthetic en una instancia aislada y aplicar
// schema.sql, subscriptions.sql y stripe_manual_intents.sql. Ejecutar con
// STRIPE_MANUAL_SYNTHETIC_SOCKET=/tmp/vegavecina-mariadb-.../mysql.sock.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import https from 'node:https';
import mysql from 'mysql2/promise';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

const socket = process.env.STRIPE_MANUAL_SYNTHETIC_SOCKET;
const enabled = typeof socket === 'string' && /^\/tmp\/vegavecina-mariadb-[A-Za-z0-9]+\/mysql\.sock$/.test(socket);
test('MariaDB sintético: reserva duradera, año, familia, duplicados, revisión y suscripción', { skip: !enabled }, async () => {
  process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/synthetic';
  process.env.APP_ORIGIN = 'http://localhost:3333';
  const { default: db } = await import('../server/lib/db.js');
  const { createManualStripeIntentRouter, MANUAL_SUBSCRIPTION_CONSENT_VERSION } = await import('../server/routes/manual-stripe-intents.js');
  const { createAdminManualStripeRouter } = await import('../server/routes/admin-manual-stripe.js');
  const { default: coreRouter } = await import('../server/routes/core.js');
  const pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'stripe_manual_synthetic', dateStrings: true, connectionLimit: 8 });
  const saved = { execute: db.execute, getConnection: db.getConnection, request: https.request };
  db.execute = pool.execute.bind(pool); db.getConnection = pool.getConnection.bind(pool);
  https.request = () => { throw new Error('Red Stripe prohibida en prueba'); };
  const dir = await mkdtemp('/tmp/vegavecina-http-synthetic-'), httpSocket = join(dir, 'app.sock');
  let server;
  async function seed(suffix, year = 2027, status = 'pending') {
    const [f] = await pool.execute("INSERT INTO families(address, status) VALUES (?, 'active')", [`Familia sintética ${suffix}`]);
    const [u] = await pool.execute("INSERT INTO users(family_id,name,email,password_hash,role,active) VALUES (?, 'Socio sintético', ?, 'x', 'member', 1)", [f.insertId, `member${suffix}@example.invalid`]);
    const [c] = await pool.execute("INSERT INTO charges(family_id,kind,year,description,amount_cents,due_date,status) VALUES (?, 'annual', ?, 'Cuota sintética', 2000, ?, ?)", [f.insertId, year, `${year}-01-01`, status]);
    return { family: f.insertId, user: u.insertId, charge: c.insertId };
  }
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: Number(req.get('x-synthetic-user')), destroy(cb) { cb(); } }; next(); });
  const opts = { enabled: true, now: () => new Date('2027-06-01T12:00:00Z') };
  app.use('/api', createManualStripeIntentRouter(opts), createAdminManualStripeRouter({ enabled: true }), coreRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ ok: false, error: 'error sintético' }));
  const send = (path, user, family, body) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: httpSocket, path: `/api${path}`, method: 'POST', headers: { 'content-type': 'application/json', 'x-synthetic-user': String(user), 'x-expected-user-id': String(user), 'x-expected-family-id': String(family) } }, res => {
      let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
      res.on('end', () => { try { resolve({ status: res.statusCode, data: JSON.parse(text) }); } catch (error) { reject(error); } });
    }); req.on('error', reject); req.end(JSON.stringify(body));
  });
  const create = (row, mode = 'payment') => send('/member/stripe-manual/intents/v2', row.user, row.family,
    mode === 'payment' ? { chargeId: row.charge, mode, consent: false } : { chargeId: row.charge, mode, consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION });
  try {
    server = await new Promise((resolve, reject) => { const s = app.listen(httpSocket, () => resolve(s)); s.on('error', reject); });
    const [admin] = await pool.execute("INSERT INTO users(name,email,password_hash,role,active) VALUES ('Admin sintético', 'admin@example.invalid', 'x', 'admin', 1)");
    const row = await seed('success');
    const result = await create(row); assert.equal(result.status, 201, JSON.stringify(result));
    const [created] = await pool.execute('SELECT state, reference FROM stripe_manual_intents WHERE charge_id=?', [row.charge]);
    assert.equal(created[0].state, 'open'); assert.equal(created[0].reference, result.data.intent.reference);
    assert.equal((await create(row)).status, 409);
    const manualBlocked = await send(`/admin/charges/${row.charge}/mark-paid`, admin.insertId, 1, { reference: 'BANCO-SINTETICO' });
    assert.equal(manualBlocked.status, 409, JSON.stringify(manualBlocked));
    const confirm = await send(`/admin/stripe-manual/intents/${result.data.intent.id}/confirm`, admin.insertId, 1,
      { paymentIntentId: 'pi_SyntheticA', currency: 'eur', amountCents: 2045, confirmedInStripe: true });
    assert.equal(confirm.status, 200, JSON.stringify(confirm));
    let [p] = await pool.execute('SELECT amount_cents, status, paid_at FROM payments WHERE charge_id=?', [row.charge]);
    assert.equal(p.length, 1); assert.equal(p[0].amount_cents, 2045); assert.equal(p[0].paid_at, null);
    assert.equal((await send(`/admin/stripe-manual/intents/${result.data.intent.id}/confirm`, admin.insertId, 1,
      { paymentIntentId: 'pi_SyntheticA', currency: 'eur', amountCents: 2045, confirmedInStripe: true })).status, 409);
    const exempt = await seed('exempt', 2026, 'exempt'); assert.equal((await create(exempt)).status, 409);
    const paid = await seed('paid');
    await pool.execute("INSERT INTO payments(family_id,charge_id,amount_cents,provider,status,reference) VALUES (?, ?, 2000, 'manual','paid','sintético')", [paid.family, paid.charge]);
    assert.equal((await create(paid)).status, 409);
    const sub = await seed('sub'); assert.equal((await create(sub, 'subscription')).status, 503);
    await pool.execute('ALTER TABLE families ADD UNIQUE KEY uq_family_sub_synthetic (stripe_subscription_id)');
    const subResult = await create(sub, 'subscription'); assert.equal(subResult.status, 201, JSON.stringify(subResult));
    const subConfirm = await send(`/admin/stripe-manual/intents/${subResult.data.intent.id}/confirm`, admin.insertId, 1,
      { paymentIntentId: 'pi_SyntheticSub', subscriptionId: 'sub_SyntheticSub', currency: 'eur', amountCents: 2045, confirmedInStripe: true });
    assert.equal(subConfirm.status, 200, JSON.stringify(subConfirm));
    const [subs] = await pool.execute('SELECT stripe_subscription_id FROM families WHERE id=?', [sub.family]); assert.equal(subs[0].stripe_subscription_id, 'sub_SyntheticSub');
    for (const applied of [false, true]) {
      const uncertain = await seed(`lost${applied}`);
      let count = 0;
      db.getConnection = async () => {
        const conn = await pool.getConnection(); count++;
        if (count !== 2) return conn;
        return new Proxy(conn, { get(target, prop) {
          if (prop === 'commit') return async () => { if (applied) await target.commit(); throw new Error('respuesta sintética perdida'); };
          const value = target[prop]; return typeof value === 'function' ? value.bind(target) : value;
        } });
      };
      const failed = await create(uncertain); assert.equal(failed.status, 503); assert.match(failed.data.error, /incierto/);
      db.getConnection = pool.getConnection.bind(pool);
      const [locked] = await pool.execute('SELECT state FROM stripe_manual_intents WHERE charge_id=?', [uncertain.charge]);
      assert.equal(locked.length, 1); assert.equal(locked[0].state, applied ? 'open' : 'needs_review');
      assert.equal((await create(uncertain)).status, 409); // otra conexión/proceso ve la reserva
      assert.equal((await send(`/admin/charges/${uncertain.charge}/mark-paid`, admin.insertId, 1, { reference: 'BANCO-SINTETICO' })).status, 409);
    }
  } finally {
    db.execute = saved.execute; db.getConnection = saved.getConnection; https.request = saved.request;
    if (server) await new Promise(resolve => server.close(resolve));
    await pool.end(); await db.end(); await rm(dir, { recursive: true, force: true });
  }
});
