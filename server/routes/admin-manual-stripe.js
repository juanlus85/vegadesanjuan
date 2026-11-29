import { Router } from 'express';
import db from '../lib/db.js';
import { requireAdmin } from '../lib/auth.js';
// Este módulo solo define constantes, funciones y un formateador al importarse;
// no monta el router ni hace consultas. db y auth ya son dependencias de esta ruta.
import { MANUAL_SUBSCRIPTION_CONSENT_VERSION, MANUAL_SUBSCRIPTION_CONSENT_TEXT } from './manual-stripe-intents.js';

/**
 * Módulo preparatorio, no montado. No consulta Stripe, no procesa webhooks ni
 * verifica por sí mismo pago alguno. El administrador debe comprobar fuera de
 * esta aplicación la sesión, la familia, la referencia opaca, que el cobro se
 * completó con éxito y su moneda e importe; para suscripción también debe
 * comprobar que el identificador corresponde a esa misma operación y revisar
 * el consentimiento y las condiciones de recurrencia. Este handler confía
 * exclusivamente en esa revisión humana explícita.
 *
 * Las renovaciones, cancelaciones, reembolsos, disputas y demás cambios de
 * estado requieren revisión manual y desarrollo adicional; no se simulan aquí.
 * Antes de montar este módulo hay que revisar CSRF/origen, migraciones, permisos,
 * compatibilidad y concurrencia de todos los otros flujos de pago. En particular,
 * el esquema base no hace único families.stripe_subscription_id: la modalidad
 * subscription falla cerrada mientras no exista un índice UNIQUE de una sola
 * columna, completo, en ese campo. Este índice debe mantenerse en todo momento.
 * El administrador comprueba Stripe fuera de esta aplicación. Como aquí no se
 * conoce la fecha real del cobro, paid_at se deja NULL; reconciled_at_utc guarda
 * únicamente el momento del registro. Se vuelve a bloquear y comprobar la
 * cuenta administradora en la transacción antes de modificar pagos.
 */

class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const conflict = () => new RequestError(409, 'Conflicto de conciliación. Administración debe revisar los datos antes de continuar.');
const unavailable = () => new RequestError(503, 'La conciliación manual no está disponible; administración debe revisar la configuración y el estado.');
const uncertain = () => new RequestError(503, 'El resultado del registro es incierto. No repita la operación: administración debe revisar el estado antes de actuar.');
const badRequest = () => new RequestError(400, 'Datos de confirmación no válidos.');

function intentId(value) {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n) throw badRequest();
  return value;
}
function stripeId(value, prefix) {
  return typeof value === 'string' && value.length <= 255 && new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(value);
}
function opaqueReference(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value); }
function evidenceString(value) { return typeof value === 'string' ? value : null; }
function validUtcDateTime(value) {
  // db.js devuelve DATETIME como cadena, sin conversión horaria implícita.
  if (typeof value !== 'string' || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(value)) return false;
  const date = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value;
}
function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype) throw badRequest();
  const allowed = new Set(['paymentIntentId', 'subscriptionId', 'currency', 'amountCents', 'confirmedInStripe']);
  if (Object.keys(body).some(k => !allowed.has(k)) || !stripeId(body.paymentIntentId, 'pi') ||
      body.confirmedInStripe !== true || body.currency !== 'eur' || body.amountCents !== 2045 ||
      (body.subscriptionId != null && !stripeId(body.subscriptionId, 'sub'))) throw badRequest();
  return { paymentIntentId: body.paymentIntentId, subscriptionId: body.subscriptionId ?? null };
}
function sameId(a, b) { return a != null && b != null && String(a) === String(b); }
function respondError(res, error) {
  // Nunca publicar ni registrar detalles SQL, credenciales o la excepción original.
  const safe = error instanceof RequestError ? error : unavailable();
  return res.status(safe.status).json({ ok: false, error: safe.message });
}
function protectedRoute(handler) {
  return (req, res) => Promise.resolve().then(() => handler(req, res)).catch(error => respondError(res, error));
}

async function hasSingleColumnFamilySubscriptionUniqueIndex(conn) {
  // La consulta a families previa mantiene su bloqueo de metadatos durante la
  // transacción, impidiendo retirar el índice mientras se concilia.
  const [rows] = await conn.execute(`SELECT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'families'
    GROUP BY INDEX_NAME
    HAVING COUNT(*) = 1 AND MIN(NON_UNIQUE) = 0
      AND MIN(COLUMN_NAME) = 'stripe_subscription_id' AND MAX(COLUMN_NAME) = 'stripe_subscription_id'
      AND MAX(SUB_PART) IS NULL LIMIT 1`);
  return rows.length === 1;
}

