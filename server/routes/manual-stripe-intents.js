import { Router } from 'express';
import crypto from 'node:crypto';
import db from '../lib/db.js';
import { requireUser } from '../lib/auth.js';

// Este router NO crea un Checkout, un PaymentIntent, una suscripción ni un pago.
// La integración futura debe mostrar literalmente este texto junto a una casilla
// separada, no premarcada, antes de enviar consent=true y la versión exacta.
// La versión declarada por el cliente no prueba por sí sola lo que mostró la UI.
export const MANUAL_SUBSCRIPTION_CONSENT_VERSION = 'stripe-manual-subscription-v1';
export const MANUAL_SUBSCRIPTION_CONSENT_TEXT = 'Autorizo que, desde 2027, Stripe realice un cargo de 20,45 € al confirmar el pago en la pasarela y renueve el cobro cada 12 meses. Esta autorización no confirma que la suscripción esté configurada ni que se haya efectuado un cargo.';

// No usar las cabeceras como autorización ni para decidir la familia bloqueada.
// CSRF, parsing JSON y sesiones son responsabilidad de middleware global previo.
// Los escritores existentes de pagos NO conocen esta tabla. La exclusión entre
// todos los flujos requiere modificaciones y pruebas de integración posteriores.
const CONFLICT = 'Existe un intento o pago que debe revisar administración. No abras otro enlace ni repitas el intento; consulta con administración.';
const UNKNOWN = 'El resultado es incierto y podría existir un intento. No repitas la operación ni abras otro enlace; consulta con administración.';
const UNAVAILABLE = 'No se pudo preparar el intento; consulta con administración antes de volver a intentarlo.';
const CHANGED = 'La sesión, cuenta o familia ha cambiado; consulta con administración.';
const madrid = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
});

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function positiveId(value) {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      !/^[1-9][0-9]*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
function input(req) {
  const userId = positiveId(req.get('X-Expected-User-Id'));
  const familyId = positiveId(req.get('X-Expected-Family-Id'));
  if (!userId || !familyId) throw new RequestError(400, 'Faltan identificadores esperados válidos.');
  if (!req.session || req.session.role !== 'member' || !positiveId(req.session.userId) || !positiveId(req.session.familyId)) {
    throw new RequestError(403, 'Se requiere una cuenta de socio con familia.');
  }
  if (userId !== req.session.userId || familyId !== req.session.familyId) throw new RequestError(409, CHANGED);
  const body = req.body;
  const fields = body?.mode === 'subscription' ? ['chargeId', 'mode', 'consent', 'consentVersion'] : ['chargeId', 'mode', 'consent'];
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== fields.length || !fields.every(key => Object.hasOwn(body, key))) {
    throw new RequestError(400, 'El cuerpo no contiene exactamente los campos requeridos para esta modalidad.');
  }
  const chargeId = positiveId(body.chargeId);
  if (!chargeId || !['payment', 'subscription'].includes(body.mode) ||
      typeof body.consent !== 'boolean' || (body.mode === 'subscription'
        ? body.consent !== true || body.consentVersion !== MANUAL_SUBSCRIPTION_CONSENT_VERSION
        : body.consent !== false)) {
    throw new RequestError(400, 'Cargo, modalidad o consentimiento no válidos. La suscripción requiere consentimiento separado y explícito.');
  }
  return { userId, familyId, role: req.session.role, chargeId, mode: body.mode };
}
function sameSession(req, identity) {
  return req.session?.userId === identity.userId && req.session?.familyId === identity.familyId &&
    req.session?.role === identity.role;
}
function currentTime(now) {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error('reloj no válido');
  const parts = Object.fromEntries(madrid.formatToParts(value).filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
  const year = Number(parts.year);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const utc = value.toISOString().slice(0, 19).replace('T', ' ');
  if (!Number.isInteger(year) || year < 1 || year > 9999 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('reloj fuera de rango');
  return { year, date, utc };
}
function validSqlDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function checkCharge(charge, identity, clock) {
  if (!charge || positiveId(charge.id) !== identity.chargeId || positiveId(charge.family_id) !== identity.familyId) {
    throw new RequestError(404, 'No se encontró el cargo de esta familia.');
  }
  if (clock.year < 2027 || charge.kind !== 'annual' || charge.status !== 'pending' ||
      Number(charge.year) !== clock.year || Number(charge.amount_cents) !== 2000 ||
      !validSqlDate(charge.due_date_iso) || charge.due_date_iso > clock.date) {
    throw new RequestError(409, 'La cuota no es una cuota anual pendiente y vencida de 20 € del año actual desde 2027. Consulta con administración.');
  }
}
function safeDestroy(conn) { try { conn.destroy(); } catch { /* Nunca devolver la conexión al pool. */ } }
function safeRelease(conn) { try { conn.release(); } catch { safeDestroy(conn); } }

async function subscriptionIndexPresent(conn) {
  const [rows] = await conn.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'families'
    GROUP BY INDEX_NAME HAVING COUNT(*) = 1 AND MIN(NON_UNIQUE) = 0
      AND MIN(COLUMN_NAME) = 'stripe_subscription_id' AND MAX(COLUMN_NAME) = 'stripe_subscription_id'
      AND MAX(SUB_PART) IS NULL LIMIT 1`);
  return rows.length === 1;
}

// La auditoría base no almacena user_id, referencia, consentimiento ni payload.
// Si la tabla falta, se confirma por una lectura independiente antes de omitirla;
// permisos, trigger roto y otros fallos de auditoría cancelan la transacción.
async function auditIfAvailable(conn, id, mode) {
  try {
    await conn.execute('INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (NULL, ?, ?, ?, ?)',
      ['stripe_manual_intent_create', 'stripe_manual_intent', String(id), JSON.stringify({ mode })]);
  } catch (error) {
    if (error?.code !== 'ER_NO_SUCH_TABLE') throw error;
    try { await conn.execute('SELECT 1 FROM audit_log LIMIT 0'); }
    catch (check) { if (check?.code === 'ER_NO_SUCH_TABLE') return; throw check; }
    throw error;
  }
}

async function setNextTransactionIsolation(conn) {
  // MySQL 8.0 Community/Ubuntu y MariaDB 10.11 identificables. No extender
  // MariaDB a otras versiones solo porque admitan CHECK: faltaría validar las
  // demás garantías de aislamiento, bloqueos y esquema del protocolo.
  // VERSION y version_comment son declaraciones, no una prueba de identidad,
  // ni sustituyen verificar el esquema, InnoDB y la configuración operativa.
  // No inferir compatibilidad de TiDB, Percona, proxies u otros motores de SET.
  const [rows] = await conn.execute('SELECT VERSION() AS server_version, @@version_comment AS server_comment');
  const server = rows?.[0];
  const version = server?.server_version;
  const comment = server?.server_comment;
  const community = typeof version === 'string' && /^8\.0\.\d+(?:-[A-Za-z0-9._+~-]+)?$/.test(version) &&
    comment === 'MySQL Community Server - GPL';
  const ubuntu = typeof version === 'string' && /^8\.0\.\d+-0ubuntu\d+(?:\.\d+)*$/.test(version) &&
    comment === '(Ubuntu)';
  // Los paquetes oficiales pueden incluir época Debian, p. ej. 1:10.11.7.
  // Lista cerrada de comentarios: no aceptar texto arbitrario ni contradictorio.
  const mariaComment = typeof comment === 'string' && !/[\r\n]/.test(comment) &&
    /^(?:Ubuntu \d{2}\.\d{2}(?:\.\d+)?|(?:Debian|AlmaLinux|Rocky Linux|CentOS|Red Hat Enterprise Linux)(?: [1-9]\d?(?:\.\d+)?)?|MariaDB Server|mariadb\.org binary distribution)$/.test(comment);
  const maria = typeof version === 'string' &&
    /^10\.11\.\d+-MariaDB(?:-[A-Za-z0-9._+~:-]+)?$/.test(version) && mariaComment;
  if (rows?.length !== 1 || typeof version !== 'string' || /[\r\n]/.test(version) ||
      (!community && !ubuntu && !maria) || /tidb|percona|proxysql/i.test(version)) throw new Error('motor no admitido');
  // Sin SESSION/GLOBAL: en MySQL solo afecta a la siguiente transacción.
  await conn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
}

async function prepare(req, identity, now, randomBytes, uncertainFamilies) {
  let conn;
  try { conn = await db.getConnection(); }
  catch { throw new RequestError(503, UNAVAILABLE); }
  let begun = false;
  let commitStarted = false;
  let disposable = false;
  try {
    // Ante un fallo al identificar el motor, fijar el aislamiento o iniciar,
    // destruir la conexión: no devolver un SET posiblemente pendiente al pool.
    await setNextTransactionIsolation(conn);
    await conn.beginTransaction();
    begun = true;
    // El lock familiar serializa este protocolo cooperativo. En READ COMMITTED
    // FOR UPDATE lee datos vigentes y evita los gap locks ordinarios de rangos;
    // pueden persistir bloqueos por claves foráneas y comprobaciones UNIQUE.
    // UNIQUE(charge_id) sigue siendo la última defensa contra duplicados.
    const [families] = await conn.execute('SELECT id, status, stripe_subscription_id FROM families WHERE id = ? FOR UPDATE', [identity.familyId]);
    const family = families[0];
    if (!family || positiveId(family.id) !== identity.familyId || family.status !== 'active') {
      throw new RequestError(409, 'La familia no está activa; consulta con administración.');
    }
    // Una petición ya en cola pudo entrar antes de que el COMMIT previo fallase.
    if (uncertainFamilies.has(identity.familyId)) throw new RequestError(409, CONFLICT);
    const [users] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [identity.userId]);
    const user = users[0];
    if (!sameSession(req, identity) || !user || positiveId(user.id) !== identity.userId ||
        positiveId(user.family_id) !== identity.familyId || Number(user.active) !== 1 || user.role !== identity.role) {
      throw new RequestError(409, CHANGED);
    }
    const [charges] = await conn.execute("SELECT id, family_id, kind, year, status, amount_cents, DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date_iso FROM charges WHERE id = ? FOR UPDATE", [identity.chargeId]);
    const charge = charges[0];
    // No revelar si el cargo pertenece a otra familia.
    if (!charge || positiveId(charge.id) !== identity.chargeId || positiveId(charge.family_id) !== identity.familyId) {
      throw new RequestError(404, 'No se encontró el cargo de esta familia.');
    }
    const [oldSubscriptions] = await conn.execute('SELECT id FROM subscription_attempts WHERE family_id = ? FOR UPDATE', [identity.familyId]);
    const [manualIntents] = await conn.execute('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents WHERE family_id = ? OR charge_id = ? FOR UPDATE', [identity.familyId, identity.chargeId]);
    // Cualquier pago del cargo requiere revisión (también fallido/reembolsado y
    // de cualquier proveedor). En otros cargos, solo los pagos pendientes o en
    // revisión de la familia; una anualidad anterior pagada no bloquea siempre.
    const [payments] = await conn.execute("SELECT id FROM payments WHERE (family_id = ? AND status IN ('pending','needs_review')) OR charge_id = ? FOR UPDATE", [identity.familyId, identity.chargeId]);
    if (family.stripe_subscription_id != null || oldSubscriptions.length || payments.length ||
        manualIntents.some(row => positiveId(row.charge_id) === identity.chargeId ||
          ['open', 'needs_review'].includes(row.state) || row.stripe_subscription_id != null ||
          (row.mode === 'subscription' && row.state === 'reconciled'))) {
      throw new RequestError(409, CONFLICT);
    }
    const clock = currentTime(now); // Tras esperar TODOS los locks, no la fecha del navegador.
    checkCharge(charge, identity, clock);
    // Nunca mostrar un botón recurrente que no podremos registrar después.
    if (identity.mode === 'subscription' && !(await subscriptionIndexPresent(conn))) {
      throw new RequestError(503, 'La suscripción no está disponible; consulta con administración.');
    }
    if (!sameSession(req, identity)) throw new RequestError(409, CHANGED);
    const bytes = randomBytes(32);
    if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new Error('fuente de aleatoriedad no válida');
    const reference = bytes.toString('base64url');
    if (!/^[A-Za-z0-9_-]{43}$/.test(reference)) throw new Error('referencia no válida');
    const subscription = identity.mode === 'subscription';
    const [insert] = await conn.execute(`INSERT INTO stripe_manual_intents
      (reference, family_id, user_id, charge_id, mode, state, consent_version, consent_text, consented_at_utc, created_at_utc)
      VALUES (?, ?, ?, ?, ?, 'needs_review', ?, ?, ?, ?)`,
    [reference, identity.familyId, identity.userId, identity.chargeId, identity.mode,
      subscription ? MANUAL_SUBSCRIPTION_CONSENT_VERSION : null,
      subscription ? MANUAL_SUBSCRIPTION_CONSENT_TEXT : null, subscription ? clock.utc : null, clock.utc]);
    const id = positiveId(insert?.insertId);
    if (!id) throw new Error('id de inserción no válido');
    await auditIfAvailable(conn, id, identity.mode);
    // Un cambio de año o de sesión mientras se escribe obliga a cancelar antes de COMMIT.
    checkCharge(charge, identity, currentTime(now));
    if (!sameSession(req, identity)) throw new RequestError(409, CHANGED);
    commitStarted = true;
    await conn.commit();
    return { id, reference, mode: identity.mode, chargeId: identity.chargeId };
  } catch (error) {
    if (commitStarted) {
      disposable = true;
      uncertainFamilies.add(identity.familyId);
      safeDestroy(conn); // COMMIT puede haberse aplicado: nunca rollback, release ni reintento.
      throw new RequestError(503, UNKNOWN);
    }
    if (!begun) {
      disposable = true;
      safeDestroy(conn); // BEGIN también pudo perder su respuesta.
      throw new RequestError(503, UNAVAILABLE);
    }
    try { await conn.rollback(); }
    catch {
      disposable = true;
      uncertainFamilies.add(identity.familyId);
      safeDestroy(conn);
      throw new RequestError(503, UNKNOWN);
    }
    if (error?.code === 'ER_DUP_ENTRY') throw new RequestError(409, CONFLICT);
    if (error instanceof RequestError) throw error;
    // No registrar errores SQL, parámetros, referencias ni el cuerpo de la solicitud.
    throw new RequestError(503, UNAVAILABLE);
  } finally {
    if (!disposable) safeRelease(conn);
  }
}

// La primera transacción confirma needs_review antes de cualquier referencia
// enviada al navegador. Si esta segunda transacción, su respuesta o el proceso
// fallan, queda needs_review u open: ambas bloquean otras peticiones y el pago
// manual existente, incluso en otro worker o tras reiniciar. Jamás se borra ni
// se libera automáticamente una reserva incierta.
async function openReservedIntent(req, identity, intent, now) {
  let conn;
  try { conn = await db.getConnection(); } catch { throw new RequestError(503, UNKNOWN); }
  let begun = false, commitStarted = false, destroy = false;
  try {
    await setNextTransactionIsolation(conn);
    await conn.beginTransaction(); begun = true;
    const [families] = await conn.execute('SELECT id, status, stripe_subscription_id FROM families WHERE id = ? FOR UPDATE', [identity.familyId]);
    const [users] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [identity.userId]);
    const [charges] = await conn.execute("SELECT id, family_id, kind, year, status, amount_cents, DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date_iso FROM charges WHERE id = ? FOR UPDATE", [identity.chargeId]);
    const [attempts] = await conn.execute('SELECT id FROM subscription_attempts WHERE family_id = ? FOR UPDATE', [identity.familyId]);
    const [intents] = await conn.execute('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents WHERE family_id = ? OR charge_id = ? FOR UPDATE', [identity.familyId, identity.chargeId]);
    const [payments] = await conn.execute("SELECT id FROM payments WHERE (family_id = ? AND status IN ('pending','needs_review')) OR charge_id = ? FOR UPDATE", [identity.familyId, identity.chargeId]);
    const family = families[0], user = users[0];
    if (!family || positiveId(family.id) !== identity.familyId || family.status !== 'active' || family.stripe_subscription_id != null ||
        !user || positiveId(user.id) !== identity.userId || positiveId(user.family_id) !== identity.familyId ||
        Number(user.active) !== 1 || user.role !== identity.role || !sameSession(req, identity) || attempts.length || payments.length) throw new Error('conflicto');
    checkCharge(charges[0], identity, currentTime(now));
    const own = intents.filter(row => positiveId(row.id) === intent.id);
    if (own.length !== 1 || positiveId(own[0].charge_id) !== identity.chargeId || own[0].mode !== identity.mode ||
        own[0].state !== 'needs_review' || own[0].stripe_subscription_id != null ||
        intents.some(row => positiveId(row.id) !== intent.id && (positiveId(row.charge_id) === identity.chargeId ||
          ['open', 'needs_review'].includes(row.state) || row.stripe_subscription_id != null ||
          (row.mode === 'subscription' && row.state === 'reconciled')))) throw new Error('conflicto');
    if (identity.mode === 'subscription' && !(await subscriptionIndexPresent(conn))) throw new Error('índice ausente');
    const [updated] = await conn.execute("UPDATE stripe_manual_intents SET state = 'open' WHERE id = ? AND family_id = ? AND charge_id = ? AND state = 'needs_review'", [intent.id, identity.familyId, identity.chargeId]);
    if (updated.affectedRows !== 1 || !sameSession(req, identity)) throw new Error('conflicto');
    checkCharge(charges[0], identity, currentTime(now));
    commitStarted = true; await conn.commit();
  } catch {
    if (commitStarted || !begun) { destroy = true; safeDestroy(conn); }
    else {
      try { await conn.rollback(); } catch { destroy = true; safeDestroy(conn); }
    }
    throw new RequestError(503, UNKNOWN);
  } finally { if (!destroy) safeRelease(conn); }
}

export function createManualStripeIntentRouter({ enabled = false, now = () => new Date(), randomBytes = crypto.randomBytes } = {}) {
  const router = Router();
  // Defensa adicional en memoria; la reserva needs_review/open es la defensa
  // duradera compartida y permanece cuando falla la promoción o su COMMIT.
  const uncertainFamilies = new Set();
  const inFlightFamilies = new Set();
  // Antes de requireUser: desactivado no consulta/escribe en BD ni toca Stripe.
  router.post('/member/stripe-manual/intents/v2',
    (_req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      if (enabled !== true) return res.status(503).json({ ok: false, error: 'El modo provisional no está habilitado.' });
      return next();
    },
    requireUser,
    async (req, res) => {
      try {
        const identity = input(req);
        // Evita que otra petición de esta instancia pase el lock SQL entre una
        // desconexión de COMMIT y la llegada de su error a este proceso.
        if (uncertainFamilies.has(identity.familyId) || inFlightFamilies.has(identity.familyId)) throw new RequestError(409, CONFLICT);
        inFlightFamilies.add(identity.familyId);
        let intent;
        try {
          intent = await prepare(req, identity, now, randomBytes, uncertainFamilies);
          await openReservedIntent(req, identity, intent, now);
        }
        finally { inFlightFamilies.delete(identity.familyId); }
        return res.status(201).json({ ok: true, identity: { userId: identity.userId, familyId: identity.familyId }, intent });
      } catch (error) {
        const status = error instanceof RequestError ? error.status : 503;
        return res.status(status).json({ ok: false, error: error instanceof RequestError ? error.message : UNAVAILABLE });
      }
    });
  return router;
}
