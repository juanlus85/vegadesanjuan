import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// La importación crea un pool perezoso: se usa configuración ficticia y nunca se conecta.
process.env.DATABASE_URL = 'mysql://synthetic:synthetic@127.0.0.1:3306/synthetic';
const { cardCheckoutTimeAllowed, getOrderStatus } = await import('../server/lib/event-card-store.js');

const EVENT_ID = 42;
const KEY = '12345678-1234-4123-8123-123456789abc';

// Emula únicamente las comparaciones DATETIME civiles de las dos consultas usadas.
function timeConnection(startsLocal, { exists = true } = {}) {
  const calls = [];
  return {
    calls,
    async execute(sql, params) {
      calls.push({ sql, params });
      assert.match(sql, /FOR UPDATE$/);
      assert.equal(params[1], EVENT_ID);
      if (!exists) return [[], []];
      if (sql.includes(' AS upcoming ')) {
        assert.match(sql, /DATE_FORMAT\(starts_at,/);
        return [[{ starts_local: startsLocal, upcoming: Number(startsLocal > params[0]) }], []];
      }
      if (sql.includes(' AS allowed ')) {
        assert.match(sql, /DATE_FORMAT\(starts_at,/);
        return [[{ starts_local: startsLocal, allowed: Number(startsLocal > params[0]) }], []];
      }
      assert.fail(`Consulta inesperada: ${sql}`);
    },
  };
}

async function allowed(startsLocal, now) {
  return cardCheckoutTimeAllowed(timeConnection(startsLocal), EVENT_ID, new Date(now));
}

test('rechaza el hueco de primavera aunque el evento esté muy lejos del margen', async () => {
  for (const value of ['2026-03-29 02:00:00', '2026-03-29 02:30:00', '2026-03-29 02:59:59', '2027-03-28 02:30:00']) {
    assert.equal(await allowed(value, '2026-03-28T12:00:00Z'), false, value);
  }
  assert.equal(await allowed('2026-03-29 02:30:00', '2026-03-29T00:00:00Z'), false);
});

test('rechaza la hora repetida de otoño en ambas ocurrencias y con antelación', async () => {
  for (const value of ['2026-10-25 02:00:00', '2026-10-25 02:30:00', '2026-10-25 02:59:59', '2027-10-31 02:30:00']) {
    assert.equal(await allowed(value, '2026-10-24T12:00:00Z'), false, value);
  }
  assert.equal(await allowed('2026-10-25 02:59:59', '2026-10-25T00:00:00Z'), false, 'primera ocurrencia');
  assert.equal(await allowed('2026-10-25 02:59:59', '2026-10-25T01:00:00Z'), false, 'segunda ocurrencia');
});

test('acepta horas únicas adyacentes a los cambios y en estaciones distintas', async () => {
  for (const value of ['2026-03-29 01:59:59', '2026-03-29 03:00:00', '2026-04-01 12:00:00', '2026-12-01 12:00:00']) {
    assert.equal(await allowed(value, '2026-03-28T12:00:00Z'), true, value);
  }
  for (const value of ['2026-10-25 01:59:59', '2026-10-25 03:00:00', '2027-01-15 12:00:00']) {
    assert.equal(await allowed(value, '2026-10-24T12:00:00Z'), true, value);
  }
  assert.equal(await allowed('2026-03-29 03:00:00', '2026-03-29T00:00:00Z'), true);
  assert.equal(await allowed('2026-10-25 03:00:00', '2026-10-25T00:00:00Z'), true);
});

test('mantiene el corte estricto de 50 minutos incluso con milisegundos', async () => {
  const now = '2026-07-02T12:00:00.000Z'; // 14:00 civil en Madrid
  assert.equal(await allowed('2026-07-02 13:59:59', now), false);
  assert.equal(await allowed('2026-07-02 14:49:59', now), false);
  assert.equal(await allowed('2026-07-02 14:50:00', now), false);
  assert.equal(await allowed('2026-07-02 14:50:01', now), true);
  assert.equal(await allowed('2026-07-02 14:50:00', '2026-07-02T12:00:00.999Z'), false);
  assert.equal(await allowed('2026-07-02 14:50:01', '2026-07-02T12:00:00.999Z'), true);
});

test('compara SQL con hora civil de Madrid, no con UTC ni con la zona del proceso', async () => {
  for (const [now, event, localNow, localHorizon] of [
    ['2026-07-02T12:00:00Z', '2026-07-02 14:50:01', '2026-07-02 14:00:00', '2026-07-02 14:50:00'],
    ['2025-12-31T23:00:00Z', '2026-01-01 00:50:01', '2026-01-01 00:00:00', '2026-01-01 00:50:00'],
  ]) {
    const conn = timeConnection(event);
    assert.equal(await cardCheckoutTimeAllowed(conn, EVENT_ID, new Date(now)), true);
    assert.deepEqual(conn.calls.map(c => c.params), [[localNow, EVENT_ID], [localHorizon, EVENT_ID]]);
  }
});

test('mantiene el rechazo si el margen cruza una transición y si no existe el evento', async () => {
  for (const now of ['2026-03-29T00:30:00Z', '2026-10-25T00:30:00Z']) {
    const conn = timeConnection('2027-12-01 12:00:00');
    assert.equal(await cardCheckoutTimeAllowed(conn, EVENT_ID, new Date(now)), false);
    assert.equal(conn.calls.length, 0, 'no se consulta si el margen cruza una transición');
  }
  const missing = timeConnection(null, { exists: false });
  assert.equal(await cardCheckoutTimeAllowed(missing, EVENT_ID, new Date('2026-07-02T12:00:00Z')), false);
});

test('no supone que todos los desplazamientos históricos son horas enteras', async () => {
  const now = '1900-12-30T12:00:00Z';
  assert.equal(await allowed('1900-12-31 23:45:15', now), true);
  assert.equal(await allowed('1900-12-31 23:45:16', now), false);
  assert.equal(await allowed('1900-12-31 23:59:59', now), false);
  assert.equal(await allowed('1901-01-01 00:00:00', now), true);
  assert.equal(await allowed('1918-10-07 00:30:00', '1918-10-05T12:00:00Z'), false);
});

test('rechaza valores civiles malformados en lugar de normalizarlos', async () => {
  for (const value of ['2026-02-30 12:00:00', '2026-13-01 12:00:00', '2026-11-01 25:00:00', '2026-11-01T12:00:00', null]) {
    assert.equal(await allowed(value, '2026-01-01T00:00:00Z'), false, String(value));
  }
});

// El estado exige preflight de esquema. Se derivan metadatos ficticios del DDL
// del repositorio, sin servidor ni datos; las respuestas de negocio son explícitas.
const ddl = readFileSync(new URL('../database/event_card_checkout.sql', import.meta.url), 'utf8').replace(/^--.*$/gm, '');
const schema = {};
for (const [, table, body] of ddl.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\) ENGINE=/g)) {
  const spec = schema[table] = { columns: [], indexes: [], foreign: [] };
  for (const raw of body.split('\n')) {
    const line = raw.trim().replace(/,$/, '');
    if (!line) continue;
    const fk = /FOREIGN KEY \((\w+)\) REFERENCES (\w+)\((\w+)\)/.exec(line);
    if (fk) {
      spec.foreign.push({ COLUMN_NAME: fk[1], REFERENCED_TABLE_SCHEMA: 'synthetic', REFERENCED_TABLE_NAME: fk[2],
        REFERENCED_COLUMN_NAME: fk[3], UPDATE_RULE: 'RESTRICT', DELETE_RULE: 'RESTRICT' });
      continue;
    }
    const idx = /^(UNIQUE )?KEY (\w+) \(([^)]+)\)/.exec(line);
    if (idx) {
      spec.indexes.push({ name: idx[2], unique: Boolean(idx[1]), columns: idx[3].split(',') });
      continue;
    }
    const col = /^(\w+) (BIGINT UNSIGNED|INT UNSIGNED|BOOLEAN|BINARY\(\d+\)|CHAR\(\d+\)|VARCHAR\(\d+\)|TEXT|DATETIME|ENUM\([^)]*\))/i.exec(line);
    assert.ok(col, `Columna DDL inesperada: ${line}`);
    const type = col[2].toLowerCase().replace('boolean', 'tinyint(1)');
    const textType = /^(?:char|varchar|text|enum)/.test(type);
    spec.columns.push({ COLUMN_NAME: col[1], COLUMN_TYPE: type, IS_NULLABLE: / NOT NULL\b/.test(line) ? 'NO' : 'YES',
      COLUMN_DEFAULT: / DEFAULT '([^']+)'/.exec(line)?.[1] ?? null,
      COLLATION_NAME: /COLLATE ascii_bin/.test(line) ? 'ascii_bin' : textType ? 'utf8mb4_unicode_ci' : null, EXTRA: '' });
    if (/ PRIMARY KEY\b/.test(line)) spec.indexes.unshift({ name: 'PRIMARY', unique: true, columns: [col[1]] });
  }
}

