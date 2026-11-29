import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import express from 'express';

// No se hereda ninguna URL de la instalación; tampoco se permite abrir el pool.
process.env.DATABASE_URL = 'mysql://synthetic:synthetic@127.0.0.1:1/synthetic';
process.env.APP_ORIGIN = 'http://localhost:3333';
const { default: db } = await import('../server/lib/db.js');
const { default: router } = await import('../server/routes/core.js');
const clone = value => structuredClone(value);
const schema = 'synthetic';
const table = 'stripe_manual_intents';
const baseColumns = [
  { COLUMN_NAME: 'id', COLUMN_TYPE: 'bigint unsigned', IS_NULLABLE: 'NO' },
  { COLUMN_NAME: 'family_id', COLUMN_TYPE: 'bigint unsigned', IS_NULLABLE: 'NO' },
  { COLUMN_NAME: 'charge_id', COLUMN_TYPE: 'bigint unsigned', IS_NULLABLE: 'NO' },
  { COLUMN_NAME: 'mode', COLUMN_TYPE: "enum('payment','subscription')", IS_NULLABLE: 'NO' },
  { COLUMN_NAME: 'state', COLUMN_TYPE: "enum('open','reconciled','needs_review','cancelled')", IS_NULLABLE: 'NO' },
  { COLUMN_NAME: 'stripe_payment_intent_id', COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'YES' },
  { COLUMN_NAME: 'stripe_subscription_id', COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'YES' },
];
function missing(name = table, dbName = schema, locale = 'en') {
  return Object.assign(new Error('Error SQL sintético privado'), {
    code: 'ER_NO_SUCH_TABLE', errno: 1146, sqlState: '42S02',
    sqlMessage: locale === 'es' ? `Tabla '${dbName}.${name}' no existe` : `Table '${dbName}.${name}' doesn't exist`,
  });
}
function sqlError(code = 'ER_TABLEACCESS_DENIED_ERROR') {
  return Object.assign(new Error('Error SQL sintético privado'), { code });
}
function initial() {
  return {
    families: [{ id: 2, stripe_subscription_id: null }, { id: 9, stripe_subscription_id: null }],
    charges: [{ id: 3, family_id: 2, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000 }],
    subscriptionAttempts: [], intents: [], payments: [], audit: [], bankReferences: [],
  };
}
function harness(options = {}) {
  const state = options.state || initial();
  const calls = { sql: [], events: [], writes: [], bankWrites: [], auth: 0 };
  const saved = { execute: db.execute, getConnection: db.getConnection, poolGetConnection: db.pool.getConnection };
  const activeSchema = options.database === undefined ? schema : options.database;
  let work, familyLocked = false;
  let tableExists = options.tableExists !== false;
  const object = () => ({ TABLE_SCHEMA: activeSchema, TABLE_NAME: table, TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB', ...options.object });
  db.pool.getConnection = () => { throw new Error('Se prohíbe cualquier conexión real'); };
  db.execute = async (sql, args = []) => {
    assert.match(sql, /^SELECT id, family_id, role, active FROM users/);
    calls.auth++;
    return [[{ id: 7, family_id: null, role: options.role || 'admin', active: 1 }]];
  };
  db.getConnection = async () => ({
    async beginTransaction() {
      calls.events.push('begin');
      if (options.beginError) throw sqlError('PROTOCOL_CONNECTION_LOST');
      work = clone(state);
    },
    async execute(sql, args = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      calls.sql.push({ sql: s, args: clone(args) });
      if (options.fail && s.includes(options.fail.sql)) throw options.fail.error;
      if (s === 'SELECT CAST(family_id AS CHAR) AS family_id FROM charges WHERE id = ?') return [work.charges.filter(c => c.id === args[0]).map(c => ({ family_id: String(c.family_id) }))];
      if (s.includes('FROM families WHERE id = ? FOR UPDATE')) {
        if (options.beforeFamilyLock) {
          options.beforeFamilyLock(state);
          work = clone(state); // SELECT FOR UPDATE reads the latest committed row.
        }
        familyLocked = true; calls.events.push('family-lock');
        return [work.families.filter(f => String(f.id) === String(args[0]))];
      }
      if (s === 'SELECT id, role, active FROM users WHERE id = ? FOR UPDATE') {
        assert.equal(familyLocked, true);
        return [options.lockedAdmin === null ? [] : [{ id: 7, role: 'admin', active: 1, ...options.lockedAdmin }]];
      }
      if (s.includes('FROM charges WHERE id = ? FOR UPDATE')) {
        return [work.charges.filter(c => c.id === args[0]).map(c => ({ ...c, family_id: String(c.family_id) }))];
      }
      if (s.includes('FROM subscription_attempts')) return [work.subscriptionAttempts.filter(a => String(a.family_id) === String(args[0]))];
      if (s === 'SELECT DATABASE() AS schema_name') return [[{ schema_name: activeSchema }]];
      if (s.includes('FROM stripe_manual_intents WHERE')) {
        assert.equal(familyLocked, true);
        if (options.intentError) throw options.intentError;
        if (!tableExists) throw missing(table, activeSchema, options.locale);
        const selected = work.intents.filter(i => String(i.charge_id) === String(args[0]) || (args[2] === 1 && String(i.family_id) === String(args[1])));
        const rows = selected.map(i => ({ ...i,
          id: s.includes('CAST(id AS CHAR)') && i.id != null ? String(i.id) : i.id,
          family_id: s.includes('CAST(family_id AS CHAR)') && i.family_id != null ? String(i.family_id) : i.family_id,
          charge_id: s.includes('CAST(charge_id AS CHAR)') && i.charge_id != null ? String(i.charge_id) : i.charge_id,
        }));
        return [options.intentRows ? options.intentRows(rows) : rows];
      }
      if (s === 'SELECT reference_hash FROM manual_bank_references LIMIT 0 FOR UPDATE') return [[]];
      if (s.includes('FROM information_schema.TABLES') && s.includes("TABLE_NAME = 'manual_bank_references'")) return [[options.bankTable || { engine: 'InnoDB', table_type: 'BASE TABLE' }]];
      if (s.includes('FROM information_schema.COLUMNS') && s.includes("TABLE_NAME = 'manual_bank_references'")) return [[options.bankColumn || { column_type: 'binary(32)', is_nullable: 'NO' }]];
      if (s.includes('FROM information_schema.STATISTICS') && s.includes("TABLE_NAME = 'manual_bank_references'")) return [[options.bankIndex || { column_name: 'reference_hash', seq_in_index: 1, sub_part: null, non_unique: 0 }]];
      if (s.startsWith('INSERT INTO manual_bank_references')) {
        const hash = Buffer.from(args[0]).toString('hex');
        calls.bankWrites.push({ hash, target_type: args[1], target_id: String(args[2]) });
        if (work.bankReferences.some(row => row.hash === hash)) throw sqlError('ER_DUP_ENTRY');
        work.bankReferences.push({ hash, target_type: args[1], target_id: String(args[2]) });
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('SELECT target_type, CAST(target_id AS CHAR) AS target_id FROM manual_bank_references')) {
        return [work.bankReferences.filter(row => row.hash === Buffer.from(args[0]).toString('hex'))];
      }
      if (s === "SELECT reference FROM payments WHERE provider = 'manual' AND reference IS NOT NULL") return [work.payments.filter(p => p.provider === 'manual' && p.reference != null)];
      if (s === 'SELECT CAST(id AS CHAR) AS id, paid_reference FROM charges WHERE paid_reference IS NOT NULL') return [work.charges.filter(c => c.paid_reference != null).map(c => ({ id: String(c.id), paid_reference: c.paid_reference }))];
      if (s.includes('FROM information_schema.TABLES')) {
        assert.deepEqual(args, [activeSchema, table]);
        if (options.appearOnMetadata) tableExists = true;
        const objects = tableExists ? [object()] : [];
        if (options.afterMetadata) options.afterMetadata({ state, calls, isFamilyLocked: () => familyLocked, createTable: () => { tableExists = true; } });
        return [objects];
      }
      if (s.includes('FROM information_schema.COLUMNS')) {
        assert.deepEqual(args, [activeSchema, table]);
        return [clone(options.columns || baseColumns)];
      }
      if (s.includes('FROM payments WHERE')) return [work.payments.filter(p => p.charge_id === args[0] && p.provider === 'stripe' && ['pending', 'paid', 'needs_review'].includes(p.status))];
      calls.writes.push({ sql: s, args: clone(args) });
      if (s.startsWith('UPDATE charges SET')) {
        Object.assign(work.charges.find(c => c.id === args[2]), { status: 'paid', paid_reference: args[0], marked_by: args[1] });
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('INSERT INTO payments')) {
        work.payments.push({ family_id: args[0], charge_id: args[1], amount_cents: args[2], provider: 'manual', status: 'paid', reference: args[3] });
        return [{ affectedRows: 1 }];
      }
      if (s.startsWith('INSERT INTO audit_log')) {
        work.audit.push({ user_id: args[0], action: args[1], entity_type: args[2], entity_id: args[3], details: args[4] });
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Consulta sintética inesperada: ${s}`);
    },
    async commit() {
      calls.events.push('commit');
      if (options.commitError !== 'not-applied') for (const key of Object.keys(work)) state[key] = work[key];
      familyLocked = false;
      if (options.commitError) throw sqlError('PROTOCOL_CONNECTION_LOST');
      options.afterCommit?.(state, calls);
    },
    async rollback() {
      calls.events.push('rollback');
      if (options.rollbackError) throw sqlError('PROTOCOL_CONNECTION_LOST');
      familyLocked = false;
    },
    release() { calls.events.push('release'); },
    destroy() { calls.events.push('destroy'); familyLocked = false; },
  });
  function request({ id = '3', reference = 'Transferencia sintética' } = {}) {
    return new Promise((resolve, reject) => {
      const url = `/admin/charges/${id}/mark-paid`;
      const req = Object.assign(Object.create(express.request), {
        method: 'POST', url, originalUrl: url, headers: { 'content-type': 'application/json' },
        body: { reference }, session: { userId: 7, destroy(cb) { cb(); } },
      });
      const res = {
        statusCode: 200,
        status(value) { this.statusCode = value; return this; },
        json(body) { resolve({ status: this.statusCode, body }); return this; },
        set() { return this; },
      };
      try {
        router.handle(req, res, error => {
          if (!error) return reject(new Error('Ruta sintética no encontrada'));
          resolve({ status: error.status || 500, error });
        });
      } catch (error) { reject(error); }
    });
  }
  function restore() { db.execute = saved.execute; db.getConnection = saved.getConnection; db.pool.getConnection = saved.poolGetConnection; }
  return { state, calls, request, restore };
}
async function run(options, fn) {
  const h = harness(options);
  try { await fn(h); } finally { h.restore(); }
}
function noMutation(h, before, result, status = 409) {
  assert.equal(result.status, status);
  assert.deepEqual(h.state, before);
  assert.equal(h.calls.events.includes('rollback'), true);
  assert.equal(h.calls.events.includes('commit'), false);
}
function intent({ id = 1, family_id = 2, charge_id = 3, mode = 'payment', state = 'open', stripe_subscription_id = null, stripe_payment_intent_id = null } = {}) {
  return { id, family_id, charge_id, mode, state, stripe_subscription_id, stripe_payment_intent_id };
}

test('operación previa con tabla compatible vacía: orden, cambios y auditoría', async () => {
  await run({}, async h => {
    const result = await h.request();
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.match(result.body.warning, /identificador de operación bancaria/);
    assert.equal(h.state.charges[0].status, 'paid');
    assert.deepEqual(h.state.payments, [{ family_id: '2', charge_id: 3, amount_cents: 2000, provider: 'manual', status: 'paid', reference: 'Transferencia sintética' }]);
    assert.equal(h.state.audit[0].action, 'manual_payment');
    const locks = h.calls.sql.filter(c => c.sql.includes('FOR UPDATE')).map(c => /FROM (\w+)/.exec(c.sql)[1]);
    assert.deepEqual(locks, ['families', 'users', 'charges', 'subscription_attempts', 'stripe_manual_intents', 'payments', 'manual_bank_references', 'manual_bank_references']);
    assert.equal(h.state.bankReferences.length, 1);
    assert.deepEqual(h.state.bankReferences[0], h.calls.bankWrites[0]);
    const query = h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE'));
    assert.deepEqual(query.args, [3, '2', 1]);
    assert.match(query.sql, /charge_id = \? OR \(family_id = \? AND \? = 1\) FOR UPDATE/);
    assert.deepEqual(h.calls.events, ['begin', 'family-lock', 'commit', 'release']);
  });
});

test('todos los estados del cargo bloquean: cancelación local y conciliación no cancelan el cobro externo', async () => {
  for (const mode of ['payment', 'subscription']) for (const state of ['open', 'needs_review', 'cancelled', 'reconciled', 'desconocido']) {
    const data = initial(); data.intents.push(intent({ mode, state })); const before = clone(data);
    await run({ state: data }, async h => {
      noMutation(h, before, await h.request());
      assert.equal(h.calls.writes.length, 0, `${mode}/${state}`);
      assert.equal(h.calls.sql.some(c => c.sql.includes('FROM payments WHERE')), false);
    });
  }
});

test('otra cuota: solo payment/reconciled sin suscripción permite el registro', async () => {
  for (const mode of ['payment', 'subscription', 'otro', null]) for (const state of ['open', 'needs_review', 'cancelled', 'reconciled', 'otro', null]) {
    const data = initial(); data.intents.push(intent({ charge_id: 88, mode, state })); const before = clone(data);
    await run({ state: data }, async h => {
      const result = await h.request();
      if (mode === 'payment' && state === 'reconciled') {
        assert.equal(result.status, 200);
        assert.equal(h.state.charges[0].status, 'paid');
        assert.equal(h.state.payments.length, 1);
        assert.equal(h.state.audit.length, 1);
        assert.deepEqual(h.state.intents, before.intents);
      } else {
        noMutation(h, before, result);
        assert.equal(h.calls.writes.length, 0, `${mode}/${state}`);
      }
    });
  }
  for (const subscriptionId of ['sub_sintetica', '']) {
    const data = initial(); data.intents.push(intent({ charge_id: 88, state: 'reconciled', stripe_subscription_id: subscriptionId }));
    const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
  const data = initial(); data.intents.push(intent({ family_id: 9, charge_id: 88 }));
  await run({ state: data }, async h => assert.equal((await h.request()).status, 200));
});

test('la cuota corriente y la anterior son cargos distintos; la excepción no impide cobros externos tardíos', async () => {
  for (const [targetYear, oldYear] of [[2029, 2028], [2028, 2029]]) {
    const data = initial();
    data.charges[0].year = targetYear;
    data.charges.push({ id: 88, family_id: 2, kind: 'annual', year: oldYear, status: 'paid', amount_cents: 2000 });
    data.intents.push(intent({ charge_id: 88, state: 'reconciled' }));
    await run({ state: data }, async h => {
      assert.equal((await h.request()).status, 200);
      assert.equal(h.state.charges.find(c => c.id === 3).status, 'paid');
      assert.equal(h.state.charges.find(c => c.id === 88).status, 'paid');
      assert.equal(h.state.payments.length, 1);
      assert.equal(h.state.audit.length, 1);
      const query = h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE'));
      assert.match(query.sql, /CAST\(charge_id AS CHAR\) AS charge_id/);
      const locks = h.calls.sql.filter(c => c.sql.includes('FOR UPDATE')).map(c => /FROM (\w+)/.exec(c.sql)[1]);
      assert.deepEqual(locks, ['families', 'users', 'charges', 'subscription_attempts', 'stripe_manual_intents', 'payments', 'manual_bank_references', 'manual_bank_references']);
    });
  }
});

test('se permiten dos o más intentos históricos inequívocos de cargos distintos', async () => {
  for (const count of [2, 3, 10]) {
    const data = initial();
    for (let n = 0; n < count; n++) {
      data.charges.push({ id: 88 + n, family_id: 2, kind: 'annual', year: 2027 + n, status: 'paid', amount_cents: 2000 });
      data.intents.push(intent({ id: 1 + n, charge_id: 88 + n, state: 'reconciled', stripe_payment_intent_id: `pi_Sintetico${n}` }));
    }
    data.charges[0].year = 2040;
    const before = clone(data);
    await run({ state: data }, async h => {
      assert.equal((await h.request()).status, 200);
      assert.equal(h.state.charges[0].status, 'paid');
      assert.deepEqual(h.state.charges.slice(1), before.charges.slice(1));
      assert.deepEqual(h.state.intents, before.intents);
      assert.equal(h.state.payments.length, 1);
      assert.equal(h.state.audit.length, 1);
    });
  }
});

test('con dos intentos históricos se mantienen los bloqueos de suscripción y pagos del cargo', async () => {
  for (const mutate of [
    s => { s.families[0].stripe_subscription_id = 'sub_sintetica'; },
    s => { s.subscriptionAttempts.push({ family_id: 2, state: 'cancelled' }); },
    s => { s.payments.push({ charge_id: 3, provider: 'stripe', status: 'pending' }); },
    s => { s.payments.push({ charge_id: 3, provider: 'stripe', status: 'needs_review' }); },
  ]) {
    const data = initial();
    data.intents.push(intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'reconciled' }));
    mutate(data);
    const before = clone(data);
    await run({ state: data }, async h => {
      noMutation(h, before, await h.request());
      assert.equal(h.calls.writes.length, 0);
      assert.equal(h.calls.bankWrites.length, 0);
    });
  }
});

test('filas contradictorias, y la misma cuota aunque sea de otra familia, bloquean', async () => {
  for (const rows of [
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'open' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'needs_review' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'cancelled' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'reconciled', mode: 'subscription' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'reconciled', stripe_subscription_id: 'sub_sintetica' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 3, state: 'reconciled' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 88, state: 'reconciled' })],
    [intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 1, charge_id: 89, state: 'reconciled' })],
    [intent({ charge_id: 88, state: 'reconciled', stripe_payment_intent_id: 'pi_Mismo' }), intent({ id: 2, charge_id: 89, state: 'reconciled', stripe_payment_intent_id: 'pi_Mismo' })],
    [intent({ family_id: 9, charge_id: 3, state: 'reconciled' })],
    [intent({ charge_id: null, state: 'reconciled' })],
    [intent({ charge_id: 'invalido', state: 'reconciled' })],
  ]) {
    const data = initial(); data.intents.push(...rows); const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
});

test('la excepción de varias filas falla cerrada si una identidad recibida es incierta', async () => {
  const corruptions = [
    row => { row.id = null; },
    row => { row.id = '0'; },
    row => { row.family_id = '9'; },
    row => { row.family_id = null; },
    row => { row.charge_id = null; },
    row => { row.charge_id = '089'; },
    row => { row.charge_id = '3'; },
  ];
  for (const corrupt of corruptions) {
    const data = initial();
    data.intents.push(intent({ charge_id: 88, state: 'reconciled' }), intent({ id: 2, charge_id: 89, state: 'reconciled' }));
    const before = clone(data);
    await run({ state: data, intentRows: rows => { corrupt(rows[1]); return rows; } }, async h => {
      noMutation(h, before, await h.request());
      assert.equal(h.calls.writes.length, 0);
    });
  }
});

test('la cuota anual de 2026 nunca se marca pagada aunque el registro heredado sea pendiente y positivo', async () => {
  for (const year of [2026, '2026']) for (const amount of [1, 2000]) {
    const data = initial(); Object.assign(data.charges[0], { year, amount_cents: amount });
    const before = clone(data);
    await run({ state: data }, async h => {
      noMutation(h, before, await h.request());
      assert.equal(h.calls.writes.length, 0);
      assert.equal(h.calls.bankWrites.length, 0);
      assert.match(h.calls.sql.find(c => c.sql.includes('FROM charges WHERE id = ? FOR UPDATE')).sql, /kind, year, status, amount_cents/);
      assert.equal(h.calls.sql.some(c => c.sql.includes('FROM stripe_manual_intents WHERE')), false);
    });
  }
  for (const [kind, year] of [['annual', 2025], ['annual', 2027], ['extra', 2026]]) {
    const data = initial(); Object.assign(data.charges[0], { kind, year });
    await run({ state: data }, async h => assert.equal((await h.request()).status, 200));
  }
});

test('cargo extra se protege por cargo sin bloquear por otros cargos de la misma familia', async () => {
  for (const row of [intent({ charge_id: 3 }), intent({ family_id: 9, charge_id: 3, state: 'cancelled' })]) {
    const data = initial(); data.charges[0].kind = 'extra'; data.intents.push(row); const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
  const data = initial(); data.charges[0].kind = 'extra'; data.intents.push(intent({ charge_id: 88, mode: 'subscription' }));
  data.subscriptionAttempts.push({ family_id: 2, state: 'open' }); data.families[0].stripe_subscription_id = 'sub_ficticia';
  await run({ state: data }, async h => {
    assert.equal((await h.request()).status, 200);
    assert.deepEqual(h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE')).args, [3, '2', 0]);
    assert.equal(h.calls.sql.some(c => c.sql.includes('FROM subscription_attempts')), false);
  });
});

test('suscripciones existentes e intentos heredados de cualquier estado bloquean cuotas anuales', async () => {
  for (const subscriptionId of ['sub_ficticia', '']) {
    const data = initial(); data.families[0].stripe_subscription_id = subscriptionId; const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
  for (const state of ['created', 'open', 'completed', 'expired', 'cancelled', 'needs_review']) {
    const data = initial(); data.subscriptionAttempts.push({ family_id: 2, state }); const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
});

test('pagos Stripe previos pendientes, cobrados o en revisión siguen bloqueando y la auditoría sigue siendo obligatoria', async () => {
  for (const status of ['pending', 'paid', 'needs_review']) {
    const data = initial(); data.payments.push({ charge_id: 3, provider: 'stripe', status }); const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request()));
  }
  for (const status of ['failed', 'refunded']) {
    const data = initial(); data.payments.push({ charge_id: 3, provider: 'stripe', status });
    await run({ state: data }, async h => assert.equal((await h.request()).status, 200));
  }
});

test('sin tabla: solo mensajes exactos en inglés o español y metadatos sin objeto permiten el pago', async () => {
  for (const locale of ['en', 'es']) for (const database of [schema, 'otra_Base-1']) {
    await run({ tableExists: false, locale, database }, async h => {
      assert.equal((await h.request()).status, 200);
      assert.equal(h.state.charges[0].status, 'paid');
      assert.equal(h.state.payments[0].provider, 'manual');
      assert.equal(h.state.audit.length, 1);
      assert.equal(h.calls.sql.filter(c => c.sql.includes('FROM information_schema.TABLES') && c.args[1] === table).length, 1);
      assert.equal(h.calls.sql.some(c => c.sql.includes('FROM information_schema.COLUMNS') && c.args[1] === table), false);
    });
    const data = initial(); data.payments.push({ charge_id: 3, provider: 'stripe', status: 'needs_review' }); const before = clone(data);
    await run({ state: data, tableExists: false, locale, database }, async h => noMutation(h, before, await h.request()));
  }
});

test('permisos, otro esquema o tabla, excepción incompleta, vista rota y errores de metadatos fallan cerrado', async () => {
  const badErrors = [
    sqlError(),
    ...['en', 'es'].flatMap(locale => [
      missing('otra_tabla', schema, locale), missing(table, 'otro_esquema', locale),
      missing(`${table}_copia`, schema, locale),
      Object.assign(missing(table, schema, locale), { code: undefined }),
      Object.assign(missing(table, schema, locale), { code: 'ER_TABLEACCESS_DENIED_ERROR' }),
      Object.assign(missing(table, schema, locale), { errno: undefined }),
      Object.assign(missing(table, schema, locale), { errno: '1146' }),
      Object.assign(missing(table, schema, locale), { errno: 1142 }),
      Object.assign(missing(table, schema, locale), { sqlState: undefined }),
      Object.assign(missing(table, schema, locale), { sqlState: 'HY000' }),
      Object.assign(missing(table, schema, locale), { sqlMessage: undefined }),
      Object.assign(missing(table, schema, locale), { sqlMessage: missing(table, schema, locale).sqlMessage + '.' }),
      Object.assign(missing(table, schema, locale), { sqlMessage: ' ' + missing(table, schema, locale).sqlMessage }),
      Object.assign(missing(table, schema, locale), { sqlMessage: missing(table, schema, locale).sqlMessage.toUpperCase() }),
      Object.assign(missing(table, schema, locale), { sqlMessage: missing(table, schema, locale).sqlMessage.replace(/'/g, '`') }),
    ]),
    Object.assign(missing(), { sqlMessage: 'vista rota' }),
    Object.assign(missing(), { sqlMessage: `La tabla '${schema}.${table}' no existe` }),
    Object.assign(missing(), { sqlMessage: `Tabla '${schema}.${table}' no existe\n` }),
    Object.assign(missing(), { sqlMessage: `Table '${schema}.${table}' doesn't exist in trigger` }),
    Object.assign(missing(), { sqlMessage: `Tabelle '${schema}.${table}' existiert nicht` }),
    Object.assign(missing(), { sqlMessage: `A tabela '${schema}.${table}' não existe` }),
  ];
  for (const intentError of badErrors) await run({ intentError }, async h => {
    const before = clone(h.state); noMutation(h, before, await h.request(), 500);
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.calls.sql.some(c => c.sql.includes('FROM information_schema.TABLES')), false);
  });
  for (const options of [
    { database: null },
    { tableExists: false, fail: { sql: 'FROM information_schema.TABLES', error: sqlError() } },
    { tableExists: false, locale: 'es', fail: { sql: 'FROM information_schema.TABLES', error: sqlError() } },
    { fail: { sql: 'FROM information_schema.TABLES', error: sqlError() } },
    { fail: { sql: 'FROM information_schema.COLUMNS', error: sqlError() } },
    { fail: { sql: 'FROM subscription_attempts', error: missing('otra_tabla') } },
    { fail: { sql: 'FROM payments WHERE', error: missing() } },
  ]) await run(options, async h => {
    const before = clone(h.state); noMutation(h, before, await h.request(), 500);
    assert.equal(h.calls.writes.length, 0);
  });
  // Un trigger de cualquier escritura puede notificar esa misma tabla ausente: no se ignora.
  for (const locale of ['en', 'es']) for (const [sql, priorWrites] of [
    ['UPDATE charges SET', 0], ['INSERT INTO payments', 1], ['INSERT INTO audit_log', 2],
  ]) await run({ fail: { sql, error: missing(table, schema, locale) } }, async h => {
    const before = clone(h.state); noMutation(h, before, await h.request(), 500);
    assert.equal(h.calls.writes.length, priorWrites);
  });
});

test('un objeto incorrecto o CREATE TABLE IF NOT EXISTS sobre un esquema incompleto no autorizan el pago', async () => {
  const malformedColumns = [
    baseColumns.filter(c => c.COLUMN_NAME !== 'state'),
    baseColumns.map(c => c.COLUMN_NAME === 'family_id' ? { ...c, COLUMN_TYPE: 'int unsigned' } : c),
    baseColumns.map(c => c.COLUMN_NAME === 'charge_id' ? { ...c, IS_NULLABLE: 'YES' } : c),
    baseColumns.map(c => c.COLUMN_NAME === 'state' ? { ...c, COLUMN_TYPE: "enum('open','cancelled')" } : c),
    baseColumns.map(c => c.COLUMN_NAME === 'mode' ? { ...c, COLUMN_TYPE: 'varchar(50)' } : c),
    baseColumns.map(c => c.COLUMN_NAME === 'stripe_subscription_id' ? { ...c, COLUMN_TYPE: 'int' } : c),
    [...baseColumns.slice(0, -1), baseColumns[0]],
  ];
  for (const options of [
    { object: { TABLE_TYPE: 'VIEW', ENGINE: null } }, { object: { ENGINE: 'MyISAM' } },
    { object: { TABLE_NAME: 'STRIPE_MANUAL_INTENTS' } }, { object: { TABLE_SCHEMA: 'otro' } },
    ...malformedColumns.map(columns => ({ columns })),
  ]) await run(options, async h => {
    const before = clone(h.state); noMutation(h, before, await h.request(), 500);
    assert.equal(h.calls.writes.length, 0);
  });
  // MariaDB puede incluir la anchura histórica de visualización en BIGINT.
  const columns = baseColumns.map(c => c.COLUMN_TYPE === 'bigint unsigned' ? { ...c, COLUMN_TYPE: 'bigint(20) unsigned' } : c);
  await run({ columns }, async h => assert.equal((await h.request()).status, 200));
});

test('la tabla que aparece entre la lectura fallida y los metadatos obliga a abortar', async () => {
  for (const locale of ['en', 'es']) {
    for (const options of [
      { tableExists: false, appearOnMetadata: true, locale },
      { tableExists: true, intentError: missing(table, schema, locale), object: { TABLE_TYPE: 'VIEW', ENGINE: null } },
    ]) await run(options, async h => {
      const before = clone(h.state); noMutation(h, before, await h.request(), 500);
      assert.equal(h.calls.writes.length, 0);
      assert.equal(h.calls.sql.filter(c => c.sql.includes('FROM information_schema.TABLES')).length, 1);
    });
  }
});

test('apertura, rollback y COMMIT inciertos nunca devuelven la conexión al pool ni repiten el COMMIT', async () => {
  await run({ beginError: true }, async h => {
    assert.equal((await h.request()).status, 500);
    assert.deepEqual(h.calls.events, ['begin', 'destroy']);
    assert.equal(h.state.payments.length, 0);
  });
  await run({ rollbackError: true, fail: { sql: 'INSERT INTO audit_log', error: missing('otra_tabla') } }, async h => {
    const result = await h.request();
    assert.equal(result.status, 503); assert.match(result.body.error, /No repitas/);
    assert.equal(h.calls.events.includes('rollback'), true);
    assert.equal(h.calls.events.includes('destroy'), true);
    assert.equal(h.calls.events.includes('release'), false);
    assert.equal(h.calls.events.includes('commit'), false);
  });
  for (const commitError of ['applied', 'not-applied']) await run({ commitError }, async h => {
    const result = await h.request();
    assert.equal(result.status, 503); assert.match(result.body.error, /incierto.*No repitas/);
    assert.equal(h.calls.events.filter(event => event === 'commit').length, 1);
    assert.equal(h.calls.events.includes('rollback'), false);
    assert.equal(h.calls.events.includes('destroy'), true);
    assert.equal(h.calls.events.includes('release'), false);
    assert.equal(h.state.charges[0].status, commitError === 'applied' ? 'paid' : 'pending');
  });
});

test('el BIGINT de familia se conserva sin redondeo y detecta una relocalización concurrente', async () => {
  const oldFamily = '9007199254740992', newFamily = '9007199254740993';
  const data = initial(); data.families[0].id = oldFamily; data.charges[0].family_id = oldFamily;
  await run({ state: data }, async h => {
    assert.equal((await h.request()).status, 200);
    assert.equal(h.state.payments[0].family_id, oldFamily);
    assert.deepEqual(h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE')).args, [3, oldFamily, 1]);
  });
  const moved = initial(); moved.families[0].id = oldFamily; moved.charges[0].family_id = oldFamily;
  await run({ state: moved, beforeFamilyLock: s => { s.charges[0].family_id = newFamily; } }, async h => {
    assert.equal((await h.request()).status, 409);
    assert.equal(h.state.charges[0].family_id, newFamily);
    assert.equal(h.state.charges[0].status, 'pending');
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.calls.events.includes('rollback'), true);
    assert.equal(h.calls.sql.some(c => c.sql.includes('FROM stripe_manual_intents WHERE')), false);
  });
});

test('el BIGINT de otro cargo se compara como texto exacto, sin convertirlo a Number', async () => {
  const targetId = Number.MAX_SAFE_INTEGER;
  for (const otherId of ['9007199254740992', '9007199254740993', '18446744073709551615']) {
    const data = initial(); data.charges[0].id = targetId;
    data.intents.push(intent({ charge_id: otherId, state: 'reconciled' }));
    await run({ state: data }, async h => {
      assert.equal((await h.request({ id: String(targetId) })).status, 200);
      assert.match(h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE')).sql, /CAST\(charge_id AS CHAR\) AS charge_id/);
    });
  }
  const same = initial(); same.charges[0].id = targetId;
  same.intents.push(intent({ charge_id: String(targetId), state: 'reconciled' }));
  const before = clone(same);
  await run({ state: same }, async h => noMutation(h, before, await h.request({ id: String(targetId) })));
});

test('varios BIGINT de familia, intentos y cargos se comparan sin redondeos', async () => {
  const family = '9007199254740993';
  const data = initial(); data.families[0].id = family; data.charges[0].family_id = family;
  data.intents.push(
    intent({ id: '9007199254740992', family_id: family, charge_id: '9007199254740992', state: 'reconciled' }),
    intent({ id: '9007199254740993', family_id: family, charge_id: '9007199254740993', state: 'reconciled' }),
  );
  await run({ state: data }, async h => {
    assert.equal((await h.request()).status, 200);
    const query = h.calls.sql.find(c => c.sql.includes('FROM stripe_manual_intents WHERE'));
    assert.match(query.sql, /CAST\(id AS CHAR\) AS id, CAST\(family_id AS CHAR\) AS family_id, CAST\(charge_id AS CHAR\) AS charge_id/);
    assert.deepEqual(query.args, [3, family, 1]);
  });
});

test('carreras sintéticas: escritor anterior visible; escritor posterior espera familia y ve el cargo pagado', async () => {
  await run({ beforeFamilyLock: state => { state.intents.push(intent({ charge_id: 88 })); } }, async h => {
    assert.equal((await h.request()).status, 409);
    assert.equal(h.state.charges[0].status, 'pending');
    assert.equal(h.state.payments.length, 0);
  });
  let releaseWriter, writer;
  await run({
    tableExists: false,
    afterMetadata({ state, calls, isFamilyLocked, createTable }) {
      assert.equal(isFamilyLocked(), true);
      calls.events.push('migration-create'); createTable();
      writer = new Promise(resolve => { releaseWriter = resolve; }).then(() => {
        calls.events.push('writer-family-lock');
        // El futuro escritor acordado comprueba la cuota después del bloqueo.
        if (state.charges[0].status !== 'pending') return 'rechazado';
        state.intents.push(intent()); return 'creado';
      });
    },
    afterCommit(_state, calls) { calls.events.push('family-unlock'); releaseWriter(); },
  }, async h => {
    assert.equal((await h.request()).status, 200);
    assert.equal(await writer, 'rechazado');
    assert.equal(h.state.intents.length, 0);
    assert.ok(h.calls.events.indexOf('migration-create') < h.calls.events.indexOf('commit'));
    assert.ok(h.calls.events.indexOf('commit') < h.calls.events.indexOf('writer-family-lock'));
  });
});

test('validación anterior y autorización conservadas', async () => {
  await run({ role: 'member' }, async h => {
    assert.equal((await h.request()).status, 403);
    assert.equal(h.calls.events.length, 0);
  });
  for (const lockedAdmin of [null, { role: 'member' }, { active: 0 }, { id: 8 }]) await run({ lockedAdmin }, async h => {
    const before = clone(h.state);
    noMutation(h, before, await h.request(), 403);
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.calls.bankWrites.length, 0);
  });
  for (const value of [{ id: '0' }, { reference: '' }]) await run({}, async h => {
    assert.equal((await h.request(value)).status, 400); assert.equal(h.calls.events.length, 0);
  });
  for (const mutate of [s => { s.charges = []; }, s => { s.charges[0].status = 'paid'; }, s => { s.charges[0].amount_cents = 0; }, s => { s.charges[0].kind = ''; }]) {
    const data = initial(); mutate(data); const before = clone(data);
    await run({ state: data }, async h => noMutation(h, before, await h.request(), data.charges.length ? 409 : 404));
  }
});

test('la referencia bancaria se reserva de forma única y los esquemas incompatibles fallan cerrados', async () => {
  const reference = 'TRF-123';
  const hash = createHash('sha256').update('TRF123').digest('hex');
  const cases = [
    { bankReferences: [{ hash, target_type: 'ticket_order', target_id: '9' }] },
    { payments: [{ provider: 'manual', status: 'paid', reference: 'trf 123' }] },
    { charges: [{ id: 88, family_id: 9, kind: 'annual', status: 'paid', paid_reference: 'trf 123' }] },
  ];
  for (const patch of cases) {
    const data = initial();
    for (const [key, rows] of Object.entries(patch)) data[key].push(...rows);
    const before = clone(data);
    await run({ state: data }, async h => {
      noMutation(h, before, await h.request({ reference }));
      assert.equal(h.calls.writes.length, 0);
    });
  }
  for (const options of [
    { bankTable: { engine: 'MyISAM', table_type: 'BASE TABLE' } },
    { bankTable: { engine: null, table_type: 'VIEW' } },
    { bankColumn: { column_type: 'binary(31)', is_nullable: 'NO' } },
    { bankIndex: { column_name: 'reference_hash', seq_in_index: 1, sub_part: 4, non_unique: 0 } },
    { fail: { sql: 'SELECT reference_hash FROM manual_bank_references', error: missing('manual_bank_references') } },
  ]) await run(options, async h => {
    const before = clone(h.state);
    noMutation(h, before, await h.request({ reference }), 500);
    assert.equal(h.calls.writes.length, 0);
    assert.equal(h.calls.bankWrites.length, 0);
  });
});

test.after(async () => { await db.end(); });
