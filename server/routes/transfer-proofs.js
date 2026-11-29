import { Router, raw } from 'express';
import { rateLimit } from 'express-rate-limit';
import { randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import db from '../lib/db.js';
import { requireUser, requireAdmin } from '../lib/auth.js';
import { storeMysqlProof, fetchMysqlProof, readLockedProofQuota, nonnegativeInteger,
  lockProofTarget, insertProofTarget, proofTargetMatches,
  MAX_MYSQL_FAMILY_PROOFS, MAX_MYSQL_FAMILY_PROOF_BYTES } from '../lib/mysql-proof-storage.js';

export const MAX_PROOF_BYTES = 8 * 1024 * 1024;
export const MAX_CONCURRENT_PROOF_UPLOADS = 4;
export const MAX_FAMILY_PROOFS = MAX_MYSQL_FAMILY_PROOFS;
export const MAX_FAMILY_PROOF_BYTES = MAX_MYSQL_FAMILY_PROOF_BYTES;
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const storedNamePattern = /^[a-f0-9]{64}$/;
const proofIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const extensions = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png' };
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class ProofStorageError extends Error {
  constructor(message = 'El almacenamiento privado de justificantes no está disponible o no es seguro.') {
    super(message);
    this.code = 'TRANSFER_PROOF_STORAGE';
    this.status = 503;
  }
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// Plesk debe crear este directorio con propietario exclusivo del proceso Node,
// modo 0700 y padres no modificables por terceros. No se crean rutas automáticamente.
// El descriptor y /proc/self/fd fijan el directorio aun si se renombra durante una petición.
async function openUploadDirectory() {
  const configured = process.env.UPLOADS_DIR;
  if (!configured || !path.isAbsolute(configured)) {
    throw new ProofStorageError('UPLOADS_DIR es obligatorio y debe ser una ruta absoluta a un directorio privado.');
  }
  const resolved = path.resolve(configured);
  let dir;
  try {
    const canonical = await fs.realpath(resolved);
    const repository = await fs.realpath(projectRoot);
    if (canonical !== resolved || isInside(repository, canonical)) throw new Error('unsafe directory');
    dir = await fs.open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = await dir.stat();
    const anchoredPath = `/proc/self/fd/${dir.fd}`;
    // También comprueba que /proc esté montado y que el directorio abierto sea el esperado.
    if (await fs.realpath(anchoredPath) !== canonical || !stat.isDirectory() ||
        (stat.mode & 0o7777) !== 0o700 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('unsafe directory');
    }
    return { dir, anchoredPath };
  } catch {
    if (dir) await dir.close().catch(() => {});
    throw new ProofStorageError('UPLOADS_DIR debe existir, ser privado (0700), pertenecer al proceso, no contener enlaces simbólicos y estar fuera del proyecto; /proc debe estar disponible.');
  }
}

/** Comprobar la configuración al iniciar, no solo al recibir una subida. */
export async function validateUploadsDirectory() {
  const { dir } = await openUploadDirectory();
  await dir.close();
}

/** Nunca se cambia automáticamente a un directorio temporal si falta configuración. */
export function proofStorageMode() {
  const mode = process.env.PROOF_STORAGE || 'filesystem';
  if (!['filesystem', 'mysql'].includes(mode)) {
    throw new ProofStorageError('PROOF_STORAGE debe ser filesystem o mysql.');
  }
  return mode;
}

/** Impedir un cambio de almacén que haga inaccesibles justificantes existentes. */
export async function validateProofStorage() {
  const mode = proofStorageMode();
  if (mode === 'filesystem') await validateUploadsDirectory();
  if (!process.env.DATABASE_URL) throw new ProofStorageError('DATABASE_URL es obligatoria para comprobar los justificantes.');
  try {
    if (mode === 'filesystem') {
      const [mysqlProofs] = await db.execute('SELECT proof_id FROM transfer_proof_data LIMIT 1');
      if (mysqlProofs.length) {
        throw new ProofStorageError('Hay justificantes en MySQL pendientes de migrar a disco: no cambies de almacén sin copia y verificación.');
      }
      return;
    }
    const [limits] = await db.query('SELECT @@max_allowed_packet AS max_allowed_packet');
    const packetLimit = Number(limits[0]?.max_allowed_packet);
    if (!Number.isSafeInteger(packetLimit) || packetLimit < 16 * 1024 * 1024) {
      throw new ProofStorageError('MySQL necesita max_allowed_packet de al menos 16 MiB para los justificantes.');
    }
    const [legacy] = await db.execute(`SELECT p.id FROM transfer_proofs p
      LEFT JOIN transfer_proof_data d ON d.proof_id = p.id WHERE d.proof_id IS NULL LIMIT 1`);
    if (legacy.length) {
      throw new ProofStorageError('Hay justificantes de disco pendientes de migrar: no cambies de almacén sin copia y verificación.');
    }
    // Los justificantes públicos todavía no tienen almacenamiento MySQL.
    // La tabla puede no existir en instalaciones anteriores a Cartero.
    const [publicTables] = await db.execute("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='public_event_proofs'");
    if (publicTables.length) {
      const [publicProofs] = await db.execute('SELECT order_id FROM public_event_proofs LIMIT 1');
      if (publicProofs.length) throw new ProofStorageError('Hay justificantes públicos en disco; no cambies de almacén sin migrarlos y verificarlos.');
    }
  } catch (error) {
    if (error instanceof ProofStorageError) throw error;
    throw new ProofStorageError('No se pudo comprobar el almacén MySQL de justificantes; revisa conexión y migraciones.');
  }
}

export function detectProofType(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length >= 5 && bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'application/pdf';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

// Solo se usa como metadato y nombre de descarga; jamás como ruta del servidor.
export function sanitizeOriginalName(value) {
  const base = String(value).normalize('NFC').replace(/\\/g, '/').split('/').pop();
  const safe = base.replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"|?*]/gu, '_').trim().replace(/^\.+/, '').trim();
  return Array.from(safe).slice(0, 200).join('') || 'justificante';
}
function originalName(req) {
  const encoded = req.get('X-File-Name');
  if (!encoded || encoded.length > 3000) throw new HttpError(400, 'Falta o no es válido X-File-Name.');
  try { return sanitizeOriginalName(decodeURIComponent(encoded)); }
  catch { throw new HttpError(400, 'X-File-Name debe estar codificado con encodeURIComponent.'); }
}
function attachmentName(original, mime) {
  const name = sanitizeOriginalName(original);
  const stem = name.replace(/\.[^.]*$/u, '').trim() || 'justificante';
  return `${stem}${extensions[mime]}`;
}
function proofResponseHeaders(res, proof, inline) {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', inline
    ? "default-src 'none'; sandbox; frame-ancestors 'none'"
    : "default-src 'none'; sandbox");
  if (inline) {
    // No reflejar el nombre original ni otros metadatos en la vista previa.
    res.set('Content-Disposition', 'inline');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
  } else {
    res.attachment(attachmentName(proof.original_name, proof.mime_type));
  }
  res.type(proof.mime_type);
}
function proofNotFound() { return new HttpError(404, 'No se encontró el justificante.'); }

function memberFamily(req, res, next) {
  if (req.session.role !== 'member' || !Number.isSafeInteger(req.session.familyId) || req.session.familyId < 1 ||
      !Number.isSafeInteger(req.session.userId) || req.session.userId < 1) {
    return res.status(403).json({ ok: false, error: 'Se requiere una cuenta de socio con familia.' });
  }
  return next();
}

function expectedIdentity(req, res, next) {
  const parseId = value => {
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
    const id = Number(value);
    return Number.isSafeInteger(id) ? id : null;
  };
  const userId = parseId(req.get('X-Expected-User-Id'));
  const familyId = parseId(req.get('X-Expected-Family-Id'));
  if (!userId || !familyId) return res.status(400).json({ ok: false, error: 'Faltan identificadores esperados válidos.' });
  if (userId !== req.session.userId || familyId !== req.session.familyId) {
    return res.status(409).json({ ok: false, error: 'La cuenta o su familia han cambiado.' });
  }
  req.proofIdentity = { userId, familyId };
  return next();
}

function parseTarget(type, rawId) {
  if (!['charge', 'ticket_order'].includes(type) || typeof rawId !== 'string' || !/^[1-9][0-9]*$/.test(rawId)) {
    throw new HttpError(400, 'Destino del justificante no válido.');
  }
  const id = Number(rawId);
  if (!Number.isSafeInteger(id)) throw new HttpError(400, 'Destino del justificante no válido.');
  return { type, id };
}

function expectedTarget(req, _res, next) {
  try { req.proofTarget = parseTarget(req.get('X-Proof-Target-Type'), req.get('X-Proof-Target-Id')); return next(); }
  catch (error) { return next(error); }
}

// Defensa adicional incluso si este router se monta sin el filtro CSRF global.
function strictOrigin(req, res, next) {
  let configured;
  try {
    const value = process.env.APP_ORIGIN;
    const parsed = new URL(value);
    if (parsed.origin !== value.replace(/\/$/, '') || !['http:', 'https:'].includes(parsed.protocol) ||
        (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) throw new Error();
    configured = parsed.origin;
  } catch { return res.status(503).json({ ok: false, error: 'El origen de la aplicación no está configurado correctamente.' }); }
  if (req.get('Origin') !== configured || req.get('X-Requested-With') !== 'XMLHttpRequest') {
    return res.status(403).json({ ok: false, error: 'La operación requiere el origen de la aplicación y X-Requested-With: XMLHttpRequest.' });
  }
  return next();
}

function v2Origin(req, res, next) {
  if ((req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream') {
    return res.status(415).json({ ok: false, error: 'Se requiere application/octet-stream.' });
  }
  return strictOrigin(req, res, next);
}

const limiter = (limit, windowMs) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ ok: false, error: 'Demasiados intentos. Vuelve a intentarlo más tarde.' }),
});

