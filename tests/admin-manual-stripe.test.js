import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import db from '../server/lib/db.js';
import { createAdminManualStripeRouter } from '../server/routes/admin-manual-stripe.js';

const path = '/admin/stripe-manual/intents';
const body = { paymentIntentId: 'pi_Synthetic123', currency: 'eur', amountCents: 2045, confirmedInStripe: true };
const ref = 'A'.repeat(43);
// Valores de contrato, sin datos personales ni acceso a Stripe.
const consentVersion = 'stripe-manual-subscription-v1';
const consentText = 'Autorizo que, desde 2027, Stripe realice un cargo de 20,45 € al confirmar el pago en la pasarela y renueve el cobro cada 12 meses. Esta autorización no confirma que la suscripción esté configurada ni que se haya efectuado un cargo.';
const copy = value => structuredClone(value);

function initialState() {
  return {
    families: [{ id: '2', status: 'active', stripe_subscription_id: null, address: 'Domicilio ficticio' }],
    charges: [{ id: '3', family_id: '2', kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000 }],
    intents: [{ id: '4', reference: ref, family_id: '2', user_id: '5', charge_id: '3', mode: 'payment', state: 'open',
      consent_version: consentVersion, consent_text: consentText, consented_at_utc: '2027-01-01 00:00:00',
      stripe_payment_intent_id: null, stripe_subscription_id: null, created_at_utc: '2027-01-01 00:00:00' }],
    attempts: [], payments: [], audit: [],
  };
}
function dbError(code = 'ER_NO_SUCH_TABLE') {
  return Object.assign(new Error('SQL secreto y datos personales ficticios'), { code });
}
function harness(options = {}) {
  const state = options.state || initialState();
  const calls = { auth: 0, listSql: [], getConnection: 0, sql: [], writes: [], commits: 0, rollbacks: 0, releases: 0, destroys: 0 };
  const old = { execute: db.execute, getConnection: db.getConnection, poolGetConnection: db.pool.getConnection };
  db.pool.getConnection = () => { throw new Error('Conexión real prohibida'); };
  db.execute = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, family_id, role, active FROM users')) {
      calls.auth++;
      if (options.authError) throw dbError();
      return [[{ id: 7, family_id: null, role: options.role || 'admin', active: options.inactive ? 0 : 1 }]];
    }
    if (s.includes('FROM stripe_manual_intents m JOIN families')) {
      calls.listSql.push(s);
      if (options.listError) throw dbError();
      return [state.intents.map(i => ({ ...i, family_address: 'Domicilio ficticio', user_name: 'Nombre ficticio',
        card_number: '4111111111111111', stripe_payment_intent_id: 'pi_NOMOSTRAR' }))];
    }
    throw new Error(`Consulta inesperada: ${s}`);
  };
  db.getConnection = async () => {
    calls.getConnection++;
    if (options.connectionError) throw dbError();
    let work;
    return {
      async beginTransaction() { if (options.beginError) throw dbError(); work = copy(state); },
      async execute(sql, args = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        calls.sql.push({ sql: s, args: copy(args) });
        if (options.failSql && s.includes(options.failSql)) throw dbError(options.failCode);
        if (s.startsWith('SELECT CAST(family_id AS CHAR)') && s.includes('FROM stripe_manual_intents WHERE')) {
          const found = work.intents.filter(i => i.id === args[0]);
          return [found.map(i => ({ family_id: options.lookupFamily || i.family_id, charge_id: i.charge_id }))];
        }
        if (s === 'SELECT id, role, active FROM users WHERE id = ? FOR UPDATE') return [[{ id: 7, role: 'admin', active: 1, ...(options.lockedAdmin || {}) }]];
        if (s.startsWith('SELECT CAST(id AS CHAR) AS id, status') && s.includes('FROM families')) return [work.families.filter(f => f.id === args[0])];
        if (s.startsWith('SELECT CAST(id AS CHAR) AS id, CAST(family_id AS CHAR)') && s.includes('FROM charges')) return [work.charges.filter(c => c.id === args[0])];
        if (s.includes('FROM subscription_attempts')) return [work.attempts.filter(a => a.family_id === args[0] || (args[1] != null && a.stripe_subscription_id === args[1]))];
        if (s.includes('FROM stripe_manual_intents WHERE id = ? OR')) return [work.intents.filter(i => i.id === args[0] || i.stripe_payment_intent_id === args[1] ||
          (args[2] != null && i.stripe_subscription_id === args[2]) || (i.charge_id === args[4] && ['open', 'reconciled', 'needs_review'].includes(i.state)) ||
          (i.family_id === args[5] && ['open', 'needs_review'].includes(i.state)))];
        if (s.includes('FROM information_schema.STATISTICS')) return [options.uniqueIndex ? [{ INDEX_NAME: 'uq_family_subscription' }] : []];
        if (s.includes('FROM payments WHERE')) return [work.payments.filter(p => p.charge_id === args[0] || p.stripe_payment_intent_id === args[1])];
        calls.writes.push({ sql: s, args: copy(args) });
        if (options.duplicateOn && s.includes(options.duplicateOn)) throw dbError('ER_DUP_ENTRY');
        if (s.startsWith('INSERT INTO payments')) {
          work.payments.push({ family_id: args[0], charge_id: args[1], amount_cents: 2045, provider: 'stripe', status: 'paid', stripe_payment_intent_id: args[2], reference: args[3] });
          return [{ affectedRows: 1 }];
        }
        if (s.startsWith('UPDATE charges SET')) {
          const c = work.charges.find(c => c.id === args[2] && c.status === 'pending');
          if (!c) return [{ affectedRows: 0 }];
          Object.assign(c, { status: 'paid', paid_reference: args[0], marked_by: args[1] });
          return [{ affectedRows: 1 }];
        }
        if (s.startsWith('UPDATE families SET')) {
          const f = work.families.find(f => f.id === args[1] && f.stripe_subscription_id == null);
          if (!f) return [{ affectedRows: 0 }];
          f.stripe_subscription_id = args[0]; return [{ affectedRows: 1 }];
        }
        if (s.startsWith('UPDATE stripe_manual_intents SET')) {
          const i = work.intents.find(i => i.id === args[2] && i.state === 'open');
          if (!i) return [{ affectedRows: 0 }];
          Object.assign(i, { state: 'reconciled', stripe_payment_intent_id: args[0], stripe_subscription_id: args[1], reconciled_at_utc: 'synthetic utc' });
          return [{ affectedRows: 1 }];
        }
        if (s.startsWith('INSERT INTO audit_log')) { work.audit.push({ user_id: args[0], id: args[1], details: args[2] }); return [{ affectedRows: 1 }]; }
        throw new Error(`Sentencia inesperada: ${s}`);
      },
      async commit() {
        calls.commits++;
        // Simula tanto un COMMIT normal como uno aplicado cuya respuesta se perdió.
        for (const key of Object.keys(work)) state[key] = work[key];
        if (options.commitError) throw dbError('PROTOCOL_CONNECTION_LOST');
      },
      async rollback() { calls.rollbacks++; if (options.rollbackError) throw dbError(); },
      release() { calls.releases++; },
      destroy() { calls.destroys++; },
    };
  };
  const router = options.defaultFactory ? createAdminManualStripeRouter() : createAdminManualStripeRouter({ enabled: options.enabled ?? true });
  function request(url = path, { method = 'GET', data, auth = true } = {}) {
    // Express se ejecuta directamente contra objetos sintéticos; no se abre
    // socket, servidor HTTP, conexión de BD ni servicio de Stripe.
    return new Promise((resolve, reject) => {
      const req = { method, url, originalUrl: url, headers: {}, body: data,
        session: auth ? { userId: 7, destroy(cb) { cb(); } } : {} };
      const res = {
        statusCode: 200, headers: {},
        set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
        status(code) { this.statusCode = code; return this; },
        json(value) { resolve({ status: this.statusCode, headers: this.headers, body: value }); return this; },
      };
      try { router.handle(req, res, err => reject(err || new Error('Ruta no encontrada'))); } catch (e) { reject(e); }
    });
  }
  return { state, calls, request, restore() { db.execute = old.execute; db.getConnection = old.getConnection; db.pool.getConnection = old.poolGetConnection; } };
}
async function run(options, fn) {
  const h = harness(options);
  try { await fn(h); } finally { h.restore(); }
}
const confirm = (h, data = body, id = '4') => h.request(`${path}/${id}/confirm`, { method: 'POST', data });
function noStore(response) { assert.match(response.headers['cache-control'], /no-store/); }
function noLeak(response) {
  assert.doesNotMatch(JSON.stringify(response.body), /SQL secreto|datos personales ficticios|4111111111111111|SECRETO/);
}