function indexRows(table, indexes) {
  return indexes.flatMap(index => index.columns.map((column, i) => ({ TABLE_NAME: table, INDEX_NAME: index.name,
    NON_UNIQUE: index.unique ? 0 : 1, SEQ_IN_INDEX: i + 1, COLUMN_NAME: column, SUB_PART: null })));
}

function syntheticSchemaRows(sql, params = []) {
  if (sql === 'SELECT DATABASE() AS db') return [{ db: 'synthetic' }];
  if (/^SELECT \* FROM \w+ LIMIT 0$/.test(sql)) return [];
  if (sql.includes('FROM information_schema.TABLES')) return params.map(TABLE_NAME => ({ TABLE_NAME, TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB' }));
  if (sql.includes('COLUMN_DEFAULT,COLLATION_NAME,EXTRA FROM information_schema.COLUMNS')) return schema[params[0]].columns;
  if (sql.includes('SELECT INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX')) return indexRows(params[0], schema[params[0]].indexes);
  if (sql.includes('FROM information_schema.KEY_COLUMN_USAGE')) return schema[params[0]].foreign;
  if (sql.includes('FROM information_schema.TRIGGERS') || sql.includes('FROM information_schema.TABLE_CONSTRAINTS')) return [];
  if (sql.includes('SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE')) {
    const specs = sql.includes("'status','expires_at'") ? [
      ['ticket_orders', 'status', "enum('pending','paid','expired','cancelled','refunded','needs_review')", 'NO'],
      ['ticket_orders', 'expires_at', 'datetime', 'YES'], ['payments', 'status', "enum('pending','paid','failed','refunded','needs_review')", 'NO'],
      ['payments', 'provider', "enum('manual','stripe')", 'NO'],
    ] : [
      ...['id', 'event_id', 'family_id'].map(c => ['ticket_orders', c, 'bigint unsigned', 'NO']),
      ...['member_qty', 'guest_qty', 'amount_cents'].map(c => ['ticket_orders', c, 'int unsigned', 'NO']),
      ...['id', 'family_id'].map(c => ['payments', c, 'bigint unsigned', 'NO']),
      ['payments', 'ticket_order_id', 'bigint unsigned', 'YES'], ['payments', 'amount_cents', 'int unsigned', 'NO'],
      ['events', 'id', 'bigint unsigned', 'NO'], ['events', 'starts_at', 'datetime', 'NO'], ['events', 'capacity', 'int unsigned', 'YES'],
      ['events', 'member_price_cents', 'int unsigned', 'NO'], ['events', 'guest_price_cents', 'int unsigned', 'NO'],
    ];
    return specs.map(([TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE]) => ({ TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE }));
  }
  if (sql.includes('SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME')) {
    const base = { ticket_orders: [['id'], ['stripe_session_id']], payments: [['id'], ['stripe_session_id'], ['stripe_payment_intent_id']],
      event_notice_outbox: [['id'], ['order_id', 'kind', 'recipient_key']] };
    return params.flatMap(table => indexRows(table, schema[table]?.indexes || base[table].map((columns, i) => ({ name: `u${i}`, unique: true, columns }))));
  }
  if (sql.includes('SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME')) {
    const fields = { ticket_orders: ['stripe_session_id'], payments: ['stripe_session_id', 'stripe_payment_intent_id'],
      event_card_attempts: ['request_key', 'reference', 'stripe_session_id', 'stripe_payment_intent_id'],
      event_card_webhook_events: ['event_id', 'payment_intent_id', 'reference'], event_card_pi_locks: ['payment_intent_id'] };
    return Object.entries(fields).flatMap(([TABLE_NAME, columns]) => columns.map(COLUMN_NAME => ({ TABLE_NAME, COLUMN_NAME, COLLATION_NAME: 'ascii_bin' })));
  }
  return null;
}

function statusConnection(role, { state = 'open', orderStatus = 'pending', familyStatus = 'active' } = {}) {
  const conn = {
    async query(sql) {
      if (sql.startsWith('SELECT @@SESSION.sql_mode')) return [[{ mode: 'STRICT_ALL_TABLES', foreign_checks: 1, unique_checks: 1 }], []];
      if (sql.startsWith('SHOW SESSION VARIABLES')) return [[], []];
      if (sql === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return [[], []];
      assert.fail(`Consulta de configuración inesperada: ${sql}`);
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {},
    destroy() {},
    async execute(sql, params) {
      const metadata = syntheticSchemaRows(sql, params);
      if (metadata !== null) return [metadata, []];
      if (sql.startsWith('SELECT *, DATE_FORMAT')) {
        assert.deepEqual(params, [EVENT_ID]);
        return [[{ id: EVENT_ID }], []];
      }
      if (sql.startsWith('SELECT id, status FROM families')) {
        assert.deepEqual(params, [7]);
        return [[{ id: 7, status: familyStatus }], []];
      }
      if (sql.startsWith('SELECT id, family_id, role, active FROM users')) {
        assert.deepEqual(params, [11]);
        return [[{ id: 11, family_id: 7, role, active: 1 }], []];
      }
      if (sql.includes('FROM event_card_attempts a JOIN ticket_orders t')) {
        assert.deepEqual(params, [7, KEY]);
        return [[{ order_id: 10, event_id: EVENT_ID, request_key: KEY, adult_qty: 1, child_qty: 0, guest_qty: 0,
          member_price_cents: 500, guest_price_cents: 1000, amount_cents: 500, state, order_status: orderStatus,
          review_reason: null, checkout_url: 'https://checkout.stripe.com/c/pay/synthetic' }], []];
      }
      assert.fail(`Consulta inesperada: ${sql}`);
    },
  };
  return { async getConnection() { return conn; } };
}

async function status(role, options = {}) {
  const identity = { userId: 11, familyId: 7, role };
  const req = { session: { ...identity } };
  return getOrderStatus(statusConnection(role, options), req, EVENT_ID, identity, KEY);
}

test('el historial sigue accesible, pero la URL solo se devuelve al rol member vigente', async () => {
  const member = await status('member');
  assert.equal(member.url, 'https://checkout.stripe.com/c/pay/synthetic');
  const admin = await status('admin', { familyStatus: 'inactive' });
  assert.equal(admin.url, null);
  assert.equal(admin.id, 10);
  assert.equal(admin.state, 'open');
  assert.equal(admin.orderStatus, 'pending');
  assert.equal((await status('member', { state: 'failed' })).url, null);
  assert.equal((await status('member', { orderStatus: 'paid' })).url, null);
});

test('la sesión y el rol de la base de datos deben seguir coincidiendo para consultar', async () => {
  const identity = { userId: 11, familyId: 7, role: 'member' };
  const req = { session: { ...identity } };
  await assert.rejects(getOrderStatus(statusConnection('admin'), req, EVENT_ID, identity, KEY), { status: 409 });
  await assert.rejects(getOrderStatus(statusConnection('member'), { session: { ...identity, role: 'admin' } }, EVENT_ID, identity, KEY), { status: 409 });
});
