import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import express from 'express';
import bcrypt from 'bcryptjs';
import db from '../server/lib/db.js';
import router, { birthDateOf } from '../server/routes/core.js';

const origin = 'http://localhost:3333';
let syntheticIpIndex = 0;
const base = {
  name: 'Titular ficticio', email: 'alta@example.invalid', password: 'Clave-sintetica-123',
  phone: '', address: 'Dirección sintética', birthDate: '1980-01-01', privacyAccepted: true,
  members: [], secondAssociate: { enabled: false }, children: [], comments: '',
};

function fakeDatabase() {
  let state = {
    families: [{ id: 1, address: 'Una', phone: '', status: 'pending', payment_method: 'manual' }, { id: 2, address: 'Dos', phone: '', status: 'pending', payment_method: 'manual' }],
    users: [{ id: 1, family_id: 1, role: 'member', active: 1, name: 'Uno', email: 'uno@example.invalid' }, { id: 2, family_id: 2, role: 'member', active: 1, name: 'Dos', email: 'dos@example.invalid' }, { id: 3, family_id: null, role: 'admin', active: 1, name: 'Admin', email: 'admin@example.invalid' }],
    members: [{ id: 1, family_id: 1, name: 'Uno', relationship: 'Titular' }, { id: 2, family_id: 2, name: 'Dos', relationship: 'Titular' }],
    dates: [], preferences: [], details: [], contacts: [], charges: [], audits: [],
  };
  let snapshot;
  const fake = { failOn: null, beforeBegin: null, beforeFamilyLock: null, beforeAccountLock: null, failCommit: null, failRelease: null, failSession: null, calls: [], hashes: 0, connections: 0, commits: 0, get state() { return state; } };
  const conn = {
    async beginTransaction() {
      const hook = fake.beforeBegin; fake.beforeBegin = null;
      if (hook) hook(state);
      snapshot = structuredClone(state);
    },
    async commit() { snapshot = null; fake.commits++; if (fake.failCommit) { const error = fake.failCommit; fake.failCommit = null; throw error; } },
    async rollback() { if (snapshot) state = snapshot; snapshot = null; },
    release() { if (fake.failRelease) { const error = fake.failRelease; fake.failRelease = null; throw error; } },
    async execute(sql, args) {
      const s = sql.replace(/\s+/g, ' ').trim();
      const hookKey = s.includes('FROM families WHERE id = ? FOR UPDATE') ? 'beforeFamilyLock'
        : s.includes('FROM users WHERE id = ?') && s.endsWith('FOR UPDATE') ? 'beforeAccountLock' : null;
      const hook = hookKey && fake[hookKey];
      if (hook) {
        fake[hookKey] = null;
        hook(state);
        // Simulate another transaction committing before this lock is acquired.
        snapshot = structuredClone(state);
      }
      return execute(sql, args);
    },
  };
  async function execute(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    fake.calls.push({ sql: s, args: [...args] });
    if (fake.failOn && (typeof fake.failOn === 'function' ? fake.failOn(s, args) : s.includes(fake.failOn))) { fake.failOn = null; const err = new Error('fallo sintético'); err.code = 'TEST_FAILURE'; throw err; }
    if (s.startsWith('SELECT id, family_id, role, active FROM users')) {
      const user = state.users.find(u => u.id === Number(args[0])); return [user ? [structuredClone(user)] : []];
    }
    if (s.startsWith('SELECT id FROM users WHERE id = ? AND family_id = ? AND active = TRUE FOR UPDATE')) {
      const user = state.users.find(u => u.id === Number(args[0]) && u.family_id === Number(args[1]) && u.active);
      return [user ? [{ id: user.id }] : []];
    }
    if (s.startsWith('SELECT name FROM users WHERE id = ? AND family_id = ?')) {
      const user = state.users.find(u => u.id === Number(args[0]) && u.family_id === Number(args[1]) && (!s.includes('active = TRUE') || u.active));
      return [user ? [{ name: user.name }] : []];
    }
    if (s.startsWith('SELECT id, name, email, role, family_id FROM users')) {
      const user = state.users.find(u => u.id === Number(args[0]) && u.active); return [user ? [structuredClone(user)] : []];
    }
    if (s.startsWith('SELECT id, address, phone, status, payment_method, created_at, updated_at FROM families')) {
      const family = state.families.find(f => f.id === Number(args[0])); return [family ? [structuredClone(family)] : []];
    }
    if (s.startsWith('SELECT id, status FROM families WHERE id = ?')) {
      const family = state.families.find(f => f.id === Number(args[0])); return [family ? [{ id: family.id, status: family.status }] : []];
    }
    if (s.startsWith('SELECT id FROM families WHERE id = ?')) {
      const family = state.families.find(f => f.id === Number(args[0])); return [family ? [{ id: family.id }] : []];
    }
    if (s.startsWith('SELECT payment_preference FROM family_payment_preferences')) return [state.preferences.filter(p => p.family_id === Number(args[0]))];
    if (s.includes('FROM family_members fm LEFT JOIN member_birth_dates bd')) return [state.members.filter(m => m.family_id === Number(args[0])).map(m => ({ ...m, birth_date: state.dates.find(d => d.member_id === m.id)?.birth_date ?? null }))];
    if (s.startsWith('SELECT id, family_id, kind, year') || s.startsWith('SELECT id, family_id, charge_id') || s.startsWith('SELECT year, status, source')) return [[]];
    if (s.startsWith('SELECT COUNT(*) AS n FROM family_members')) return [[{ n: state.members.filter(m => m.family_id === Number(args[0])).length }]];
    if (s.startsWith('SELECT id FROM family_members WHERE id = ? AND family_id = ? FOR UPDATE') || s.startsWith('SELECT id, relationship FROM family_members WHERE id = ? AND family_id = ? FOR UPDATE')) {
      const member = state.members.find(m => m.id === Number(args[0]) && m.family_id === Number(args[1])); return [member ? [structuredClone(member)] : []];
    }
    if (s.startsWith('SELECT event_id, SUM(member_qty) AS n FROM ticket_orders')) return [[]];
    if (s.startsWith('SELECT kind, status, amount_cents FROM charges')) return [state.charges.filter(c => c.family_id === Number(args[0]) && c.year === Number(args[1]))];
    if (s.includes('FROM events e LEFT JOIN event_rsvps r')) return [[{ id: 12, title: 'Evento sintético', rsvp: Number(args[0]) === 2 ? 1 : 0, memberLimit: 1, memberBooked: 0 }]];
    if (s.startsWith('SELECT second_associate_enabled, comments FROM family_registration_details')) return [state.details.filter(d => d.family_id === Number(args[0])).map(d => ({ ...d }))];
    if (s.includes('FROM family_members fm JOIN member_registration_contacts rc')) {
      return [state.members.filter(m => m.family_id === Number(args[0])).flatMap(m => {
        const c = state.contacts.find(c => c.member_id === m.id);
        return c ? [{ ...c, birth_date: state.dates.find(d => d.member_id === m.id)?.birth_date ?? null }] : [];
      })];
    }
    if (s.startsWith('INSERT INTO families')) {
      const id = Math.max(...state.families.map(f => f.id), 0) + 1;
      state.families.push({ id, address: args[0], phone: args[1], status: 'pending', payment_method: 'manual' }); return [{ insertId: id }];
    }
    if (s.startsWith('INSERT INTO family_payment_preferences')) { state.preferences.push({ family_id: args[0], payment_preference: args[1] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO users')) {
      if (state.users.some(u => u.email === args[2])) { const err = new Error('sintético'); err.code = 'ER_DUP_ENTRY'; throw err; }
      const id = Math.max(...state.users.map(u => u.id), 0) + 1;
      state.users.push({ id, family_id: args[0], name: args[1], email: args[2], role: 'member', active: 1 }); return [{ insertId: id }];
    }
    if (s.startsWith('INSERT INTO family_members')) {
      const id = Math.max(...state.members.map(m => m.id), 0) + 1;
      state.members.push({ id, family_id: args[0], name: args[1], relationship: s.includes("'Titular'") ? 'Titular' : args[2] }); return [{ insertId: id }];
    }
    if (s.startsWith('INSERT INTO charges')) {
      if (!state.charges.some(c => c.family_id === args[0] && c.year === args[1])) state.charges.push({ family_id: args[0], year: args[1], kind: 'annual', amount_cents: args[3], status: args[5] });
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('INSERT INTO member_birth_dates')) {
      const existing = state.dates.find(d => d.member_id === args[0]);
      if (existing) existing.birth_date = args[1]; else state.dates.push({ member_id: args[0], birth_date: args[1] });
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('DELETE FROM member_birth_dates')) { state.dates = state.dates.filter(d => d.member_id !== Number(args[0])); return [{ affectedRows: 1 }]; }
    if (s.startsWith('DELETE FROM family_members WHERE id = ? AND family_id = ?')) {
      state.members = state.members.filter(m => m.id !== Number(args[0]) || m.family_id !== Number(args[1]));
      state.dates = state.dates.filter(d => d.member_id !== Number(args[0]));
      state.contacts = state.contacts.filter(c => c.member_id !== Number(args[0]));
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE users SET name = ?, email = ?')) {
      const user = state.users.find(u => u.id === Number(args[2])); user.name = args[0]; user.email = args[1]; return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE families SET phone = ?, address = ?')) {
      const family = state.families.find(f => f.id === Number(args[2])); family.phone = args[0]; family.address = args[1]; return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE family_members SET name = ?')) {
      for (const member of state.members) if (member.family_id === Number(args[1]) && member.relationship === 'Titular' && member.name === args[2]) member.name = args[0];
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('INSERT INTO family_registration_details')) { state.details.push({ family_id: args[0], second_associate_enabled: args[1], comments: args[2] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO member_registration_contacts')) { state.contacts.push({ member_id: args[0], given_name: args[1], surname: args[2], phone: args[3], email: args[4] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO audit_log')) { state.audits.push({ user_id: args[0], action: args[1], entity_type: args[2], entity_id: args[3], details: args[4] }); return [{ affectedRows: 1 }]; }
    throw new Error(`Consulta sintética inesperada: ${s}`);
  }
  async function query(sql) {
    const s = sql.replace(/\s+/g, ' ').trim(); fake.calls.push({ sql: s, args: [] });
    if (s.startsWith('SELECT family_id, comments, second_associate_enabled FROM family_registration_details')) return [state.details.map(d => ({ family_id: d.family_id, comments: d.comments, second_associate_enabled: Number(d.second_associate_enabled) }))];
    if (s.includes('FROM member_registration_contacts rc JOIN family_members fm')) return [state.contacts.map(c => ({ ...c, family_id: state.members.find(m => m.id === c.member_id).family_id }))];
    throw new Error(`Consulta sintética inesperada: ${s}`);
  }
  return Object.assign(fake, { execute, query, conn });
}

async function withApp(fn) {
  const fake = fakeDatabase();
  const old = { execute: db.execute, query: db.query, getConnection: db.getConnection, hash: bcrypt.hash, origin: process.env.APP_ORIGIN };
  db.execute = fake.execute; db.query = fake.query; db.getConnection = async () => { fake.connections++; return fake.conn; };
  bcrypt.hash = async () => { fake.hashes++; return 'hash-sintetico'; };
  process.env.APP_ORIGIN = origin;
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use((req, _res, next) => {
    const cookieUser = /(?:^|;\s*)test\.sid=(\d+)/.exec(req.get('Cookie') || '');
    req.session = { userId: cookieUser ? Number(cookieUser[1]) : Number(req.get('X-Test-User')) || undefined,
      regenerate(cb) { if (fake.failSession?.stage === 'regenerate') { const error = fake.failSession.error; fake.failSession = null; return cb(error); } cb(); },
      save(cb) { if (fake.failSession?.stage === 'save') { const error = fake.failSession.error; fake.failSession = null; return cb(error); } cb(); },
      destroy(cb) { cb(); } }; next();
  });
  app.use('/api', router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  async function request(path, { user = 0, cookie, expected, method = 'GET', data, raw, requestOrigin = origin } = {}) {
    const n = syntheticIpIndex++;
    const headers = { Origin: requestOrigin, 'X-Test-User': String(user), 'X-Forwarded-For': `198.18.${Math.floor(n / 254)}.${n % 254 + 1}` };
    if (cookie) headers.Cookie = cookie;
    if (expected) { headers['X-Expected-User-Id'] = String(expected.userId); headers['X-Expected-Family-Id'] = String(expected.familyId); }
    if (data !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers, ...(raw !== undefined ? { body: raw } : data !== undefined ? { body: JSON.stringify(data) } : {}) });
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, json, text, headers: response.headers };
  }
  try { await fn(fake, request); }
  finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = old.execute; db.query = old.query; db.getConnection = old.getConnection; bcrypt.hash = old.hash;
    if (old.origin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = old.origin;
  }
}

const post = (request, path, data) => request(path, { method: 'POST', data });

test('alta pública conserva dirección obligatoria y admite detalles de vivienda omitidos', async () => {
  await withApp(async (fake, request) => {
    for (const [index, address] of ['Madrid, Valparaíso', 'Madrid, Valparaíso, piso Bajo', 'Madrid, n.º 7, Valparaíso, bloque 3, piso Bajo, letra A'].entries()) {
      const result = await post(request, '/auth/register/v2', { ...base, address, email: `direccion-${index}@example.invalid` });
      assert.equal(result.status, 201);
      assert.equal(result.json.family.address, address);
      assert.equal(fake.state.families.find(family => family.id === result.json.family.id).address, address);
    }
    const initial = structuredClone(fake.state), connections = fake.connections;
    for (const address of [undefined, null, '', '   ', 'x'.repeat(256), 'Madrid\u0000, Valparaíso']) {
      const result = await post(request, '/auth/register/v2', { ...base, address });
      assert.equal(result.status, 400);
      assert.equal(result.json.registrationRejected, true);
      assert.deepEqual(fake.state, initial);
      assert.equal(fake.connections, connections);
    }
  });
});

test('la migración es exclusivamente aditiva e incluye cascadas, sin tocar justificantes', async () => {
  const sql = await readFile(new URL('../database/registration_details.sql', import.meta.url), 'utf8');
  const runner = await readFile(new URL('../scripts/migrate.js', import.meta.url), 'utf8');
  assert.equal((sql.match(/CREATE TABLE IF NOT EXISTS/gi) || []).length, 2);
  assert.equal((sql.match(/ON DELETE CASCADE/gi) || []).length, 2);
  assert.doesNotMatch(sql, /\b(ALTER|DROP|INSERT|UPDATE|DELETE FROM)\b/i);
  assert.match(runner, /'transfer_proofs\.sql', 'transfer_proof_data\.sql', 'registration_details\.sql'/);
});

test('v1 permanece compatible; v2 conserva exactamente personas, fechas, contacto y comentarios', async () => {
  await withApp(async (fake, request) => {
    const { secondAssociate, children, comments, ...v1 } = base;
    const old = await post(request, '/auth/register', { ...v1, email: 'v1@example.invalid', members: [{ name: 'Genérico', relationship: 'Hijo', birthDate: '' }] });
    assert.equal(old.status, 201); assert.equal(old.json.registrationVersion, undefined);
    assert.equal(fake.state.details.length, 0); assert.equal(fake.state.contacts.length, 0);
    const data = { ...base, email: 'completa@example.invalid', secondAssociate: { enabled: true, name: '  Sol  ', surname: '  Ejemplo  ', phone: '+34 612 345 678', email: 'OTRO@EXAMPLE.INVALID', birthDate: '1984-02-29' }, children: [{ name: '  Lucía  ', birthDate: '2015-05-06' }, {}, { birthDate: '' }], members: [{ name: 'Genérico', relationship: 'Vecino', birthDate: '2000-02-29' }], comments: ' Primera línea\n=Segunda línea ' };
    const created = await post(request, '/auth/register/v2', data);
    assert.equal(created.status, 201); assert.equal(created.json.registrationVersion, 2);
    const fid = created.json.family.id, uid = created.json.user.id;
    const rows = fake.state.members.filter(m => m.family_id === fid);
    assert.deepEqual(rows.map(m => [m.name, m.relationship]), [['Titular ficticio', 'Titular'], ['Sol Ejemplo', 'Segundo asociado'], ['Lucía', 'Hijo/a'], ['', 'Hijo/a'], ['', 'Hijo/a'], ['Genérico', 'Vecino']]);
    assert.deepEqual(rows.map(m => fake.state.dates.find(d => d.member_id === m.id)?.birth_date ?? null), ['1980-01-01', '1984-02-29', '2015-05-06', null, null, '2000-02-29']);
    assert.deepEqual(fake.state.contacts.find(c => c.member_id === rows[1].id), { member_id: rows[1].id, given_name: 'Sol', surname: 'Ejemplo', phone: '+34 612 345 678', email: 'otro@example.invalid' });
    const result = await request('/member/registration-details', { user: uid });
    assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(result.json, { ok: true, registrationVersion: 2, comments: data.comments, secondAssociate: { enabled: true, memberId: rows[1].id, name: 'Sol', surname: 'Ejemplo', phone: '+34 612 345 678', email: 'otro@example.invalid', birthDate: '1984-02-29' } });
    assert.deepEqual((await request(`/admin/families/${fid}/registration-details`, { user: 3 })).json, result.json);
    const audit = JSON.stringify(fake.state.audits);
    for (const sensitive of ['Sol', 'Ejemplo', '+34', 'otro@example.invalid', '1984-02-29', 'Primera línea']) assert.ok(!audit.includes(sensitive));
  });
});

test('v2 admite datos opcionales en blanco y 0–5 hijos sin inventar nombres', async () => {
  await withApp(async (fake, request) => {
    for (const [secondAssociate, children, email] of [
      [{ enabled: false, name: '', surname: '', phone: '', email: '', birthDate: '' }, [], 'cero@example.invalid'],
      [{ enabled: true }, [{}, {}, {}, {}, {}], 'cinco@example.invalid'],
      [{ enabled: true, name: '', surname: 'Apellido', phone: '', email: '', birthDate: null }, [], 'apellido@example.invalid'],
    ]) {
      const created = await post(request, '/auth/register/v2', { ...base, email, secondAssociate, children });
      assert.equal(created.status, 201);
      const rows = fake.state.members.filter(m => m.family_id === created.json.family.id);
      assert.equal(rows.length, 1 + Number(secondAssociate.enabled) + children.length);
      assert.equal(rows.filter(m => m.relationship === 'Hijo/a' && m.name === '').length, children.length);
      const details = await request('/member/registration-details', { user: created.json.user.id });
      assert.equal(details.json.secondAssociate.enabled, secondAssociate.enabled);
      if (secondAssociate.enabled && !secondAssociate.surname) assert.equal(details.json.secondAssociate.name, '');
      if (secondAssociate.surname && !secondAssociate.name) {
        assert.equal(rows.find(m => m.relationship === 'Segundo asociado').name, '');
        assert.equal(details.json.secondAssociate.surname, 'Apellido');
      }
    }
  });
});

test('el límite global admite exactamente 100 personas contando todas las categorías', async () => {
  await withApp(async (fake, request) => {
    const members = Array.from({ length: 93 }, (_, index) => ({ name: `Genérico ${index}`, relationship: 'Otro' }));
    const result = await post(request, '/auth/register/v2', { ...base, secondAssociate: { enabled: true }, children: [{}, {}, {}, {}, {}], members });
    assert.equal(result.status, 201);
    const rows = fake.state.members.filter(m => m.family_id === result.json.family.id);
    assert.equal(rows.length, 100);
    assert.equal(rows.filter(m => m.relationship === 'Titular').length, 1);
    assert.equal(rows.filter(m => m.relationship === 'Segundo asociado').length, 1);
    assert.equal(rows.filter(m => m.relationship === 'Hijo/a').length, 5);
    assert.equal(rows.filter(m => m.relationship === 'Otro').length, 93);
  });
});

test('v2 rechaza valores inválidos y no realiza ninguna escritura parcial', async () => {
  await withApp(async (fake, request) => {
    const cases = [
      { secondAssociate: undefined }, { secondAssociate: null }, { secondAssociate: {} }, { secondAssociate: { enabled: 'true' } }, { secondAssociate: { enabled: 1 } },
      { secondAssociate: { enabled: false, name: 'No vacío' } }, { secondAssociate: { enabled: false, birthDate: '2000-01-01' } },
      { secondAssociate: { enabled: true, name: null } }, { secondAssociate: { enabled: true, name: 'a'.repeat(161) } },
      { secondAssociate: { enabled: true, name: 'a'.repeat(80), surname: 'b'.repeat(80) } }, { secondAssociate: { enabled: true, name: '\nNombre' } },
      ...['+', '12345', '++34612345678', '+34 612 345 678 ext 1', '123(456789', '123)456789', '1234567890123456'].map(phone => ({ secondAssociate: { enabled: true, phone } })),
      ...['no-correo', 'a..b@example.invalid', '.a@example.invalid', 'a@-ejemplo.invalid', 'a@ejemplo..invalid'].map(email => ({ secondAssociate: { enabled: true, email } })),
      ...['2023-02-29', '9999-01-01', ' ', 42].map(birthDate => ({ secondAssociate: { enabled: true, birthDate } })),
      { children: undefined }, { children: null }, { children: {} }, { children: Array.from({ length: 6 }, () => ({})) },
      { children: [null] }, { children: [''] }, { children: [{ birthDate: '2024-02-30' }] }, { children: [{ birthDate: '9999-01-01' }] },
      { children: [{ name: null }] }, { children: [{ name: 'a'.repeat(161) }] }, { children: [{ name: 'Nombre\u0085' }] }, { children: [{ unknown: 'no' }] },
      { comments: null }, { comments: 'x'.repeat(2001) }, { comments: 'peligro\u0000' }, { comments: 'peligro\u0085' },
      { secondAssociate: { enabled: true, extra: 'no' } }, { typo: 1 }, { members: [{ name: 'A', unexpected: true }] },
      { members: Array.from({ length: 99 }, () => ({ name: 'X' })), secondAssociate: { enabled: true } },
      { members: Array.from({ length: 96 }, () => ({ name: 'X' })), children: [{}, {}, {}, {}] },
      { members: [{ name: 'X', relationship: 'titular' }] },
    ];
    const initial = structuredClone(fake.state);
    for (const invalid of cases) {
      const response = await post(request, '/auth/register/v2', { ...base, ...invalid });
      assert.equal(response.status, 400, JSON.stringify(invalid));
      assert.deepEqual(Object.keys(response.json).sort(), ['error', 'ok', 'registrationRejected', 'registrationVersion']);
      assert.equal(response.json.ok, false); assert.equal(response.json.registrationVersion, 2); assert.equal(response.json.registrationRejected, true);
      assert.equal(typeof response.json.error, 'string'); assert.ok(response.json.error.trim());
      assert.doesNotMatch(response.json.error, /Clave-sintetica|alta@example\.invalid|Dirección sintética/);
      assert.deepEqual(fake.state, initial, JSON.stringify(invalid));
    }
    assert.equal(fake.hashes, 0, 'Validación antes de bcrypt');
    assert.equal(fake.connections, 0, 'Validación antes de obtener conexión y transacción');
    assert.ok(!fake.calls.some(c => c.sql.startsWith('INSERT')));
  });
});

test('solo la validación síncrona v2 se marca; errores 400 posteriores y COMMIT incierto no se marcan', async t => {
  t.mock.method(console, 'error', () => {});
  await withApp(async (fake, request) => {
    const validation = await post(request, '/auth/register/v2', { ...base, privacyAccepted: false });
    assert.deepEqual(validation.json, { ok: false, registrationVersion: 2, registrationRejected: true, error: 'Debes aceptar expresamente la política de privacidad.' });
    assert.equal(fake.hashes, 0); assert.equal(fake.connections, 0);
    const legacy = await post(request, '/auth/register', { ...base, privacyAccepted: false });
    assert.equal(legacy.status, 400); assert.equal(legacy.json.registrationRejected, undefined); assert.equal(legacy.json.registrationVersion, undefined);
    const malformed = await request('/auth/register/v2', { method: 'POST', raw: '{"name":' });
    assert.equal(malformed.status, 400); assert.equal(malformed.json?.registrationRejected, undefined);
    const forbidden = await request('/auth/register/v2', { method: 'POST', data: base, requestOrigin: 'https://otro.example.invalid' });
    assert.equal(forbidden.status, 403); assert.equal(forbidden.json.registrationRejected, undefined);
    assert.equal(fake.hashes, 0); assert.equal(fake.connections, 0);

    // Use the very same class and status as real validation, but inject it outside
    // the scoped validation function, including after a successful COMMIT.
    let error400;
    try { birthDateOf('fecha no válida'); } catch (error) { error400 = error; }
    assert.equal(error400.status, 400);
    const unmarked = result => {
      assert.equal(result.status, 400);
      assert.equal(result.json.ok, false);
      assert.equal(result.json.registrationRejected, undefined);
      assert.equal(result.json.registrationVersion, undefined);
    };
    const normalHash = bcrypt.hash;
    bcrypt.hash = async () => { throw error400; };
    unmarked(await post(request, '/auth/register/v2', { ...base, email: 'bcrypt@example.invalid' }));
    bcrypt.hash = normalHash;
    const initial = structuredClone(fake.state);
    fake.failOn = sql => { if (sql.startsWith('INSERT INTO audit_log')) throw error400; return false; };
    unmarked(await post(request, '/auth/register/v2', { ...base, email: 'tx@example.invalid' }));
    fake.failOn = null;
    assert.deepEqual(fake.state, initial, 'El fallo transaccional se revierte');

    for (const stage of ['commit', 'release', 'regenerate', 'save', 'profile']) {
      const email = `${stage}@example.invalid`;
      const commits = fake.commits;
      if (stage === 'commit') fake.failCommit = error400; // COMMIT applied, acknowledgement lost
      if (stage === 'release') fake.failRelease = error400;
      if (stage === 'regenerate' || stage === 'save') fake.failSession = { stage, error: error400 };
      if (stage === 'profile') fake.failOn = sql => { if (sql.startsWith('SELECT id, name, email, role, family_id FROM users')) throw error400; return false; };
      unmarked(await post(request, '/auth/register/v2', { ...base, email }));
      fake.failOn = null;
      assert.equal(fake.commits, commits + 1, stage);
      assert.ok(fake.state.users.some(user => user.email === email), `${stage}: el alta ya puede existir`);
    }
    const duplicate = await post(request, '/auth/register/v2', { ...base, email: 'uno@example.invalid' });
    assert.equal(duplicate.status, 409); assert.equal(duplicate.json.registrationRejected, undefined);
  });
});

test('rollbacks en cada etapa v2, duplicados y falta de migración', async t => {
  t.mock.method(console, 'error', () => {});
  await withApp(async (fake, request) => {
    const initial = structuredClone(fake.state);
    for (const stage of ['INSERT INTO family_registration_details', 'INSERT INTO member_registration_contacts', 'INSERT INTO member_birth_dates', 'INSERT INTO audit_log']) {
      fake.failOn = stage;
      const response = await post(request, '/auth/register/v2', { ...base, secondAssociate: { enabled: true, birthDate: '1980-01-01' }, children: [{ birthDate: '2010-01-01' }] });
      assert.equal(response.status, 500, stage); assert.equal(response.json.registrationRejected, undefined, stage); assert.deepEqual(fake.state, initial, stage);
    }
    let dates = 0;
    fake.failOn = sql => sql.startsWith('INSERT INTO member_birth_dates') && ++dates === 3;
    assert.equal((await post(request, '/auth/register/v2', { ...base, secondAssociate: { enabled: true, birthDate: '1980-01-01' }, children: [{ birthDate: '2010-01-01' }] })).status, 500);
    assert.equal(dates, 3); assert.deepEqual(fake.state, initial, 'Fallo al guardar fecha del hijo revierte todo');
    assert.equal((await post(request, '/auth/register/v2', { ...base, email: 'uno@example.invalid' })).status, 409);
    assert.deepEqual(fake.state, initial);
  });
});

test('aislamiento, roles, familia antigua, revocación y contacto borrado', async () => {
  await withApp(async (fake, request) => {
    assert.equal((await request('/member/registration-details')).status, 401);
    assert.equal((await request('/member/registration-details')).headers.get('cache-control'), 'private, no-store');
    assert.deepEqual((await request('/member/registration-details', { user: 1 })).json, { ok: true, registrationVersion: null, comments: null, secondAssociate: null });
    assert.equal((await request('/admin/families/1/registration-details')).status, 401);
    assert.equal((await request('/admin/families/1/registration-details', { user: 1 })).status, 403);
    assert.equal((await request('/admin/families/0/registration-details', { user: 3 })).status, 400);
    assert.equal((await request('/admin/families/999/registration-details', { user: 3 })).status, 404);
    const created = await post(request, '/auth/register/v2', { ...base, secondAssociate: { enabled: true, name: 'Confidencial' }, comments: 'Comentario confidencial' });
    const fid = created.json.family.id, uid = created.json.user.id;
    assert.deepEqual((await request('/member/registration-details', { user: 1 })).json, { ok: true, registrationVersion: null, comments: null, secondAssociate: null });
    const admin = await request(`/admin/families/${fid}/registration-details`, { user: 3 });
    assert.equal(admin.headers.get('cache-control'), 'private, no-store'); assert.equal(admin.json.comments, 'Comentario confidencial');
    fake.beforeBegin = state => { state.users.find(u => u.id === uid).family_id = 2; };
    const stale = await request('/member/registration-details', { user: uid });
    assert.equal(stale.status, 409); assert.equal(stale.headers.get('cache-control'), 'private, no-store');
    fake.state.users.find(u => u.id === uid).family_id = fid;
    const id = admin.json.secondAssociate.memberId;
    fake.state.contacts = fake.state.contacts.filter(c => c.member_id !== id);
    fake.state.members = fake.state.members.filter(m => m.id !== id);
    assert.deepEqual((await request('/member/registration-details', { user: uid })).json.secondAssociate, { enabled: true, memberId: null, name: null, surname: null, phone: null, email: null, birthDate: null });
  });
});

test('contratos familiares v2: cookie compartida, identidad, revinculación y orden de bloqueo', async () => {
  await withApp(async (fake, request) => {
    fake.state.details.push({ family_id: 1, second_associate_enabled: false, comments: 'Secreto A' }, { family_id: 2, second_associate_enabled: false, comments: 'Secreto B' });
    fake.state.users.push({ id: 4, family_id: 1, role: 'member', active: 1, name: 'Otra cuenta A', email: 'otra@example.invalid' });
    let cookie = 'test.sid=1';
    const expected = { userId: 1, familyId: 1 };
    const auth = await request('/auth/me', { cookie });
    assert.equal(auth.json.user.id, 1); assert.equal(auth.json.user.familyId, 1);
    const initial = await request('/member/summary/v2', { cookie, expected });
    assert.equal(initial.status, 200); assert.deepEqual(initial.json.identity, expected); assert.equal(initial.json.family.id, 1);
    const details = await request('/member/registration-details/v2', { cookie, expected });
    assert.equal(details.status, 200); assert.equal(details.json.comments, 'Secreto A'); assert.deepEqual(details.json.identity, expected);
    assert.equal(details.headers.get('cache-control'), 'private, no-store');
    const calls = fake.calls.slice(-4).map(c => c.sql);
    assert.match(calls[0], /FROM users WHERE id = \? LIMIT 1/);
    assert.match(calls[1], /FROM families WHERE id = \? FOR UPDATE/);
    assert.match(calls[2], /FROM users WHERE id = \? FOR UPDATE/);
    assert.match(calls[3], /FROM family_registration_details/);
    const events = await request('/member/events/v2', { cookie, expected });
    assert.equal(events.status, 200); assert.deepEqual(events.json.identity, expected); assert.equal(events.json.events[0].rsvp, false);

    // A second tab logs in to B: the browser sends B's cookie on A's next request.
    cookie = 'test.sid=2';
    for (const path of ['/member/summary/v2', '/member/registration-details/v2', '/member/events/v2']) {
      const before = fake.calls.length;
      const result = await request(path, { cookie, expected });
      assert.equal(result.status, 409); assert.doesNotMatch(result.text, /Secreto [AB]|"members"/);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.ok(!fake.calls.slice(before).some(c => /family_registration_details|family_members fm|FROM events e/.test(c.sql)));
    }
    // Even two users of the same family cannot impersonate one another by choosing headers.
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=4', expected })).status, 409);
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=1' })).status, 400);
    assert.equal((await request('/member/registration-details/v2', { expected })).status, 401);
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=3', expected })).status, 403);

    // The account moves after requireUser has read it but before the transaction locks it.
    for (const path of ['/member/summary/v2', '/member/registration-details/v2']) {
      fake.state.users.find(u => u.id === 1).family_id = 1;
      fake.beforeBegin = state => { state.users.find(u => u.id === 1).family_id = 2; };
      const before = fake.calls.length;
      const result = await request(path, { cookie: 'test.sid=1', expected });
      assert.equal(result.status, 409); assert.doesNotMatch(result.text, /Secreto [AB]/);
      assert.ok(!fake.calls.slice(before).some(c => /family_registration_details|family_members fm/.test(c.sql)));
    }
    fake.state.users.find(u => u.id === 1).family_id = 1;
    fake.beforeBegin = state => { state.users.find(u => u.id === 1).active = 0; };
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=1', expected })).status, 409);
    fake.state.users.find(u => u.id === 1).active = 1;
    fake.state.families.find(f => f.id === 1).status = 'inactive';
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=1', expected })).status, 409);
    assert.equal((await request('/member/summary/v2', { cookie: 'test.sid=1', expected })).status, 409);
    fake.state.families.find(f => f.id === 1).status = 'pending';
    assert.equal((await request('/member/registration-details/v2', { cookie: 'test.sid=1', expected })).status, 200);
    // Old routes remain compatible, but cannot satisfy the new v2 precondition contract.
    assert.equal((await request('/member/registration-details', { cookie: 'test.sid=1' })).json.comments, 'Secreto A');
  });
});

test('mutaciones familiares v2 no utilizan los identificadores del cliente como autorización', async () => {
  await withApp(async (fake, request) => {
    const expected = { userId: 1, familyId: 1 };
    const before = structuredClone(fake.state);
    for (const [path, method, data] of [
      ['/member/members/v2', 'POST', { name: 'Sintético', relationship: '' }],
      ['/member/members/2/birth-date/v2', 'PUT', { birthDate: '2001-01-01' }],
      ['/member/members/2/v2', 'DELETE', undefined],
    ]) {
      const response = await request(path, { cookie: 'test.sid=2', expected, method, data });
      assert.equal(response.status, 409); assert.deepEqual(fake.state, before);
    }
    fake.beforeBegin = state => { state.users.find(u => u.id === 1).family_id = 2; };
    const moved = await request('/member/members/v2', { cookie: 'test.sid=1', expected, method: 'POST', data: { name: 'No crear', relationship: '' } });
    assert.equal(moved.status, 409); assert.equal(fake.state.members.length, before.members.length);
    fake.state.users.find(u => u.id === 1).family_id = 1;
    const added = await request('/member/members/v2', { cookie: 'test.sid=1', expected, method: 'POST', data: { name: 'Sí crear', relationship: '' } });
    assert.equal(added.status, 201); assert.deepEqual(added.json.identity, expected); assert.equal(added.json.member.family_id, 1);
  });
});

const legacyCases = [
  { name: 'detalles', path: '/member/registration-details', status: 200 },
  { name: 'resumen', path: '/member/summary', status: 200 },
  { name: 'perfil', path: '/member/profile', method: 'PUT', data: { name: 'Nuevo', email: 'nuevo@example.invalid', phone: '', address: 'Dirección nueva' }, status: 200 },
  { name: 'alta de miembro', path: '/member/members', method: 'POST', data: { name: 'Nuevo miembro', relationship: 'Familiar' }, status: 201 },
  { name: 'fecha de miembro', path: '/member/members/10/birth-date', method: 'PUT', data: { birthDate: '2000-01-01' }, status: 200 },
  { name: 'borrado de miembro', path: '/member/members/10', method: 'DELETE', status: 200 },
];

function legacyFixture(fake) {
  fake.state.members.push({ id: 10, family_id: 1, name: 'Contacto sintético', relationship: 'Familiar' });
  fake.state.details.push({ family_id: 1, second_associate_enabled: true, comments: 'Comentario privado' });
  fake.state.contacts.push({ member_id: 10, given_name: 'Contacto', surname: '', phone: '', email: '' });
}

for (const route of legacyCases) {
  const options = { user: 1, method: route.method, data: route.data };
  test(`v1 ${route.name}: familia inactiva antes y durante la transacción no permite operar`, async () => {
    for (const stage of ['antes', 'antes de iniciar', 'antes de bloquear familia']) await withApp(async (fake, request) => {
      legacyFixture(fake);
      const deactivate = state => { state.families[0].status = 'inactive'; };
      if (stage === 'antes') deactivate(fake.state);
      else if (stage === 'antes de iniciar') fake.beforeBegin = deactivate;
      else fake.beforeFamilyLock = deactivate;
      const expected = structuredClone(fake.state); expected.families[0].status = 'inactive';
      const result = await request(route.path, options);
      assert.equal(result.status, 409, stage);
      assert.equal(result.json.ok, false, stage);
      assert.doesNotMatch(result.text, /Comentario privado|Contacto sintético/, stage);
      assert.deepEqual(fake.state, expected, stage);
      assert.equal(fake.commits, 0, stage);
      const calls = fake.calls.map(c => c.sql);
      const familyLocks = calls.filter(s => s.includes('FROM families WHERE id = ? FOR UPDATE'));
      assert.ok(familyLocks.length >= 1 && familyLocks.some(s => /\bstatus\b/.test(s)), stage);
      assert.ok(!calls.some(s => s.includes('FROM users WHERE') && s.endsWith('FOR UPDATE')), stage);
      assert.ok(!calls.some(s => /family_registration_details|family_members|family_payment_preferences|\bcharges\b|^(UPDATE|INSERT|DELETE)/.test(s)), stage);
    });
  });

  test(`v1 ${route.name}: revalida cuenta activa y vinculación bajo bloqueo`, async () => {
    for (const change of ['inactive', 'moved', 'deleted']) for (const stage of ['antes de iniciar', 'antes de bloquear cuenta']) await withApp(async (fake, request) => {
      legacyFixture(fake);
      const mutate = state => {
        if (change === 'inactive') state.users[0].active = 0;
        else if (change === 'moved') state.users[0].family_id = 2;
        else state.users = state.users.filter(u => u.id !== 1);
      };
      if (stage === 'antes de iniciar') fake.beforeBegin = mutate; else fake.beforeAccountLock = mutate;
      const expected = structuredClone(fake.state); mutate(expected);
      const result = await request(route.path, options);
      assert.equal(result.status, route.name === 'perfil' ? 404 : 409, `${change}, ${stage}`);
      assert.deepEqual(fake.state, expected, `${change}, ${stage}`);
      assert.equal(fake.commits, 0, `${change}, ${stage}`);
      const calls = fake.calls.map(c => c.sql);
      const familyLock = calls.findIndex(s => s.includes('FROM families WHERE id = ? FOR UPDATE'));
      const accountLock = calls.findIndex(s => s.includes('FROM users WHERE') && s.endsWith('FOR UPDATE'));
      assert.ok(familyLock >= 0 && accountLock > familyLock, `${change}, ${stage}`);
      assert.ok(!calls.some(s => /family_registration_details|family_members|family_payment_preferences|\bcharges\b|^(UPDATE|INSERT|DELETE)/.test(s)), `${change}, ${stage}`);
    });
  });

  test(`v1 ${route.name}: pending y active siguen funcionando sin cabeceras v2`, async () => {
    for (const status of ['pending', 'active']) await withApp(async (fake, request) => {
      legacyFixture(fake); fake.state.families[0].status = status;
      const result = await request(route.path, options);
      assert.equal(result.status, route.status, `${status}: ${result.text}`);
      assert.equal(result.json.identity, undefined, status);
      const calls = fake.calls.map(c => c.sql);
      const familyLock = calls.findIndex(s => s.includes('FROM families WHERE id = ? FOR UPDATE'));
      const accountLock = calls.findIndex(s => s.includes('FROM users WHERE') && s.endsWith('FOR UPDATE'));
      assert.ok(familyLock >= 0 && accountLock > familyLock, status);
      if (route.name === 'fecha de miembro' || route.name === 'borrado de miembro') {
        const memberLock = calls.findIndex(s => s.includes('FROM family_members WHERE id = ? AND family_id = ? FOR UPDATE'));
        assert.ok(memberLock > accountLock, status);
      }
      if (route.name === 'perfil') assert.equal(fake.state.members.find(m => m.id === 1).name, 'Nuevo');
      if (route.name === 'alta de miembro') assert.equal(result.json.member.name, 'Nuevo miembro');
      if (route.name === 'fecha de miembro') assert.equal(fake.state.dates.find(d => d.member_id === 10).birth_date, '2000-01-01');
      if (route.name === 'borrado de miembro') assert.ok(!fake.state.members.some(m => m.id === 10));
    });
  });
}

test('CSV separados protegidos neutralizan fórmulas y no duplican filas', async () => {
  await withApp(async (fake, request) => {
    const created = await post(request, '/auth/register/v2', { ...base, secondAssociate: { enabled: true, name: '=Fórmula', surname: '@Otra', phone: '+34 612 345 678', email: 'correo@example.invalid' }, comments: '=Fórmula\n"otra"' });
    assert.equal(created.status, 201);
    for (const path of ['/admin/export/registration-comments', '/admin/export/member-contacts']) {
      const anonymous = await request(path), member = await request(path, { user: 1 });
      assert.equal(anonymous.status, 401); assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
      assert.equal(member.status, 403); assert.equal(member.headers.get('cache-control'), 'private, no-store');
      const result = await request(path, { user: 3 });
      assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.match(result.headers.get('content-type'), /^text\/csv/); assert.match(result.text, /"'=Fórmula/);
    }
    const comments = await request('/admin/export/registration-comments', { user: 3 });
    assert.match(comments.text, /"family_id","comments","second_associate_enabled"/); assert.match(comments.text, /"'=Fórmula\n""otra""","1"/);
    const contacts = await request('/admin/export/member-contacts', { user: 3 });
    assert.match(contacts.text, /"family_id","member_id","given_name","surname","phone","email"/);
    assert.match(contacts.text, /"'@Otra"/); assert.match(contacts.text, /"'\+34 612 345 678"/);
    assert.equal(contacts.text.trimEnd().split('\r\n').length, 2);
  });
});

test('CSV conserva la selección original true/false incluso tras borrar el miembro y contacto', async () => {
  await withApp(async (fake, request) => {
    const yes = await post(request, '/auth/register/v2', { ...base, email: 'si@example.invalid', secondAssociate: { enabled: true, name: 'Contacto' }, comments: '+Sí' });
    const no = await post(request, '/auth/register/v2', { ...base, email: 'no@example.invalid', secondAssociate: { enabled: false }, comments: '@No' });
    assert.equal(yes.status, 201); assert.equal(no.status, 201);
    const yesFamily = yes.json.family.id, noFamily = no.json.family.id;
    const member = fake.state.members.find(m => m.family_id === yesFamily && m.relationship === 'Segundo asociado');
    const removed = await request(`/member/members/${member.id}`, { user: yes.json.user.id, method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.ok(!fake.state.members.some(m => m.id === member.id));
    assert.ok(!fake.state.contacts.some(c => c.member_id === member.id));
    const details = await request('/member/registration-details', { user: yes.json.user.id });
    assert.equal(details.json.secondAssociate.enabled, true); assert.equal(details.json.secondAssociate.memberId, null);
    const csv = await request('/admin/export/registration-comments', { user: 3 });
    assert.equal(csv.status, 200);
    assert.deepEqual(csv.text.trimEnd().split('\r\n'), [
      '"family_id","comments","second_associate_enabled"',
      `"${yesFamily}","'+Sí","1"`,
      `"${noFamily}","'@No","0"`,
    ]);
    const contacts = await request('/admin/export/member-contacts', { user: 3 });
    assert.deepEqual(contacts.text.trimEnd().split('\r\n'), ['"family_id","member_id","given_name","surname","phone","email"']);
  });
});

test.after(async () => { await db.end(); });
