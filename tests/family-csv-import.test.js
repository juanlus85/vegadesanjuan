import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import db from '../server/lib/db.js';
import { checkOrigin } from '../server/lib/auth.js';
import { createAdminFamilyImportRouter } from '../server/routes/admin-family-import.js';
import { HEADERS, MAX_CSV_BYTES, csvCell, parseCsv, templateCsv, validateRows } from '../server/lib/family-csv-import.js';

const origin = 'http://localhost:4321';
const quoted = value => `"${String(value).replace(/"/g, '""')}"`;
const csv = (rows, sep = ';', bom = true) => (bom ? '\ufeff' : '') + [HEADERS, ...rows.map(row => HEADERS.map(key => row[key] ?? ''))].map(row => row.map(quoted).join(sep)).join('\r\n') + '\r\n';
const row = (changes = {}) => ({ fuente: 'Fichero de prueba', nombre_titular: 'Titular ficticio', correo_contacto: 'persona@example.invalid', telefono: '+34 600 000 001', vivienda: 'Vivienda ficticia', fecha_nacimiento_titular: '1980-02-29', preferencia_pago: 'manual', segundo_asociado: 'no', numero_hijos: '0', ...changes });
const parsed = changes => validateRows(parseCsv(csv([row(changes)]), ';'))[0];

