import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import express from 'express';
import Stripe from 'stripe';

// El pool se crea al importar db.js; jamás debe heredar un destino operativo.
const fakeDatabaseUrl = 'mysql://fake:fake@127.0.0.1:1/stripe_test_synthetic';
process.env.DATABASE_URL = fakeDatabaseUrl;
const { default: db } = await import('../server/lib/db.js');
const { HttpError, stripeConfig } = await import('../server/lib/stripe.js');
const { default: stripeRouter, webhookHandler } = await import('../server/routes/stripe.js');
const { default: eventsRouter } = await import('../server/routes/events.js');

const envNames = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'APP_ORIGIN', 'NODE_ENV',
  'STRIPE_ENABLE_ISOLATED_TESTS', 'DATABASE_URL'];
const webhookSecret = 'whsec_local_fake_not_real';

function withEnvironment(values, fn) {
  const old = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  for (const name of envNames) {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  try { return fn(); }
  finally {
    for (const name of envNames) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
  }
}

const configuredEnv = {
  STRIPE_SECRET_KEY: 'sk_test_local_fake_not_real',
  STRIPE_WEBHOOK_SECRET: webhookSecret,
  APP_ORIGIN: 'https://example.org',
  NODE_ENV: 'test',
  STRIPE_ENABLE_ISOLATED_TESTS: 'true',
  DATABASE_URL: fakeDatabaseUrl,
};

test('Stripe solo admite claves secretas o restringidas de pruebas inequívocas', () => {
  for (const key of ['sk_test_local_fake_not_real', 'rk_test_local_fake_not_real']) {
    withEnvironment({ ...configuredEnv, STRIPE_SECRET_KEY: key }, () => {
      const config = stripeConfig();
      assert.equal(config.origin, 'https://example.org');
      assert.equal(config.webhookSecret, webhookSecret);
      assert.ok(config.stripe);
    });
  }
  for (const key of ['sk_live_do_not_use', 'rk_live_do_not_use', 'pk_test_fake', 'whsec_fake',
    'sk_test_', 'rk_test_', 'SK_TEST_fake', ' sk_test_fake', 'sk_test_fake\n', 'rk_test_fake fake', 'unknown']) {
    withEnvironment({ ...configuredEnv, STRIPE_SECRET_KEY: key }, () => {
      assert.throws(() => stripeConfig(), error => {
        assert.ok(error instanceof HttpError, key);
        assert.equal(error.status, 503, key);
        assert.match(error.message, /cobros reales están deshabilitados hasta completar la conciliación/i, key);
        assert.doesNotMatch(error.message, /sk_live_do_not_use|rk_live_do_not_use/, 'no filtrar la clave');
        return true;
      });
    });
  }
  withEnvironment({ ...configuredEnv, STRIPE_SECRET_KEY: undefined }, () => {
    assert.throws(() => stripeConfig(), error => error instanceof HttpError && error.status === 503);
  });
  // El bloqueo de claves de producción prevalece aunque falten otras variables.
  withEnvironment({ STRIPE_SECRET_KEY: 'sk_live_do_not_use' }, () => {
    assert.throws(() => stripeConfig(), error => error.status === 503 && /conciliación/.test(error.message));
  });
});

test('las claves de prueba no habilitan Stripe en una instalación de producción', () => {
  withEnvironment({ ...configuredEnv, NODE_ENV: 'production' }, () => {
    assert.throws(() => stripeConfig(), error => error instanceof HttpError && error.status === 503 && /producción/.test(error.message));
  });
});

test('Stripe de prueba falla cerrado salvo activación exacta y BD local sintética', () => {
  const cases = [
    ['entorno ausente', { NODE_ENV: undefined }],
    ['entorno compartido development', { NODE_ENV: 'development' }],
    ['entorno Test no exacto', { NODE_ENV: 'Test' }],
    ['sin activación', { STRIPE_ENABLE_ISOLATED_TESTS: undefined }],
    ['activación no exacta', { STRIPE_ENABLE_ISOLATED_TESTS: 'TRUE' }],
    ['sin URL', { DATABASE_URL: undefined }],
    ['URL vacía', { DATABASE_URL: '' }],
    ['URL no válida', { DATABASE_URL: 'not-a-url' }],
    ['BD gestionada', { DATABASE_URL: 'mysql://fake:fake@db.example.invalid:3306/stripe_test_synthetic' }],
    ['IP remota', { DATABASE_URL: 'mysql://fake:fake@192.0.2.10:3306/stripe_test_synthetic' }],
    ['localhost no literal', { DATABASE_URL: 'mysql://fake:fake@localhost:1/stripe_test_synthetic' }],
    ['esquema incorrecto', { DATABASE_URL: 'https://fake:fake@127.0.0.1:1/stripe_test_synthetic' }],
    ['BD no sintética', { DATABASE_URL: 'mysql://fake:fake@127.0.0.1:1/operational' }],
    ['otro puerto que el pool', { DATABASE_URL: 'mysql://fake:fake@127.0.0.1:2/stripe_test_synthetic' }],
    ['otra BD que la del pool', { DATABASE_URL: 'mysql://fake:fake@127.0.0.1:1/stripe_test_other' }],
    ['otro usuario que el del pool', { DATABASE_URL: 'mysql://other:fake@127.0.0.1:1/stripe_test_synthetic' }],
    ['clave distinta de la del pool', { DATABASE_URL: 'mysql://fake:other@127.0.0.1:1/stripe_test_synthetic' }],
    ['sin usuario', { DATABASE_URL: 'mysql://:fake@127.0.0.1:1/stripe_test_synthetic' }],
    ['socket en parámetros', { DATABASE_URL: `${fakeDatabaseUrl}?socketPath=%2Ftmp%2Fmysql.sock` }],
    ['query incluso vacía', { DATABASE_URL: `${fakeDatabaseUrl}?` }],
    ['fragmento', { DATABASE_URL: `${fakeDatabaseUrl}#fragment` }],
    ['espacios', { DATABASE_URL: `${fakeDatabaseUrl} ` }],
  ];
  for (const [label, change] of cases) {
    withEnvironment({ ...configuredEnv, ...change }, () => {
      assert.throws(() => stripeConfig(), error => error instanceof HttpError && error.status === 503, label);
    });
  }
});

test('la configuración efectiva del pool no puede derivar a otro destino ni usar socket o stream', () => {
  const pool = db.pool.config.connectionConfig;
  for (const [key, value] of [['host', 'db.example.invalid'], ['port', 3306], ['database', 'operational'],
    ['socketPath', '/tmp/mysql.sock'], ['stream', {}]]) {
    const old = pool[key];
    try {
      pool[key] = value;
      withEnvironment(configuredEnv, () => assert.throws(() => stripeConfig(), error => error.status === 503, key));
    } finally { pool[key] = old; }
  }
});

test('una URL local posterior no oculta un pool creado apuntando a una BD compartida', () => {
  const script = `
    const { default: db } = await import('./server/lib/db.js');
    const { stripeConfig } = await import('./server/lib/stripe.js');
    process.env.DATABASE_URL = ${JSON.stringify(fakeDatabaseUrl)};
    try { stripeConfig(); process.exitCode = 1; }
    catch (error) { if (error.status !== 503) process.exitCode = 2; }
    await db.end();
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    env: { PATH: process.env.PATH, ...configuredEnv,
      DATABASE_URL: 'mysql://fake:fake@db.example.invalid:3306/stripe_test_synthetic' },
    encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

function fakeDatabase() {
  let state = {
    events: [],
    family: { id: 15, status: 'active' },
    event: { id: 42 },
    order: { id: 29, family_id: 15, event_id: 42, amount_cents: 1000, status: 'pending', live_reservation: 1, stripe_session_id: 'cs_test_ticket' },
    charge: { id: 99, family_id: 15, kind: 'extra', amount_cents: 1000, status: 'pending' },
    payments: [{ id: 7, family_id: 15, charge_id: 99, ticket_order_id: null, amount_cents: 1000, provider: 'stripe',
      status: 'pending', stripe_session_id: 'cs_test_charge', stripe_payment_intent_id: null, stripe_invoice_id: null }],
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
        if (state.events.includes(args[0])) { const error = new Error('duplicate'); error.code = 'ER_DUP_ENTRY'; throw error; }
        state.events.push(args[0]); return [{ affectedRows: 1 }];
      }
      if (s.startsWith('SELECT * FROM events WHERE id')) return [[state.event.id === args[0] ? state.event : args[0] === 43 ? { id: 43 } : null].filter(Boolean)];
      if (s.startsWith('SELECT * FROM families WHERE id')) return [[state.family.id === args[0] ? state.family : args[0] === 16 ? { id: 16, status: 'active' } : null].filter(Boolean)];
      if (s.startsWith('SELECT *, (expires_at > UTC_TIMESTAMP())')) return [[state.order.id === args[0] ? state.order : null].filter(Boolean)];
      if (s.startsWith('SELECT *, DATE_FORMAT(due_date')) return [[state.charge.id === args[0] ? state.charge : args[0] === 100 ? { id: 100, family_id: 16 } : null].filter(Boolean)];
      if (s.startsWith('SELECT COUNT(*) AS n FROM family_members')) return [[{ n: 2 }]];
      if (s.startsWith('SELECT COALESCE(SUM(member_qty), 0) AS n FROM ticket_orders')) return [[{ n: 1 }]];
      if (s.startsWith('SELECT * FROM payments WHERE')) {
        const columns = [...s.matchAll(/(id|stripe_session_id|stripe_payment_intent_id|stripe_invoice_id) = \?/g)].map(m => m[1]);
        return [state.payments.filter(row => columns.some((column, i) => row[column] === args[i]))];
      }
      if (s.startsWith('UPDATE ticket_orders SET stripe_session_id')) {
        state.order.stripe_session_id ||= args[0]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE ticket_orders SET status')) {
        state.order.status = args[0]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith("UPDATE payments SET status = 'failed'")) {
        const row = state.payments.find(p => p.id === args[1]);
        row.status = 'failed'; row.stripe_session_id ||= args[0]; return [{ affectedRows: 1 }];
      }
      if (s.startsWith('UPDATE payments SET stripe_session_id')) {
        const [session, intent, invoice, charge, order, amount, status, reference, , id] = args;
        const row = state.payments.find(p => p.id === id);
        row.stripe_session_id ||= session; row.stripe_payment_intent_id ||= intent; row.stripe_invoice_id ||= invoice;
        row.charge_id ||= charge; row.ticket_order_id ||= order; row.amount_cents = amount; row.status = status; row.reference = reference;
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('INSERT INTO payments')) {
        const [family, charge, order, amount, status, session, intent, invoice, reference] = args;
        const row = { id: 8, family_id: family, charge_id: charge, ticket_order_id: order, amount_cents: amount,
          provider: 'stripe', status, stripe_session_id: session, stripe_payment_intent_id: intent, stripe_invoice_id: invoice, reference };
        state.payments.push(row); return [{ insertId: row.id }];
      }
      if (s.startsWith("UPDATE charges SET status = 'paid'")) {
        state.charge.status = 'paid'; return [{ affectedRows: 1 }];
      }
      throw new Error(`Consulta inesperada en prueba: ${s}`);
    },
  };
  return { conn, get state() { return state; } };
}

async function withWebhook(t, fn) {
  const oldEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  const oldGetConnection = db.getConnection;
  const oldHttpRequest = http.request, oldHttpsRequest = https.request;
  let networkRequests = 0;
  const fake = fakeDatabase();
  t.mock.method(console, 'error', () => {});
  Object.assign(process.env, configuredEnv);
  db.getConnection = async () => fake.conn;
  http.request = https.request = () => { networkRequests++; throw new Error('Red externa prohibida'); };
  try { await fn(fake); assert.equal(networkRequests, 0); }
  finally {
    db.getConnection = oldGetConnection;
    http.request = oldHttpRequest; https.request = oldHttpsRequest;
    for (const name of envNames) {
      if (oldEnv[name] === undefined) delete process.env[name]; else process.env[name] = oldEnv[name];
    }
  }
}

async function signedWebhook(id, type, object, livemode = false) {
  const payload = JSON.stringify({ id, type, livemode, created: Math.floor(Date.now() / 1000), data: { object } });
  const stripe = new Stripe('sk_test_local_fake_not_real');
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  let status = 200, body;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await webhookHandler({ body: Buffer.from(payload), get: () => signature }, res);
  return { status, body };
}

function session(kind) {
  return {
    id: `cs_test_${kind}`, mode: 'payment', status: 'complete', payment_status: 'paid',
    client_reference_id: kind === 'ticket' ? 'ticket:29' : 'charge-payment:7',
    metadata: kind === 'ticket'
      ? { kind, order_id: '29', family_id: '15', event_id: '42' }
      : { kind, payment_id: '7', charge_id: '99', family_id: '15' },
    payment_intent: `pi_test_${kind}`, amount_total: 1000, currency: 'eur', created: Math.floor(Date.now() / 1000),
  };
}

function assertUnchanged(fake, previous, label) {
  assert.deepEqual(fake.state, previous, `${label}: rollback completo, sin pago ni evento persistido`);
}

test('checkout y webhook bloqueados no abren transacciones ni escriben datos de pagos', async t => {
  const oldEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  const oldExecute = db.execute, oldGetConnection = db.getConnection;
  const oldHttpRequest = http.request, oldHttpsRequest = https.request;
  let authReads = 0, transactions = 0, networkRequests = 0;
  http.request = https.request = () => { networkRequests++; throw new Error('Red externa prohibida'); };
  db.execute = async sql => {
    // Solo se permite la lectura de requireUser después de pasar el control.
    assert.match(sql, /^SELECT id, family_id, role, active FROM users WHERE id = \? LIMIT 1$/);
    authReads++;
    return [[{ id: 1, family_id: 15, role: 'member', active: 1 }]];
  };
  db.getConnection = async () => { transactions++; throw new Error('La prueba no permite conexión ni escritura'); };
  t.mock.method(console, 'error', () => {});
  const app = express();
  app.post('/stripe/webhook', express.raw({ type: 'application/json' }), webhookHandler);
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: 1 }; next(); });
  app.use(eventsRouter, stripeRouter);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const root = `http://127.0.0.1:${server.address().port}`;
  const payload = JSON.stringify({ id: 'evt_synthetic', type: 'checkout.session.completed', livemode: false,
    data: { object: session('charge') } });
  const signature = new Stripe('sk_test_local_fake_not_real').webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  const cases = [
    ['configuración compartida', { NODE_ENV: 'development', DATABASE_URL: 'mysql://fake:fake@db.example.invalid:3306/stripe_test_synthetic' }],
    ['remota con opt-in', { DATABASE_URL: 'mysql://fake:fake@db.example.invalid:3306/stripe_test_synthetic' }],
    ['producción con opt-in y URL local', { NODE_ENV: 'production' }],
    ['sin opt-in', { STRIPE_ENABLE_ISOLATED_TESTS: undefined }],
    ['sin URL de BD', { DATABASE_URL: undefined }],
    ['clave real', { STRIPE_SECRET_KEY: 'sk_live_do_not_use' }],
  ];
  try {
    for (const [label, change] of cases) {
      const env = { ...configuredEnv, ...change };
      for (const name of envNames) {
        if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
      }
      for (const [path, body] of [
        ['/member/charges/99/checkout', {}],
        ['/member/events/42/checkout', { memberQty: 1, guestQty: 0 }],
        ['/member/card/setup', { consent: true, consentVersion: 'annual-card-v2' }],
      ]) {
        const response = await fetch(root + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal(response.status, 503, `${label}: ${path}`);
      }
      const response = await fetch(root + '/stripe/webhook', { method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: payload });
      assert.equal(response.status, 503, `${label}: webhook firmado`);
      assert.equal(transactions, 0, label);
    }
    assert.equal(authReads, 0, 'el control precede incluso a la autenticación');

    // En el entorno de prueba intencional se llega a la transacción, que el mock
    // interrumpe ANTES de escribir o llamar a Stripe; nunca se abre el puerto 1.
    Object.assign(process.env, configuredEnv);
    for (const [path, body] of [
      ['/member/charges/99/checkout', {}],
      ['/member/events/42/checkout', { memberQty: 1, guestQty: 0 }],
    ]) {
      const response = await fetch(root + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 500);
    }
    assert.equal(transactions, 2);
    assert.equal(authReads, 2);
    const setup = await fetch(root + '/member/card/setup', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ consent: true, consentVersion: 'annual-card-v2' }) });
    assert.equal(setup.status, 503, 'la suscripción permanece deshabilitada aun en pruebas locales');
    assert.equal(authReads, 3);
    assert.equal(transactions, 2);
    assert.equal(networkRequests, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = oldExecute; db.getConnection = oldGetConnection;
    http.request = oldHttpRequest; https.request = oldHttpsRequest;
    for (const name of envNames) {
      if (oldEnv[name] === undefined) delete process.env[name]; else process.env[name] = oldEnv[name];
    }
  }
});