// Compartido por todos los routers de este proceso; no se acumulan peticiones en cola.
let activeUploads = 0;
const quarantinedByFamily = new Map();
const parseProofBody = raw({ type: 'application/octet-stream', limit: MAX_PROOF_BYTES, inflate: false });

function rememberQuarantine(familyId, size) {
  const previous = quarantinedByFamily.get(familyId) || { count: 0, bytes: 0 };
  quarantinedByFamily.set(familyId, { count: previous.count + 1, bytes: previous.bytes + size });
}

// La fila de familia es una barrera: el SELECT espera a que termine la transacción
// original, incluso si se perdió la respuesta de COMMIT. Usar el mismo primario
// InnoDB y que todas las subidas respeten este bloqueo es imprescindible.
async function reconcileProof(familyId, expected) {
  let connection;
  let started = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    started = true;
    const [families] = await connection.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (families.length !== 1) return 'unknown';
    const [rows] = await connection.execute(`SELECT id, family_id, user_id, original_name, mime_type, size_bytes
      FROM transfer_proofs WHERE stored_name = ? LIMIT 1 FOR UPDATE`, [expected.storedName]);
    if (rows.length === 0) return 'absent';
    const row = rows[0];
    if (rows.length === 1 && row.id === expected.id && Number(row.family_id) === familyId &&
        Number(row.user_id) === expected.userId && row.original_name === expected.name &&
        row.mime_type === expected.mime && Number(row.size_bytes) === expected.size) {
      if (expected.target && !await proofTargetMatches(connection, expected.id, familyId, expected.target)) return 'unknown';
      return 'present';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (connection) {
      if (started) {
        try { await connection.rollback(); connection.release(); }
        catch { connection.destroy(); }
      } else connection.destroy();
    }
  }
}

