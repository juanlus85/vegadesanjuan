// Requiere una BD local, vacía y exclusivamente sintética con schema.sql,
// subscriptions.sql, stripe_manual_intents.sql y stripe_checkout_v2.sql aplicados.
// No se ejecuta sin opt-in; nunca usa credenciales Stripe reales ni hace red.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import Stripe from 'stripe';

const url = process.env.STRIPE_V2_MYSQL_URL;
const enabled = process.env.STRIPE_V2_MYSQL_SYNTHETIC === 'true' && !!url;

test('MySQL sintético: checkout concurrente, revisión manual y webhook firmado', { skip: !enabled }, async t => {
  assert.match(url, /^mysql:\/\/[^/?#]+@127\.0\.0\.1(?::\d{1,5})?\/stripe_test_v2_[a-z0-9_]+$/);
  process.env.DATABASE_URL = url;
  process.env.NODE_ENV = 'test';
  process.env.STRIPE_ENABLE_ISOLATED_TESTS = 'true';
  process.env.STRIPE_SECRET_KEY = 'sk_test_synthetic_no_network';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_synthetic_no_network';
  process.env.APP_ORIGIN = 'https://example.org';
  const { default: db } = await import('../server/lib/db.js');
  const { default: stripeRouter, webhookHandler } = await import('../server/routes/stripe.js');
  const { default: coreRouter } = await import('../server/routes/core.js');
  const resource = Object.getPrototypeOf(new Stripe('sk_test_synthetic_no_network').checkout.sessions);
  const oldCreate = resource.create, oldHttp = http.request, oldHttps = https.request;
  http.request = https.request = () => { throw new Error('Red prohibida en prueba sintética'); };
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-05-20T12:00:00Z') });
  const [family] = await db.execute("INSERT INTO families (address, phone, status) VALUES ('Sintético', '', 'active')");
  const familyId = Number(family.insertId);
  const [user] = await db.execute("INSERT INTO users (family_id, name, email, password_hash, role, active) VALUES (?, 'Socio', 'synthetic-member@example.invalid', 'x', 'member', 1)", [familyId]);
  const [admin] = await db.execute("INSERT INTO users (family_id, name, email, password_hash, role, active) VALUES (NULL, 'Admin', 'synthetic-admin@example.invalid', 'x', 'admin', 1)");
  const userId = Number(user.insertId), adminId = Number(admin.insertId);
  const [charge] = await db.execute("INSERT INTO charges (family_id, kind, year, description, amount_cents, due_date, status) VALUES (?, 'annual', 2027, 'Sintética', 2000, '2027-01-01', 'pending')", [familyId]);
  const chargeId = Number(charge.insertId);
  let releaseCreate, startedCreate, calls = 0, input;
  const started = new Promise(resolve => { startedCreate = resolve; });
  const release = new Promise(resolve => { releaseCreate = resolve; });
  resource.create = async p => {
    calls++; input = p; startedCreate(); await release;
    return { id: 'cs_test_ABC', url: 'https://checkout.stripe.com/c/pay/cs_test_ABC', livemode: false,
      mode: 'payment', status: 'open', currency: 'eur', amount_total: 2045, client_reference_id: p.client_reference_id, metadata: p.metadata };
  };
  const app = express();
  app.post('/stripe/webhook', express.raw({ type: 'application/json' }), webhookHandler);
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: req.get('x-synthetic-admin') === '1' ? adminId : userId }; next(); });
  app.use(coreRouter, stripeRouter);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const root = `http://127.0.0.1:${server.address().port}`;
  const post = (path, data, headers = {}) => fetch(root + path, { method: 'POST', headers: { 'content-type': 'application/json',
    Origin: 'https://example.org', ...headers }, body: JSON.stringify(data) });
  const identity = { 'X-Expected-User-Id': String(userId), 'X-Expected-Family-Id': String(familyId) };
  try {
    const first = post(`/member/charges/${chargeId}/checkout`, {}, identity);
    await started;
    const [reserved] = await db.execute('SELECT amount_cents, status FROM payments WHERE charge_id = ?', [chargeId]);
    assert.equal(reserved.length, 1); assert.equal(reserved[0].amount_cents, 2045); assert.equal(reserved[0].status, 'pending');
    const duplicate = await post(`/member/charges/${chargeId}/checkout`, {}, identity);
    assert.equal(duplicate.status, 409); assert.equal(calls, 1);
    const manual = await post(`/admin/charges/${chargeId}/mark-paid`, { reference: 'TRANSFERENCIA-SINTETICA' }, { 'x-synthetic-admin': '1' });
    assert.equal(manual.status, 409);
    releaseCreate();
    assert.equal((await first).status, 200);
    const session = { id: 'cs_test_ABC', livemode: false, mode: 'payment', status: 'complete', payment_status: 'paid',
      created: Math.floor(Date.now() / 1000), currency: 'eur', amount_total: 2045, payment_intent: 'pi_test_ABC',
      client_reference_id: input.client_reference_id, metadata: input.metadata };
    async function webhook(id, type, object) {
      const payload = JSON.stringify({ id, type, livemode: false, data: { object } });
      const signature = new Stripe('sk_test_synthetic_no_network').webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
      return fetch(root + '/stripe/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload });
    }
    assert.equal((await webhook('evt_test_pay', 'checkout.session.completed', session)).status, 200);
    assert.equal((await webhook('evt_test_pay', 'checkout.session.completed', session)).status, 200);
    let [rows] = await db.execute('SELECT status, paid_reference FROM charges WHERE id = ?', [chargeId]);
    assert.equal(rows[0].status, 'paid'); assert.equal(rows[0].paid_reference, 'pi_test_ABC');
    assert.equal((await webhook('evt_test_refund', 'charge.refunded', { payment_intent: 'pi_test_ABC' })).status, 200);
    [rows] = await db.execute('SELECT status FROM charges WHERE id = ?', [chargeId]); assert.equal(rows[0].status, 'pending');
    [rows] = await db.execute('SELECT status FROM payments WHERE charge_id = ?', [chargeId]); assert.equal(rows[0].status, 'needs_review');
    assert.equal((await post(`/member/charges/${chargeId}/checkout`, {}, identity)).status, 409);
    assert.equal(calls, 1);
  } finally {
    releaseCreate();
    await new Promise(resolve => server.close(resolve));
    resource.create = oldCreate; http.request = oldHttp; https.request = oldHttps;
    t.mock.timers.reset(); await db.end();
  }
});