async function reconcile(conn, id, input, adminId) {
  // Lectura inicial SIN bloqueo únicamente para encontrar la familia y el
  // cargo; se comprueba de nuevo todo tras adquirir los bloqueos ordenados.
  const [lookup] = await conn.execute(`SELECT CAST(family_id AS CHAR) AS family_id,
    CAST(charge_id AS CHAR) AS charge_id FROM stripe_manual_intents WHERE id = ?`, [id]);
  if (lookup.length !== 1 || lookup[0].family_id == null || lookup[0].charge_id == null) throw conflict();
  const familyId = String(lookup[0].family_id), chargeId = String(lookup[0].charge_id);

  // Orden de bloqueo: familia -> cargo -> subscription_attempts ->
  // stripe_manual_intents -> payments. Las demás lecturas no bloquean filas.
  const [families] = await conn.execute(`SELECT CAST(id AS CHAR) AS id, status, stripe_subscription_id
    FROM families WHERE id = ? FOR UPDATE`, [familyId]);
  if (families.length !== 1) throw conflict();
  const family = families[0];
  // Revalidar la revocación de permisos después de adquirir el lock familiar.
  const [admins] = await conn.execute('SELECT id, role, active FROM users WHERE id = ? FOR UPDATE', [adminId]);
  if (admins.length !== 1 || !sameId(admins[0].id, adminId) || admins[0].role !== 'admin' || Number(admins[0].active) !== 1) throw conflict();
  const [charges] = await conn.execute(`SELECT CAST(id AS CHAR) AS id, CAST(family_id AS CHAR) AS family_id,
    kind, year, status, amount_cents FROM charges WHERE id = ? FOR UPDATE`, [chargeId]);
  if (charges.length !== 1) throw conflict();
  const charge = charges[0];

  const [attempts] = await conn.execute(`SELECT CAST(id AS CHAR) AS id FROM subscription_attempts
    WHERE family_id = ? OR (stripe_subscription_id = ? AND ? IS NOT NULL) FOR UPDATE`,
  [familyId, input.subscriptionId, input.subscriptionId]);
  if (attempts.length) throw conflict();

  const [intents] = await conn.execute(`SELECT CAST(id AS CHAR) AS id, reference,
    CAST(family_id AS CHAR) AS family_id, CAST(charge_id AS CHAR) AS charge_id,
    mode, state, consent_version, consent_text, consented_at_utc,
    stripe_payment_intent_id, stripe_subscription_id
    FROM stripe_manual_intents WHERE id = ? OR stripe_payment_intent_id = ?
      OR (stripe_subscription_id = ? AND ? IS NOT NULL)
      OR (charge_id = ? AND state IN ('open','reconciled','needs_review'))
      OR (family_id = ? AND state IN ('open','needs_review')) FOR UPDATE`,
  [id, input.paymentIntentId, input.subscriptionId, input.subscriptionId, chargeId, familyId]);
  const intent = intents.find(row => sameId(row.id, id));
  if (!intent || intents.length !== 1 || !sameId(intent.family_id, familyId) || !sameId(intent.charge_id, chargeId) ||
      intent.state !== 'open' || intent.stripe_payment_intent_id != null || intent.stripe_subscription_id != null ||
      !opaqueReference(intent.reference) || !['payment', 'subscription'].includes(intent.mode)) throw conflict();
  if ((intent.mode === 'subscription' && input.subscriptionId == null) ||
      (intent.mode === 'payment' && input.subscriptionId != null)) throw badRequest();
  if (intent.mode === 'subscription' &&
      (intent.consent_version !== MANUAL_SUBSCRIPTION_CONSENT_VERSION ||
       intent.consent_text !== MANUAL_SUBSCRIPTION_CONSENT_TEXT || !validUtcDateTime(intent.consented_at_utc))) throw conflict();
  if (family.status !== 'active' || !sameId(charge.family_id, familyId) || charge.kind !== 'annual' ||
      !Number.isInteger(Number(charge.year)) || Number(charge.year) < 2027 ||
      charge.status !== 'pending' || Number(charge.amount_cents) !== 2000) throw conflict();
  if (family.stripe_subscription_id && (intent.mode !== 'subscription' || family.stripe_subscription_id !== input.subscriptionId)) throw conflict();
  if (intent.mode === 'subscription' && !(await hasSingleColumnFamilySubscriptionUniqueIndex(conn))) throw unavailable();

  const [payments] = await conn.execute(`SELECT CAST(id AS CHAR) AS id FROM payments
    WHERE charge_id = ? OR stripe_payment_intent_id = ? FOR UPDATE`, [chargeId, input.paymentIntentId]);
  // Cualquier pago previo del cargo se envía a revisión, incluso si falló o se
  // reembolsó; así no se infiere que una operación anterior pueda repetirse.
  if (payments.length) throw conflict();

  const reference = `stripe-manual:${intent.reference}`;
  await conn.execute(`INSERT INTO payments
    (family_id, charge_id, amount_cents, provider, status, stripe_payment_intent_id, reference, paid_at)
    VALUES (?, ?, 2045, 'stripe', 'paid', ?, ?, NULL)`,
  [familyId, chargeId, input.paymentIntentId, reference]);
  const [updatedCharge] = await conn.execute(`UPDATE charges SET status = 'paid', paid_at = NULL,
    paid_reference = ?, marked_by = ? WHERE id = ? AND status = 'pending'`, [reference, adminId, chargeId]);
  if (updatedCharge.affectedRows !== 1) throw conflict();
  if (intent.mode === 'subscription' && family.stripe_subscription_id == null) {
    const [updatedFamily] = await conn.execute(`UPDATE families SET stripe_subscription_id = ?
      WHERE id = ? AND stripe_subscription_id IS NULL`, [input.subscriptionId, familyId]);
    if (updatedFamily.affectedRows !== 1) throw conflict();
  }
  const [updatedIntent] = await conn.execute(`UPDATE stripe_manual_intents SET state = 'reconciled',
    stripe_payment_intent_id = ?, stripe_subscription_id = ?, reconciled_at_utc = UTC_TIMESTAMP()
    WHERE id = ? AND state = 'open'`, [input.paymentIntentId, input.subscriptionId, id]);
  if (updatedIntent.affectedRows !== 1) throw conflict();
  await conn.execute(`INSERT INTO audit_log (user_id, action, entity_type, entity_id, details)
    VALUES (?, 'stripe_manual_reconciled', 'stripe_manual_intent', ?, ?)`,
  [adminId, id, JSON.stringify({ mode: intent.mode, confirmedInStripe: true })]);
  // Los 45 céntimos de diferencia no se clasifican como comisión efectiva.
}

