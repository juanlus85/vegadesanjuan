import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import Stripe from 'stripe';
import { januaryAnchor, nextTrialEnd, subscriptionCheckoutParams, annualInvoiceYear, ANNUAL_TRANSFER_CENTS, ANNUAL_CARD_CENTS, SUBSCRIPTION_CONSENT_TEXT, SUBSCRIPTION_CONSENT_VERSION } from '../server/lib/subscriptions.js';

// Se configura antes de importar el pool: puerto inalcanzable y solo mocks.
const fakeDatabaseUrl = 'mysql://fake:fake@127.0.0.1:1/stripe_test_synthetic';
process.env.DATABASE_URL = fakeDatabaseUrl;
const { default: db } = await import('../server/lib/db.js');
const { default: router, webhookHandler } = await import('../server/routes/stripe.js');

function invoice(year = 2027) {
  return {
    id: 'in_test', status: 'paid', currency: 'eur', amount_paid: 2000, amount_due: 2000,
    amount_remaining: 0, subtotal: 2000, total: 2000, paid_out_of_band: false,
    starting_balance: 0, ending_balance: 0, payment_intent: 'pi_test', billing_reason: 'subscription_cycle',
    lines: { has_more: false, data: [{ type: 'subscription', subscription: 'sub_test', currency: 'eur',
      proration: false, quantity: 1, amount: 2000, price: { currency: 'eur', unit_amount: 2000,
        recurring: { interval: 'year', interval_count: 1 } }, period: { start: januaryAnchor(year), end: januaryAnchor(year + 1) } }] },
  };
}

test('ancla histórica: no corresponde al año exento y es a las 09:00 Madrid', () => {
  assert.equal(januaryAnchor(2027), Date.parse('2027-01-01T08:00:00Z') / 1000);
  assert.equal(nextTrialEnd(new Date('2026-06-01T12:00:00Z')), januaryAnchor(2027));
  assert.throws(() => januaryAnchor(2026), RangeError);
  assert.equal(januaryAnchor(2028), Date.parse('2028-01-01T08:00:00Z') / 1000);
});

test('prueba histórica: se exigían más de 72 horas, incluidas las horas iniciales del 1 de enero', () => {
  const t = januaryAnchor(2027) * 1000;
  assert.equal(nextTrialEnd(new Date(t - 72 * 3600_000 - 1)), januaryAnchor(2027));
  assert.equal(nextTrialEnd(new Date(t - 72 * 3600_000)), null);
  assert.equal(nextTrialEnd(new Date('2027-01-01T00:00:00Z')), null);
  assert.equal(nextTrialEnd(new Date('2027-01-01T08:00:00Z')), januaryAnchor(2028));
});