async function storeProof(req, res) {
  const name = originalName(req);
  const mime = detectProofType(req.body);
  if (!mime) throw new HttpError(415, 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.');
  const size = req.body.length;
  if (size > MAX_PROOF_BYTES) throw new HttpError(413, 'El justificante supera los 8 MiB.');
  const { userId, familyId } = req.proofIdentity || { userId: req.session.userId, familyId: req.session.familyId };
  const target = req.proofTarget;
  if (proofStorageMode() === 'mysql') {
    const { id } = await storeMysqlProof({ body: req.body, name, mime, userId, familyId, target });
    return res.status(201).json({ ok: true, id });
  }
  const { dir, anchoredPath } = await openUploadDirectory();
  const id = randomUUID();
  const storedName = randomBytes(32).toString('hex');
  const filePath = `${anchoredPath}/${storedName}`;
  let connection;
  let started = false;
  let insertAttempted = false;
  let commitAttempted = false;
  let committed = false;
  let file;
  let created = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    started = true;
    const [families] = await connection.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!Array.isArray(families) || families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId ||
        !['pending', 'active'].includes(families[0].status)) {
      throw new HttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    }
    // Lectura actual y bloqueo de la cuenta antes de crear ningún archivo. Una
    // desvinculación concurrente espera hasta el COMMIT o se observa aquí.
    const [accounts] = await connection.execute(`SELECT id FROM users WHERE id = ? AND family_id = ?
      AND role = 'member' AND active = TRUE FOR UPDATE`, [userId, familyId]);
    if (!Array.isArray(accounts) || accounts.length !== 1 || nonnegativeInteger(accounts[0].id) !== userId) {
      throw new HttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    }
    if (target) await lockProofTarget(connection, familyId, target);
    // Lectura bloqueante actual: no depende del snapshot fijado al comenzar.
    const { count, bytes } = await readLockedProofQuota(connection, familyId);
    // El recuento local de cuarentena es adicional y conservador: puede duplicar
    // índices ya confirmados y no sobrevive a reinicios ni cubre otros procesos.
    const quarantine = quarantinedByFamily.get(familyId) || { count: 0, bytes: 0 };
    if (!Number.isSafeInteger(quarantine.count) || quarantine.count < 0 ||
        !Number.isSafeInteger(quarantine.bytes) || quarantine.bytes < 0) {
      throw new Error('No se pudo comprobar la cuota de justificantes.');
    }
    if (quarantine.count >= MAX_FAMILY_PROOFS || count >= MAX_FAMILY_PROOFS - quarantine.count ||
        quarantine.bytes > MAX_FAMILY_PROOF_BYTES || bytes > MAX_FAMILY_PROOF_BYTES - quarantine.bytes ||
        size > MAX_FAMILY_PROOF_BYTES - quarantine.bytes - bytes) {
      throw new HttpError(409, 'La familia ha alcanzado la cuota de justificantes.');
    }
    // La relación se vuelve a comprobar en la misma sentencia que inserta el índice,
    // antes de crear el archivo. El índice sigue sin confirmar hasta el COMMIT.
    // No se toca ninguna tabla de cobros, pagos ni el estado de la familia.
    insertAttempted = true;
    const [result] = await connection.execute(`INSERT INTO transfer_proofs
      (id, family_id, user_id, original_name, stored_name, mime_type, size_bytes)
      SELECT ?, u.family_id, u.id, ?, ?, ?, ? FROM users u
      WHERE u.id = ? AND u.family_id = ? AND u.role = 'member' AND u.active = TRUE`,
    [id, name, storedName, mime, size, userId, familyId]);
    if (result.affectedRows === 0) {
      insertAttempted = false;
      throw new HttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    }
    if (result.affectedRows !== 1) throw new Error('Resultado de inserción no reconocido.');
    if (target) await insertProofTarget(connection, id, familyId, target);
    try {
      file = await fs.open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      await file.writeFile(req.body);
      await file.sync();
      await file.close();
      file = undefined;
      // No confirmar el índice antes de persistir la entrada del directorio.
      await dir.sync();
    } catch {
      throw new ProofStorageError();
    }
    commitAttempted = true;
    await connection.commit();
    committed = true;
    connection.release();
    connection = undefined;
    return res.status(201).json({ ok: true, id });
  } catch (error) {
    if (file) await file.close().catch(() => {});
    if (connection) {
      // Un ROLLBACK tras un COMMIT incierto podría ser un no-op y no lo aclara.
      if (commitAttempted || !started) connection.destroy();
      else {
        try { await connection.rollback(); connection.release(); }
        catch { connection.destroy(); }
      }
      connection = undefined;
    }
    if (created && !committed) {
      let outcome = 'absent';
      if (insertAttempted) {
        outcome = await reconcileProof(familyId, { id, storedName, userId, name, mime, size, target });
      }
      if (outcome === 'present') return res.status(201).json({ ok: true, id });
      if (outcome === 'absent') {
        try { await fs.unlink(filePath); }
        catch {
          rememberQuarantine(familyId, size);
          console.error(`No se pudo eliminar un justificante; revisar familia ${familyId}, id ${id}, stored_name ${storedName}.`);
        }
      } else {
        // No moverlo: un COMMIT todavía podría confirmarse y la descarga necesita
        // esta ruta. Queda privado y solo es accesible si hay índice autorizado.
        rememberQuarantine(familyId, size);
        console.error(`Justificante en cuarentena pendiente de reconciliar: familia ${familyId}, id ${id}, stored_name ${storedName}.`);
        if (target) {
          const unknown = new Error('No se pudo confirmar el justificante. No repitas la subida; consulta con administración.');
          unknown.code = 'TRANSFER_PROOF_COMMIT_UNKNOWN';
          unknown.proofId = id;
          unknown.status = 503;
          throw unknown;
        }
      }
    }
    throw error;
  } finally {
    await dir.close().catch(() => {});
  }
}