test('importar el creador para sus constantes no realiza consultas ni conexiones', async () => {
  const old = { execute: db.execute, getConnection: db.getConnection, poolGetConnection: db.pool.getConnection, connect: net.Socket.prototype.connect };
  let accesses = 0;
  const blocked = () => { accesses++; throw new Error('E/S prohibida durante importación sintética'); };
  db.execute = blocked; db.getConnection = blocked; db.pool.getConnection = blocked; net.Socket.prototype.connect = blocked;
  try {
    // El sufijo fuerza una nueva evaluación del módulo; db y auth ya son las
    // mismas dependencias compartidas de la ruta administrativa.
    const creator = await import('../server/routes/manual-stripe-intents.js?synthetic-import-test');
    assert.equal(creator.MANUAL_SUBSCRIPTION_CONSENT_VERSION, consentVersion);
    assert.equal(creator.MANUAL_SUBSCRIPTION_CONSENT_TEXT, consentText);
    assert.equal(accesses, 0);
  } finally {
    db.execute = old.execute; db.getConnection = old.getConnection; db.pool.getConnection = old.poolGetConnection; net.Socket.prototype.connect = old.connect;
  }
});

test('cierre por defecto y opt-in estricto: 503 sin acceso a base, tampoco para autenticar', async () => {
  for (const options of [{ defaultFactory: true }, { enabled: false }, { enabled: 'true' }]) await run(options, async h => {
    for (const response of [await h.request(path, { auth: false }), await confirm(h)]) { assert.equal(response.status, 503); noStore(response); }
    assert.equal(h.calls.auth, 0); assert.equal(h.calls.getConnection, 0);
  });
});

