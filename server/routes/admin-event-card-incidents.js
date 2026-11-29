import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import db from '../lib/db.js';

// Montar bajo /api, DESPUÉS de createSessionMiddleware() y checkOrigin.
// Depende del almacén predeterminado express-mysql-session (tabla sessions).
// No importa Stripe, el reconciliador ni el worker, y no modifica incidencias.
const PATH = '/admin/event-card/incidents';
const MAX_UINT64 = 18446744073709551615n;
const REASONS = new Set([
  'session_unmatched', 'session_mismatch', 'intent_mismatch', 'identifier_conflict',
  'terminal_mismatch', 'terminal_after_review', 'completion_mismatch', 'payment_not_proven',
  'payment_conflict', 'late_or_conflict', 'risk_unmatched', 'risk_mismatch',
  'refund_or_dispute', 'environment_mismatch',
]);
const EVENT_TYPES = new Set([
  'checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed', 'checkout.session.expired',
  'charge.refunded', 'charge.refund.updated', 'charge.dispute.created',
  'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn',
  'charge.dispute.funds_reinstated', 'refund.created', 'refund.updated', 'refund.failed',
]);
class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const unavailable = () => new RequestError(503, 'La consulta de incidencias no está disponible. Comprueba la migración y el almacén de sesiones.');
const changed = () => new RequestError(409, 'La sesión administradora ha cambiado. Inicia sesión de nuevo o recarga la página.');
function positiveId(value) {
  return typeof value === 'string' && /^[1-9][0-9]*(?![\s\S])/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}