function boundedUpload(req, res, next) {
  if (activeUploads >= MAX_CONCURRENT_PROOF_UPLOADS) {
    res.set('Retry-After', '30');
    return res.status(503).json({ ok: false, error: 'Hay demasiadas subidas simultáneas. Inténtalo de nuevo.' });
  }
  activeUploads++;
  let released = false;
  const release = () => { if (!released) { released = true; activeUploads--; } };
  // Evita que una petición que nunca termine de enviar el cuerpo retenga un hueco indefinidamente.
  const timer = setTimeout(() => req.destroy(), 120_000);
  timer.unref();
  try {
    parseProofBody(req, res, error => {
      clearTimeout(timer);
      if (error) { release(); return next(error); }
      return Promise.resolve().then(() => storeProof(req, res)).then(release, failure => { release(); next(failure); });
    });
  } catch (error) {
    clearTimeout(timer);
    release();
    return next(error);
  }
}

function deleteCommitUnknown(id) {
  const error = new Error('No se pudo confirmar el borrado; consulta el estado con administración.');
  error.status = 503;
  error.code = 'TRANSFER_PROOF_DELETE_COMMIT_UNKNOWN';
  error.proofId = id;
  return error;
}

async function rollbackConnection(connection) {
  try { await connection.rollback(); connection.release(); }
  catch { connection.destroy(); }
}