test('se requiere administrador activo y los errores de autenticación son privados y no-store', async () => {
  await run({}, async h => {
    const r = await h.request(path, { auth: false }); assert.equal(r.status, 401); noStore(r); assert.equal(h.calls.auth, 0); assert.equal(h.calls.listSql.length, 0);
  });
  for (const [options, status] of [[{ role: 'member' }, 403], [{ inactive: true }, 401], [{ authError: true }, 503]]) await run(options, async h => {
    const list = await h.request(); assert.equal(list.status, status); noStore(list); noLeak(list); assert.equal(h.calls.listSql.length, 0);
    assert.doesNotMatch(JSON.stringify(list.body), /consent|Autorizo/);
    const r = await confirm(h); assert.equal(r.status, status); noStore(r); noLeak(r); assert.equal(h.calls.getConnection, 0);
  });
});

test('el listado solo proyecta datos necesarios, y no publica suscripción antes de conciliar', async () => {
  const state = initialState();
  state.intents.push({ ...state.intents[0], id: '6', state: 'reconciled', stripe_subscription_id: 'sub_Valid123' });
  state.intents.push({ ...state.intents[0], id: '8', mode: 'subscription' });
  state.intents.push({ ...state.intents[0], id: '9', mode: 'subscription', state: 'reconciled' });
  state.intents[0].consent_text = 'SECRETO';
  state.intents[0].stripe_subscription_id = 'sub_NotPublic';
  await run({ state }, async h => {
    const r = await h.request(); assert.equal(r.status, 200); noStore(r); noLeak(r);
    assert.deepEqual(Object.keys(r.body.intents[0]).sort(), ['id', 'reference', 'family_id', 'family_address', 'user_name', 'charge_id', 'mode', 'state', 'created_at_utc', 'stripe_subscription_id'].sort());
    assert.equal(r.body.intents[0].stripe_subscription_id, null);
    assert.equal(r.body.intents[1].stripe_subscription_id, 'sub_Valid123');
    for (const row of r.body.intents.slice(0, 2)) for (const key of ['consent_version', 'consent_text', 'consented_at_utc']) assert.equal(Object.hasOwn(row, key), false);
    for (const row of r.body.intents.slice(2)) {
      assert.equal(row.consent_version, consentVersion); assert.equal(row.consent_text, consentText); assert.equal(row.consented_at_utc, '2027-01-01 00:00:00');
      assert.deepEqual(Object.keys(row).sort(), ['id', 'reference', 'family_id', 'family_address', 'user_name', 'charge_id', 'mode', 'state', 'created_at_utc', 'stripe_subscription_id', 'consent_version', 'consent_text', 'consented_at_utc'].sort());
    }
    for (const key of ['consent_version', 'consent_text', 'consented_at_utc']) assert.match(h.calls.listSql[0], new RegExp(`CASE WHEN m.mode = 'subscription' THEN m.${key} ELSE NULL END AS ${key}`));
    assert.equal(JSON.stringify(r.body).includes('pi_NOMOSTRAR'), false);
  });
  await run({ listError: true }, async h => { const r = await h.request(); assert.equal(r.status, 503); noStore(r); noLeak(r); });
  const invalid = initialState(); invalid.intents[0].reference = 'referencia no opaca';
  await run({ state: invalid }, async h => {
    const r = await h.request(); assert.equal(r.status, 503); assert.doesNotMatch(JSON.stringify(r.body), /referencia no opaca/); noStore(r);
  });
  const malformed = initialState(); Object.assign(malformed.intents[0], { mode: 'subscription', consent_text: { secret: 'SECRETO' }, consent_version: undefined, consented_at_utc: null });
  await run({ state: malformed }, async h => {
    const r = await h.request(); assert.equal(r.status, 200); noLeak(r); noStore(r);
    assert.deepEqual([r.body.intents[0].consent_text, r.body.intents[0].consent_version, r.body.intents[0].consented_at_utc], [null, null, null]);
  });
});