test('plantilla vacía con BOM, encabezados únicos y protección de fórmulas al exportar', () => {
  assert.equal(templateCsv(), '\ufeff' + HEADERS.map(csvCell).join(';') + '\r\n');
  assert.equal(new Set(HEADERS).size, HEADERS.length);
  for (const value of ['=1+1', ' \t+2', '-1', '@x', '\ttexto', '\ntexto']) assert.ok(csvCell(value).startsWith('"\''), value);
  assert.equal(csvCell('"texto"'), '"""texto"""');
  assert.doesNotMatch(templateCsv(), /@example|1980|fictici/i);
});
test('punto y coma o coma, BOM o no, CSV con comillas, delimitadores y CRLF entrecomillados', () => {
  const x = row({ vivienda: 'Portal; «Sur», "A"', comentarios: 'Línea 1\r\nLínea 2', segundo_asociado: 'sí', segundo_nombre: 'Segunda', numero_hijos: '1', hijo_1_nombre: 'Persona menor', hijo_1_fecha_nacimiento: '2016-02-29', otras_personas_json: '[{"nombre":"Otra","relacion":"Familiar"}]' });
  for (const delimiter of [';', ',']) for (const bom of [true, false]) {
    const parsedRows = parseCsv(csv([x], delimiter, bom), delimiter); assert.equal(parsedRows[0].vivienda, x.vivienda); assert.equal(parsedRows[0].comentarios, x.comentarios);
    const result = validateRows(parsedRows)[0]; assert.deepEqual(result.errors, []); assert.deepEqual(result.review, []); assert.match(result.warnings[0], /clave externa/);
  }
});
test('fallan cerrados sintaxis, cabeceras, límite, Unicode y separador equivocado', () => {
  assert.throws(() => parseCsv('', ';'));
  assert.throws(() => parseCsv(templateCsv(), ';'), /no contiene familias/);
  assert.throws(() => parseCsv(csv([row()], ','), ';'), /cabeceras|columnas|comillas/i);
  assert.throws(() => parseCsv(csv([row()]) + '"sin cierre', ';'), /sin cerrar/);
  assert.throws(() => parseCsv(csv([row()]).replace('"Fichero de prueba"', '"Fichero"X'), ';'), /después/);
  assert.throws(() => parseCsv(csv([row()]).replace('"Fichero de prueba"', 'Fi"chero'), ';'), /mal colocadas/);
  assert.throws(() => parseCsv(csv([row()]).replace('\r\n', '\r'), ';'), /aislado/);
  assert.throws(() => parseCsv(csv(Array.from({ length: 51 }, () => row())), ';'), /máximo 50/);
  assert.throws(() => parseCsv('x'.repeat(MAX_CSV_BYTES + 1), ';'), /64 KiB/);
  assert.throws(() => parseCsv(csv([row({ fuente: '\ud800' })]), ';'), /Unicode/);
  assert.throws(() => parseCsv(csv([row()]).replace('"fuente"', '"comentarios"'), ';'), /cabeceras/i);
});
test('datos desconocidos quedan para revisión; fuente es obligatoria y no se inventa información', () => {
  const missing = parsed({ nombre_titular: '', correo_contacto: '', vivienda: '', fecha_nacimiento_titular: '', preferencia_pago: '', segundo_asociado: '', numero_hijos: '' });
  assert.equal(missing.errors.length, 0); assert.equal(missing.review.length, 7);
  assert.match(parsed({ fuente: '' }).errors[0], /Fuente/);
  assert.match(parsed({ fecha_nacimiento_titular: '2023-02-29' }).errors[0], /Fecha/);
  assert.deepEqual(parsed({ fecha_nacimiento_titular: '29/02/1980' }).errors, []);
  assert.match(parsed({ fecha_nacimiento_titular: '29/02/1981' }).errors[0], /Fecha/);
  assert.match(parsed({ fecha_nacimiento_titular: '29269' }).errors[0], /Fecha/);
  assert.match(parsed({ segundo_asociado: 'no', segundo_nombre: 'Otra' }).errors.join(' '), /segundo asociado/);
  assert.match(parsed({ segundo_asociado: 'sí', segundo_telefono: '000' }).errors.join(' '), /Teléfono/);
  assert.match(parsed({ numero_hijos: '1', hijo_2_nombre: 'Otra' }).errors.join(' '), /fuera/);
  assert.match(parsed({ numero_hijos: '6' }).errors.join(' '), /0 a 5/);
  assert.match(parsed({ preferencia_pago: 'tarjeta' }).errors.join(' '), /Preferencia/);
  assert.match(parsed({ otras_personas_json: '[{"nombre":"A","relacion":"Titular"}]' }).errors.join(' '), /Otras personas/);
  assert.match(parsed({ comentarios: 'a'.repeat(2001) }).errors.join(' '), /Comentarios/);
});
test('posibles duplicados dentro del CSV, también segundo correo, no se omite ni fusiona ninguna fila', () => {
  const results = validateRows(parseCsv(csv([row(), row({ correo_contacto: 'otra@example.invalid', segundo_correo: 'PERSONA@example.invalid', segundo_asociado: 'sí', nombre_titular: 'títular FICTICIO', vivienda: 'VIVIENDA ficticia' })]), ';'));
  assert.equal(results.length, 2); assert.deepEqual(results[0].duplicates.map(d => d.type).sort(), ['correo_csv', 'vivienda_nombre_csv']);
  assert.equal(results[1].duplicates.length, 2);
});
function fakeDb() {
  const fake = { calls: [], released: 0, destroyed: 0, connections: 0, commit: 0, rollback: 0, roleOnLock: 'admin', failOn: '', failRollback: false };
  fake.execute = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim(); fake.calls.push({ sql: s, params });
    if (fake.failOn && s.includes(fake.failOn)) throw new Error('NO MOSTRAR PII NI SECRETOS');
    if (s.startsWith('SELECT id, family_id, role, active FROM users WHERE id = ?')) {
      const id = Number(params[0]);
      if (id === 1) return [[{ id: 1, family_id: null, role: s.endsWith('FOR UPDATE') ? fake.roleOnLock : 'admin', active: 1 }]];
      if (id === 2) return [[{ id: 2, family_id: 22, role: 'member', active: 1 }]];
      return [[]];
    }
    if (s.includes('FROM users WHERE email = ?')) return [[{ family_id: '44' }]];
    if (s.includes('FROM families f LEFT JOIN family_members')) return [[{ family_id: '45' }]];
    throw new Error(`SQL no permitida: ${s}`);
  };
  fake.conn = { execute: fake.execute, async beginTransaction() {}, async rollback() { fake.rollback++; if (fake.failRollback) throw new Error('rollback'); }, async commit() { fake.commit++; }, release() { fake.released++; }, destroy() { fake.destroyed++; } };
  return fake;
}
async function withApp(callback) {
  const fake = fakeDb(); const old = { execute: db.execute, getConnection: db.getConnection, origin: process.env.APP_ORIGIN };
  db.execute = fake.execute; db.getConnection = async () => { fake.connections++; return fake.conn; }; process.env.APP_ORIGIN = origin;
  const app = express(); app.use(express.json({ limit: '128kb' })); app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || undefined, destroy(cb) { cb(); } }; next(); }); app.use('/api', checkOrigin, createAdminFamilyImportRouter());
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: 'Solicitud no válida.' }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const request = async (path, { user = 1, expected = 1, method = 'GET', data, requestOrigin = origin, type = 'application/json' } = {}) => {
    const headers = { 'X-Test-User': String(user), 'X-Expected-User-Id': String(expected), Origin: requestOrigin };
    if (data !== undefined) headers['Content-Type'] = type;
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/family-import/${path}`, { method, headers, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch {} return { status: res.status, text, json, headers: res.headers };
  };
  try { await callback(fake, request); } finally { await new Promise(resolve => server.close(resolve)); db.execute = old.execute; db.getConnection = old.getConnection; if (old.origin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = old.origin; }
}
const postPreview = (request, rows = [row()], extra = {}) => request('preview', { method: 'POST', data: { csv: csv(rows), delimiter: ';' }, ...extra });
test('router: solo admin real, origen e identidad; no-store y plantilla sin datos', async () => withApp(async (fake, request) => {
  assert.equal((await request('template', { user: 0 })).status, 401);
  assert.equal((await request('template', { user: 2, expected: 2 })).status, 403);
  assert.equal((await request('template', { expected: 2 })).status, 409);
  assert.equal((await postPreview(request, [row()], { requestOrigin: 'https://evil.invalid' })).status, 403);
  assert.equal((await postPreview(request, [row()], { type: 'text/plain' })).status, 415);
  assert.equal(fake.connections, 0);
  const result = await request('template'); assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'private, no-store'); assert.match(result.headers.get('content-type'), /^text\/csv/); assert.match(result.text, /fuente/); assert.equal(fake.rollback, 1); assert.equal(fake.commit, 0);
}));
test('router: previsualización devuelve todas las filas y coincidencias y nunca escribe, incluso en reimportación', async () => withApp(async (fake, request) => {
  for (let i = 0; i < 2; i++) {
    const result = await postPreview(request, [row(), row({ fuente: '', nombre_titular: '', vivienda: '' })]);
    assert.equal(result.status, 200); assert.equal(result.json.importEnabled, true); assert.deepEqual(result.json.identity, { userId: 1 }); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.json.rows.length, 2); assert.equal(result.json.rows[0].status, 'valid'); assert.equal(result.json.rows[1].status, 'error'); assert.equal(result.json.rows[0].values.fuente, 'Fichero de prueba');
    assert.deepEqual(result.json.rows[0].duplicates.filter(d => d.type.endsWith('_bd')).map(d => [d.type, d.familyId]), [['correo_bd', '44'], ['vivienda_nombre_bd', '45']]);
    assert.equal(result.json.rows[0].duplicates[0].type, 'correo_csv');
  }
  assert.equal(fake.commit, 0); assert.equal(fake.rollback, 2); assert.ok(fake.calls.every(call => /^SELECT\b/i.test(call.sql)));
}));
test('router: rol revocado bajo lock, fallos SQL y rollback fallido', async () => withApp(async (fake, request) => {
  fake.roleOnLock = 'member'; assert.equal((await postPreview(request)).status, 409); fake.roleOnLock = 'admin';
  fake.failOn = 'admin_family_contacts'; const failure = await postPreview(request); assert.equal(failure.status, 503); assert.doesNotMatch(failure.text, /SECRETOS|persona@example/); fake.failOn = '';
  fake.failRollback = true; assert.equal((await postPreview(request)).status, 503); assert.equal(fake.destroyed, 1); fake.failRollback = false;
  const malformed = await request('import', { method: 'POST', data: { confirm: true, csv: csv([row()]) } }); assert.equal(malformed.status, 400);
  assert.equal(fake.commit, 0); assert.ok(fake.calls.every(call => /^SELECT\b/i.test(call.sql)));
}));
test('router: valida forma, longitud, filas y CSRF antes de consultar duplicados', async () => withApp(async (fake, request) => {
  for (const data of [{ csv: csv([row()]), delimiter: ';', extra: 1 }, { csv: 'a'.repeat(MAX_CSV_BYTES + 1), delimiter: ';' }, { csv: csv(Array.from({ length: 51 }, () => row())), delimiter: ';' }, { csv: csv([row()]), delimiter: '|' }]) {
    assert.equal((await request('preview', { method: 'POST', data })).status, 400);
  }
  assert.equal(fake.connections, 0); assert.equal(fake.commit, 0);
}));