// La lápida y el BLOB MySQL se confirman en una sola transacción. En disco,
// solo se oculta la prueba aquí; se retiene el índice, también para la cuota.
// Ni esta fase ni una respuesta COMMIT perdida eliminan un archivo.
async function markForDeletion(id, identity, mode) {
  let connection, started = false, commitAttempted = false;
  const { familyId, userId } = identity;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction(); started = true;
    const [families] = await connection.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!Array.isArray(families) || families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId) {
      throw new HttpError(409, 'La cuenta o su familia han cambiado.');
    }
    const [accounts] = await connection.execute(`SELECT id FROM users WHERE id = ? AND family_id = ?
      AND role = 'member' AND active = TRUE FOR UPDATE`, [userId, familyId]);
    if (!Array.isArray(accounts) || accounts.length !== 1 || nonnegativeInteger(accounts[0].id) !== userId) {
      throw new HttpError(409, 'La cuenta o su familia han cambiado.');
    }
    const [rows] = await connection.execute(`SELECT id, family_id, stored_name, size_bytes FROM transfer_proofs
      WHERE id = ? AND family_id = ? FOR UPDATE`, [id, familyId]);
    const [journal] = await connection.execute(`SELECT proof_id, stored_name, family_id, size_bytes, storage, status
      FROM transfer_proof_purges WHERE proof_id = ? FOR UPDATE`, [id]);
    if (!Array.isArray(rows) || rows.length > 1 || !Array.isArray(journal) || journal.length > 1) throw new ProofStorageError();
    const proof = rows[0], entry = journal[0];
    if (!proof) {
      if (!entry || nonnegativeInteger(entry.family_id) !== familyId) throw proofNotFound();
      if (entry.status !== 'done') throw new ProofStorageError('La purga requiere revisión administrativa.');
      await rollbackConnection(connection); connection = undefined;
      return 'done';
    }
    const size = nonnegativeInteger(proof.size_bytes);
    if (proof.id !== id || nonnegativeInteger(proof.family_id) !== familyId ||
        !storedNamePattern.test(proof.stored_name) || size === null || size < 1 || size > MAX_PROOF_BYTES) throw new ProofStorageError();
    if (entry) {
      if (entry.proof_id !== id || entry.stored_name !== proof.stored_name ||
          nonnegativeInteger(entry.family_id) !== familyId || nonnegativeInteger(entry.size_bytes) !== size ||
          entry.storage !== mode || entry.status !== 'pending' || mode !== 'filesystem') throw new ProofStorageError();
      await rollbackConnection(connection); connection = undefined;
      return 'pending';
    }
    const [data] = await connection.execute('SELECT proof_id FROM transfer_proof_data WHERE proof_id = ? FOR UPDATE', [id]);
    if (!Array.isArray(data) || (mode === 'mysql' ? data.length !== 1 || data[0].proof_id !== id : data.length !== 0)) {
      throw new ProofStorageError('El almacén del justificante no coincide; requiere revisión administrativa.');
    }
    const status = mode === 'mysql' ? 'done' : 'pending';
    const [insert] = await connection.execute(`INSERT INTO transfer_proof_purges
      (stored_name, proof_id, family_id, size_bytes, storage, status, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ${mode === 'mysql' ? 'UTC_TIMESTAMP()' : 'NULL'})`,
    [proof.stored_name, id, familyId, size, mode, status]);
    if (insert?.affectedRows !== 1) throw new ProofStorageError();
    if (mode === 'mysql') {
      // ON DELETE CASCADE elimina BLOB y asociación en el mismo COMMIT.
      const [deleted] = await connection.execute('DELETE FROM transfer_proofs WHERE id = ? AND family_id = ?', [id, familyId]);
      if (deleted?.affectedRows !== 1) throw new ProofStorageError();
    }
    commitAttempted = true;
    await connection.commit();
    connection.release(); connection = undefined;
    return status;
  } catch (error) {
    if (connection) {
      if (commitAttempted || !started) connection.destroy();
      else await rollbackConnection(connection);
    }
    if (commitAttempted) throw deleteCommitUnknown(id);
    throw error;
  }
}