async function withTransaction(work) {
  let conn;
  try { conn = await db.getConnection(); } catch { throw unavailable(); }
  let destroy = false;
  try {
    try { await conn.beginTransaction(); }
    catch { destroy = true; throw unavailable(); }
    try { await work(conn); }
    catch (error) {
      try { await conn.rollback(); }
      catch { destroy = true; throw unavailable(); }
      if (error?.code === 'ER_DUP_ENTRY') throw conflict();
      throw error;
    }
    try { await conn.commit(); }
    catch { destroy = true; throw uncertain(); }
  } finally {
    // Un COMMIT incierto NO se revierte ni se devuelve al pool para reutilizarlo.
    // Una excepción de limpieza no debe ocultar el aviso de COMMIT incierto.
    if (destroy) { try { conn.destroy(); } catch { /* no registrar detalles de conexión */ } }
    else { try { conn.release(); } catch { try { conn.destroy(); } catch { /* sin datos de conexión */ } } }
  }
}

export function createAdminManualStripeRouter({ enabled = false } = {}) {
  const router = Router();
  router.use('/admin/stripe-manual', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  }, (_req, res, next) => {
    // Se verifica antes de requireAdmin: deshabilitado significa cero acceso a BD,
    // incluso para autenticar; no revela nada y no ejecuta la operación.
    if (enabled !== true) return respondError(res, unavailable());
    return next();
  });

  router.get('/admin/stripe-manual/intents', requireAdmin, protectedRoute(async (_req, res) => {
    const [rows] = await db.execute(`SELECT CAST(m.id AS CHAR) AS id, m.reference,
      CAST(m.family_id AS CHAR) AS family_id, f.address AS family_address, u.name AS user_name,
      CAST(m.charge_id AS CHAR) AS charge_id, m.mode, m.state, m.created_at_utc,
      CASE WHEN m.mode = 'subscription' THEN m.consent_version ELSE NULL END AS consent_version,
      CASE WHEN m.mode = 'subscription' THEN m.consent_text ELSE NULL END AS consent_text,
      CASE WHEN m.mode = 'subscription' THEN m.consented_at_utc ELSE NULL END AS consented_at_utc,
      CASE WHEN m.state = 'reconciled' THEN m.stripe_subscription_id ELSE NULL END AS stripe_subscription_id
      FROM stripe_manual_intents m JOIN families f ON f.id = m.family_id
      LEFT JOIN users u ON u.id = m.user_id AND u.family_id = m.family_id ORDER BY m.id DESC`);
    if (rows.some(row => !opaqueReference(row.reference))) throw unavailable();
    // Proyección explícita incluso si un adaptador devolviera columnas adicionales.
    return res.json({ ok: true, intents: rows.map(row => ({ id: row.id, reference: row.reference,
      family_id: row.family_id, family_address: row.family_address, user_name: row.user_name,
      charge_id: row.charge_id, mode: row.mode, state: row.state, created_at_utc: row.created_at_utc,
      ...(row.mode === 'subscription' ? { consent_version: evidenceString(row.consent_version),
        consent_text: evidenceString(row.consent_text), consented_at_utc: evidenceString(row.consented_at_utc) } : {}),
      stripe_subscription_id: row.state === 'reconciled' ? row.stripe_subscription_id : null })) });
  }));

  router.post('/admin/stripe-manual/intents/:id/confirm', requireAdmin, protectedRoute(async (req, res) => {
    const id = intentId(req.params.id), input = validateBody(req.body);
    await withTransaction(conn => reconcile(conn, id, input, req.session.userId));
    return res.json({ ok: true, message: 'Conciliación registrada según la confirmación manual de administración; esta aplicación no ha consultado Stripe.' });
  }));
  // Incluye fallos de autenticación y de tablas ausentes, sin revelar SQL.
  router.use((error, _req, res, _next) => respondError(res, error));
  return router;
}
