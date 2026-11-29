import test from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { ANNUAL_CARD_CENTS, ANNUAL_TRANSFER_CENTS, SUBSCRIPTION_CONSENT_TEXT,
  SUBSCRIPTION_CONSENT_VERSION, subscriptionCheckoutParams } from '../server/lib/subscriptions.js';

const dbUrl = 'mysql://fake:fake@127.0.0.1:1/stripe_test_v2_synthetic';
process.env.DATABASE_URL = dbUrl;
const { default: db } = await import('../server/lib/db.js');
const { decideChargeV2, webhookHandler, validateSubscriptionConsent } = await import('../server/routes/stripe.js');
const { transaction, createCheckoutReference, validCheckoutUrl } = await import('../server/lib/stripe.js');

const date = new Date('2027-05-20T12:00:00Z');
const reference = 'A'.repeat(43);
const params = { attemptId: 7, familyId: 15, chargeId: 99, reference, expiresAt: 1810820000,
  origin: 'https://example.org', now: date };

test('la suscripción candidata cobra 20,45 € inmediatamente y renueva cada 12 meses, sin ancla de enero', () => {
  assert.equal(ANNUAL_TRANSFER_CENTS, 2000);
  assert.equal(ANNUAL_CARD_CENTS, 2045);
  assert.equal(SUBSCRIPTION_CONSENT_VERSION, 'annual-card-v2');
  assert.match(SUBSCRIPTION_CONSENT_TEXT, /voluntariamente.*20,45 €.*cada 12 meses/i);
  assert.doesNotThrow(() => validateSubscriptionConsent({ consent: true, consentVersion: SUBSCRIPTION_CONSENT_VERSION }));
  assert.throws(() => validateSubscriptionConsent({ consent: true, consentVersion: 'annual-card-v1' }));
  const p = subscriptionCheckoutParams(params);
  assert.equal(p.mode, 'subscription');
  assert.deepEqual(p.line_items[0].price_data.recurring, { interval: 'year', interval_count: 1 });
  assert.equal(p.line_items[0].price_data.unit_amount, 2045);
  assert.equal(p.client_reference_id, reference);
  assert.deepEqual(p.metadata, p.subscription_data.metadata);
  assert.equal(p.metadata.charge_id, '99');
  assert.equal('trial_end' in p.subscription_data, false);
  assert.equal('trial_period_days' in p.subscription_data, false);
  assert.equal('billing_cycle_anchor' in p.subscription_data, false);
});

