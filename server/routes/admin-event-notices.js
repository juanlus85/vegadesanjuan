import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import db from '../lib/db.js';
import { requireAdmin } from '../lib/auth.js';

// Montar bajo /api, después del middleware de sesión. No se importa el worker.
// Los DATETIME de creación usan CURRENT_TIMESTAMP de la conexión escritora, cuya
// zona no se conoce aquí; claimed_at y completed_at los escribe el worker en UTC.
const STATES = new Set(['queued', 'sending', 'accepted', 'rejected', 'unknown', 'needs_review', 'superseded']);
const REASONS = Object.freeze({
  smtp_not_configured: 'SMTP no estaba configurado al crear el aviso; requiere revisión. Corregir la configuración no lo enviará automáticamente.',
  member_email_missing: 'Falta una dirección válida para la persona creadora.',
  creator_unknown: 'No se pudo identificar con seguridad a la persona creadora.',
  creator_account_changed: 'La cuenta o dirección de la persona creadora ha cambiado; verifica la identidad.',
  organization_missing: 'Falta un contacto válido de la organización.',
  smtp_or_recipient_missing: 'Falta configuración SMTP o un destinatario válido.',
  smtp_rejected: 'El servidor SMTP rechazó el aviso.',
  smtp_uncertain: 'El resultado SMTP es incierto.',
  abandoned_sending: 'El proceso de envío quedó sin resultado registrado; podría seguir en curso o haber sido aceptado.',
  order_paid: 'El aviso pendiente en cola fue sustituido al confirmarse el pedido.',
  order_state_changed: 'El pedido cambió de estado o caducó antes de iniciar el envío.',
  other: 'Hay un motivo no reconocido; requiere revisión.',
});
const MAX_ID = 18446744073709551615n;
class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const unavailable = () => new RequestError(503, 'La consulta de avisos no está disponible. Comprueba la migración y vuelve a intentarlo.');
const changed = () => new RequestError(409, 'La sesión administradora ha cambiado; recarga la página o inicia sesión de nuevo.');
function safePositiveId(value) {
  return typeof value === 'string' && /^[1-9][0-9]*(?![\s\S])/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}
function uint64(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= MAX_ID;
}
function parameters(req) {
  const eventId = safePositiveId(req.params.id);
  if (!eventId) throw new RequestError(400, 'Identificador de evento no válido.');
  const expected = safePositiveId(req.get('X-Expected-User-Id'));
  if (!expected) throw new RequestError(400, 'Falta una identidad administradora válida.');
  if (Number(req.session?.userId) !== expected || req.session?.role !== 'admin') throw changed();
  const keys = Object.keys(req.query);
  if (keys.some(key => !['limit', 'before'].includes(key))) throw new RequestError(400, 'Parámetros de paginación no válidos.');
  const limit = req.query.limit === undefined ? 50 : safePositiveId(req.query.limit);
  const before = req.query.before === undefined ? null : req.query.before;
  if (!limit || limit > 100 || (before !== null && !uint64(before))) throw new RequestError(400, 'Parámetros de paginación no válidos.');
  return { eventId, userId: expected, limit, before };
}
function safeDate(value) {
  // No se serializa texto arbitrario de una base incompatible.
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?![\s\S])/.test(value) ? value : null;
}
function publicRow(row) {
  if (!uint64(row.id) || !uint64(row.orderId) || !['pending', 'confirmed'].includes(row.kind) ||
      !['member', 'organization'].includes(row.audience) || !STATES.has(row.state)) throw unavailable();
  const reason = row.reason == null ? null : Object.hasOwn(REASONS, row.reason) ? row.reason : 'other';
  return { id: row.id, orderId: row.orderId, kind: row.kind, audience: row.audience, state: row.state,
    reason, reasonText: reason === null ? null : REASONS[reason],
    createdAt: safeDate(row.createdAt), claimedAt: safeDate(row.claimedAt), completedAt: safeDate(row.completedAt) };
}
async function readNotices(req, params) {
  let conn; let begun = false; let discard = false;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction(); begun = true;
    // Orden evento -> cuenta, como las operaciones de eventos. El bloqueo de
    // lectura mantiene la existencia del evento mientras se revisa la cuenta.
    const [events] = await conn.execute('SELECT id FROM events WHERE id = ? LOCK IN SHARE MODE', [params.eventId]);
    const [admins] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [params.userId]);
    if (!Array.isArray(admins) || admins.length !== 1 || Number(admins[0].id) !== params.userId ||
        Number(admins[0].active) !== 1 || admins[0].role !== 'admin' ||
        Number(req.session?.userId) !== params.userId || req.session?.role !== 'admin') throw changed();
    if (!Array.isArray(events) || events.length !== 1 || Number(events[0].id) !== params.eventId) throw new RequestError(404, 'Evento no encontrado.');
    // Lista cerrada de columnas: nunca seleccionar dirección, clave, asunto, cuerpo,
    // familia ni usuario destinatario. El cursor es independiente del estado.
    const [rows] = await conn.execute(`SELECT CAST(id AS CHAR) AS id, CAST(order_id AS CHAR) AS orderId,
      kind, recipient_role AS audience, state, reason,
      DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt,
      DATE_FORMAT(claimed_at, '%Y-%m-%d %H:%i:%s') AS claimedAt,
      DATE_FORMAT(completed_at, '%Y-%m-%d %H:%i:%s') AS completedAt
      FROM event_notice_outbox WHERE event_id = ?${params.before ? ' AND id < ?' : ''}
      ORDER BY id DESC LIMIT ?`, params.before ? [params.eventId, params.before, params.limit + 1] : [params.eventId, params.limit + 1]);
    if (!Array.isArray(rows) || rows.length > params.limit + 1) throw unavailable();
    const notices = rows.slice(0, params.limit).map(publicRow);
    const nextBefore = rows.length > params.limit ? notices[notices.length - 1].id : null;
    if (Number(req.session?.userId) !== params.userId || req.session?.role !== 'admin') throw changed();
    // No se realiza ninguna escritura; rollback libera los bloqueos.
    try { await conn.rollback(); begun = false; } catch { begun = false; discard = true; throw unavailable(); }
    if (Number(req.session?.userId) !== params.userId || req.session?.role !== 'admin') throw changed();
    return { notices, nextBefore };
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
function privateResponse(_req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
}
function safeError(error, _req, res, _next) {
  const e = error instanceof RequestError ? error : unavailable();
  return res.status(e.status).json({ ok: false, error: e.message });
}
export function createAdminEventNoticesRouter() {
  const router = Router();
  const limit = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ ok: false, error: 'Demasiadas consultas. Espera antes de continuar.' }) });
  router.use('/admin/events/:id/notices', privateResponse);
  router.get('/admin/events/:id/notices', limit, requireAdmin, async (req, res, next) => {
    try {
      const params = parameters(req);
      const result = await readNotices(req, params);
      return res.json({ ok: true, identity: { userId: params.userId }, eventId: params.eventId,
        notices: result.notices, nextBefore: result.nextBefore,
        message: 'La aceptación SMTP no garantiza la entrega. Un resultado incierto no confirma que el aviso no se enviara. No se reenvía nada desde esta consulta.' });
    } catch (error) { return next(error); }
  });
  router.use('/admin/events/:id/notices', safeError);
  return router;
}
export default createAdminEventNoticesRouter();