test('constructor candidato: tarjeta, cobro inicial y renovación voluntaria a los 12 meses desde la activación', () => {
  const now = new Date('2027-05-20T12:00:00Z');
  const reference = 'A'.repeat(43);
  const input = { attemptId: 7, familyId: 15, chargeId: 99, reference,
    expiresAt: now.getTime() / 1000 + 3600, origin: 'https://example.org', now };
  const params = subscriptionCheckoutParams(input);
  assert.equal(ANNUAL_TRANSFER_CENTS, 2000);
  assert.equal(ANNUAL_CARD_CENTS, 2045);
  assert.equal(params.mode, 'subscription');
  assert.equal(params.payment_method_collection, 'always');
  assert.deepEqual(params.payment_method_types, ['card']);
  assert.equal('trial_end' in params.subscription_data, false);
  assert.equal('trial_period_days' in params.subscription_data, false);
  assert.equal('billing_cycle_anchor' in params.subscription_data, false);
  assert.equal(params.line_items.length, 1);
  assert.equal(params.line_items[0].quantity, 1);
  assert.equal(params.line_items[0].price_data.unit_amount, 2045);
  assert.equal(params.line_items[0].price_data.currency, 'eur');
  assert.deepEqual(params.line_items[0].price_data.recurring, { interval: 'year', interval_count: 1 });
  assert.deepEqual(params.metadata, params.subscription_data.metadata);
  assert.equal(params.metadata.kind, 'annual_subscription_v2');
  assert.equal(params.metadata.attempt_id, '7');
  assert.equal(params.metadata.family_id, '15');
  assert.equal(params.metadata.charge_id, '99');
  assert.equal(params.metadata.reference, reference);
  assert.equal(params.client_reference_id, reference);
  assert.equal(params.expires_at, input.expiresAt);
  assert.equal(SUBSCRIPTION_CONSENT_VERSION, 'annual-card-v2');
  assert.match(SUBSCRIPTION_CONSENT_TEXT, /voluntariamente.*20,45 € al confirmar.*cada 12 meses desde la activación/i);
  assert.match(SUBSCRIPTION_CONSENT_TEXT, /2026 está exento/);
  const before2027 = new Date('2026-12-31T22:59:59Z');
  const from2027 = new Date('2026-12-31T23:00:00Z');
  assert.throws(() => subscriptionCheckoutParams({ ...input, now: before2027, expiresAt: before2027.getTime() / 1000 + 3600 }), RangeError);
  assert.doesNotThrow(() => subscriptionCheckoutParams({ ...input, now: from2027, expiresAt: from2027.getTime() / 1000 + 3600 }));
});

test('validador histórico desconectado: solo la factura de 20 € en enero determina el año', () => {
  assert.equal(annualInvoiceYear(invoice(), 'sub_test'), 2027);
  assert.equal(annualInvoiceYear(invoice(2028), 'sub_test'), 2028);
  assert.equal(annualInvoiceYear(invoice(), 'sub_other'), null);
  const candidate = invoice();
  candidate.amount_paid = candidate.amount_due = candidate.subtotal = candidate.total = 2045;
  candidate.lines.data[0].amount = candidate.lines.data[0].price.unit_amount = 2045;
  assert.equal(annualInvoiceYear(candidate, 'sub_test'), null, 'el validador histórico no acredita el precio actual');
});

for (const [label, change] of [
  ['factura de 0 euros', i => { i.amount_paid = 0; }],
  ['importe distinto', i => { i.amount_paid = 1999; }],
  ['moneda extranjera', i => { i.currency = 'usd'; }],
  ['pago fuera de Stripe', i => { i.paid_out_of_band = true; }],
  ['saldo de cliente', i => { i.starting_balance = -100; }],
  ['sin PaymentIntent', i => { i.payment_intent = null; }],
  ['periodo incompleto', i => { i.lines.data[0].period.end--; }],
  ['periodo con hora incorrecta', i => { i.lines.data[0].period.start++; }],
  ['prorrateo', i => { i.lines.data[0].proration = true; }],
  ['líneas truncadas', i => { i.lines.has_more = true; }],
  ['dos líneas', i => { i.lines.data.push({}); }],
  ['línea mensual', i => { i.lines.data[0].price.recurring.interval = 'month'; }],
  ['línea no recurrente', i => { i.lines.data[0].type = 'invoiceitem'; }],
  ['factura no pagada', i => { i.status = 'open'; }],
]) {
  test(`factura rechazada: ${label}`, () => {
    const i = invoice(); change(i); assert.equal(annualInvoiceYear(i, 'sub_test'), null);
  });
}

