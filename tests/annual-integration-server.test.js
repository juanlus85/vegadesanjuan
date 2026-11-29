import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { createRequire } from 'node:module';

// Carga index.js real con solo arranque, almacenamiento y sesión sustituidos en memoria.
// Las rutas, middleware de origen y autorizaciones son los reales. Solo socket Unix privado.
process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/stripe_manual_synthetic';
process.env.APP_ORIGIN = 'http://localhost:3333';
delete process.env.STRIPE_MANUAL_ENABLED;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { default: db } = await import('../server/lib/db.js');
const originalExecute = db.execute, originalConnection = db.getConnection;
const OriginalDate = Date;
let now = '2027-06-01T12:00:00Z';
globalThis.Date = class extends OriginalDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return new OriginalDate(now).getTime(); }
};
const tables = ['families','users','charges','subscription_attempts','stripe_manual_intents','payments','audit_log'];
const indexDefs = {
  families: [['stripe_subscription_id']], users: [['id']], charges: [['id'], ['family_id','year']],
  subscription_attempts: [['family_id'],['stripe_subscription_id']],
  stripe_manual_intents: [['id'],['reference'],['charge_id'],['stripe_payment_intent_id'],['stripe_subscription_id']],
  payments: [['id'],['stripe_payment_intent_id']], audit_log: [['id']],
};
const indexes = Object.entries(indexDefs).flatMap(([table, sets]) => sets.flatMap((set, n) => set.map((column, i) => ({ TABLE_NAME: table, INDEX_NAME: `i${n}`, COLUMN_NAME: column, SEQ_IN_INDEX: i+1, NON_UNIQUE: 0, SUB_PART: null }))));
const columns = [
  ['stripe_manual_intents','reference','ascii_bin'], ['stripe_manual_intents','stripe_payment_intent_id','utf8mb4_bin'],
  ['stripe_manual_intents','stripe_subscription_id','utf8mb4_bin'], ['families','stripe_subscription_id','utf8mb4_bin'],
  ['subscription_attempts','stripe_subscription_id','utf8mb4_bin'], ['payments','stripe_payment_intent_id','utf8mb4_bin'],
].map(([TABLE_NAME,COLUMN_NAME,COLLATION_NAME]) => ({ TABLE_NAME,COLUMN_NAME,COLLATION_NAME }));
let missing = '', intents = [], writes = 0, familyStatus = 'active', gatePause = null, failCommit = false;
function account(id) { return id === 99 ? { id: 99, family_id: null, role: 'admin', active: 1 } : { id: 11, family_id: 21, role: 'member', active: 1 }; }
db.execute = async (sql, args = []) => {
  if (sql.includes('SELECT id, family_id, role, active FROM users')) return [[account(Number(args[0]))]];
  if (sql.includes('SELECT id, name, email, role, family_id FROM users')) return [[{ ...account(Number(args[0])), name: 'Sintético', email: 's@example.invalid' }]];
  if (sql.includes('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families')) return [[{ id: 21, address: 'Sintética', status: familyStatus }]];
  if (sql.includes('FROM stripe_manual_intents m JOIN families')) return [[]];
  throw new Error(`SQL sintético inesperado ${sql}`);
};
db.getConnection = async () => ({
  async beginTransaction() {}, async rollback() {}, async commit() { if (failCommit) throw new Error('respuesta de COMMIT perdida'); }, release() {}, destroy() {},
  async execute(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (gatePause && s.endsWith('LIMIT 0') && s.includes('FROM families ')) {
      const pause = gatePause; gatePause = null; pause.entered(); await pause.proceed;
    }
    if (s === 'SELECT VERSION() AS server_version, @@version_comment AS server_comment') return [[{ server_version: '10.11.14-MariaDB-0ubuntu0.24.04.1', server_comment: 'Ubuntu 24.04' }]];
    if (s === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') return [{}];
    if (s.includes('FROM information_schema.TABLES')) return [tables.filter(t => t !== missing).map(TABLE_NAME => ({ TABLE_NAME, TABLE_TYPE: 'BASE TABLE', ENGINE: 'InnoDB' }))];
    if (s.includes('FROM information_schema.STATISTICS') && s.includes('GROUP BY INDEX_NAME')) return [[{ INDEX_NAME: 'unique' }]];
    if (s.includes('FROM information_schema.STATISTICS')) return [indexes.filter(i => !(missing === 'index' && i.TABLE_NAME === 'stripe_manual_intents' && i.COLUMN_NAME === 'charge_id'))];
    if (s.includes('FROM information_schema.COLUMNS')) return [columns.filter(c => !(missing === 'collation' && c.COLUMN_NAME === 'reference'))];
    if (s.endsWith('LIMIT 0') && !s.includes('audit_log')) { if (missing && s.includes(`FROM ${missing} `)) throw new Error('tabla sintética ausente'); return [[]]; }
    if (s.startsWith('SELECT id, status, stripe_subscription_id FROM families')) return [[{ id: 21, status: familyStatus, stripe_subscription_id: null }]];
    if (s.startsWith('SELECT id, family_id, role, active FROM users')) return [[account(11)]];
    if (s.startsWith('SELECT id, family_id, kind, year')) return [[{ id: 31, family_id: 21, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000, due_date_iso: '2027-01-01' }]];
    if (s.startsWith('SELECT id FROM subscription_attempts')) return [[]];
    if (s.startsWith('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents')) return [intents];
    if (s.startsWith('SELECT id FROM payments')) return [[]];
    if (s.startsWith('INSERT INTO stripe_manual_intents')) { writes++; intents = [{ id: 41, charge_id: 31, mode: args[4], state: 'needs_review', stripe_subscription_id: null }]; return [{ insertId: 41 }]; }
    if (s.startsWith('UPDATE stripe_manual_intents SET state')) { writes++; intents[0].state = 'open'; return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO audit_log')) return [{ affectedRows: 1 }];
    if (s.includes('FROM audit_log LIMIT 0')) return [[]];
    throw new Error(`SQL sintético inesperado: ${s}`);
  },
});
globalThis.__annualTestSession = (req, _res, next) => { const id = Number(req.get('X-Synthetic-User') || 0); req.session = { ...(id ? { userId: id } : {}), destroy(cb) { cb(); } }; next(); };
let source = await readFile(join(root, 'server/index.js'), 'utf8');
source = source.replace(/from '(\.\/[^']+)'/g, (_whole, relative) => `from '${pathToFileURL(resolve(root, 'server', relative)).href}'`);
source = source.replace("from 'express'", `from '${pathToFileURL(createRequire(import.meta.url).resolve('express')).href}'`)
  .replace("const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');", `const root = ${JSON.stringify(root)};`)
  .replace('await validateProofStorage();', '')
  .replace("app.use('/api', createSessionMiddleware());", "app.use('/api', globalThis.__annualTestSession);")
  .replace(/startAnnualScheduler\(\);\s*app\.listen\(port,[\s\S]*$/, 'export { app };');
const { app } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
process.env.STRIPE_MANUAL_ENABLED = 'false';
const { app: disabledApp } = await import(`data:text/javascript;base64,${Buffer.from(`${source}\n// instancia deshabilitada`).toString('base64')}`);
delete process.env.STRIPE_MANUAL_ENABLED;
const dir = await mkdtemp(join(tmpdir(), 'annual-index-synthetic-')), socket = join(dir, 'http.sock'), disabledSocket = join(dir, 'disabled.sock');
const server = await new Promise((resolveServer, reject) => { const s = app.listen(socket, () => resolveServer(s)); s.on('error', reject); });
const disabledServer = await new Promise((resolveServer, reject) => { const s = disabledApp.listen(disabledSocket, () => resolveServer(s)); s.on('error', reject); });
after(async () => { await Promise.all([server, disabledServer].map(s => new Promise(resolveClose => s.close(resolveClose)))); await rm(dir, { recursive: true, force: true }); db.execute = originalExecute; db.getConnection = originalConnection; globalThis.Date = OriginalDate; delete globalThis.__annualTestSession; await db.end(); });
function send(path, { method = 'GET', user = 11, origin = 'http://localhost:3333', body, family = 21, expectedUser = user, requestId = 'a'.repeat(32), disabled = false } = {}) {
  return new Promise((resolveResponse, reject) => {
    const headers = { origin, 'content-type': 'application/json', 'x-synthetic-user': String(user), 'x-expected-user-id': String(expectedUser), 'x-expected-family-id': String(family) };
    if (requestId !== null) headers['x-manual-request-id'] = requestId;
    const req = http.request({ socketPath: disabled ? disabledSocket : socket, path: `/api${path}`, method, headers }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; }); res.on('end', () => resolveResponse({ status: res.statusCode, body: JSON.parse(text) }));
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const create = (options = {}) => send('/member/stripe-manual/intents/v2', { method: 'POST', body: { chargeId: 31, mode: 'payment', consent: false }, ...options });
test('el perfil real /auth/me usa user.familyId y family.id, y rutas montadas autentican y respetan CSRF', async () => {
  const profile = await send('/auth/me'); assert.equal(profile.body.user.familyId, 21); assert.equal(profile.body.family.id, 21); assert.equal(profile.body.user.role, 'member');
  assert.equal((await create({ user: 0 })).status, 401);
  assert.equal((await create({ origin: 'https://attacker.invalid' })).status, 403);
  assert.equal((await send('/admin/stripe-manual/intents')).status, 403);
  assert.equal((await send('/admin/stripe-manual/intents', { user: 99 })).status, 200);
});
test('sin tabla, índice o collation no se preparan intentos ni pagos', async () => {
  for (const fault of ['stripe_manual_intents', 'index', 'collation']) {
    missing = fault; const result = await create(); assert.equal(result.status, 503, fault); assert.match(result.body.error, /tablas e índices/); assert.equal(result.body.code, undefined); assert.equal(writes, 0);
  }
  missing = '';
});
function assertGateNoWrite(result) {
  assert.equal(result.status, 503);
  assert.deepEqual({ ok: result.body.ok, code: result.body.code, requestId: result.body.requestId, identity: result.body.identity, chargeId: result.body.chargeId, mode: result.body.mode },
    { ok: false, code: 'STRIPE_MANUAL_GATE_NO_WRITE', requestId: 'a'.repeat(32), identity: { userId: 11, familyId: 21 }, chargeId: 31, mode: 'payment' });
}
test('gate deshabilitado: señal solo para la solicitud y sesión autenticada congruentes', async () => {
  const before = writes;
  assertGateNoWrite(await create({ disabled: true }));
  for (const options of [
    { family: 22 }, { expectedUser: 12 }, { requestId: null }, { requestId: 'A'.repeat(32) },
    { body: { chargeId: '31', mode: 'payment', consent: false } }, { body: { chargeId: 31, mode: 'otro', consent: false } },
  ]) {
    const result = await create({ ...options, disabled: true });
    assert.equal(result.status, 503); assert.equal(result.body.code, undefined);
  }
  assert.equal((await create({ disabled: true, user: 0 })).status, 401);
  const admin = await send('/admin/stripe-manual/intents', { disabled: true, user: 99 });
  assert.equal(admin.status, 503); assert.equal(admin.body.code, undefined);
  assert.equal(writes, before);
});
test('gate ocupado: señal inequívoca solo en POST de intención congruente; ninguna escritura', async () => {
  const before = writes;
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const proceed = new Promise(resolve => { release = resolve; });
  gatePause = { entered, proceed };
  const held = send('/admin/stripe-manual/intents', { user: 99 });
  try {
    await ready;
    assertGateNoWrite(await create());
    for (const options of [{ family: 22 }, { expectedUser: 12 }, { requestId: null }]) {
      const result = await create(options); assert.equal(result.status, 503); assert.equal(result.body.code, undefined);
    }
    const other = await send('/member/stripe-manual/otra');
    assert.equal(other.status, 503); assert.equal(other.body.code, undefined);
    assert.equal(writes, before);
  } finally { release(); await held; gatePause = null; }
});
test('2026 rechaza la creación y la conciliación, y la identidad cruzada falla', async () => {
  now = '2026-06-01T12:00:00Z'; assert.equal((await create()).status, 409); assert.equal(writes, 0);
  const admin = await send('/admin/stripe-manual/intents/41/confirm', { method: 'POST', user: 99, body: {} }); assert.equal(admin.status, 409); assert.equal(writes, 0);
  now = '2027-06-01T12:00:00Z'; assert.equal((await create({ family: 22 })).status, 409); assert.equal(writes, 0);
});
test('2027 permite solo intención sintética de familia activa y no crea pago ni usa checkout', async () => {
  familyStatus = 'pending'; assert.equal((await create()).status, 409); assert.equal(writes, 0); familyStatus = 'active';
  const result = await create(); assert.equal(result.status, 201, JSON.stringify(result)); assert.equal(result.body.identity.familyId, 21); assert.equal(result.body.intent.chargeId, 31); assert.equal(result.body.intent.mode, 'payment');
  assert.equal(intents[0].state, 'open'); assert.equal(writes, 2);
  const legacy = await send('/member/charges/31/checkout', { method: 'POST', body: {} }); assert.equal(legacy.status, 503);
});
test('pérdida de respuesta de COMMIT nunca anuncia no-escritura', async () => {
  intents = []; failCommit = true;
  const before = writes;
  try {
    const result = await create();
    assert.equal(result.status, 503); assert.equal(result.body.code, undefined);
    assert.match(result.body.error, /incierto/i); assert.ok(writes > before, 'el INSERT se intentó antes de COMMIT');
  } finally { failCommit = false; }
});