test('el constructor prohíbe activar antes de 2027 Madrid y referencias/orígenes inválidos', () => {
  assert.throws(() => subscriptionCheckoutParams({ ...params, now: new Date('2026-12-31T22:59:59Z') }));
  const atBoundary = new Date('2026-12-31T23:00:00Z');
  assert.doesNotThrow(() => subscriptionCheckoutParams({ ...params, now: atBoundary, expiresAt: atBoundary.getTime() / 1000 + 3600 }));
  for (const patch of [{ reference: 'short' }, { reference: `${reference} ` }, { chargeId: 0 },
    { origin: 'https://example.org/path' }, { origin: 'http://example.org' }, { now: new Date('bad') },
    { expiresAt: date.getTime() / 1000 + 1799 }, { expiresAt: date.getTime() / 1000 + 86401 }]) {
    assert.throws(() => subscriptionCheckoutParams({ ...params, ...patch }));
  }
  assert.match(createCheckoutReference(), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(validCheckoutUrl('https://checkout.stripe.com/c/pay/cs_test_ABC'), true);
  for (const url of ['http://checkout.stripe.com/x', 'https://checkout.stripe.com.attacker.invalid/x',
    'https://checkout.stripe.com@attacker.invalid/x', 'javascript:alert(1)']) assert.equal(validCheckoutUrl(url), false);
});

function fixture() {
  const family = { id: 15, status: 'active' };
  const charge = { id: 99, family_id: 15, kind: 'annual', year: 2027, amount_cents: 2000,
    due_date_iso: '2027-01-01', status: 'pending' };
  const attempt = { id: 7, family_id: 15, user_id: 1, charge_id: 99, payment_id: 13, reference,
    environment: 'test', mode: 'payment', expected_cents: 2045, currency: 'eur', state: 'open',
    stripe_session_id: 'cs_test_ABC', stripe_payment_intent_id: null };
  const payment = { id: 13, family_id: 15, charge_id: 99, provider: 'stripe', status: 'pending',
    amount_cents: 2045, stripe_session_id: 'cs_test_ABC', stripe_payment_intent_id: null, stripe_invoice_id: null };
  const session = { id: 'cs_test_ABC', livemode: false, mode: 'payment', status: 'complete', payment_status: 'paid',
    created: Math.floor(date.getTime() / 1000), currency: 'eur', amount_total: 2045, payment_intent: 'pi_test_ABC',
    client_reference_id: reference, metadata: { kind: 'charge_v2', attempt_id: '7', payment_id: '13',
      charge_id: '99', family_id: '15', reference } };
  return { family, charge, attempt, payment, session };
}
function decide(f, type = 'checkout.session.completed') {
  return decideChargeV2(f.session, type, f.attempt, f.charge, f.payment, f.family, date);
}

test('solo el pago exacto y correlacionado acredita; repetición idempotente', () => {
  const f = fixture();
  assert.equal(decide(f).disposition, 'paid');
  f.attempt.state = f.payment.status = f.charge.status = 'paid';
  assert.equal(decide(f).disposition, 'duplicate');
  f.attempt.state = f.payment.status = 'needs_review';
  assert.equal(decide(f).disposition, 'review');
});

test('evento ajeno, identidad, sesión o modo contradictorios se rechazan', () => {
  for (const mutate of [f => { f.session.metadata.reference = 'B'.repeat(43); },
    f => { f.session.metadata.family_id = '16'; }, f => { f.session.metadata.charge_id = '100'; },
    f => { f.session.metadata.payment_id = '14'; }, f => { f.session.metadata.attempt_id = '8'; },
    f => { f.session.client_reference_id = 'B'.repeat(43); }, f => { f.session.id = 'cs_test_WRONG'; },
    f => { f.session.livemode = true; }, f => { f.session.mode = 'subscription'; },
    f => { f.attempt.environment = 'live'; }, f => { f.payment.family_id = 16; },
    f => { f.session.status = 'open'; }, f => { f.session.payment_intent = null; }]) {
    const f = fixture(); mutate(f); assert.throws(() => decide(f));
  }
});

test('precio, moneda, fecha o estado inconsistentes requieren revisión y no acreditan', () => {
  for (const mutate of [f => { f.session.amount_total = 2000; }, f => { f.session.currency = 'usd'; },
    f => { f.charge.amount_cents = 1999; }, f => { f.payment.amount_cents = 2000; },
    f => { f.charge.status = 'paid'; }, f => { f.family.status = 'inactive'; },
    f => { f.session.created = Date.parse('2026-12-30T23:00:00Z') / 1000; },
    f => { f.attempt.state = 'expired'; }, f => { f.payment.status = 'needs_review'; }]) {
    const f = fixture(); mutate(f); assert.equal(decide(f).disposition, 'review');
  }
  const f = fixture(); f.session.payment_status = 'unpaid';
  assert.equal(decide(f).disposition, 'pending');
  assert.equal(decide(f, 'checkout.session.expired').disposition, 'review');
  f.session.payment_status = 'paid';
  assert.throws(() => decide(f, 'checkout.session.expired'));
});

test('COMMIT o rollback incierto destruye la conexión y no afirma que se revirtió', async () => {
  let rollbacks = 0, releases = 0, destroys = 0;
  const conn = { beginTransaction: async () => {}, commit: async () => { throw Error('lost'); },
    rollback: async () => { rollbacks++; }, release: () => { releases++; }, destroy: () => { destroys++; } };
  await assert.rejects(transaction({ getConnection: async () => conn }, async () => 1), error => error.status === 503);
  assert.deepEqual({ rollbacks, releases, destroys }, { rollbacks: 0, releases: 0, destroys: 1 });
  conn.commit = async () => {}; conn.rollback = async () => { rollbacks++; throw Error('lost rollback'); };
  await assert.rejects(transaction({ getConnection: async () => conn }, async () => { throw Error('work'); }), error => error.status === 503);
  assert.deepEqual({ rollbacks, releases, destroys }, { rollbacks: 1, releases: 0, destroys: 2 });
});

function fakeDatabase() {
  let state = { ...fixture(), events: [], legacyAttempt: null }, before;
  const conn = {
    async beginTransaction() { before = structuredClone(state); },
    async commit() {}, async rollback() { state = before; }, release() {}, destroy() {},
    async execute(sql, args = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('INSERT INTO stripe_events')) {
        if (state.events.includes(args[0])) { const e = new Error(); e.code = 'ER_DUP_ENTRY'; throw e; }
        state.events.push(args[0]); return [{ affectedRows: 1 }];
      }
      if (q.startsWith('SELECT * FROM families WHERE id')) return [[state.family]];
      if (q.startsWith('SELECT *, DATE_FORMAT(due_date')) return [[state.charge]];
      if (q.startsWith('SELECT * FROM stripe_checkout_v2_attempts WHERE id')) return [[state.attempt]];
      if (q.startsWith('SELECT * FROM subscription_attempts WHERE id')) return [[state.legacyAttempt].filter(Boolean)];
      if (q.startsWith("UPDATE subscription_attempts SET state = 'cancelled'")) {
        state.legacyAttempt.state = 'cancelled'; return [{ affectedRows: 1 }];
      }
      if (q.startsWith('SELECT id, family_id, charge_id FROM stripe_checkout_v2_attempts')) {
        return [[state.attempt.stripe_payment_intent_id === args[0] || (args[1] && state.attempt.reference === args[1]) ? state.attempt : null].filter(Boolean)];
      }
      if (q.startsWith('SELECT * FROM payments WHERE')) {
        const columns = [...q.matchAll(/(id|stripe_session_id|stripe_payment_intent_id|stripe_invoice_id) = \?/g)].map(m => m[1]);
        return [[columns.some((key, n) => state.payment[key] != null && state.payment[key] === args[n]) ? state.payment : null].filter(Boolean)];
      }
      if (q.startsWith('UPDATE stripe_checkout_v2_attempts SET stripe_session_id')) {
        const [session, intent, newState] = args;
        state.attempt.stripe_session_id ||= session; state.attempt.stripe_payment_intent_id ||= intent;
        state.attempt.state = newState; return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE payments SET stripe_session_id')) {
        const [session, intent, status] = args;
        state.payment.stripe_session_id ||= session; state.payment.stripe_payment_intent_id ||= intent;
        state.payment.status = status; return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE stripe_checkout_v2_attempts SET stripe_payment_intent_id')) {
        state.attempt.stripe_payment_intent_id ||= args[0]; state.attempt.state = 'needs_review'; return [{ affectedRows: 1 }];
      }
      if (q.startsWith('UPDATE payments SET stripe_payment_intent_id')) {
        state.payment.stripe_payment_intent_id ||= args[0]; state.payment.status = 'needs_review'; return [{ affectedRows: 1 }];
      }
      if (q.startsWith("UPDATE charges SET status = 'paid'")) {
        state.charge.status = 'paid'; state.charge.paid_reference = args[0]; return [{ affectedRows: 1 }];
      }
      if (q.startsWith("UPDATE charges SET status = 'pending'")) {
        if (state.charge.status === 'paid' && state.charge.paid_reference === args[1]) state.charge.status = 'pending';
        return [{ affectedRows: 1 }];
      }
      throw new Error(`SQL inesperado: ${q}`);
    },
  };
  return { conn, get state() { return state; } };
}
async function signed(id, type, object, livemode = false, valid = true) {
  const payload = JSON.stringify({ id, type, livemode, data: { object } });
  const signer = new Stripe('sk_test_fake');
  const secret = 'whsec_synthetic_v2';
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret });
  let status = 200;
  const response = { status(n) { status = n; return this; }, json(value) { this.body = value; return this; } };
  await webhookHandler({ body: Buffer.from(payload), get: () => valid ? signature : 'bad-signature' }, response);
  return { status, body: response.body };
}
async function withMock(t, fn) {
  const names = ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_ORIGIN', 'NODE_ENV', 'STRIPE_ENABLE_ISOLATED_TESTS'];
  const env = Object.fromEntries(names.map(n => [n, process.env[n]]));
  const original = db.getConnection;
  const fake = fakeDatabase();
  Object.assign(process.env, { DATABASE_URL: dbUrl, NODE_ENV: 'test', STRIPE_ENABLE_ISOLATED_TESTS: 'true',
    STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_synthetic_v2', APP_ORIGIN: 'https://example.org' });
  db.getConnection = async () => fake.conn;
  t.mock.timers.enable({ apis: ['Date'], now: date });
  t.mock.method(console, 'error', () => {});
  try { await fn(fake); }
  finally {
    db.getConnection = original;
    for (const n of names) if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n];
    t.mock.timers.reset();
  }
}

test('webhook firmado acredita una sola vez y reembolso deja revisión y cuota pendiente', async t => {
  await withMock(t, async fake => {
    assert.equal((await signed('evt_paid', 'checkout.session.completed', fake.state.session)).status, 200);
    assert.equal(fake.state.charge.status, 'paid');
    assert.equal(fake.state.payment.status, 'paid');
    assert.equal((await signed('evt_paid', 'checkout.session.completed', fake.state.session)).status, 200);
    assert.equal((await signed('evt_other', 'checkout.session.completed', fake.state.session)).status, 200);
    assert.equal(fake.state.events.length, 2);
    assert.equal((await signed('evt_refund', 'charge.refunded', { payment_intent: 'pi_test_ABC' })).status, 200);
    assert.equal(fake.state.payment.status, 'needs_review');
    assert.equal(fake.state.attempt.state, 'needs_review');
    assert.equal(fake.state.charge.status, 'pending');
    assert.equal((await signed('evt_late', 'checkout.session.completed', fake.state.session)).status, 200);
    assert.equal(fake.state.payment.status, 'needs_review');
    assert.equal(fake.state.charge.status, 'pending');
  });
});

test('firma inválida, evento live y referencia ajena no escriben', async t => {
  await withMock(t, async fake => {
    const before = structuredClone(fake.state);
    assert.equal((await signed('evt_bad', 'checkout.session.completed', fake.state.session, false, false)).status, 400);
    assert.equal((await signed('evt_live', 'checkout.session.completed', fake.state.session, true)).status, 503);
    const s = structuredClone(fake.state.session); s.metadata.reference = 'B'.repeat(43);
    assert.equal((await signed('evt_foreign', 'checkout.session.completed', s)).status, 500);
    assert.deepEqual(fake.state, before);
  });
});

test('importe erróneo y disputa anterior al checkout quedan en revisión', async t => {
  await withMock(t, async fake => {
    const s = structuredClone(fake.state.session); s.amount_total = 2000;
    assert.equal((await signed('evt_wrong', 'checkout.session.completed', s)).status, 200);
    assert.equal(fake.state.payment.status, 'needs_review');
    assert.equal(fake.state.charge.status, 'pending');
  });
});

test('disputa vinculada antes del checkout no permite acreditar después', async t => {
  await withMock(t, async fake => {
    const obj = { payment_intent: 'pi_test_ABC', metadata: { kind: 'charge_v2', reference } };
    assert.equal((await signed('evt_dispute', 'charge.dispute.created', obj)).status, 200);
    assert.equal((await signed('evt_paid_late', 'checkout.session.completed', fake.state.session)).status, 200);
    assert.equal(fake.state.payment.status, 'needs_review');
    assert.equal(fake.state.charge.status, 'pending');
  });
});

test('una baja sin vínculo no vincula datos; una baja ya vinculada conserva el estado cancelado', async t => {
  await withMock(t, async fake => {
    fake.state.legacyAttempt = { id: 17, family_id: 15, state: 'open', stripe_customer_id: null, stripe_subscription_id: null };
    fake.state.family.stripe_customer_id = null; fake.state.family.stripe_subscription_id = null;
    const deletion = { id: 'sub_test_ABC', customer: 'cus_test_ABC', metadata: { kind: 'annual_subscription', attempt_id: '17', family_id: '15' } };
    assert.equal((await signed('evt_unbound_delete', 'customer.subscription.deleted', deletion)).status, 500);
    assert.equal(fake.state.legacyAttempt.state, 'open');
    assert.equal(fake.state.family.stripe_subscription_id, null);
    fake.state.legacyAttempt.stripe_customer_id = fake.state.family.stripe_customer_id = 'cus_test_ABC';
    fake.state.legacyAttempt.stripe_subscription_id = fake.state.family.stripe_subscription_id = 'sub_test_ABC';
    assert.equal((await signed('evt_bound_delete', 'customer.subscription.deleted', deletion)).status, 200);
    assert.equal(fake.state.legacyAttempt.state, 'cancelled');
    assert.equal((await signed('evt_late_legacy', 'checkout.session.completed', {
      id: 'cs_test_old', metadata: { kind: 'annual_subscription', attempt_id: '17', family_id: '15' },
    })).status, 500);
    assert.equal(fake.state.legacyAttempt.state, 'cancelled');
  });
});

test.after(async () => { await db.end(); });