test('migración adicional idempotente y una fila por familia', async () => {
  const sql = await fs.readFile(new URL('../database/subscriptions.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS subscription_attempts/);
  assert.match(sql, /UNIQUE KEY uq_subscription_attempt_family \(family_id\)/);
  assert.match(sql, /UNIQUE KEY uq_subscription_attempt_session \(stripe_session_id\)/);
  assert.match(sql, /consent_text TEXT NOT NULL/);
});

test('el endpoint de alta permanece cerrado incluso con consentimiento verdadero', async () => {
  const original = db.execute;
  const originalConnection = db.getConnection;
  const oldHttpRequest = http.request, oldHttpsRequest = https.request;
  const names = ['NODE_ENV', 'STRIPE_ENABLE_ISOLATED_TESTS', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_ORIGIN', 'DATABASE_URL'];
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { NODE_ENV: 'test', STRIPE_ENABLE_ISOLATED_TESTS: 'true',
    STRIPE_SECRET_KEY: 'sk_test_local_fake_not_real', STRIPE_WEBHOOK_SECRET: 'whsec_local_fake_not_real',
    APP_ORIGIN: 'https://example.org', DATABASE_URL: fakeDatabaseUrl });
  let calls = 0, transactions = 0, networkRequests = 0;
  db.getConnection = async () => { transactions++; throw new Error('Conexión real prohibida'); };
  http.request = https.request = () => { networkRequests++; throw new Error('Red externa prohibida'); };
  db.execute = async (sql) => {
    calls++;
    assert.match(sql, /FROM users WHERE id/);
    return [[{ id: 1, family_id: 2, role: 'member', active: 1 }]];
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: 1, familyId: 2, role: 'member' }; next(); });
  app.use(router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/member/card/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ consent: true, consentVersion: SUBSCRIPTION_CONSENT_VERSION }),
    });
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.ok, false);
    assert.match(body.error, /No se ha registrado consentimiento/);
    assert.equal(calls, 1); // solo autenticación; ninguna escritura ni acceso a Stripe
    assert.equal(transactions, 0);
    assert.equal(networkRequests, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = original;
    db.getConnection = originalConnection;
    http.request = oldHttpRequest; https.request = oldHttpsRequest;
    for (const name of names) {
      if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name];
    }
  }
});

test.after(async () => { await db.end(); });