// Cada reintento exige lápida PENDIENTE ya confirmada y la misma fila de prueba,
// bajo la barrera de familia. Mientras esa fila exista su UNIQUE stored_name
// impide que otro escritor publique otra prueba con ese nombre. Se elimina el
// índice y se confirma 'done' en un único COMMIT; si falla, ambos se conservan.
// Una lápida done NUNCA vuelve a intentar unlink aunque se pierda la respuesta.
async function purgeFilesystem(id, familyId) {
  let connection, started = false, commitAttempted = false, dir, file;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction(); started = true;
    const [families] = await connection.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!Array.isArray(families) || families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId) throw new ProofStorageError();
    const [entries] = await connection.execute(`SELECT proof_id, stored_name, family_id, size_bytes, storage, status
      FROM transfer_proof_purges WHERE proof_id = ? FOR UPDATE`, [id]);
    const entry = Array.isArray(entries) && entries.length === 1 ? entries[0] : null;
    if (!entry || entry.proof_id !== id || nonnegativeInteger(entry.family_id) !== familyId || entry.storage !== 'filesystem') throw new ProofStorageError();
    if (entry.status === 'done') {
      await rollbackConnection(connection); connection = undefined;
      return true;
    }
    if (entry.status !== 'pending' || !storedNamePattern.test(entry.stored_name)) throw new ProofStorageError();
    const [rows] = await connection.execute(`SELECT id, family_id, stored_name, size_bytes FROM transfer_proofs
      WHERE id = ? AND family_id = ? FOR UPDATE`, [id, familyId]);
    const proof = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    if (!proof || proof.id !== id || nonnegativeInteger(proof.family_id) !== familyId ||
        proof.stored_name !== entry.stored_name || nonnegativeInteger(proof.size_bytes) !== nonnegativeInteger(entry.size_bytes) ||
        !nonnegativeInteger(proof.size_bytes) || nonnegativeInteger(proof.size_bytes) > MAX_PROOF_BYTES) throw new ProofStorageError();
    const opened = await openUploadDirectory();
    dir = opened.dir;
    const filePath = `${opened.anchoredPath}/${entry.stored_name}`;
    try { file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (file) {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new ProofStorageError();
      await fs.unlink(filePath);
      await file.close(); file = undefined;
    }
    // Persiste el cambio de directorio antes de retirar la última referencia.
    await dir.sync();
    const [deleted] = await connection.execute('DELETE FROM transfer_proofs WHERE id = ? AND family_id = ?', [id, familyId]);
    if (deleted?.affectedRows !== 1) throw new ProofStorageError();
    const [updated] = await connection.execute(`UPDATE transfer_proof_purges SET status = 'done', completed_at = UTC_TIMESTAMP()
      WHERE proof_id = ? AND family_id = ? AND status = 'pending'`, [id, familyId]);
    if (updated?.affectedRows !== 1) throw new ProofStorageError();
    commitAttempted = true;
    await connection.commit();
    connection.release(); connection = undefined;
    return true;
  } catch {
    if (connection) {
      if (commitAttempted || !started) connection.destroy();
      else await rollbackConnection(connection);
    }
    console.error(`Purga de justificante pendiente de reintento o revisión: ${id}.`);
    return false;
  } finally {
    if (file) await file.close().catch(() => {});
    if (dir) await dir.close().catch(() => {});
  }
}