test('el webhook exige firma válida y cuerpo original antes de abrir una transacción', async t => {
  await withWebhook(t, async fake => {
    let transactions = 0;
    db.getConnection = async () => { transactions++; throw new Error('No debe llegar a BD'); };
    const payload = JSON.stringify({ id: 'evt_fake', type: 'checkout.session.completed', livemode: false, data: { object: session('charge') } });
    const stripe = new Stripe('sk_test_local_fake_not_real');
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
    for (const [body, header] of [
      [Buffer.from(payload), undefined],
      [Buffer.from(payload), 'invalid'],
      [Buffer.from(payload + ' '), signature],
      [{}, signature],
    ]) {
      let status = 200;
      const res = { status(value) { status = value; return this; }, json() { return this; } };
      await webhookHandler({ body, get: () => header }, res);
      assert.equal(status, 400);
      assert.equal(transactions, 0);
      assert.deepEqual(fake.state.events, []);
    }
  });
});

test('un webhook real firmado se rechaza antes de modificar la base', async t => {
  await withWebhook(t, async fake => {
    let transactions = 0;
    const getConnection = db.getConnection;
    db.getConnection = async () => { transactions++; return getConnection(); };
    const previous = structuredClone(fake.state);
    const result = await signedWebhook('evt_live', 'checkout.session.completed', session('ticket'), true);
    assert.equal(result.status, 503);
    assert.equal(transactions, 0);
    assertUnchanged(fake, previous, 'evento de producción');
  });
});

