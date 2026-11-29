import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import express from 'express';
import db from '../server/lib/db.js';
import router from '../server/routes/core.js';

const origin = 'http://localhost:3333';
const valid = { name: 'Titular ficticio', contactEmail: 'CONTACTO@example.invalid', phone: '600 000 000', address: 'Dirección ficticia', birthDate: '1980-02-29', paymentPreference: 'subscription', secondAssociate: { enabled: true, name: 'Segunda', surname: 'Persona', phone: '+34 611 222 333', email: 'SEGUNDA@example.invalid', birthDate: '1984-02-29' }, children: [{ name: '  Lucía  ', birthDate: '2015-01-02' }, {}], comments: 'Comentario privado\nLínea 2', members: [{ name: 'Otra persona', relationship: 'Familiar', birthDate: '2000-01-01' }] };

function fakeDatabase() {
  let state = { users: [{ id: 1, role: 'admin', active: 1, family_id: null }, { id: 2, role: 'member', active: 1, family_id: 4 }], families: [], members: [], dates: [], contacts: [], secondContacts: [], preferences: [], details: [], audits: [], history: [], charges: [] };
  let snapshot; const fake = { calls: [], connections: 0, destroyed: 0, released: 0, failOn: '', failCommit: false, changeBeforeLock: null, failRollback: false, get state() { return state; } };
  const execute = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, ' ').trim(); fake.calls.push({ sql: s, args });
    if (fake.failOn && s.includes(fake.failOn)) throw new Error('fallo sintético');
    if (s.startsWith('SELECT id, family_id, role, active FROM users WHERE id = ?')) {
      if (s.endsWith('FOR UPDATE') && fake.changeBeforeLock) { fake.changeBeforeLock(state); fake.changeBeforeLock = null; snapshot = structuredClone(state); }
      return [state.users.filter(x => x.id === Number(args[0])).map(x => ({ ...x }))];
    }
    if (s.startsWith('INSERT INTO families')) { const id = state.families.length + 10; state.families.push({ id, address: args[0], phone: args[1], status: s.includes("'pending'") ? 'pending' : args[2] }); return [{ insertId: id }]; }
    if (s.startsWith('INSERT INTO admin_family_contacts')) { state.contacts.push({ family_id: args[0], contact_email: args[1] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO family_payment_preferences')) { state.preferences.push({ family_id: args[0], payment_preference: args[1] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO family_members')) { const id = state.members.length + 20; state.members.push({ id, family_id: args[0], name: args[1], relationship: s.includes("'Titular'") ? 'Titular' : args[2] }); return [{ insertId: id }]; }
    if (s.startsWith('INSERT INTO member_birth_dates')) { state.dates.push({ member_id: args[0], birth_date: args[1] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO family_registration_details')) { state.details.push({ family_id: args[0], enabled: args[1], comments: args[2] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO member_registration_contacts')) { state.secondContacts.push({ member_id: args[0], name: args[1], surname: args[2], phone: args[3], email: args[4] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO historical_standing')) { state.history.push(args); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO charges')) { state.charges.push(args); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO audit_log')) { state.audits.push({ userId: args[0], action: args[1], entityId: args[3], details: args[4] }); return [{ affectedRows: 1 }]; }
    if (s.startsWith('SELECT id FROM families WHERE id = ?')) return [state.families.filter(x => x.id === Number(args[0])).map(x => ({ id: x.id }))];
    if (s.startsWith('SELECT contact_email FROM admin_family_contacts')) return [state.contacts.filter(x => x.family_id === Number(args[0])).map(x => ({ contact_email: x.contact_email }))];
    throw new Error(`Consulta inesperada: ${s}`);
  };
  const conn = { execute, async beginTransaction() { snapshot = structuredClone(state); }, async commit() { snapshot = null; if (fake.failCommit) throw new Error('COMMIT sin respuesta'); }, async rollback() { if (fake.failRollback) throw new Error('rollback sin respuesta'); if (snapshot) state = snapshot; snapshot = null; }, release() { fake.released++; }, destroy() { fake.destroyed++; } };
  const query = async sql => { if (sql.startsWith('SELECT family_id, contact_email FROM admin_family_contacts')) return [structuredClone(state.contacts)]; throw new Error('Consulta inesperada'); };
  return Object.assign(fake, { execute, query, conn });
}
async function withApp(fn) {
  const fake = fakeDatabase(); const old = { execute: db.execute, query: db.query, getConnection: db.getConnection, origin: process.env.APP_ORIGIN };
  db.execute = fake.execute; db.query = fake.query; db.getConnection = async () => { fake.connections++; return fake.conn; }; process.env.APP_ORIGIN = origin;
  const app = express(); app.use(express.json()); app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || undefined, destroy(cb) { cb(); } }; next(); }); app.use('/api', router);
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const request = async (path, { user = 1, expected = 1, method = 'GET', data } = {}) => {
    const headers = { Origin: origin, 'X-Test-User': String(user), 'X-Expected-User-Id': String(expected) };
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers, ...(data !== undefined ? { body: JSON.stringify(data) } : {}) });
    const text = await response.text(); let json; try { json = JSON.parse(text); } catch {} return { status: response.status, text, json, headers: response.headers };
  };
  try { await fn(fake, request); } finally { await new Promise(resolve => server.close(resolve)); db.execute = old.execute; db.query = old.query; db.getConnection = old.getConnection; if (old.origin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = old.origin; }
}
const post = (request, data = valid, options = {}) => request('/admin/families/v2', { method: 'POST', data, ...options });