function fakeWebhookDatabase() {
  let state = {
    events: [], payments: [],
    family: { id: 15, status: 'active', stripe_customer_id: null, stripe_subscription_id: null, payment_method: 'manual' },
    attempt: { id: 7, family_id: 15, state: 'open', stripe_session_id: 'cs_test', stripe_customer_id: null, stripe_subscription_id: null, trial_end: januaryAnchor(2027) },
    charge: { id: 99, family_id: 15, kind: 'annual', year: 2027, amount_cents: 2000, due_date_iso: '2027-01-01', status: 'pending' },
  };
  let before;
  const conn = {
    async beginTransaction() { before = structuredClone(state); },
    async commit() {},
    async rollback() { state = before; },
    release() {},
    async execute(sql, args = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO stripe_events')) {
        if (state.events.includes(args[0])) { const e = new Error('duplicate'); e.code = 'ER_DUP_ENTRY'; throw e; }
        state.events.push(args[0]); return [{ affectedRows: 1 }];
      }
      if (s.startsWith('SELECT * FROM families WHERE id')) return [[state.family.id === args[0] ? state.family : null].filter(Boolean)];
      if (s.startsWith('SELECT * FROM families WHERE (stripe_customer_id')) {
        return [[(state.family.stripe_customer_id === args[0] && args[0]) ||
          (state.family.stripe_subscription_id === args[2] && args[2]) ? state.family : null].filter(Boolean)];
      }
      if (s.startsWith('SELECT * FROM subscription_attempts WHERE id')) {
        return [[state.attempt.id === args[0] && state.attempt.family_id === args[1] ? state.attempt : null].filter(Boolean)];
      }
      if (s.startsWith('SELECT * FROM subscription_attempts WHERE family_id')) {
        return [[state.attempt.family_id === args[0] && state.attempt.stripe_subscription_id === args[1] ? state.attempt : null].filter(Boolean)];
      }
      if (s.startsWith('UPDATE subscription_attempts SET stripe_customer_id')) {
        state.attempt.stripe_customer_id = args[0]; state.attempt.stripe_subscription_id = args[1]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE families SET stripe_customer_id')) {
        state.family.stripe_customer_id = args[0]; state.family.stripe_subscription_id = args[1]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE subscription_attempts SET stripe_session_id') && s.includes('state = CASE')) {
        state.attempt.stripe_session_id ||= args[0];
        if (['created', 'open'].includes(state.attempt.state)) state.attempt.state = 'expired';
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE subscription_attempts SET stripe_session_id')) {
        state.attempt.stripe_session_id ||= args[0]; state.attempt.state = args[1]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith("UPDATE subscription_attempts SET state = 'cancelled'")) {
        state.attempt.state = 'cancelled'; return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE families SET payment_method')) { state.family.payment_method = 'card'; return [{ affectedRows: 1 }]; }
      if (s.startsWith('SELECT *, DATE_FORMAT(due_date') && s.includes('WHERE family_id = ? AND year = ?')) {
        return [[state.charge?.family_id === args[0] && state.charge.year === args[1] ? state.charge : null].filter(Boolean)];
      }
      if (s.startsWith('INSERT IGNORE INTO charges')) {
        state.charge ||= { id: 99, family_id: args[0], kind: 'annual', year: args[1], amount_cents: 2000, due_date_iso: args[3], status: 'pending' };
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('SELECT * FROM payments WHERE')) {
        return [state.payments.filter(p => args.some(v => v && [p.stripe_invoice_id, p.stripe_payment_intent_id, p.stripe_session_id].includes(v)))];
      }
      if (s.startsWith('INSERT INTO payments')) {
        const [family, charge, order, amount, status, session, intent, inv, reference] = args;
        const row = { id: state.payments.length + 1, family_id: family, charge_id: charge, ticket_order_id: order,
          amount_cents: amount, provider: 'stripe', status, stripe_session_id: session, stripe_payment_intent_id: intent,
          stripe_invoice_id: inv, reference };
        state.payments.push(row); return [{ insertId: row.id }];
      }
      if (s.startsWith('UPDATE payments SET stripe_session_id')) {
        const [session, intent, inv, charge, order, amount, status, reference, , id] = args;
        const row = state.payments.find(p => p.id === id);
        row.stripe_session_id ||= session; row.stripe_payment_intent_id ||= intent; row.stripe_invoice_id ||= inv;
        row.charge_id ||= charge; row.ticket_order_id ||= order; row.amount_cents = amount; row.status = status; row.reference = reference;
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith("UPDATE charges SET status = 'paid'")) { state.charge.status = 'paid'; return [{ affectedRows: 1 }]; }
      throw new Error(`Consulta inesperada en prueba: ${s}`);
    },
  };
  return { conn, get state() { return state; } };
}

const subMetadata = { kind: 'annual_subscription', attempt_id: '7', family_id: '15' };
const sessionEventObject = {
  id: 'cs_test', mode: 'subscription', status: 'complete', client_reference_id: 'subscription-attempt:7',
  metadata: subMetadata, customer: 'cus_test', subscription: 'sub_test', payment_method_collection: 'always',
};
async function signedWebhook(id, type, object) {
  const secret = 'whsec_local_fake_not_real';
  const payload = JSON.stringify({ id, type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } });
  const stripe = new Stripe('sk_test_local_fake_not_real');
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  let status = 200, body;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await webhookHandler({ body: Buffer.from(payload), get: () => signature }, res);
  return { status, body };
}

async function withWebhookMock(t, run) {
  const originalConnection = db.getConnection;
  const oldHttpRequest = http.request, oldHttpsRequest = https.request;
  let networkRequests = 0;
  const old = { ...process.env };
  const fake = fakeWebhookDatabase();
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-05-20T12:00:00Z') });
  t.mock.method(console, 'error', () => {});
  process.env.STRIPE_SECRET_KEY = 'sk_test_local_fake_not_real';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_local_fake_not_real';
  process.env.APP_ORIGIN = 'https://example.org';
  process.env.NODE_ENV = 'test';
  process.env.STRIPE_ENABLE_ISOLATED_TESTS = 'true';
  process.env.DATABASE_URL = fakeDatabaseUrl;
  db.getConnection = async () => fake.conn;
  http.request = https.request = () => { networkRequests++; throw new Error('Red externa prohibida'); };
  try { await run(fake); assert.equal(networkRequests, 0); }
  finally {
    db.getConnection = originalConnection;
    http.request = oldHttpRequest; https.request = oldHttpsRequest;
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_ORIGIN', 'NODE_ENV', 'STRIPE_ENABLE_ISOLATED_TESTS', 'DATABASE_URL']) {
      if (old[name] === undefined) delete process.env[name]; else process.env[name] = old[name];
    }
    t.mock.timers.reset();
  }
}