export function createTransferProofRouter() {
  const router = Router();
  const uploadLimit = limiter(12, 60 * 60 * 1000);
  const downloadLimit = limiter(120, 15 * 60 * 1000);
  router.post('/member/transfer-proof', uploadLimit, requireUser, memberFamily, (req, res, next) => {
    if ((req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream') {
      return res.status(415).json({ ok: false, error: 'Se requiere application/octet-stream.' });
    }
    return next();
  }, boundedUpload);

  router.post('/member/transfer-proof/v2', v2Origin, requireUser, memberFamily, expectedIdentity, uploadLimit, boundedUpload);
  router.post('/member/transfer-proof/v3', v2Origin, requireUser, memberFamily, expectedIdentity, expectedTarget, uploadLimit, boundedUpload);

  // La respuesta vacía describe solo la lectura actual: una subida que todavía
  // no ha adquirido la barrera familiar podría llegar después. No habilita un
  // reintento de una subida de resultado incierto sin revisión administrativa.
  // No se devuelven nombres de disco, datos de pago, ni justificantes ocultos.
  router.get('/member/transfer-proof/v3', (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); },
    downloadLimit, requireUser, memberFamily, expectedIdentity, wrap(async (req, res) => {
    const target = parseTarget(req.query.targetType, req.query.targetId);
    const column = target.type === 'charge' ? 'charge_id' : 'ticket_order_id';
    const { userId, familyId } = req.proofIdentity;
    let connection, started = false, proofs;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction(); started = true;
      const [families] = await connection.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
      if (!Array.isArray(families) || families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId ||
          !['pending', 'active'].includes(families[0].status)) {
        throw new HttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
      }
      const [accounts] = await connection.execute(`SELECT id FROM users WHERE id = ? AND family_id = ?
        AND role = 'member' AND active = TRUE FOR UPDATE`, [userId, familyId]);
      if (!Array.isArray(accounts) || accounts.length !== 1 || nonnegativeInteger(accounts[0].id) !== userId) {
        throw new HttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
      }
      // La lectura histórica solo depende del permiso familiar original, no de
      // que el cargo/pedido siga pendiente o conserve el método de pago actual.
      [proofs] = await connection.execute(`SELECT p.id, p.original_name, p.mime_type, p.size_bytes, p.created_at
        FROM transfer_proofs p JOIN transfer_proof_payment_links l ON l.proof_id = p.id AND l.family_id = p.family_id
        LEFT JOIN transfer_proof_purges q ON q.proof_id = p.id AND q.status = 'pending'
        WHERE p.family_id = ? AND l.${column} = ? AND q.proof_id IS NULL
        ORDER BY p.created_at DESC, p.id DESC FOR UPDATE`, [familyId, target.id]);
      if (!Array.isArray(proofs)) throw new ProofStorageError();
    } finally {
      if (connection) {
        if (started) await rollbackConnection(connection);
        else connection.destroy();
      }
    }
    return res.json({ ok: true, targetType: target.type, targetId: target.id, proofs });
  }));

  router.delete('/member/transfer-proof/:id', strictOrigin, requireUser, memberFamily, expectedIdentity, uploadLimit, wrap(async (req, res) => {
    const id = req.params.id;
    if (!proofIdPattern.test(id)) throw proofNotFound();
    const mode = proofStorageMode();
    let state;
    try { state = await markForDeletion(id, req.proofIdentity, mode); }
    catch (error) {
      if (error?.code !== 'TRANSFER_PROOF_DELETE_COMMIT_UNKNOWN') throw error;
      res.set('Cache-Control', 'private, no-store');
      return res.status(503).json({ ok: false, reference: id, purgePending: null,
        error: 'No se pudo confirmar el borrado. Repite la consulta o contacta con administración.' });
    }
    const done = state === 'done' || await purgeFilesystem(id, req.proofIdentity.familyId);
    res.set('Cache-Control', 'private, no-store');
    return res.status(done ? 200 : 202).json({ ok: true, id, purgePending: !done,
      backupNotice: 'Las copias de seguridad o réplicas pueden conservar el documento.' });
  }));

  router.get('/admin/transfer-proofs/purges', downloadLimit, requireAdmin, wrap(async (_req, res) => {
    const [purges] = await db.execute(`SELECT proof_id, family_id, storage, created_at
      FROM transfer_proof_purges WHERE status = 'pending' ORDER BY created_at, proof_id LIMIT 100`);
    res.set('Cache-Control', 'private, no-store');
    return res.json({ ok: true, purges });
  }));

  // Un administrador puede reintentar un trabajo pendiente sin depender de que
  // el socio conserve su cuenta. Nunca acepta rutas ni nombres del cliente.
  router.post('/admin/transfer-proofs/:id/purge', strictOrigin, requireAdmin, uploadLimit, wrap(async (req, res) => {
    const id = req.params.id;
    if (!proofIdPattern.test(id)) throw proofNotFound();
    const [rows] = await db.execute('SELECT family_id, storage, status FROM transfer_proof_purges WHERE proof_id = ?', [id]);
    const entry = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    if (!entry) throw proofNotFound();
    const familyId = nonnegativeInteger(entry.family_id);
    if (!familyId || !['filesystem', 'mysql'].includes(entry.storage) || !['pending', 'done'].includes(entry.status)) throw new ProofStorageError();
    if (entry.storage !== proofStorageMode()) throw new ProofStorageError('El almacén de la purga no coincide; requiere revisión administrativa.');
    if (entry.storage === 'mysql' && entry.status !== 'done') throw new ProofStorageError();
    const done = entry.status === 'done' || await purgeFilesystem(id, familyId);
    res.set('Cache-Control', 'private, no-store');
    return res.status(done ? 200 : 202).json({ ok: true, id, purgePending: !done,
      backupNotice: 'Las copias de seguridad o réplicas pueden conservar el documento.' });
  }));

  router.get('/admin/transfer-proofs', requireAdmin, wrap(async (_req, res) => {
    const [proofs] = await db.execute(`SELECT p.id, p.family_id, p.original_name, p.created_at, f.address, u.name,
      l.charge_id, l.ticket_order_id
      FROM transfer_proofs p JOIN families f ON f.id = p.family_id JOIN users u ON u.id = p.user_id
      LEFT JOIN transfer_proof_payment_links l ON l.proof_id = p.id AND l.family_id = p.family_id
      LEFT JOIN transfer_proof_purges q ON q.proof_id = p.id AND q.status = 'pending'
      WHERE q.proof_id IS NULL
      ORDER BY p.created_at DESC, p.id DESC`);
    res.set('Cache-Control', 'private, no-store');
    return res.json({ ok: true, proofs });
  }));

  // La descarga y la vista previa comparten todas las comprobaciones de acceso,
  // almacenamiento y firma. Solo cambia la disposición y las cabeceras de vista.
  const sendProof = inline => wrap(async (req, res) => {
    if (!proofIdPattern.test(req.params.id)) throw proofNotFound();
    if (proofStorageMode() === 'mysql') {
      const proof = await fetchMysqlProof(req.params.id);
      if (!proof || !Object.hasOwn(extensions, proof.mime_type) || !Buffer.isBuffer(proof.content) ||
          !Number.isSafeInteger(Number(proof.size_bytes)) || Number(proof.size_bytes) < 1 ||
          Number(proof.size_bytes) > MAX_PROOF_BYTES || proof.content.length !== Number(proof.size_bytes) ||
          detectProofType(proof.content) !== proof.mime_type) throw proofNotFound();
      proofResponseHeaders(res, proof, inline);
      return res.send(proof.content);
    }
    const [rows] = await db.execute(`SELECT stored_name, original_name, mime_type, size_bytes FROM transfer_proofs
      WHERE id = ? AND NOT EXISTS (SELECT 1 FROM transfer_proof_purges q WHERE q.proof_id = transfer_proofs.id AND q.status = 'pending') LIMIT 1`, [req.params.id]);
    const proof = rows[0];
    if (!proof || !storedNamePattern.test(proof.stored_name) || !Object.hasOwn(extensions, proof.mime_type) ||
        !Number.isSafeInteger(Number(proof.size_bytes)) || Number(proof.size_bytes) < 1 || Number(proof.size_bytes) > MAX_PROOF_BYTES) throw proofNotFound();
    const { dir, anchoredPath } = await openUploadDirectory();
    let file;
    try {
      try {
        file = await fs.open(`${anchoredPath}/${proof.stored_name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) throw proofNotFound();
        throw new ProofStorageError();
      }
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || stat.size !== Number(proof.size_bytes)) throw proofNotFound();
      const header = Buffer.alloc(Math.min(8, stat.size));
      await file.read(header, 0, header.length, 0);
      if (detectProofType(header) !== proof.mime_type) throw proofNotFound();
      proofResponseHeaders(res, proof, inline);
      res.set('Content-Length', String(stat.size));
      await pipeline(file.createReadStream({ start: 0, end: stat.size - 1, autoClose: false }), res);
    } finally {
      if (file) await file.close().catch(() => {});
      await dir.close().catch(() => {});
    }
  });
  router.get('/admin/transfer-proofs/:id/download', downloadLimit, requireAdmin, sendProof(false));
  router.get('/admin/transfer-proofs/:id/view',
    (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); },
    downloadLimit, requireAdmin, sendProof(true));
  return router;
}

export default createTransferProofRouter();