test('validación estricta de cuerpo, divisa, importe, confirmación y IDs; parámetros nunca son SQL', async () => {
  const variants = [null, [], {}, { ...body, unknown: 1 }, { ...body, confirmedInStripe: false }, { ...body, confirmedInStripe: 'true' },
    { ...body, amountCents: 2000 }, { ...body, amountCents: '2045' }, { ...body, amountCents: 2046 },
    { ...body, currency: 'EUR' }, { ...body, currency: 'usd' }, { ...body, paymentIntentId: 'pi_' },
    { ...body, paymentIntentId: "pi_X' OR 1=1" }, { ...body, paymentIntentId: 'pi_x\n' },
    { ...body, paymentIntentId: 'pi_' + 'a'.repeat(253) }, { ...body, paymentIntentId: 'sub_Valid' },
    { ...body, subscriptionId: 123 }, { ...body, subscriptionId: 'sub_X;DROP' }, JSON.parse('{"paymentIntentId":"pi_X","currency":"eur","amountCents":2045,"confirmedInStripe":true,"__proto__":{}}')];
  await run({}, async h => {
    for (const data of variants) { const r = await confirm(h, data); assert.equal(r.status, 400, JSON.stringify(data)); noStore(r); }
    for (const id of ['0', '01', '-1', '1%20OR%201%3D1', '18446744073709551616', '1.2']) {
      assert.equal((await confirm(h, body, id)).status, 400, id);
    }
    assert.equal(h.calls.getConnection, 0);
  });
  await run({}, async h => {
    const r = await confirm(h, { ...body, subscriptionId: 'sub_Valid' });
    assert.equal(r.status, 400); assert.equal(h.calls.writes.length, 0); assert.equal(h.calls.rollbacks, 1);
    for (const { sql } of h.calls.sql) assert.doesNotMatch(sql, /pi_Synthetic123|sub_Valid/);
  });
});

