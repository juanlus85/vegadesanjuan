import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash } from 'node:crypto';
import db from '../lib/db.js';
import { checkOrigin, requireAdmin } from '../lib/auth.js';
import { CsvInputError, MAX_JSON_BYTES, parseCsv, templateCsv, validateRows, normalizedRow, dateForDb, inspectFamilyCsvImportSchema } from '../lib/family-csv-import.js';

// Montar bajo /api, después de sesión y parser JSON global (128kb).
// Las importaciones de este módulo se serializan entre sí, no con escritores
// históricos. Las búsquedas de duplicados no sustituyen una unicidad global.
class RequestError extends Error {
  constructor(status, message, code, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}
const conflict = () => new RequestError(409, 'La sesión administradora ha cambiado; vuelve a iniciar sesión.', 'ADMIN_CHANGED');
const unavailable = () => new RequestError(503, 'No se pudo completar la solicitud.');
const uncertain = requestId => new RequestError(503, 'Resultado incierto. Consulta el recibo con esta referencia; no uses una referencia nueva ni repitas el lote con otra clave.', 'FAMILY_IMPORT_UNCERTAIN', { requestId });
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
function sourceHashes(raw) {
  const row = normalizedRow(raw);
  const source = row.fuente.normalize('NFC'), key = row.clave_fuente.normalize('NFC');
  return { sourceHash: hash(source), sourceKeyHash: key ? hash(JSON.stringify([source, key])) : null };
}
function expectedAdmin(req) {
  const header = req.get('X-Expected-User-Id');
  if (!header || !/^[1-9][0-9]*$/.test(header) || !Number.isSafeInteger(Number(header))) throw new RequestError(400, 'Falta una identidad administradora válida.');
  const id = Number(header);
  if (Number(req.session?.userId) !== id || req.session?.role !== 'admin') throw conflict();
  return id;
}
function sessionStillAdmin(req, userId) {
  if (Number(req.session?.userId) !== userId || req.session?.role !== 'admin') throw conflict();
}
async function lockAdmin(conn, req, userId) {
  const [users] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [userId]);
  if (!Array.isArray(users) || users.length !== 1 || Number(users[0].id) !== userId || users[0].role !== 'admin' || Number(users[0].active) !== 1) throw conflict();
  sessionStillAdmin(req, userId);
}
async function withLockedAdmin(req, userId, work) {
  let conn; let discard = false; let begun = false;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction(); begun = true;
    await lockAdmin(conn, req, userId);
    const result = await work(conn);
    sessionStillAdmin(req, userId);
    try { await conn.rollback(); begun = false; }
    catch { discard = true; begun = false; throw unavailable(); }
    return result;
  } catch (error) {
    if (conn && begun) { try { await conn.rollback(); } catch { discard = true; } }
    else if (conn && !begun && !(error instanceof RequestError)) discard = true;
    if ((error instanceof RequestError || error instanceof CsvInputError) && !discard) throw error;
    throw unavailable();
  } finally {
    if (conn) {
      if (discard) { try { conn.destroy(); } catch {} }
      else { try { conn.release(); } catch { try { conn.destroy(); } catch {} } }
    }
  }
}
function safe(handler) {
  return (req, res) => Promise.resolve().then(() => handler(req, res)).catch(error => {
    const e = error instanceof RequestError ? error : error instanceof CsvInputError ? new RequestError(400, error.message) : unavailable();
    return res.status(e.status).json({ ok: false, ...(e.code ? { code: e.code } : {}), error: e.message, ...e.extra });
  });
}
function body(req, importing = false) {
  const keys = importing ? 'confirm,csv,delimiter,requestId,rows' : 'csv,delimiter';
  if (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
      Object.keys(req.body).sort().join(',') !== keys || typeof req.body.csv !== 'string' || ![';', ','].includes(req.body.delimiter)) throw new RequestError(400, 'Solicitud de importación no válida.');
  if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > MAX_JSON_BYTES) throw new RequestError(413, 'La solicitud JSON supera 120 KiB.');
  if (importing && (req.body.confirm !== true || !validRequestId(req.body.requestId) || !Array.isArray(req.body.rows) || !req.body.rows.length || req.body.rows.length > 50 ||
      req.body.rows.some((n, i, all) => !Number.isInteger(n) || n < 2 || n > 51 || (i > 0 && n <= all[i - 1])))) {
    throw new RequestError(400, 'Confirma el lote e indica una referencia UUID y filas únicas en orden ascendente.');
  }
  return req.body;
}
function validRequestId(value) { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value); }
function addDbDuplicates(result, type, dbRows) {
  if (!Array.isArray(dbRows)) throw unavailable();
  for (const row of dbRows.slice(0, 20)) {
    if (row.family_id === null && type === 'correo_bd') result.duplicates.push({ type, familyId: null });
    else if (typeof row.family_id === 'string' && /^[1-9][0-9]*$/.test(row.family_id)) result.duplicates.push({ type, familyId: row.family_id });
    else throw unavailable();
  }
  if (dbRows.length > 20) result.duplicates.push({ type: 'resultados_truncados' });
}
async function findDuplicates(conn, rows, rawRows) {
  const emails = new Map(), homes = new Map(), keys = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    for (const email of [...new Set(row._emails.map(x => x.toLowerCase()))]) {
      if (!emails.has(email)) {
        const [matches] = await conn.execute(`SELECT DISTINCT CAST(q.family_id AS CHAR) AS family_id FROM (
          SELECT family_id FROM users WHERE email = ?
          UNION ALL SELECT family_id FROM admin_family_contacts WHERE contact_email = ?
          UNION ALL SELECT fm.family_id FROM member_registration_contacts rc JOIN family_members fm ON fm.id = rc.member_id WHERE rc.email = ?
        ) q LIMIT 21`, [email, email, email]);
        emails.set(email, matches);
      }
      addDbDuplicates(row, 'correo_bd', emails.get(email));
    }
    if (row._name && row._address) {
      const key = JSON.stringify([row._address, row._name]);
      if (!homes.has(key)) {
        const [matches] = await conn.execute(`SELECT DISTINCT CAST(f.id AS CHAR) AS family_id FROM families f
          LEFT JOIN family_members fm ON fm.family_id = f.id
          LEFT JOIN users u ON u.family_id = f.id
          WHERE f.address = ? AND (fm.name = ? OR u.name = ?) LIMIT 21`, [row._address, row._name, row._name]);
        homes.set(key, matches);
      }
      addDbDuplicates(row, 'vivienda_nombre_bd', homes.get(key));
    }
    const sourceKeyHash = sourceHashes(rawRows[i]).sourceKeyHash;
    if (sourceKeyHash) {
      if (!keys.has(sourceKeyHash)) {
        const [matches] = await conn.execute('SELECT CAST(family_id AS CHAR) AS family_id FROM family_csv_import_items WHERE source_key_hash = ? LIMIT 21', [sourceKeyHash]);
        keys.set(sourceKeyHash, matches);
      }
      addDbDuplicates(row, 'clave_fuente_bd', keys.get(sourceKeyHash));
    }
    delete row._emails; delete row._name; delete row._address;
  }
}
const REQUIRED_TABLES = ['users', 'families', 'family_members', 'admin_family_contacts', 'family_payment_preferences', 'member_birth_dates', 'family_registration_details', 'member_registration_contacts', 'audit_log', 'family_csv_import_guard', 'family_csv_import_batches', 'family_csv_import_items'];
async function ensureTransactionalTables(conn) {
  const [rows] = await conn.execute('SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (' + REQUIRED_TABLES.map(() => '?').join(',') + ')', REQUIRED_TABLES);
  const engines = new Map(rows.map(row => [String(row.name).toLowerCase(), String(row.engine).toLowerCase()]));
  if (REQUIRED_TABLES.some(name => engines.get(name) !== 'innodb')) throw new RequestError(503, 'Faltan tablas de importación/alta v2 o alguna no es InnoDB. Aplica la migración y revisa el esquema.', 'FAMILY_IMPORT_SCHEMA');
  try { await inspectFamilyCsvImportSchema(conn, { requireAll: true }); }
  catch { throw new RequestError(503, 'El esquema de importación no coincide con la migración. Revisa tablas, columnas, índices y claves.', 'FAMILY_IMPORT_SCHEMA'); }
}
function safeInsertId(result) {
  const id = result?.insertId;
  if ((typeof id === 'number' && !Number.isSafeInteger(id)) || !/^[1-9][0-9]*$/.test(String(id))) throw unavailable();
  return String(id);
}
function receiptOf(record) {
  if (![200, 400, 409].includes(Number(record.response_status)) || typeof record.receipt_json !== 'string') throw unavailable();
  let result;
  try { result = JSON.parse(record.receipt_json); } catch { throw unavailable(); }
  if (!result || typeof result !== 'object') throw unavailable();
  return { status: Number(record.response_status), result };
}
async function storeFamily(conn, userId, requestId, rowNumber, raw) {
  const r = normalizedRow(raw), source = sourceHashes(raw);
  const now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date());
  const [family] = await conn.execute("INSERT INTO families (address, phone, status, created_at) VALUES (?, ?, 'pending', ?)", [r.vivienda, r.telefono, now]);
  const familyId = safeInsertId(family);
  await conn.execute('INSERT INTO admin_family_contacts (family_id, contact_email) VALUES (?, ?)', [familyId, r.correo_contacto.toLowerCase()]);
  await conn.execute('INSERT INTO family_payment_preferences (family_id, payment_preference) VALUES (?, ?)', [familyId, r.preferencia_pago]);
  const [holder] = await conn.execute("INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, 'Titular')", [familyId, r.nombre_titular]);
  await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [safeInsertId(holder), dateForDb(r.fecha_nacimiento_titular)]);
  const second = ['si', 'sí'].includes(r.segundo_asociado.toLowerCase());
  await conn.execute('INSERT INTO family_registration_details (family_id, second_associate_enabled, comments) VALUES (?, ?, ?)', [familyId, second, r.comentarios]);
  if (second) {
    const name = r.segundo_nombre ? [r.segundo_nombre, r.segundo_apellidos].filter(Boolean).join(' ') : '';
    const [member] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [familyId, name, 'Segundo asociado']);
    const memberId = safeInsertId(member);
    await conn.execute('INSERT INTO member_registration_contacts (member_id, given_name, surname, phone, email) VALUES (?, ?, ?, ?, ?)', [memberId, r.segundo_nombre, r.segundo_apellidos, r.segundo_telefono, r.segundo_correo.toLowerCase()]);
    if (r.segundo_fecha_nacimiento) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [memberId, dateForDb(r.segundo_fecha_nacimiento)]);
  }
  for (let i = 1; i <= Number(r.numero_hijos); i++) {
    const [member] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [familyId, r[`hijo_${i}_nombre`], 'Hijo/a']);
    const memberId = safeInsertId(member);
    if (r[`hijo_${i}_fecha_nacimiento`]) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [memberId, dateForDb(r[`hijo_${i}_fecha_nacimiento`])]);
  }
  for (const person of r.otras_personas_json.trim() ? JSON.parse(r.otras_personas_json) : []) {
    const [member] = await conn.execute('INSERT INTO family_members (family_id, name, relationship) VALUES (?, ?, ?)', [familyId, person.nombre.trim(), person.relacion.trim()]);
    const memberId = safeInsertId(member);
    if (person.fecha_nacimiento) await conn.execute('INSERT INTO member_birth_dates (member_id, birth_date) VALUES (?, ?)', [memberId, dateForDb(person.fecha_nacimiento)]);
  }
  await conn.execute('INSERT INTO family_csv_import_items (request_id, csv_row, family_id, source_hash, source_key_hash) VALUES (?, ?, ?, ?, ?)', [requestId, rowNumber, familyId, source.sourceHash, source.sourceKeyHash]);
  await conn.execute('INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)', [userId, 'family_csv_import', 'family', familyId, JSON.stringify({ requestId, row: rowNumber, sourceHash: source.sourceHash, sourceKeyHash: source.sourceKeyHash })]);
  return { row: rowNumber, familyId };
}
async function importBatch(req, userId, input) {
  const { requestId } = input;
  const payloadHash = hash(JSON.stringify([userId, input.csv, input.delimiter, input.rows]));
  let conn, begun = false, committing = false, discard = false;
  try {
    conn = await db.getConnection();
    await conn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction(); begun = true;
    await lockAdmin(conn, req, userId);
    await ensureTransactionalTables(conn);
    const [guard] = await conn.execute('SELECT id FROM family_csv_import_guard WHERE id = 1 FOR UPDATE');
    if (!Array.isArray(guard) || guard.length !== 1) throw new RequestError(503, 'Falta el control de importación. Aplica la migración.', 'FAMILY_IMPORT_SCHEMA');
    const [existing] = await conn.execute('SELECT admin_id, payload_hash, response_status, receipt_json FROM family_csv_import_batches WHERE request_id = ? FOR UPDATE', [requestId]);
    if (existing.length) {
      if (Number(existing[0].admin_id) !== userId || existing[0].payload_hash !== payloadHash) throw new RequestError(409, 'Esta referencia ya se utilizó con otro administrador o contenido.', 'FAMILY_IMPORT_KEY_CONFLICT', { requestId });
      const receipt = receiptOf(existing[0]);
      sessionStillAdmin(req, userId);
      await conn.rollback(); begun = false;
      return receipt;
    }
    await conn.execute('INSERT INTO family_csv_import_batches (request_id, admin_id, payload_hash) VALUES (?, ?, ?)', [requestId, userId, payloadHash]);
    let status, result, selected, results;
    try {
      const all = parseCsv(input.csv, input.delimiter);
      if (input.rows.some(n => n - 2 >= all.length)) throw new RequestError(400, 'La selección contiene filas inexistentes.', 'FAMILY_IMPORT_INVALID_SELECTION');
      selected = input.rows.map(n => all[n - 2]);
      results = validateRows(selected);
      for (let i = 0; i < results.length; i++) {
        results[i].row = input.rows[i];
        for (const dup of results[i].duplicates) if (dup.row !== undefined) dup.row = input.rows[dup.row - 2];
        if (results[i].errors.length || results[i].review.length) throw new RequestError(400, 'Solo se pueden importar filas completas y válidas de la previsualización.', 'FAMILY_IMPORT_INVALID_ROWS');
      }
    } catch (error) {
      if (!(error instanceof CsvInputError) && !(error instanceof RequestError && error.status === 400)) throw error;
      status = 400;
      result = { ok: false, code: error.code || 'FAMILY_IMPORT_INVALID_CSV', error: error.message, requestId, identity: { userId } };
    }
    if (!result) {
      await findDuplicates(conn, results, selected);
      const duplicates = results.filter(row => row.duplicates.length).map(row => ({ row: row.row, matches: row.duplicates }));
      if (duplicates.length) {
        status = 409;
        result = { ok: false, code: 'FAMILY_IMPORT_DUPLICATES', error: 'Se detectaron posibles duplicados. No se ha importado ninguna familia del lote.', requestId, identity: { userId }, duplicates };
      } else {
        const imported = [];
        for (let i = 0; i < selected.length; i++) imported.push(await storeFamily(conn, userId, requestId, input.rows[i], selected[i]));
        status = 200;
        result = { ok: true, requestId, identity: { userId }, imported };
      }
    }
    await conn.execute('UPDATE family_csv_import_batches SET response_status = ?, receipt_json = ? WHERE request_id = ?', [status, JSON.stringify(result), requestId]);
    sessionStillAdmin(req, userId);
    committing = true;
    await conn.commit(); begun = false;
    return { status, result };
  } catch (error) {
    if (committing) { discard = true; throw uncertain(requestId); }
    if (conn && begun) {
      try { await conn.rollback(); begun = false; } catch { discard = true; throw uncertain(requestId); }
    } else if (conn && !begun && !(error instanceof RequestError || error instanceof CsvInputError)) discard = true;
    if (error instanceof RequestError || error instanceof CsvInputError) throw error;
    if (error?.code === 'ER_DUP_ENTRY') throw new RequestError(409, 'Se detectó una clave de fuente ya importada. No se ha importado ninguna familia del lote.', 'FAMILY_IMPORT_DUPLICATES', { requestId });
    throw new RequestError(503, 'No se pudo importar el lote; se ha revertido la transacción.', 'FAMILY_IMPORT_ROLLED_BACK', { requestId });
  } finally {
    if (conn) {
      if (discard) { try { conn.destroy(); } catch {} }
      else { try { conn.release(); } catch { try { conn.destroy(); } catch {} } }
    }
  }
}
export function createAdminFamilyImportRouter() {
  const router = Router();
  router.use('/admin/family-import', (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff'); next(); }, checkOrigin, requireAdmin);
  const limit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ ok: false, error: 'Demasiadas solicitudes. Espera antes de continuar.' }) });
  router.get('/admin/family-import/template', limit, safe(async (req, res) => {
    const userId = expectedAdmin(req);
    await withLockedAdmin(req, userId, async () => {});
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="plantilla-familias.csv"');
    return res.send(templateCsv());
  }));
  router.post('/admin/family-import/preview', limit, safe(async (req, res) => {
    const userId = expectedAdmin(req), input = body(req);
    const rawRows = parseCsv(input.csv, input.delimiter), results = validateRows(rawRows);
    await withLockedAdmin(req, userId, conn => findDuplicates(conn, results, rawRows));
    for (let i = 0; i < results.length; i++) {
      results[i].values = rawRows[i];
      results[i].status = results[i].errors.length ? 'error' : results[i].review.length ? 'review' : 'valid';
    }
    return res.json({ ok: true, identity: { userId }, importEnabled: true,
      message: 'Las coincidencias son orientativas: otras rutas pueden crear duplicados concurrentemente.', rows: results });
  }));
  router.post('/admin/family-import/import', limit, safe(async (req, res) => {
    const userId = expectedAdmin(req), input = body(req, true);
    const response = await importBatch(req, userId, input);
    return res.status(response.status).json(response.result);
  }));
  router.get('/admin/family-import/result/:requestId', limit, safe(async (req, res) => {
    const userId = expectedAdmin(req), requestId = req.params.requestId;
    if (!validRequestId(requestId)) throw new RequestError(400, 'Referencia UUID no válida.');
    const receipt = await withLockedAdmin(req, userId, async conn => {
      const [rows] = await conn.execute('SELECT admin_id, payload_hash, response_status, receipt_json FROM family_csv_import_batches WHERE request_id = ?', [requestId]);
      if (!rows.length || Number(rows[0].admin_id) !== userId) throw new RequestError(404, 'No hay recibo disponible aún; esto no demuestra que el lote no se haya guardado. Conserva la referencia.', 'FAMILY_IMPORT_NOT_FOUND', { requestId });
      return receiptOf(rows[0]);
    });
    return res.status(receipt.status).json(receipt.result);
  }));
  return router;
}
export default createAdminFamilyImportRouter();