test('checkout anual heredado nunca acredita 20 € ni 20,45 €, incluido el año exento', async t => {
  await withWebhook(t, async fake => {
    for (const year of [2026, 2027]) {
      for (const cents of [2000, 2045]) {
        for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
          'checkout.session.async_payment_failed', 'checkout.session.expired']) {
          fake.state.charge = { id: 99, family_id: 15, kind: 'annual', year,
            amount_cents: 2000, due_date_iso: `${year}-01-01`, status: 'pending' };
          fake.state.payments[0].amount_cents = cents;
          const s = session('charge');
          s.amount_total = cents;
          if (type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed') {
            s.payment_status = 'unpaid';
          }
          const before = structuredClone(fake.state);
          const result = await signedWebhook(`evt_legacy_${year}_${cents}_${type}`, type, s);
          assert.equal(result.status, 500, `${year}, ${cents}, ${type}`);
          assertUnchanged(fake, before, `${year}, ${cents}, ${type}`);
        }
      }
    }
  });
});

for (const kind of ['charge', 'ticket']) {
  for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded']) {
    test(`${kind}: ${type} acepta exclusivamente la sesión completa correlacionada y es idempotente`, async t => {
      await withWebhook(t, async fake => {
        const s = session(kind);
        assert.equal((await signedWebhook('evt_good', type, s)).status, 200);
        const item = kind === 'ticket' ? fake.state.order : fake.state.charge;
        assert.equal(item.status, 'paid');
        const record = fake.state.payments.find(p => p.stripe_session_id === s.id);
        assert.equal(record.status, 'paid');
        assert.equal(kind === 'ticket' ? record.ticket_order_id : record.id, kind === 'ticket' ? 29 : 7);
        assert.equal((await signedWebhook('evt_good', type, s)).status, 200);
        assert.equal((await signedWebhook('evt_second', type, s)).status, 200);
        assert.equal(fake.state.payments.filter(p => p.stripe_session_id === s.id).length, 1);
        assert.equal(item.status, 'paid');
      });
    });

    test(`${kind}: ${type} rechaza modo, estado, referencia y datos contradictorios`, async t => {
      await withWebhook(t, async fake => {
        const cases = [
          ['modo suscripción', s => { s.mode = 'subscription'; }],
          ['modo ausente', s => { delete s.mode; }],
          ['estado open', s => { s.status = 'open'; }],
          ['estado expired', s => { s.status = 'expired'; }],
          ['estado ausente', s => { delete s.status; }],
          ['referencia ausente', s => { delete s.client_reference_id; }],
          ['referencia nula', s => { s.client_reference_id = null; }],
          ['referencia con identificador distinto', s => { s.client_reference_id = kind === 'ticket' ? 'ticket:30' : 'charge-payment:8'; }],
          ['referencia con prefijo distinto', s => { s.client_reference_id = kind === 'ticket' ? 'charge-payment:29' : 'ticket:7'; }],
          ['referencia no canónica', s => { s.client_reference_id = kind === 'ticket' ? 'ticket:029' : 'charge-payment:07'; }],
          ['referencia al cargo en vez del pago', s => { s.client_reference_id = kind === 'ticket' ? 'ticket:42' : 'charge-payment:99'; }],
          ['id ausente', s => { delete s.id; }],
          ['sesión diferente de la persistida', s => { s.id = 'cs_test_other'; }],
          ['familia distinta en metadata', s => { s.metadata.family_id = '16'; }],
          ['familia inexistente en metadata', s => { s.metadata.family_id = '17'; }],
          [kind === 'ticket' ? 'evento distinto en metadata' : 'cargo distinto en metadata', s => {
            if (kind === 'ticket') s.metadata.event_id = '43'; else s.metadata.charge_id = '100';
          }],
          ['identificador de origen distinto en metadata', s => {
            if (kind === 'ticket') s.metadata.order_id = '30'; else s.metadata.payment_id = '8';
          }],
        ];
        for (const [label, change] of cases) {
          const before = structuredClone(fake.state);
          const s = session(kind); change(s);
          const result = await signedWebhook(`evt_bad_${label}`, type, s);
          assert.ok(result.status >= 400, `${label}: HTTP ${result.status}`);
          assertUnchanged(fake, before, label);
        }
      });
    });
  }

  test(`${kind}: expiración y fallo asíncrono no requieren estado complete`, async t => {
    for (const [type, status, expected] of [
      ['checkout.session.expired', 'expired', kind === 'ticket' ? 'expired' : 'failed'],
      ['checkout.session.expired', undefined, kind === 'ticket' ? 'expired' : 'failed'],
      ['checkout.session.async_payment_failed', undefined, kind === 'ticket' ? 'cancelled' : 'failed'],
    ]) {
      await withWebhook(t, async fake => {
        const s = session(kind); s.payment_status = 'unpaid';
        if (status === undefined) delete s.status; else s.status = status;
        assert.equal((await signedWebhook('evt_unsuccessful', type, s)).status, 200);
        assert.equal(kind === 'ticket' ? fake.state.order.status : fake.state.payments[0].status, expected);
        assert.equal(fake.state.charge.status, 'pending');
      });
    }
  });

  test(`${kind}: fallo o expiración contradictorios no liberan la operación`, async t => {
    await withWebhook(t, async fake => {
      for (const type of ['checkout.session.expired', 'checkout.session.async_payment_failed']) {
        for (const [label, change] of [
          ['referencia incorrecta', s => { s.client_reference_id = 'wrong'; s.payment_status = 'unpaid'; }],
          ['modo incorrecto', s => { s.mode = 'subscription'; s.payment_status = 'unpaid'; }],
          ['pago contradictorio', () => {}],
        ]) {
          const s = session(kind); change(s);
          const before = structuredClone(fake.state);
          assert.equal((await signedWebhook(`evt_${type}_${label}`, type, s)).status, 500, label);
          assertUnchanged(fake, before, label);
        }
      }
    });
  });

  test(`${kind}: webhook de pago antes de guardar la sesión se vincula por el ID originario`, async t => {
    await withWebhook(t, async fake => {
      if (kind === 'ticket') fake.state.order.stripe_session_id = null;
      else fake.state.payments[0].stripe_session_id = null;
      assert.equal((await signedWebhook('evt_early', 'checkout.session.completed', session(kind))).status, 200);
      assert.equal(kind === 'ticket' ? fake.state.order.status : fake.state.charge.status, 'paid');
      assert.equal(fake.state.payments.find(p => p.stripe_session_id === `cs_test_${kind}`).status, 'paid');
    });
  });

  test(`${kind}: checkout completo sin pago todavía no acredita`, async t => {
    await withWebhook(t, async fake => {
      const s = session(kind); s.payment_status = 'unpaid';
      assert.equal((await signedWebhook('evt_unpaid', 'checkout.session.completed', s)).status, 200);
      assert.equal(kind === 'ticket' ? fake.state.order.status : fake.state.charge.status, 'pending');
      assert.equal(fake.state.payments.filter(p => p.status === 'paid').length, 0);
      s.payment_status = 'paid';
      assert.equal((await signedWebhook('evt_paid', 'checkout.session.async_payment_succeeded', s)).status, 200);
      assert.equal(kind === 'ticket' ? fake.state.order.status : fake.state.charge.status, 'paid');
    });
  });

  test(`${kind}: importe o moneda incompatibles quedan en revisión sin acreditar`, async t => {
    for (const change of [s => { s.amount_total = 999; }, s => { s.currency = 'usd'; }]) {
      await withWebhook(t, async fake => {
        const s = session(kind); change(s);
        assert.equal((await signedWebhook('evt_mismatch', 'checkout.session.completed', s)).status, 200);
        assert.equal(kind === 'ticket' ? fake.state.order.status : fake.state.charge.status, kind === 'ticket' ? 'needs_review' : 'pending');
        const record = fake.state.payments.find(p => p.stripe_session_id === s.id);
        assert.equal(record.status, 'needs_review');
        assert.equal(fake.state.payments.filter(p => p.status === 'paid').length, 0);
      });
    }
  });
}

test('un pago de entradas tardío queda en revisión, no acredita entradas', async t => {
  await withWebhook(t, async fake => {
    fake.state.order.live_reservation = 0;
    assert.equal((await signedWebhook('evt_late', 'checkout.session.completed', session('ticket'))).status, 200);
    assert.equal(fake.state.order.status, 'needs_review');
    assert.equal(fake.state.payments.find(p => p.ticket_order_id === 29).status, 'needs_review');
  });
});

test('una clave de producción bloquea incluso el webhook sintético antes de acceder a la base', async t => {
  await withWebhook(t, async fake => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_do_not_use';
    const result = await signedWebhook('evt_blocked', 'checkout.session.completed', session('ticket'));
    assert.equal(result.status, 503);
    assert.match(result.body.error, /cobros reales están deshabilitados hasta completar la conciliación/i);
    assert.deepEqual(fake.state.events, []);
    assert.equal(fake.state.order.status, 'pending');
  });
});

test.after(async () => { await db.end(); });