test('alta administrativa conserva dirección obligatoria y admite detalles de vivienda omitidos', async () => withApp(async (fake, request) => {
  for (const address of ['Madrid, Valparaíso', 'Madrid, Valparaíso, letra B', 'Madrid, n.º 7, Valparaíso, bloque 3, piso Bajo, letra A']) {
    const result = await post(request, { ...valid, address });
    assert.equal(result.status, 201);
    assert.equal(fake.state.families.find(family => family.id === result.json.id).address, address);
  }
  const initial = structuredClone(fake.state), connections = fake.connections;
  for (const address of [undefined, null, '', '   ', 'x'.repeat(256), 'Madrid\u0000, Valparaíso']) {
    const result = await post(request, { ...valid, address });
    assert.equal(result.status, 400);
    assert.equal(result.json.familyCreateRejected, true);
    assert.deepEqual(fake.state, initial);
    assert.equal(fake.connections, connections);
  }
}));

test('migración de contacto exclusivamente aditiva y sin cuenta', async () => {
  const sql = await readFile(new URL('../database/admin_family_contacts.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS admin_family_contacts/); assert.match(sql, /ON DELETE CASCADE/); assert.doesNotMatch(sql, /\b(?:ALTER|DROP|INSERT|UPDATE|DELETE FROM)\b/i);
});
test('administración v2 conserva todos los datos, sin cuenta, consentimiento, historial ni cobro', async () => withApp(async (fake, request) => {
  const response = await post(request); assert.equal(response.status, 201); assert.deepEqual(response.json, { ok: true, familyCreateVersion: 2, id: 10, identity: { userId: 1 } });
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(fake.state.families.map(f => f.status), ['pending']); assert.equal(fake.state.users.length, 2);
  assert.deepEqual(fake.state.members.map(m => [m.name, m.relationship]), [['Titular ficticio', 'Titular'], ['Segunda Persona', 'Segundo asociado'], ['Lucía', 'Hijo/a'], ['', 'Hijo/a'], ['Otra persona', 'Familiar']]);
  assert.deepEqual(fake.state.members.map(m => fake.state.dates.find(d => d.member_id === m.id)?.birth_date ?? null), ['1980-02-29', '1984-02-29', '2015-01-02', null, '2000-01-01']);
  assert.equal(fake.state.contacts[0].contact_email, 'contacto@example.invalid'); assert.equal(fake.state.secondContacts[0].email, 'segunda@example.invalid'); assert.equal(fake.state.preferences[0].payment_preference, 'subscription'); assert.equal(fake.state.details[0].comments, valid.comments);
  assert.equal(fake.state.audits.length, 1); assert.deepEqual(fake.state.audits[0], { userId: 1, action: 'admin_family_create_v2', entityId: '10', details: null });
  assert.equal(fake.state.history.length, 0); assert.equal(fake.state.charges.length, 0);
  const contact = await request('/admin/families/10/admin-contact/v2'); assert.deepEqual(contact.json, { ok: true, identity: { userId: 1 }, contactEmail: 'contacto@example.invalid' }); assert.equal(contact.headers.get('cache-control'), 'private, no-store');
  const csv = await request('/admin/export/admin-family-contacts'); assert.equal(csv.status, 200); assert.match(csv.headers.get('content-type'), /^text\/csv/); assert.equal(csv.headers.get('cache-control'), 'private, no-store'); assert.match(csv.text, /"family_id","contact_email"/); assert.match(csv.text, /contacto@example.invalid/); assert.doesNotMatch(csv.text, /segunda@example.invalid/);
  assert.equal((await request('/admin/export/admin-family-contacts', { user: 2 })).status, 403);
  assert.equal((await request('/admin/families/10/admin-contact/v2', { user: 2 })).status, 403);
  assert.equal((await request('/admin/export/admin-family-contacts', { expected: 2 })).status, 409);
  assert.equal((await request('/admin/families/10/admin-contact/v2', { expected: 2 })).status, 409);
  // Protection also applies to corrupt/imported legacy values, not just validated inputs.
  fake.state.contacts.push({ family_id: 11, contact_email: '=FORMULA' });
  const escaped = await request('/admin/export/admin-family-contacts'); assert.match(escaped.text, /"'=FORMULA"/);
}));
test('validación previa rechaza credenciales, consentimiento, fechas y datos incoherentes sin iniciar transacción', async () => withApp(async (fake, request) => {
  for (const invalid of [{ password: 'no' }, { privacyAccepted: true }, { status: 'active' }, { existingBefore2026: true }, { contactEmail: 'malo' }, { birthDate: '9999-01-01' }, { birthDate: '2023-02-29' }, { children: Array(6).fill({}) }, { children: [{ name: null }] }, { children: [{ name: 'x'.repeat(161) }] }, { children: [{ name: 'Nombre\u0085' }] }, { secondAssociate: { enabled: false, name: 'Incoherente' } }, { members: [{ name: 'x', relationship: 'Titular' }] }, { unexpected: 1 }]) {
    const result = await post(request, { ...valid, ...invalid }); assert.equal(result.status, 400, JSON.stringify(invalid)); assert.equal(result.json.familyCreateRejected, true); assert.equal(result.json.familyCreateVersion, 2);
  }
  assert.equal(fake.connections, 0); assert.equal(fake.state.families.length, 0);
}));
test('roles y cambios de identidad se comprueban antes de escribir', async () => withApp(async (fake, request) => {
  assert.equal((await post(request, valid, { user: 0 })).status, 401); assert.equal((await post(request, valid, { user: 2, expected: 2 })).status, 403); assert.equal((await post(request, valid, { expected: 2 })).status, 409); assert.equal(fake.connections, 0);
  fake.changeBeforeLock = state => { state.users[0].role = 'member'; }; assert.equal((await post(request)).status, 409); assert.equal(fake.state.families.length, 0);
}));
test('fallos intermedios y migración ausente revierten; COMMIT y rollback inciertos destruyen conexión', async t => {
  t.mock.method(console, 'error', () => {});
  for (const stage of ['admin_family_contacts', 'family_payment_preferences', 'family_registration_details', 'member_registration_contacts', 'member_birth_dates', 'audit_log']) await withApp(async (fake, request) => {
    fake.failOn = stage; const result = await post(request); assert.equal(result.status, 500, stage); assert.equal(fake.state.families.length, 0, stage); assert.equal(fake.state.audits.length, 0, stage); assert.equal(result.json.familyCreateRejected, undefined);
  });
  await withApp(async (fake, request) => { fake.failCommit = true; const result = await post(request); assert.equal(result.status, 503); assert.equal(fake.state.families.length, 1); assert.equal(fake.destroyed, 1); assert.equal(fake.released, 0); assert.equal(result.json.familyCreateRejected, undefined); });
  await withApp(async (fake, request) => { fake.failOn = 'audit_log'; fake.failRollback = true; const result = await post(request); assert.equal(result.status, 503); assert.equal(fake.destroyed, 1); assert.equal(fake.released, 0); assert.equal(result.json.familyCreateRejected, undefined); });
});
test('la ruta histórica conserva standing y exención documentados', async () => withApp(async (fake, request) => {
  const result = await request('/admin/families', { method: 'POST', data: { name: 'Histórica', address: 'Dirección', phone: '', source: 'Documento', status: 'pending', existingBefore2026: true, members: [] } });
  assert.equal(result.status, 201); assert.equal(fake.state.history.length, 1); assert.equal(fake.state.charges.length, 1); assert.equal(fake.state.contacts.length, 0); assert.equal(fake.state.details.length, 0);
}));