test('conflictos de familia, año, cargo, estado e intentos no realizan escrituras', async () => {
  const mutations = [
    s => { s.families[0].status = 'inactive'; },
    s => { s.families = []; },
    s => { s.charges[0].family_id = '999'; },
    s => { s.charges[0].year = 2026; },
    s => { s.charges[0].year = null; },
    s => { s.charges[0].kind = 'extra'; },
    s => { s.charges[0].status = 'paid'; },
    s => { s.charges[0].status = 'exempt'; },
    s => { s.charges[0].amount_cents = 2045; },
    s => { s.intents[0].state = 'reconciled'; },
    s => { s.intents[0].state = 'needs_review'; },
    s => { s.intents[0].state = 'cancelled'; },
    s => { s.intents[0].reference = 'referencia no opaca'; },
    s => { s.intents[0].stripe_payment_intent_id = 'pi_Already'; },
    s => { s.intents[0].stripe_subscription_id = 'sub_Already'; },
    s => { s.families[0].stripe_subscription_id = 'sub_Existing'; },
    s => { s.attempts.push({ id: '8', family_id: '2', stripe_subscription_id: null }); },
    s => { s.intents.push({ ...s.intents[0], id: '9' }); },
    s => { s.intents.push({ ...s.intents[0], id: '9', charge_id: '88', state: 'needs_review' }); },
    s => { s.payments.push({ id: '10', family_id: '2', charge_id: '3', status: 'failed', stripe_payment_intent_id: 'pi_Other' }); },
    s => { s.payments.push({ id: '10', family_id: '77', charge_id: '88', status: 'paid', stripe_payment_intent_id: body.paymentIntentId }); },
    s => { s.intents.push({ ...s.intents[0], id: '9', family_id: '99', charge_id: '88', state: 'reconciled', stripe_payment_intent_id: body.paymentIntentId }); },
  ];
  for (const mutate of mutations) {
    const state = initialState(); mutate(state); const before = copy(state);
    await run({ state }, async h => { const r = await confirm(h); assert.equal(r.status, 409, mutate.toString()); noStore(r);
      assert.equal(h.calls.writes.length, 0); assert.deepEqual(state, before); assert.equal(h.calls.rollbacks, 1); });
  }
});

test('conciliación de pago de 2045 céntimos y repetición idempotente como conflicto', async () => {
  await run({}, async h => {
    const r = await confirm(h); assert.equal(r.status, 200); noStore(r);
    assert.match(r.body.message, /confirmación manual/); assert.match(r.body.message, /no ha consultado Stripe/);
    assert.doesNotMatch(r.body.message, /verificad[oa]|comprobad[oa] (automáticamente|por (el sistema|la aplicación))/i);
    assert.deepEqual(h.state.payments[0], { family_id: '2', charge_id: '3', amount_cents: 2045, provider: 'stripe', status: 'paid', stripe_payment_intent_id: 'pi_Synthetic123', reference: `stripe-manual:${ref}` });
    assert.equal(h.state.charges[0].amount_cents, 2000); assert.equal(h.state.charges[0].status, 'paid');
    assert.equal(h.state.intents[0].state, 'reconciled'); assert.equal(h.state.intents[0].stripe_payment_intent_id, body.paymentIntentId);
    assert.equal(h.state.audit[0].id, '4'); assert.equal(h.state.audit[0].user_id, 7); assert.doesNotMatch(h.state.audit[0].details, /pi_|Domicilio|Nombre|comisi/);
    const before = copy(h.state), writeCount = h.calls.writes.length;
    const retry = await confirm(h); assert.equal(retry.status, 409); assert.deepEqual(h.state, before); assert.equal(h.calls.writes.length, writeCount);
    const locks = h.calls.sql.filter(x => x.sql.includes('FOR UPDATE')).slice(0, 6).map(x => x.sql);
    assert.match(locks[0], /FROM families/); assert.match(locks[1], /FROM users/); assert.match(locks[2], /FROM charges/); assert.match(locks[3], /FROM subscription_attempts/);
    assert.match(locks[4], /FROM stripe_manual_intents/); assert.match(locks[5], /FROM payments/);
    assert.equal(h.calls.commits, 1); assert.equal(h.calls.rollbacks, 1);
  });
});