function recurringInvoice() {
  return { ...invoice(), customer: 'cus_test', subscription: 'sub_test', subscription_details: { metadata: subMetadata } };
}

async function assertRejectedWithoutWrites(fake, id, type, object, expectedStatus = 500) {
  const before = structuredClone(fake.state);
  const response = await signedWebhook(id, type, object);
  assert.equal(response.status, expectedStatus, `${type}: el evento debe quedar pendiente de conciliación`);
  assert.deepEqual(response.body, { ok: false, error: expectedStatus === 404
    ? 'La unidad familiar no existe.' : 'No se pudo completar la operación.' });
  assert.deepEqual(fake.state, before, `${type}: rollback completo, incluido el evento`);
}

test('webhook: facturas prototipo de cero, 20 € o 20,45 € no acreditan ni al reenviarse', async t => {
  await withWebhookMock(t, async fake => {
    for (const [label, amountPaid, kind, reason] of [
      ['trial', 0, 'annual_subscription', 'subscription_create'],
      ['historica', 2000, 'annual_subscription', 'subscription_cycle'],
      ['candidata_inicial', 2045, 'annual_subscription_v2', 'subscription_create'],
      ['candidata_renovacion', 2045, 'annual_subscription_v2', 'subscription_cycle'],
    ]) {
      const item = recurringInvoice();
      item.amount_paid = amountPaid;
      item.billing_reason = reason;
      if (amountPaid === 2045) {
        item.amount_due = item.subtotal = item.total = 2045;
        item.lines.data[0].amount = item.lines.data[0].price.unit_amount = 2045;
        item.lines.data[0].period = {
          start: Date.parse('2027-05-20T12:00:00Z') / 1000,
          end: Date.parse('2028-05-20T12:00:00Z') / 1000,
        };
      }
      item.subscription_details.metadata = { ...subMetadata, kind };
      for (const type of ['invoice.paid', 'invoice.payment_failed']) {
        const id = `evt_${label}_${type}`;
        await assertRejectedWithoutWrites(fake, id, type, item);
        await assertRejectedWithoutWrites(fake, id, type, item); // el rollback permite el reenvío
      }
    }
  });
});

test('webhook: una factura heredada no altera una cuota ya pagada ni crea otro pago', async t => {
  await withWebhookMock(t, async fake => {
    fake.state.charge.status = 'paid';
    fake.state.payments.push({ id: 3, family_id: 15, charge_id: 99, amount_cents: 2000,
      provider: 'manual', status: 'paid', reference: 'Pago manual anterior' });
    await assertRejectedWithoutWrites(fake, 'evt_invoice_paid_charge', 'invoice.paid', recurringInvoice());
  });
});

test('webhook: sesiones prototipo y candidatas se rechazan, también tras expiración o cancelación', async t => {
  await withWebhookMock(t, async fake => {
    for (const state of ['open', 'expired', 'needs_review', 'cancelled']) {
      fake.state.attempt.state = state;
      for (const kind of ['annual_subscription', 'annual_subscription_v2']) {
        for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
          'checkout.session.async_payment_failed', 'checkout.session.expired']) {
          const session = { ...sessionEventObject, metadata: { ...subMetadata, kind },
            status: type === 'checkout.session.expired' ? 'expired' : 'complete' };
          await assertRejectedWithoutWrites(fake, `evt_${state}_${kind}_${type}`, type, session);
        }
      }
    }
  });
});

