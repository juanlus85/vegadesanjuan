import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import express from 'express';
import mysql from 'mysql2/promise';
import db from '../server/lib/db.js';
import { createAdminFamilyImportRouter } from '../server/routes/admin-family-import.js';
import { HEADERS, inspectFamilyCsvImportSchema } from '../server/lib/family-csv-import.js';

const installed = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const origin = 'http://localhost:4321';
const csv = rows => [HEADERS, ...rows.map(r => HEADERS.map(h => r[h] ?? ''))].map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n') + '\r\n';
const row = (key, overrides = {}) => ({ fuente: 'Libro de prueba', clave_fuente: key, nombre_titular: `Titular ${key}`, correo_contacto: `${key}@example.invalid`, vivienda: `Vivienda ${key}`, fecha_nacimiento_titular: '29/02/1980', preferencia_pago: 'subscription', segundo_asociado: 'no', numero_hijos: '0', ...overrides });
const input = (records, rows = records.map((_, i) => i + 2), requestId = randomUUID()) => ({ csv: csv(records), delimiter: ';', rows, confirm: true, requestId });
const sha = text => createHash('sha256').update(text).digest('hex');
async function waitSocket(socket, process) {
  for (let i = 0; i < 200; i++) {
    if (process.exitCode !== null) throw new Error(`MariaDB terminó: ${process.exitCode}`);
    try { const c = await mysql.createConnection({ socketPath: socket, user: 'root' }); await c.end(); return; } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
  }
  throw new Error('MariaDB privada no arrancó');
}
test('importación de familias en MariaDB privada: transacciones, concurrencia y recuperación', { skip: !installed && 'MariaDB no disponible', timeout: 120000 }, async t => {
  const dir = await mkdtemp('/tmp/family-csv-import-db-'), socket = join(dir, 'mysql.sock');
  let server, appServer, pool;
  const old = { getConnection: db.getConnection, execute: db.execute, origin: process.env.APP_ORIGIN };
  let inject = null;
  try {
    const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(init.status, 0, init.stderr);
    server = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${socket}`, `--pid-file=${join(dir, 'mysql.pid')}`, `--log-error=${join(dir, 'error.log')}`, '--skip-networking', '--innodb-buffer-pool-size=32M', '--max-connections=30'], { stdio: 'ignore' });
    await waitSocket(socket, server);
    const admin = await mysql.createConnection({ socketPath: socket, user: 'root' });
    await admin.query('CREATE DATABASE synthetic CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'); await admin.end();
    pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'synthetic', dateStrings: true, multipleStatements: true, connectionLimit: 10 });
    for (const file of ['schema.sql', 'birth_dates.sql', 'payment_preferences.sql', 'registration_details.sql', 'admin_family_contacts.sql', 'history.sql']) await pool.query(await readFile(resolve('database', file), 'utf8'));
    assert.deepEqual(await inspectFamilyCsvImportSchema(pool, { requireAll: false }), { present: [] });
    await assert.rejects(inspectFamilyCsvImportSchema(pool, { requireAll: true }), /Esquema/);
    await pool.query(await readFile(resolve('database', 'family_csv_import.sql'), 'utf8'));
    assert.equal((await inspectFamilyCsvImportSchema(pool, { requireAll: true })).present.length, 3);
    await pool.execute("INSERT INTO users (id, name, email, password_hash, role, active) VALUES (1, 'Admin', 'admin@example.invalid', 'x', 'admin', 1), (2, 'Admin2', 'admin2@example.invalid', 'x', 'admin', 1), (3, 'Miembro', 'member@example.invalid', 'x', 'member', 1)");
    db.execute = pool.execute.bind(pool);
    db.getConnection = async () => {
      const conn = await pool.getConnection();
      if (!inject) return conn;
      const action = inject; inject = null;
      return new Proxy(conn, { get(target, name) {
        if (name === 'execute' && action.execute) return async (sql, params) => action.execute(target, sql, params);
        if (name === 'commit' && action.commit) return () => action.commit(target);
        if (name === 'rollback' && action.rollback) return () => action.rollback(target);
        const value = target[name]; return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    process.env.APP_ORIGIN = origin;
    const app = express(); app.use(express.json({ limit: '128kb' }));
    app.use((req, _res, next) => { req.session = { userId: Number(req.get('X-Test-User')) || undefined, destroy(cb) { cb(); } }; next(); });
    let router = createAdminFamilyImportRouter();
    app.use('/api', (req, res, next) => router(req, res, next));
    app.use((_err, _req, res, _next) => res.status(500).json({ ok: false, error: 'Error' }));
    appServer = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const request = async (path, { method = 'GET', data, user = 1, expected = user } = {}) => {
      const headers = { Origin: origin, 'X-Test-User': String(user), 'X-Expected-User-Id': String(expected) };
      if (data !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/admin/family-import/${path}`, { method, headers, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      return { status: res.status, body: await res.json() };
    };
    const post = data => request('import', { method: 'POST', data });
    const count = async table => (await pool.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n;
    await t.test('solo filas válidas seleccionadas, información v2 y auditoría sin PII', async () => {
      const a = row('A', { telefono: '+34 600 000 001', segundo_asociado: 'sí', segundo_nombre: 'Segunda', segundo_apellidos: 'Prueba', segundo_correo: 'segunda@example.invalid', segundo_fecha_nacimiento: '01/01/1982', numero_hijos: '1', hijo_1_nombre: 'Menor ficticio', hijo_1_fecha_nacimiento: '29/02/2016', otras_personas_json: '[{"nombre":"Otra","relacion":"Familiar","fecha_nacimiento":"01/01/1990"}]', comentarios: 'Dato autorizado' });
      const bad = row('B', { vivienda: '' });
      const payload = input([a, bad], [2]);
      const preview = await request('preview', { method: 'POST', data: { csv: payload.csv, delimiter: ';' } });
      assert.equal(preview.status, 200); assert.deepEqual(preview.body.rows.map(r => r.status), ['valid', 'review']); assert.match(preview.body.rows[1].review.join(' '), /vivienda/);
      const invalidInput = input([a, bad], [2, 3]);
      const invalid = await post(invalidInput); assert.equal(invalid.status, 400); assert.equal(await count('families'), 0);
      assert.deepEqual(await post(invalidInput), invalid); assert.deepEqual(await request(`result/${invalidInput.requestId}`), invalid);
      const changedInvalid = await post({ ...invalidInput, rows: [2] }); assert.equal(changedInvalid.status, 409); assert.equal(changedInvalid.body.code, 'FAMILY_IMPORT_KEY_CONFLICT');
      const first = await post(payload); assert.equal(first.status, 200, JSON.stringify(first)); assert.deepEqual(first.body.imported.map(x => x.row), [2]);
      const familyId = first.body.imported[0].familyId;
      const [[f]] = await pool.execute('SELECT status, payment_method FROM families WHERE id = ?', [familyId]); assert.equal(f.status, 'pending');
      const [members] = await pool.execute("SELECT fm.name, fm.relationship, DATE_FORMAT(bd.birth_date, '%Y-%m-%d') AS birth_date FROM family_members fm LEFT JOIN member_birth_dates bd ON bd.member_id = fm.id WHERE fm.family_id = ? ORDER BY fm.id", [familyId]);
      assert.deepEqual(members.map(m => [m.name, m.relationship, m.birth_date]), [['Titular A', 'Titular', '1980-02-29'], ['Segunda Prueba', 'Segundo asociado', '1982-01-01'], ['Menor ficticio', 'Hijo/a', '2016-02-29'], ['Otra', 'Familiar', '1990-01-01']]);
      const [[contact]] = await pool.execute('SELECT contact_email FROM admin_family_contacts WHERE family_id = ?', [familyId]); assert.equal(contact.contact_email, a.correo_contacto.toLowerCase());
      const [[pref]] = await pool.execute('SELECT payment_preference FROM family_payment_preferences WHERE family_id = ?', [familyId]); assert.equal(pref.payment_preference, 'subscription');
      for (const table of ['charges', 'payments', 'historical_standing']) assert.equal(await count(table), 0);
      assert.equal(await count('users'), 3);
      const [[item]] = await pool.execute('SELECT source_hash, source_key_hash FROM family_csv_import_items WHERE family_id = ?', [familyId]);
      assert.equal(item.source_hash, sha(a.fuente)); assert.equal(item.source_key_hash, sha(JSON.stringify([a.fuente, a.clave_fuente])));
      const [[audit]] = await pool.execute("SELECT details FROM audit_log WHERE action = 'family_csv_import' AND entity_id = ?", [familyId]); assert.doesNotMatch(audit.details, /Titular|example|Libro|Menor/); assert.match(audit.details, new RegExp(payload.requestId));
      const replay = await post(payload); assert.equal(replay.status, first.status); assert.deepEqual(replay.body, first.body);
      const receipt = await request(`result/${payload.requestId}`); assert.deepEqual(receipt, first);
      assert.equal((await request(`result/${payload.requestId}`, { user: 2 })).status, 404);
      const changed = await post({ ...payload, csv: payload.csv + '\n' }); assert.equal(changed.status, 409); assert.equal(changed.body.code, 'FAMILY_IMPORT_KEY_CONFLICT');
      const otherAdmin = await request('import', { method: 'POST', data: payload, user: 2 }); assert.equal(otherAdmin.status, 409);
      const reimport = await post({ ...payload, requestId: randomUUID() }); assert.equal(reimport.status, 409); assert.equal(reimport.body.code, 'FAMILY_IMPORT_DUPLICATES');
      assert.ok(reimport.body.duplicates[0].matches.some(d => d.type === 'clave_fuente_bd'));
      assert.deepEqual(await post({ ...payload, requestId: reimport.body.requestId }), reimport);
      assert.equal(await count('families'), 1);
    });
    await t.test('duplicados entre filas abortan todo y el rechazo es recuperable', async () => {
      const data = input([row('C'), row('D', { correo_contacto: 'C@example.invalid' })]);
      const r = await post(data); assert.equal(r.status, 409); assert.equal(r.body.code, 'FAMILY_IMPORT_DUPLICATES');
      assert.deepEqual(await request(`result/${data.requestId}`), r); assert.deepEqual(await post(data), r); assert.equal(await count('families'), 1);
      const sameKey = input([row('E'), row('E', { nombre_titular: 'Otra persona', vivienda: 'Otra vivienda', correo_contacto: 'other@example.invalid' })]);
      const duplicate = await post(sameKey); assert.equal(duplicate.status, 409); assert.ok(duplicate.body.duplicates[0].matches.some(m => m.type === 'clave_fuente_csv'));
    });
    await t.test('dos envíos concurrentes: mismo UUID y claves distintas no duplican', async () => {
      router = createAdminFamilyImportRouter();
      const data = input([row('concurrent')]); const results = await Promise.all([post(data), post(data)]);
      assert.deepEqual(results[0], results[1]); assert.equal(results[0].status, 200); assert.equal(await count('families'), 2);
      const common = row('same-source'), first = input([common]), second = input([common]);
      const different = await Promise.all([post(first), request('import', { method: 'POST', data: second, user: 2 })]);
      assert.deepEqual(different.map(r => r.status).sort(), [200, 409]); assert.equal(await count('families'), 3);
      const id = randomUUID(), x = input([row('different-x')], [2], id), y = input([row('different-y')], [2], id);
      const collision = await Promise.all([post(x), post(y)]);
      assert.deepEqual(collision.map(r => r.status).sort(), [200, 409]);
      assert.equal(collision.find(r => r.status === 409).body.code, 'FAMILY_IMPORT_KEY_CONFLICT');
      assert.equal(await count('families'), 4);
    });
    await t.test('un lote válido admite cincuenta familias sin datos en el recibo', async () => {
      const records = Array.from({ length: 50 }, (_, i) => row(`max-${i}`));
      const before = await count('families'), data = input(records);
      const result = await post(data); assert.equal(result.status, 200, JSON.stringify(result)); assert.equal(result.body.imported.length, 50);
      assert.doesNotMatch(JSON.stringify(result.body), /Titular|Vivienda|example\.invalid|Libro de prueba/);
      assert.equal(await count('families'), before + 50); assert.deepEqual(await post(data), result);
    });
    await t.test('fallos de escritura y revocación revierten el lote', async () => {
      const before = await count('families'); const data = input([row('fail1'), row('fail2')]); let writes = 0;
      inject = { execute: async (conn, sql, params) => { if (sql.startsWith('INSERT INTO family_members') && ++writes === 2) throw new Error('PII no mostrar'); return conn.execute(sql, params); } };
      const failed = await post(data); assert.equal(failed.status, 503); assert.equal(failed.body.code, 'FAMILY_IMPORT_ROLLED_BACK'); assert.doesNotMatch(JSON.stringify(failed), /PII|example/); assert.equal(await count('families'), before);
      assert.equal((await request(`result/${data.requestId}`)).status, 404);
      inject = { execute: async (conn, sql, params) => { const result = await conn.execute(sql, params); if (sql.includes('FROM users WHERE id = ? FOR UPDATE')) result[0][0].role = 'member'; return result; } };
      const revoked = await post(data); assert.equal(revoked.status, 409); assert.equal(revoked.body.code, 'ADMIN_CHANGED'); assert.equal(await count('families'), before);
      assert.equal((await post(data)).status, 200); assert.equal(await count('families'), before + 2);
    });
    await t.test('COMMIT confirmado en servidor pero respuesta perdida: referencia recuperable', async () => {
      router = createAdminFamilyImportRouter(); // Rate limit independiente para los escenarios de recuperación.
      const data = input([row('uncertain-after')]), before = await count('families');
      inject = { commit: async conn => { await conn.commit(); throw new Error('respuesta perdida'); } };
      const r = await post(data); assert.equal(r.status, 503); assert.equal(r.body.code, 'FAMILY_IMPORT_UNCERTAIN'); assert.equal(r.body.requestId, data.requestId);
      assert.equal(await count('families'), before + 1);
      const receipt = await request(`result/${data.requestId}`); assert.equal(receipt.status, 200); assert.deepEqual(await post(data), receipt); assert.equal(await count('families'), before + 1);
    });
    await t.test('COMMIT no ejecutado: 404 no prueba ausencia y reintento usa el mismo UUID', async () => {
      const data = input([row('uncertain-before')]), before = await count('families');
      inject = { commit: async () => { throw new Error('conexión rota'); } };
      const r = await post(data); assert.equal(r.body.code, 'FAMILY_IMPORT_UNCERTAIN');
      const missing = await request(`result/${data.requestId}`); assert.equal(missing.status, 404); assert.match(missing.body.error, /no demuestra/);
      const retry = await post(data); assert.equal(retry.status, 200); assert.equal(await count('families'), before + 1); assert.deepEqual(await post(data), retry);
    });
    await t.test('rollback fallido es incierto; tablas no transaccionales impiden escribir', async () => {
      router = createAdminFamilyImportRouter(); // Reiniciar el rate limit para este bloque independiente.
      const data = input([row('rollback')]);
      inject = { execute: async (conn, sql, params) => { if (sql.startsWith('INSERT INTO family_members')) throw new Error('fallo'); return conn.execute(sql, params); }, rollback: async () => { throw new Error('rollback perdido'); } };
      const r = await post(data); assert.equal(r.status, 503); assert.equal(r.body.code, 'FAMILY_IMPORT_UNCERTAIN'); assert.equal(r.body.requestId, data.requestId);
      await pool.query('ALTER TABLE family_csv_import_guard ENGINE=MyISAM');
      try { const bad = await post(input([row('noninnodb')])); assert.equal(bad.status, 503); assert.equal(bad.body.code, 'FAMILY_IMPORT_SCHEMA'); }
      finally { await pool.query('ALTER TABLE family_csv_import_guard ENGINE=InnoDB'); }
      await pool.query('ALTER TABLE family_csv_import_items DROP INDEX uq_family_csv_source_key');
      try { const badIndex = await post(input([row('missing-unique')])); assert.equal(badIndex.status, 503); assert.equal(badIndex.body.code, 'FAMILY_IMPORT_SCHEMA'); }
      finally { await pool.query('ALTER TABLE family_csv_import_items ADD UNIQUE KEY uq_family_csv_source_key (source_key_hash)'); }
    });
    await t.test('el preflight rechaza tablas previas parcialmente incompatibles', async () => {
      await pool.query('ALTER TABLE family_csv_import_batches MODIFY payload_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL');
      try { await assert.rejects(inspectFamilyCsvImportSchema(pool), /incompatible/); }
      finally { await pool.query('ALTER TABLE family_csv_import_batches MODIFY payload_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL'); }
      await pool.query('ALTER TABLE family_csv_import_batches MODIFY response_status SMALLINT UNSIGNED NULL DEFAULT 9');
      try { await assert.rejects(inspectFamilyCsvImportSchema(pool), /incompatible/); }
      finally { await pool.query('ALTER TABLE family_csv_import_batches MODIFY response_status SMALLINT UNSIGNED NULL'); }
      await pool.query('ALTER TABLE family_csv_import_items DROP FOREIGN KEY fk_family_csv_item_batch');
      try { await assert.rejects(inspectFamilyCsvImportSchema(pool), /incompatible/); }
      finally { await pool.query('ALTER TABLE family_csv_import_items ADD CONSTRAINT fk_family_csv_item_batch FOREIGN KEY (request_id) REFERENCES family_csv_import_batches(request_id)'); }
      await pool.query('DELETE FROM family_csv_import_guard');
      try {
        await inspectFamilyCsvImportSchema(pool, { requireAll: false });
        await assert.rejects(inspectFamilyCsvImportSchema(pool, { requireAll: true }), /incompatible/);
      } finally { await pool.query('INSERT INTO family_csv_import_guard (id) VALUES (1)'); }
      assert.equal((await inspectFamilyCsvImportSchema(pool, { requireAll: true })).present.length, 3);
    });
  } finally {
    db.getConnection = old.getConnection; db.execute = old.execute;
    if (old.origin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = old.origin;
    if (appServer) await new Promise(resolve => appServer.close(resolve));
    if (pool) await pool.end();
    if (server) { server.kill('SIGTERM'); await new Promise(resolve => { if (server.exitCode !== null) resolve(); else { server.once('exit', resolve); setTimeout(resolve, 5000).unref(); } }); }
    await rm(dir, { recursive: true, force: true });
  }
});
