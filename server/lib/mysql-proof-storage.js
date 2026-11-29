import { createHash, randomBytes, randomUUID } from 'node:crypto';
import db from './db.js';

export const MAX_MYSQL_PROOF_BYTES = 8 * 1024 * 1024;
export const MAX_MYSQL_FAMILY_PROOFS = 50;
export const MAX_MYSQL_FAMILY_PROOF_BYTES = 100 * 1024 * 1024;

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex64Pattern = /^[a-f0-9]{64}$/;
const allowedMimes = new Set(['application/pdf', 'image/jpeg', 'image/png']);

class ProofHttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

function storageError() {
  return new ProofHttpError(503, 'El almacenamiento privado de justificantes no está disponible o no es seguro.', 'TRANSFER_PROOF_STORAGE');
}

function unknownCommitError(id) {
  const error = new ProofHttpError(503,
    'No se pudo determinar si se guardó el justificante. No repitas la subida hasta consultarlo con administración.',
    'TRANSFER_PROOF_COMMIT_UNKNOWN');
  // Identificador no secreto para que la integración pueda registrar e investigar el intento.
  error.proofId = id;
  return error;
}

function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function nonnegativeInteger(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

// La familia y la cuenta ya están bloqueadas, en ese orden. La fila 51 detecta
// incluso una familia que ya excedió el límite; no se usa un agregado bloqueante.
// La barrera familiar requiere que todos los escritores la respeten: en TiDB un
// FOR UPDATE por rango no impide inserciones en huecos por escritores ajenos.
export async function readLockedProofQuota(connection, familyId) {
  const [rows] = await connection.execute(`SELECT size_bytes FROM transfer_proofs
    WHERE family_id = ? LIMIT ${MAX_MYSQL_FAMILY_PROOFS + 1} FOR UPDATE`, [familyId]);
  if (!Array.isArray(rows) || rows.length > MAX_MYSQL_FAMILY_PROOFS + 1) {
    throw new Error('No se pudo comprobar la cuota de justificantes.');
  }
  let bytes = 0;
  for (const row of rows) {
    const size = nonnegativeInteger(row?.size_bytes);
    if (size === null || size > Number.MAX_SAFE_INTEGER - bytes) {
      throw new Error('No se pudo comprobar la cuota de justificantes.');
    }
    bytes += size;
  }
  return { count: rows.length, bytes };
}

// Solo se usa con un destino validado en la ruta. El bloqueo de familia y de
// usuario se adquiere ANTES de este bloqueo, igual que en el resto de la app.
export async function lockProofTarget(connection, familyId, target) {
  if (!target || !['charge', 'ticket_order'].includes(target.type) || !validId(target.id)) {
    throw new ProofHttpError(400, 'Destino del justificante no válido.');
  }
  const sql = target.type === 'charge'
    ? 'SELECT id, family_id, status, amount_cents FROM charges WHERE id = ? FOR UPDATE'
    : `SELECT id, family_id, status, amount_cents, expires_at, stripe_session_id
       FROM ticket_orders WHERE id = ? FOR UPDATE`;
  const [rows] = await connection.execute(sql, [target.id]);
  const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!row || nonnegativeInteger(row.id) !== target.id || nonnegativeInteger(row.family_id) !== familyId) {
    throw new ProofHttpError(404, 'No se encontró el destino.');
  }
  if (target.type === 'ticket_order') {
    // El pedido por sí solo no identifica el método: Stripe también puede tener
    // pedidos pendientes. Bloquear ambas filas y comprobar su familia común.
    const [manual] = await connection.execute(`SELECT order_id, family_id FROM event_manual_orders
      WHERE order_id = ? FOR UPDATE`, [target.id]);
    if (!Array.isArray(manual) || manual.length !== 1 ||
        nonnegativeInteger(manual[0].order_id) !== target.id || nonnegativeInteger(manual[0].family_id) !== familyId) {
      throw new ProofHttpError(404, 'No se encontró el destino.');
    }
  }
  const amount = nonnegativeInteger(row.amount_cents);
  if (row.status !== 'pending' || amount === null || amount === 0 ||
      (target.type === 'ticket_order' && (row.expires_at !== null || row.stripe_session_id !== null))) {
    throw new ProofHttpError(409, 'El destino no está pendiente o ya no admite justificantes.');
  }
}