test('webhook: la baja exige vínculo previo y el checkout tardío no revive la suscripción', async t => {
  await withWebhookMock(t, async fake => {
    const deletion = { id: 'sub_test', customer: 'cus_test', metadata: subMetadata };
    await assertRejectedWithoutWrites(fake, 'evt_unbound', 'customer.subscription.deleted', deletion);
    fake.state.family.stripe_customer_id = fake.state.attempt.stripe_customer_id = 'cus_test';
    fake.state.family.stripe_subscription_id = fake.state.attempt.stripe_subscription_id = 'sub_test';
    for (const [label, object] of [
      ['cliente', { ...deletion, customer: 'cus_other' }],
      ['suscripcion', { ...deletion, id: 'sub_other' }],
      ['familia', { ...deletion, metadata: { ...subMetadata, family_id: '16' } }],
      ['intento', { ...deletion, metadata: { ...subMetadata, attempt_id: '8' } }],
    ]) await assertRejectedWithoutWrites(fake, `evt_wrong_${label}`, 'customer.subscription.deleted', object, label === 'familia' ? 404 : 500);
    assert.equal((await signedWebhook('evt_deleted', 'customer.subscription.deleted', deletion)).status, 200);
    assert.equal(fake.state.attempt.state, 'cancelled');
    assert.equal((await signedWebhook('evt_deleted', 'customer.subscription.deleted', deletion)).status, 200);
    await assertRejectedWithoutWrites(fake, 'evt_checkout_late', 'checkout.session.completed', sessionEventObject);
    assert.equal(fake.state.attempt.state, 'cancelled');
    assert.equal(fake.state.family.payment_method, 'manual');
    assert.equal(fake.state.charge.status, 'pending');
    assert.equal(fake.state.payments.length, 0);
  });
});

test('webhook: factura sin metadata pero vinculada requiere conciliación y no acredita', async t => {
  await withWebhookMock(t, async fake => {
    fake.state.family.stripe_customer_id = fake.state.attempt.stripe_customer_id = 'cus_test';
    fake.state.family.stripe_subscription_id = fake.state.attempt.stripe_subscription_id = 'sub_test';
    for (const match of ['ambos', 'cliente', 'suscripcion']) {
      const item = recurringInvoice();
      delete item.subscription_details;
      if (match === 'cliente') delete item.subscription;
      if (match === 'suscripcion') delete item.customer;
      await assertRejectedWithoutWrites(fake, `evt_no_metadata_${match}`, 'invoice.paid', item);
    }
    // Factura sin vínculo: se ignora, pero no se crea ningún pago ni se altera la cuota.
    const unrelated = { ...recurringInvoice(), customer: 'cus_other', subscription: 'sub_other' };
    delete unrelated.subscription_details;
    const before = structuredClone(fake.state);
    assert.equal((await signedWebhook('evt_unrelated', 'invoice.paid', unrelated)).status, 200);
    before.events.push('evt_unrelated');
    assert.deepEqual(fake.state, before);
  });
});

test('webhook: factura prototipo no inventa una cuota si aún no existe', async t => {
  await withWebhookMock(t, async fake => {
    fake.state.charge = null;
    await assertRejectedWithoutWrites(fake, 'evt_invoice_first', 'invoice.paid', recurringInvoice());
    assert.equal(fake.state.charge, null);
    assert.deepEqual(fake.state.payments, []);
  });
});

test('una firma de webhook incorrecta se rechaza antes de tocar la base', async t => {
  await withWebhookMock(t, async fake => {
    let status = 200;
    const res = { status(value) { status = value; return this; }, json() { return this; } };
    await webhookHandler({ body: Buffer.from('{}'), get: () => 'invalid' }, res);
    assert.equal(status, 400);
    assert.equal(fake.state.events.length, 0);
    assert.equal(fake.state.payments.length, 0);
  });
});
