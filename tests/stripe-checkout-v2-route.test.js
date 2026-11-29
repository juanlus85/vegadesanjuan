import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import Stripe from 'stripe';

const dbUrl = 'mysql://fake:fake@127.0.0.1:1/stripe_test_v2_route';
process.env.DATABASE_URL = dbUrl;
const { default: db } = await import('../server/lib/db.js');
const { default: router } = await import('../server/routes/stripe.js');

function fakeDb() {
  let state = { family: { id: 15, status: 'active', stripe_subscription_id: null },
    account: { id: 1, family_id: 15, role: 'member', active: 1 },
    charge: { id: 99, family_id: 15, kind: 'annual', year: 2027, amount_cents: 2000,
      due_date_iso: '2027-01-01', description: 'Cuota 2027', status: 'pending' },
    payments: [], attempts: [], manual: [], subscriptions: [], commits: 0 };
  let before;
  const conn = {
    async beginTransaction() { before = structuredClone(state); },
    async commit() { state.commits++; }, async rollback() { state = before; }, release() {}, destroy() {},
    async execute(sql, args = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT * FROM families WHERE id')) return [[state.family]];
      if (q.startsWith('SELECT id, family_id, role, active FROM users')) return [[state.account]];
      if (q.startsWith('SELECT *, DATE_FORMAT(due_date')) return [[state.charge]];
      if (q.startsWith('SELECT id FROM subscription_attempts')) return [state.subscriptions];
      if (q.startsWith('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents')) return [state.manual];
      if (q.startsWith('SELECT id FROM payments WHERE')) return [state.payments];
      if (q.startsWith('INSERT INTO payments')) {
        state.payments.push({ id: 13, family_id: args[0], charge_id: args[1], amount_cents: args[2], status: 'pending', stripe_session_id: null });
        return [{ insertId: 13 }];
      }
      if (q.startsWith('INSERT INTO stripe_checkout_v2_attempts')) {
        state.attempts.push({ id: 7, reference: args[0], family_id: args[1], user_id: args[2], charge_id: args[3],
          payment_id: args[4], expected_cents: args[5], expires_at: args[6], state: 'created', stripe_session_id: null });
        return [{ insertId: 7 }];
      }
      if (q.startsWith('UPDATE stripe_checkout_v2_attempts SET stripe_session_id')) {
        const a = state.attempts[0];
        if (!a || a.state !== 'created') return [{ affectedRows: 0 }];
        a.stripe_session_id = args[0]; a.state = 'open'; return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE payments SET stripe_session_id')) {
        const p = state.payments[0]; if (!p || p.stripe_session_id) return [{ affectedRows: 0 }];
        p.stripe_session_id = args[0]; return [{ affectedRows: 1 }];
      }
      throw new Error(`SQL inesperado: ${q}`);
    },
  };
  return { conn, get state() { return state; } };
}