export async function insertProofTarget(connection, proofId, familyId, target) {
  const [result] = await connection.execute(`INSERT INTO transfer_proof_payment_links
    (proof_id, family_id, charge_id, ticket_order_id) VALUES (?, ?, ?, ?)`,
  [proofId, familyId, target.type === 'charge' ? target.id : null,
    target.type === 'ticket_order' ? target.id : null]);
  if (result?.affectedRows !== 1) throw storageError();
}

export async function proofTargetMatches(connection, proofId, familyId, target) {
  const [rows] = await connection.execute(`SELECT family_id, charge_id, ticket_order_id
    FROM transfer_proof_payment_links WHERE proof_id = ? FOR UPDATE`, [proofId]);
  if (!Array.isArray(rows) || rows.length !== 1 || nonnegativeInteger(rows[0].family_id) !== familyId) return false;
  const row = rows[0];
  return target.type === 'charge'
    ? nonnegativeInteger(row.charge_id) === target.id && row.ticket_order_id === null
    : nonnegativeInteger(row.ticket_order_id) === target.id && row.charge_id === null;
}

function detectType(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length >= 5 && bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'application/pdf';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

// Mismo criterio que la ruta existente. El nombre es solo metadato, nunca una ruta.
function sanitizeName(value) {
  const base = value.normalize('NFC').replace(/\\/g, '/').split('/').pop();
  const safe = base.replace(/[\p{Cc}\p{Cf}\p{Cs}<>:"|?*]/gu, '_').trim().replace(/^\.+/, '').trim();
  return Array.from(safe).slice(0, 200).join('') || 'justificante';
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeDestroy(connection) {
  try { connection.destroy(); } catch { /* no reutilizar una conexión incierta */ }
}

function safeRelease(connection) {
  try { connection.release(); } catch { safeDestroy(connection); }
}

async function rollbackAndDispose(connection) {
  try { await connection.rollback(); safeRelease(connection); }
  catch { safeDestroy(connection); }
}

function validStoredRow(row, id) {
  if (!row || row.id !== id || row.proof_id !== id || !uuidPattern.test(id) ||
      typeof row.stored_name !== 'string' || !hex64Pattern.test(row.stored_name) ||
      typeof row.original_name !== 'string' || !row.original_name || sanitizeName(row.original_name) !== row.original_name ||
      !allowedMimes.has(row.mime_type) || !Buffer.isBuffer(row.content) ||
      typeof row.sha256 !== 'string' || !hex64Pattern.test(row.sha256)) return false;
  const familyId = nonnegativeInteger(row.family_id);
  const userId = nonnegativeInteger(row.user_id);
  const size = nonnegativeInteger(row.size_bytes);
  return familyId !== null && familyId > 0 && userId !== null && userId > 0 &&
    size !== null && size > 0 && size <= MAX_MYSQL_PROOF_BYTES && row.content.length === size &&
    detectType(row.content) === row.mime_type && digest(row.content) === row.sha256;
}

// La barrera funciona únicamente con el mismo primario InnoDB y si TODAS las
// operaciones que modifican justificantes de la familia respetan el mismo bloqueo.
// Una lectura con FOR UPDATE observa el estado actual, no un snapshot anterior.
async function reconcile(familyId, expected) {
  let connection;
  let started = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    started = true;
    const [families] = await connection.execute('SELECT id FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!Array.isArray(families) || families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId) return 'unknown';
    const [metadata] = await connection.execute(`SELECT id, family_id, user_id, original_name, stored_name, mime_type, size_bytes
      FROM transfer_proofs WHERE id = ? OR stored_name = ? FOR UPDATE`, [expected.id, expected.storedName]);
    const [data] = await connection.execute(`SELECT proof_id, content, sha256 FROM transfer_proof_data
      WHERE proof_id = ? FOR UPDATE`, [expected.id]);
    if (!Array.isArray(metadata) || !Array.isArray(data)) return 'unknown';
    if (metadata.length === 0 && data.length === 0) return 'absent';
    if (metadata.length !== 1 || data.length !== 1) return 'unknown';
    const row = { ...metadata[0], ...data[0] };
    if (row.id !== expected.id || row.stored_name !== expected.storedName ||
        nonnegativeInteger(row.family_id) !== familyId || nonnegativeInteger(row.user_id) !== expected.userId ||
        row.original_name !== expected.name || row.mime_type !== expected.mime ||
        nonnegativeInteger(row.size_bytes) !== expected.size || row.sha256 !== expected.sha256 ||
        !validStoredRow(row, expected.id)) return 'unknown';
    if (expected.target && !await proofTargetMatches(connection, expected.id, familyId, expected.target)) return 'unknown';
    return 'present';
  } catch {
    return 'unknown';
  } finally {
    if (connection) {
      if (started) await rollbackAndDispose(connection);
      else safeDestroy(connection);
    }
  }
}

/**
 * Guarda metadatos y bytes en una sola transacción. El llamador debe autenticar
 * al usuario, limitar las peticiones concurrentes y aplicar las políticas HTTP.
 * Un error TRANSFER_PROOF_COMMIT_UNKNOWN significa resultado indeterminado, no
 * un fallo confirmado: conservar proofId y no reintentar automáticamente.
 */
export async function storeMysqlProof(options) {
  if (!options || typeof options !== 'object') {
    throw new ProofHttpError(400, 'Faltan los datos del justificante.');
  }
  const { body, name, mime, userId, familyId, target } = options;
  if (!validId(userId) || !validId(familyId)) {
    throw new ProofHttpError(403, 'Se requiere una cuenta de socio con familia.');
  }
  if (target !== undefined && (!target || !['charge', 'ticket_order'].includes(target.type) || !validId(target.id))) {
    throw new ProofHttpError(400, 'Destino del justificante no válido.');
  }
  if (typeof name !== 'string' || !name || name.length > 3000) {
    throw new ProofHttpError(400, 'Falta o no es válido el nombre del justificante.');
  }
  if (!Buffer.isBuffer(body)) throw new ProofHttpError(415, 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.');
  if (body.length > MAX_MYSQL_PROOF_BYTES) throw new ProofHttpError(413, 'El justificante supera los 8 MiB.');
  // Captura los bytes antes del primer await para evitar cambios externos entre
  // cálculo de hash, inserción y reconciliación.
  let content;
  try { content = Buffer.from(body); } catch { throw storageError(); }
  if (!allowedMimes.has(mime) || detectType(content) !== mime) {
    throw new ProofHttpError(415, 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.');
  }
  let expected;
  try {
    expected = {
      id: randomUUID(), storedName: randomBytes(32).toString('hex'), name: sanitizeName(name),
      mime, userId, size: content.length, sha256: digest(content), target,
    };
  } catch { throw storageError(); }
  let connection;
  let started = false;
  let commitAttempted = false;
  try {
    connection = await db.getConnection();
    await connection.beginTransaction();
    started = true;
    const [families] = await connection.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (!Array.isArray(families)) throw storageError();
    if (families.length !== 1 || nonnegativeInteger(families[0].id) !== familyId ||
        !['pending', 'active'].includes(families[0].status)) {
      throw new ProofHttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    }
    // La lectura bloqueante observa la vinculación actual y evita que cambie
    // hasta el COMMIT, incluso si el aislamiento usa snapshots repetibles.
    const [accounts] = await connection.execute(`SELECT id FROM users WHERE id = ? AND family_id = ?
      AND role = 'member' AND active = TRUE FOR UPDATE`, [userId, familyId]);
    if (!Array.isArray(accounts) || accounts.length !== 1 || nonnegativeInteger(accounts[0].id) !== userId) {
      throw new ProofHttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    }
    if (target) await lockProofTarget(connection, familyId, target);
    // FOR UPDATE lee filas actuales, también si BEGIN fijó un snapshot anterior.
    const { count, bytes } = await readLockedProofQuota(connection, familyId);
    if (count >= MAX_MYSQL_FAMILY_PROOFS || bytes > MAX_MYSQL_FAMILY_PROOF_BYTES - expected.size) {
      throw new ProofHttpError(409, 'La familia ha alcanzado la cuota de justificantes.');
    }
    const [insert] = await connection.execute(`INSERT INTO transfer_proofs
      (id, family_id, user_id, original_name, stored_name, mime_type, size_bytes)
      SELECT ?, u.family_id, u.id, ?, ?, ?, ? FROM users u
      WHERE u.id = ? AND u.family_id = ? AND u.role = 'member' AND u.active = TRUE`,
    [expected.id, expected.name, expected.storedName, expected.mime, expected.size, userId, familyId]);
    if (insert?.affectedRows === 0) throw new ProofHttpError(409, 'La cuenta o su familia han cambiado; vuelve a iniciar sesión.');
    if (insert?.affectedRows !== 1) throw storageError();
    if (target) await insertProofTarget(connection, expected.id, familyId, target);
    const [blobInsert] = await connection.execute(`INSERT INTO transfer_proof_data (proof_id, content, sha256)
      VALUES (?, ?, ?)`, [expected.id, content, expected.sha256]);
    if (blobInsert?.affectedRows !== 1) throw storageError();
    commitAttempted = true;
    await connection.commit();
    safeRelease(connection);
    connection = undefined;
    return { id: expected.id };
  } catch (error) {
    if (connection) {
      if (commitAttempted || !started) safeDestroy(connection);
      else await rollbackAndDispose(connection);
      connection = undefined;
    }
    if (commitAttempted) {
      const outcome = await reconcile(familyId, expected);
      if (outcome === 'present') return { id: expected.id };
      if (outcome === 'unknown') throw unknownCommitError(expected.id);
      throw storageError();
    }
    // Nunca propagar mensajes SQL ni posibles datos del documento.
    if (error instanceof ProofHttpError) throw error;
    throw storageError();
  }
}

/**
 * Devuelve null si no existe el id; en otro caso devuelve una única copia de los
 * metadatos y content (Buffer), tras verificar tamaño, firma y SHA-256. No realiza
 * autorización: la integración debe exigir acceso de administrador antes de llamar.
 * Una fila incompleta/corrupta produce 503, no devuelve bytes y no se trata como 404.
 */
export async function fetchMysqlProof(id) {
  if (typeof id !== 'string' || !uuidPattern.test(id)) return null;
  try {
    const [rows] = await db.execute(`SELECT p.id, p.family_id, p.user_id, p.original_name, p.stored_name, p.mime_type, p.size_bytes,
      d.proof_id, d.content, d.sha256 FROM transfer_proofs p
      LEFT JOIN transfer_proof_data d ON d.proof_id = p.id
      LEFT JOIN transfer_proof_purges q ON q.proof_id = p.id AND q.status = 'pending'
      WHERE p.id = ? AND q.proof_id IS NULL`, [id]);
    if (!Array.isArray(rows)) throw storageError();
    if (rows.length === 0) return null;
    if (rows.length !== 1 || !validStoredRow(rows[0], id)) throw storageError();
    const row = rows[0];
    return {
      id: row.id, family_id: nonnegativeInteger(row.family_id), user_id: nonnegativeInteger(row.user_id),
      original_name: row.original_name, stored_name: row.stored_name, mime_type: row.mime_type,
      size_bytes: nonnegativeInteger(row.size_bytes), sha256: row.sha256, content: row.content,
    };
  } catch (error) {
    if (error instanceof ProofHttpError) throw error;
    throw storageError();
  }
}