function uint64(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= MAX_UINT64;
}
function stripeId(value, prefix) {
  return typeof value === 'string' && value.length <= 255 && value.startsWith(prefix) &&
    /^[A-Za-z0-9_]+(?![\s\S])/.test(value.slice(prefix.length)) && value.length > prefix.length;
}
function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?![\s\S])/.test(value) || value < '1000-01-01 00:00:00') return false;
  const date = new Date(value.replace(' ', 'T') + 'Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value;
}
function identity(req, userId) {
  return positiveId(req.get('X-Expected-User-Id')) === userId &&
    Number(req.session?.userId) === userId && req.session?.role === 'admin';
}
function parameters(req) {
  if (!req.session?.userId) throw new RequestError(401, 'Debes iniciar sesión.');
  const expected = positiveId(req.get('X-Expected-User-Id'));
  if (!expected) throw new RequestError(400, 'Falta una identidad administradora válida.');
  if (Number(req.session.userId) !== expected) throw changed();
  if (req.session.role !== 'admin') throw new RequestError(403, 'Solo para administradores.');
  if (typeof req.sessionID !== 'string' || !/^[A-Za-z0-9_-]{1,128}(?![\s\S])/.test(req.sessionID)) throw changed();
  if (Object.keys(req.query).some(key => !['limit', 'beforeDate', 'beforeEvent'].includes(key))) throw new RequestError(400, 'Parámetros de paginación no válidos.');
  const limit = req.query.limit === undefined ? 50 : positiveId(req.query.limit);
  const beforeDate = req.query.beforeDate === undefined ? null : req.query.beforeDate;
  const beforeEvent = req.query.beforeEvent === undefined ? null : req.query.beforeEvent;
  if (!limit || limit > 100 || (beforeDate === null) !== (beforeEvent === null) ||
      (beforeDate !== null && (!dateValue(beforeDate) || !stripeId(beforeEvent, 'evt_')))) throw new RequestError(400, 'Parámetros de paginación no válidos.');
  return { userId: expected, sessionId: req.sessionID, limit, beforeDate, beforeEvent };
}
function publicRow(row) {
  if (!stripeId(row.eventId, 'evt_') || !dateValue(row.createdAt) ||
      !(row.orderId === null || uint64(row.orderId))) throw unavailable();
  // Nunca devolver texto libre: aun si el esquema ha sido alterado o contiene secretos.
  const shortened = typeof row.reason === 'string' ? row.reason.slice(0, 64) : null;
  const reason = row.reason === null ? null : shortened && REASONS.has(shortened) && shortened === row.reason ? shortened : 'other';
  return {
    eventId: row.eventId,
    eventType: typeof row.eventType === 'string' && EVENT_TYPES.has(row.eventType) ? row.eventType : 'other',
    createdAt: row.createdAt,
    reason,
    orderId: row.orderId,
    paymentIntentId: stripeId(row.paymentIntentId, 'pi_') ? row.paymentIntentId : null,
  };
}
async function readIncidents(req, params) {
  let conn; let begun = false; let discard = false;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction(); begun = true;
    // La cuenta y la sesión son lecturas actuales bloqueadas: cambios de rol,
    // desactivación, cierre o sustitución de sesión se comprueban al esperar.
    const [admins] = await conn.execute('SELECT id, role, active FROM users WHERE id = ? FOR UPDATE', [params.userId]);
    const [sessions] = await conn.execute('SELECT data, expires FROM sessions WHERE session_id = ? FOR UPDATE', [params.sessionId]);
    if (!Array.isArray(admins) || admins.length !== 1 || Number(admins[0].id) !== params.userId ||
        Number(admins[0].active) !== 1 || admins[0].role !== 'admin' ||
        !Array.isArray(sessions) || sessions.length !== 1 || !identity(req, params.userId) || req.sessionID !== params.sessionId) throw changed();
    let stored;
    try { stored = JSON.parse(sessions[0].data); } catch { throw changed(); }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored) || stored.userId !== params.userId || stored.role !== 'admin' ||
        !Number.isFinite(Number(sessions[0].expires)) || Number(sessions[0].expires) <= Math.round(Date.now() / 1000)) throw changed();
    // No JOIN con pedidos: conserva los riesgos sin asociación. No leer hash,
    // payload, referencias, objetos, importe ni datos personales.
    const args = params.beforeDate ? [params.beforeDate, params.beforeDate, params.beforeEvent, params.limit + 1] : [params.limit + 1];
    const [rows] = await conn.execute(`SELECT event_id AS eventId, event_type AS eventType,
      DATE_FORMAT(created_at_utc, '%Y-%m-%d %H:%i:%s') AS createdAt, reason,
      CAST(order_id AS CHAR) AS orderId, payment_intent_id AS paymentIntentId
      FROM event_card_webhook_events WHERE result = 'needs_review'${params.beforeDate ? ' AND (created_at_utc < ? OR (created_at_utc = ? AND event_id < ?))' : ''}
      ORDER BY created_at_utc DESC, event_id DESC LIMIT ?`, args);
    if (!Array.isArray(rows) || rows.length > params.limit + 1) throw unavailable();
    const incidents = rows.slice(0, params.limit).map(publicRow);
    const last = incidents[incidents.length - 1];
    const nextCursor = rows.length > params.limit ? { createdAt: last.createdAt, eventId: last.eventId } : null;
    if (!identity(req, params.userId) || req.sessionID !== params.sessionId) throw changed();
    try { await conn.rollback(); begun = false; } catch { begun = false; discard = true; throw unavailable(); }
    if (!identity(req, params.userId) || req.sessionID !== params.sessionId) throw changed();
    return { incidents, nextCursor };
  } catch (error) {
    if (conn && begun) { try { await conn.rollback(); } catch { discard = true; } }
    else if (conn && !(error instanceof RequestError)) discard = true;
    if (!discard && error instanceof RequestError) throw error;
    throw unavailable();
  } finally {
    if (conn) {
      if (discard) { try { conn.destroy(); } catch {} }
      else { try { conn.release(); } catch { try { conn.destroy(); } catch {} } }
    }
  }
}
export function createAdminEventCardIncidentsRouter() {
  const router = Router();
  router.use(PATH, (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff'); next(); });
  const limiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ ok: false, error: 'Demasiadas consultas. Espera antes de continuar.' }) });
  router.get(PATH, limiter, async (req, res, next) => {
    try {
      const params = parameters(req);
      const result = await readIncidents(req, params);
      return res.json({ ok: true, identity: { userId: params.userId }, ...result });
    } catch (error) { return next(error); }
  });
  router.use(PATH, (error, _req, res, _next) => {
    const safe = error instanceof RequestError ? error : unavailable();
    return res.status(safe.status).json({ ok: false, error: safe.message });
  });
  return router;
}
export default createAdminEventCardIncidentsRouter();