test('revocación administrativa antes del bloqueo impide la conciliación', async () => {
  for (const lockedAdmin of [{ active: 0 }, { role: 'member' }, { id: 8 }]) await run({ lockedAdmin }, async h => {
    const before = copy(h.state);
    const response = await confirm(h);
    assert.equal(response.status, 409); assert.deepEqual(h.state, before); assert.equal(h.calls.writes.length, 0);
  });
});

test('identificadores BIGINT unsigned se conservan sin perder precisión', async () => {
  const state = initialState(); state.intents[0].id = '18446744073709551615';
  await run({ state }, async h => {
    const r = await confirm(h, body, state.intents[0].id);
    assert.equal(r.status, 200);
    assert.equal(h.state.audit[0].id, '18446744073709551615');
  });
});

test('suscripción requiere ID e índice único completo de familia; no inventa renovaciones ni cancelaciones', async () => {
  const state = initialState(); state.intents[0].mode = 'subscription';
  await run({ state }, async h => {
    assert.equal((await confirm(h)).status, 400);
    const r = await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' });
    assert.equal(r.status, 503); assert.equal(state.families[0].stripe_subscription_id, null); assert.equal(h.calls.writes.length, 0);
    const sql = h.calls.sql.find(x => x.sql.includes('information_schema.STATISTICS')).sql;
    assert.match(sql, /COUNT\(\*\) = 1/); assert.match(sql, /MIN\(NON_UNIQUE\) = 0/); assert.match(sql, /MAX\(SUB_PART\) IS NULL/);
  });
  const state2 = initialState(); state2.intents[0].mode = 'subscription';
  await run({ state: state2, uniqueIndex: true }, async h => {
    const r = await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' }); assert.equal(r.status, 200);
    assert.equal(state2.families[0].stripe_subscription_id, 'sub_Synthetic123');
    assert.equal(state2.intents[0].stripe_subscription_id, 'sub_Synthetic123');
    assert.equal(state2.payments[0].amount_cents, 2045);
    assert.equal(state2.payments.length, 1); assert.equal(state2.attempts.length, 0);
  });
  const state3 = initialState(); state3.intents[0].mode = 'subscription'; state3.families[0].stripe_subscription_id = 'sub_Different';
  await run({ state: state3, uniqueIndex: true }, async h => {
    assert.equal((await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' })).status, 409); assert.equal(h.calls.writes.length, 0);
  });
  const state4 = initialState(); state4.intents[0].mode = 'subscription';
  state4.attempts.push({ id: '9', family_id: '99', stripe_subscription_id: 'sub_Synthetic123' });
  await run({ state: state4, uniqueIndex: true }, async h => {
    assert.equal((await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' })).status, 409); assert.equal(h.calls.writes.length, 0);
  });
  for (const field of ['consent_version', 'consent_text', 'consented_at_utc']) {
    const invalid = initialState(); invalid.intents[0].mode = 'subscription'; invalid.intents[0][field] = null;
    await run({ state: invalid, uniqueIndex: true }, async h => {
      assert.equal((await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' })).status, 409);
      assert.equal(h.calls.writes.length, 0);
    });
  }
});

test('suscripción exige exactamente el par de texto y versión admitido y fecha UTC válida bajo bloqueo', async () => {
  const mutations = [
    ['consent_version', ''], ['consent_version', '   '], ['consent_version', 'otra-versión'], ['consent_version', `${consentVersion} `],
    ['consent_text', ''], ['consent_text', '\n \t'], ['consent_text', 'Texto distinto'], ['consent_text', `${consentText} `],
    ['consent_text', consentText.replace('20,45', '20,00')], ['consent_text', consentText.normalize('NFD')],
    ['consented_at_utc', ''], ['consented_at_utc', '2027-02-30 12:00:00'], ['consented_at_utc', '0000-00-00 00:00:00'],
    ['consented_at_utc', '2027-01-01T00:00:00Z'], ['consented_at_utc', '2027-01-01 25:00:00'],
  ];
  for (const [field, value] of mutations) {
    const state = initialState(); Object.assign(state.intents[0], { mode: 'subscription', [field]: value }); const before = copy(state);
    await run({ state, uniqueIndex: true }, async h => {
      const r = await confirm(h, { ...body, subscriptionId: 'sub_Synthetic123' });
      assert.equal(r.status, 409, `${field}: ${value}`); noStore(r); noLeak(r);
      assert.equal(h.calls.writes.length, 0); assert.equal(h.calls.rollbacks, 1); assert.deepEqual(state, before);
      assert.ok(h.calls.sql.some(x => x.sql.includes('FROM stripe_manual_intents WHERE id = ? OR') && x.sql.includes('FOR UPDATE')));
    });
  }
});

test('tablas ausentes, errores y duplicados concurrentes se revierten sin difundir SQL', async () => {
  for (const options of [{ connectionError: true }, { failSql: 'FROM subscription_attempts' }, { failSql: 'FROM stripe_manual_intents WHERE id = ?' },
    { failSql: 'UPDATE charges SET' }, { failSql: 'INSERT INTO audit_log' }]) await run(options, async h => {
    const before = copy(h.state); const r = await confirm(h);
    assert.equal(r.status, 503); noLeak(r); noStore(r); assert.deepEqual(h.state, before);
    if (!options.connectionError) assert.equal(h.calls.rollbacks, 1);
  });
  await run({ duplicateOn: 'INSERT INTO payments' }, async h => {
    const before = copy(h.state); const r = await confirm(h); assert.equal(r.status, 409); assert.deepEqual(h.state, before); assert.equal(h.calls.rollbacks, 1);
  });
  await run({ failSql: 'UPDATE charges SET', rollbackError: true }, async h => {
    assert.equal((await confirm(h)).status, 503); assert.equal(h.calls.destroys, 1); assert.equal(h.calls.releases, 0);
  });
  await run({ beginError: true }, async h => {
    assert.equal((await confirm(h)).status, 503); assert.equal(h.calls.destroys, 1); assert.equal(h.calls.releases, 0);
  });
});

test('COMMIT de resultado incierto: 503, aviso de no repetir y destrucción sin rollback', async () => {
  await run({ commitError: true }, async h => {
    const r = await confirm(h); assert.equal(r.status, 503); noStore(r); noLeak(r); assert.match(r.body.error, /incierto/i); assert.match(r.body.error, /No repita/i);
    assert.equal(h.calls.commits, 1); assert.equal(h.calls.rollbacks, 0); assert.equal(h.calls.destroys, 1); assert.equal(h.calls.releases, 0);
    // En este doble el servidor sí aplicó el commit, pese a perderse la respuesta.
    assert.equal(h.state.payments.length, 1); assert.equal(h.state.intents[0].state, 'reconciled');
  });
});

test.after(async () => { await db.end(); });