async function withApp(t, { now = '2027-05-20T12:00:00Z', create } = {}, run) {
  const names = ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_ORIGIN', 'NODE_ENV', 'STRIPE_ENABLE_ISOLATED_TESTS'];
  const oldEnv = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const oldExecute = db.execute, oldConnection = db.getConnection;
  const oldHttp = http.request, oldHttps = https.request;
  const resource = Object.getPrototypeOf(new Stripe('sk_test_fake').checkout.sessions), oldCreate = resource.create;
  const fake = fakeDb(); let calls = 0;
  Object.assign(process.env, { DATABASE_URL: dbUrl, NODE_ENV: 'test', STRIPE_ENABLE_ISOLATED_TESTS: 'true',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_fake', APP_ORIGIN: 'https://example.org' });
  db.getConnection = async () => fake.conn;
  db.execute = async sql => { assert.match(sql, /FROM users WHERE id/); return [[fake.state.account]]; };
  http.request = https.request = () => { throw Error('Red Stripe prohibida en pruebas'); };
  resource.create = async (input, options) => {
    calls++;
    assert.equal(fake.state.commits, 1, 'el intento debe confirmarse antes de Stripe');
    assert.equal(fake.state.payments[0].status, 'pending');
    assert.equal(fake.state.attempts[0].state, 'created');
    assert.equal(input.line_items[0].price_data.unit_amount, 2045);
    assert.equal(options.idempotencyKey, `charge-v2-${fake.state.attempts[0].reference}`);
    assert.equal(options.maxNetworkRetries, 0);
    if (create) return create(input, options);
    return { id: 'cs_test_ABC', url: 'https://checkout.stripe.com/c/pay/cs_test_ABC', livemode: false,
      mode: 'payment', status: 'open', currency: 'eur', amount_total: 2045,
      client_reference_id: input.client_reference_id, metadata: input.metadata };
  };
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  t.mock.method(console, 'error', () => {});
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: 1 }; next(); });
  app.use(router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const request = async (headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/member/charges/99/checkout`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Expected-User-Id': '1', 'X-Expected-Family-Id': '15', ...headers }, body: '{}' });
    return { status: res.status, body: await res.json() };
  };
  try { await run({ request, fake, calls: () => calls }); }
  finally {
    await new Promise(resolve => server.close(resolve));
    resource.create = oldCreate; http.request = oldHttp; https.request = oldHttps;
    db.execute = oldExecute; db.getConnection = oldConnection;
    for (const name of names) if (oldEnv[name] === undefined) delete process.env[name]; else process.env[name] = oldEnv[name];
    t.mock.timers.reset();
  }
}

test('el pago de prueba persiste 2045 antes de crear Checkout y bloquea otro intento', async t => {
  await withApp(t, {}, async ({ request, fake, calls }) => {
    const r = await request(); assert.equal(r.status, 200); assert.match(r.body.url, /^https:\/\/checkout\.stripe\.com\//);
    assert.equal(fake.state.payments[0].amount_cents, 2045);
    assert.equal(fake.state.attempts[0].state, 'open');
    assert.equal(fake.state.attempts[0].stripe_session_id, 'cs_test_ABC');
    assert.equal(fake.state.charge.status, 'pending', 'el retorno no acredita');
    assert.equal((await request()).status, 409); assert.equal(calls(), 1);
  });
});

test('antes de 2027 o con otra identidad no se crea intento ni se llama a Stripe', async t => {
  await withApp(t, { now: '2026-12-31T22:59:59Z' }, async ({ request, fake, calls }) => {
    assert.equal((await request()).status, 409); assert.equal(fake.state.attempts.length, 0); assert.equal(calls(), 0);
  });
  await withApp(t, {}, async ({ request, fake, calls }) => {
    assert.equal((await request({ 'X-Expected-Family-Id': '16' })).status, 409);
    assert.equal(fake.state.attempts.length, 0); assert.equal(calls(), 0);
  });
});

test('un intento manual o suscripción previa impide crear Checkout', async t => {
  await withApp(t, {}, async ({ request, fake, calls }) => {
    fake.state.manual.push({ id: 3, charge_id: 99, mode: 'payment', state: 'open' });
    assert.equal((await request()).status, 409); assert.equal(calls(), 0); assert.equal(fake.state.payments.length, 0);
  });
});

test('timeout de Stripe conserva la reserva duradera y no permite otro create', async t => {
  await withApp(t, { create: async () => { throw Error('respuesta perdida'); } }, async ({ request, fake, calls }) => {
    const first = await request(); assert.equal(first.status, 502); assert.match(first.body.error, /incierto/i);
    assert.equal(fake.state.attempts[0].state, 'created'); assert.equal(fake.state.payments[0].status, 'pending');
    assert.equal((await request()).status, 409); assert.equal(calls(), 1);
  });
});

test('respuesta Stripe con URL o importe no fiable no se devuelve ni libera la reserva', async t => {
  await withApp(t, { create: async input => ({ id: 'cs_test_ABC', url: 'https://attacker.invalid/pay', livemode: false,
    mode: 'payment', status: 'open', currency: 'eur', amount_total: 2000,
    client_reference_id: input.client_reference_id, metadata: input.metadata }) }, async ({ request, fake, calls }) => {
    assert.equal((await request()).status, 502); assert.equal(fake.state.payments[0].status, 'pending');
    assert.equal((await request()).status, 409); assert.equal(calls(), 1);
  });
});

test.after(async () => { await db.end(); });
