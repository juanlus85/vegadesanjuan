import { Router } from 'express';
import { createHash } from 'node:crypto';
import db from '../lib/db.js';
import { requireUser, requireAdmin } from '../lib/auth.js';
import { HttpError, bool, integer, madridDateTime, parseEventDate, positiveId, requireStripeConfig, route, stripeConfig, text, transaction } from '../lib/stripe.js';
import { eventOccupancy } from '../lib/event-card-store.js';
import { assertEventSlugSchema, eventSlugColumns, eventSlugInput, eventSlugJoins, setEventSlug, slugTransaction, withEventSlug } from '../lib/event-slugs.js';
import { eventMapsColumns, eventMapsInput, eventMapsJoin, setEventMaps, withEventMaps } from '../lib/event-maps.js';
import { assertNotRetiredOrderKey, deleteFamilyOrder } from '../lib/event-order-delete.js';

const router = Router();
// El límite es el máximo representable por las columnas INT UNSIGNED, no un
// límite de invitados por familia. El aforo y Stripe pueden acotar la operación.
const MAX_QUANTITY = 4294967295;
const MAX_STRIPE_AMOUNT = 99999999;
const TRANSFER_DESTINATION = 'ES22 0081 0265 9800 0147 6850';

function familyId(req) {
  if (!req.session.familyId) throw new HttpError(403, 'No tienes una unidad familiar asociada.');
  return positiveId(req.session.familyId);
}

async function lockFamily(conn, id) {
  const [rows] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [id]);
  if (!rows[0]) throw new HttpError(403, 'La unidad familiar no existe.');
  if (rows[0].status !== 'active') throw new HttpError(403, 'La unidad familiar debe estar activa.');
}

function missingAttendanceTable(error) {
  return error?.code === 'ER_NO_SUCH_TABLE' && /^Table '[^']+\.event_rsvp_details' doesn't exist$/i.test(error.sqlMessage || '');
}
async function clearAttendanceDetails(conn, id, family, allowMissing = false) {
  try {
    await conn.execute(`DELETE FROM event_rsvp_details WHERE rsvp_id IN
      (SELECT id FROM event_rsvps WHERE event_id = ? AND family_id = ?)`, [id, family]);
  } catch (error) {
    // Solo los endpoints heredados funcionan antes de instalar la tabla. No
    // ocultar errores de permisos, bloqueos, conexiones u otras tablas.
    if (!allowMissing || !missingAttendanceTable(error)) throw error;
  }
}

async function lockEvent(conn, id, requireAvailable = true) {
  const [rows] = await conn.execute('SELECT * FROM events WHERE id = ? FOR UPDATE', [id]);
  const event = rows[0];
  if (!event || (requireAvailable && !event.published)) throw new HttpError(404, 'Evento no encontrado.');
  return event;
}

// Invocar solo después de adquirir todos los bloqueos de la operación y justo
// antes de insertar: una fecha calculada antes de FOR UPDATE puede caducar al esperar.
async function requireEventUpcoming(conn, id) {
  const now = new Date(), localNow = madridDateTime(now);
  const [rows] = await conn.execute('SELECT starts_at, (starts_at > ?) AS upcoming FROM events WHERE id = ? FOR UPDATE', [localNow, id]);
  // starts_at es una hora civil sin offset. Durante la segunda ocurrencia de la
  // hora repetida de otoño, el mismo 02:xx puede haber comenzado ya en la primera.
  // Ante esa ambigüedad se cierra, sin inferir cuál de las dos eligió el gestor.
  const repeatedHour = madridDateTime(new Date(now.getTime() - 60 * 60 * 1000)) === localNow;
  if (rows.length !== 1 || Number(rows[0].upcoming) !== 1 ||
      (repeatedHour && String(rows[0].starts_at).slice(0, 13) === localNow.slice(0, 13))) {
    throw new HttpError(409, 'El evento ya ha comenzado o su hora requiere revisión.');
  }
}
async function lockRsvp(conn, id, family) {
  await conn.execute('SELECT id FROM event_rsvps WHERE event_id = ? AND family_id = ? FOR UPDATE', [id, family]);
}

// Misma normalización para pedidos y cargos. La referencia debe ser el ID de la
// operación bancaria, no el concepto ni el nombre del pagador; esto no prueba
// que dos IDs diferentes no describan la misma transferencia.
function bankReferenceKey(reference) {
  return reference.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
}
export async function claimManualBankReference(conn, reference, targetType, targetId) {
  const key = bankReferenceKey(reference);
  if (!key || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(reference)) return false;
  // Mantener el bloqueo de metadatos y verificar la garantía real de InnoDB y
  // su clave primaria: CREATE TABLE IF NOT EXISTS no repara un esquema erróneo.
  await conn.execute('SELECT reference_hash FROM manual_bank_references LIMIT 0 FOR UPDATE');
  const [tables] = await conn.execute(`SELECT ENGINE AS engine, TABLE_TYPE AS table_type FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'manual_bank_references'`);
  const [columns] = await conn.execute(`SELECT COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'manual_bank_references' AND COLUMN_NAME = 'reference_hash'`);
  const [indexes] = await conn.execute(`SELECT COLUMN_NAME AS column_name, SEQ_IN_INDEX AS seq_in_index, SUB_PART AS sub_part, NON_UNIQUE AS non_unique
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'manual_bank_references' AND INDEX_NAME = 'PRIMARY'`);
  if (tables.length !== 1 || tables[0].table_type !== 'BASE TABLE' || String(tables[0].engine).toLowerCase() !== 'innodb' ||
      columns.length !== 1 || String(columns[0].column_type).toLowerCase() !== 'binary(32)' || columns[0].is_nullable !== 'NO' ||
      indexes.length !== 1 || indexes[0].column_name !== 'reference_hash' || Number(indexes[0].seq_in_index) !== 1 ||
      indexes[0].sub_part != null || Number(indexes[0].non_unique) !== 0) throw new Error('Registro de referencias incompatible.');
  const hash = createHash('sha256').update(key, 'utf8').digest();
  try {
    await conn.execute('INSERT INTO manual_bank_references (reference_hash, target_type, target_id) VALUES (?, ?, ?)', [hash, targetType, targetId]);
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') return false;
    throw error;
  }
  const [claimed] = await conn.execute('SELECT target_type, CAST(target_id AS CHAR) AS target_id FROM manual_bank_references WHERE reference_hash = ? FOR UPDATE', [hash]);
  if (claimed.length !== 1 || claimed[0].target_type !== targetType || claimed[0].target_id !== String(targetId)) {
    throw new Error('No se pudo verificar la reserva de referencia.');
  }
  // No se modifican ni rellenan referencias históricas; se cotejan de manera
  // conservadora. Todas las instancias escritoras deben ejecutar este protocolo.
  const [previous] = await conn.execute("SELECT reference FROM payments WHERE provider = 'manual' AND reference IS NOT NULL");
  if (previous.some(row => typeof row.reference === 'string' && bankReferenceKey(row.reference) === key)) return false;
  const [charges] = await conn.execute('SELECT CAST(id AS CHAR) AS id, paid_reference FROM charges WHERE paid_reference IS NOT NULL');
  return !charges.some(row => !(targetType === 'charge' && String(row.id) === String(targetId)) &&
    typeof row.paid_reference === 'string' && bankReferenceKey(row.paid_reference) === key);
}

function eventFields(body, creating) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Datos del evento no válidos.');
  const fields = {};
  const has = key => Object.hasOwn(body, key);
  if (creating || has('title')) fields.title = text(body.title, 'El título', 255, true);
  if (creating || has('description')) fields.description = text(body.description ?? '', 'La descripción', 65535);
  if (creating || has('startsAt')) fields.starts_at = parseEventDate(body.startsAt);
  if (creating || has('location')) fields.location = text(body.location ?? '', 'El lugar', 255);
  if (creating || has('published')) fields.published = bool(body.published ?? false, 'published') ? 1 : 0;
  if (creating || has('ticketsEnabled')) fields.tickets_enabled = bool(body.ticketsEnabled ?? false, 'ticketsEnabled') ? 1 : 0;
  if (creating || has('memberPriceCents')) fields.member_price_cents = integer(body.memberPriceCents ?? 250, 'El precio de socio', 0, MAX_STRIPE_AMOUNT);
  if (creating || has('guestPriceCents')) fields.guest_price_cents = integer(body.guestPriceCents ?? 400, 'El precio de invitado', 0, MAX_STRIPE_AMOUNT);
  if (creating || has('priceConfirmed')) fields.price_confirmed = bool(body.priceConfirmed ?? false, 'priceConfirmed') ? 1 : 0;
  if (has('capacity')) fields.capacity = body.capacity === null ? null : integer(body.capacity, 'El aforo', 1, MAX_QUANTITY);
  if (!creating && (has('memberPriceCents') || has('guestPriceCents')) && !has('priceConfirmed')) fields.price_confirmed = 0;
  return fields;
}

function paymentFields(body, creating) {
  const fields = {};
  for (const [key, column, defaultValue] of [
    ['transferAllowed', 'transfer_allowed', true], ['bizumAllowed', 'bizum_allowed', false], ['publicCartero', 'public_cartero', false],
  ]) if (creating || Object.hasOwn(body, key)) fields[column] = bool(body[key] ?? (creating && !Object.hasOwn(body, key) ? defaultValue : body[key]), key) ? 1 : 0;
  if (creating || Object.hasOwn(body, 'bizumDestination')) {
    const value = body.bizumDestination ?? (creating && !Object.hasOwn(body, 'bizumDestination') ? '' : body.bizumDestination);
    if (typeof value !== 'string' || value.length > 100 || /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw new HttpError(400, 'El destino Bizum no es válido.');
    fields.bizum_destination = value.trim();
  }
  return fields;
}
function validatePaymentConfig(config, ticketsEnabled) {
  const validFlag = value => [0, 1, '0', '1', false, true].includes(value);
  if (!config || !validFlag(config.transfer_allowed) || !validFlag(config.bizum_allowed) ||
      !validFlag(config.public_cartero) || typeof config.bizum_destination !== 'string' || config.bizum_destination.length > 100 ||
      /[\x00-\x1f\x7f-\x9f]/u.test(config.bizum_destination)) throw new HttpError(503, 'La configuración de pago requiere revisión.');
  if (Number(config.bizum_allowed) === 1 && !config.bizum_destination.trim()) throw new HttpError(422, 'Indica el destino de Bizum antes de habilitarlo.');
  if (Number(ticketsEnabled) === 1 && !Number(config.transfer_allowed) && !Number(config.bizum_allowed)) throw new HttpError(422, 'Un evento con entradas necesita al menos un método de pago.');
}
async function assertPaymentConfigSchema(conn) {
  try {
    await conn.execute('SELECT event_id, transfer_allowed, bizum_allowed, bizum_destination, public_cartero, public_cartero_unique FROM event_payment_config LIMIT 0 FOR UPDATE');
    await requireTransactionalEventTables(conn, ['event_payment_config']);
    const [columns] = await conn.execute(`SELECT GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'event_payment_config' AND COLUMN_NAME = 'public_cartero_unique'`);
    const expression = String(columns[0]?.GENERATION_EXPRESSION || '').toLowerCase().replace(/[`\s()]/g, '');
    const [keys] = await conn.execute(`SELECT COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, SUB_PART FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'event_payment_config' AND INDEX_NAME = 'uq_event_public_cartero'`);
    if (!expression.includes('casewhenpublic_cartero=1then1elsenullend') || keys.length !== 1 || keys[0].COLUMN_NAME !== 'public_cartero_unique' ||
        Number(keys[0].SEQ_IN_INDEX) !== 1 || Number(keys[0].NON_UNIQUE) !== 0 || keys[0].SUB_PART != null) throw new Error();
  } catch { throw new HttpError(503, 'La configuración de pagos requiere una migración coordinada.'); }
}
async function lockedPaymentConfig(conn, eventId) {
  const [rows] = await conn.execute('SELECT transfer_allowed, bizum_allowed, bizum_destination, public_cartero FROM event_payment_config WHERE event_id = ? FOR UPDATE', [eventId]);
  if (rows.length !== 1) throw new HttpError(503, 'La configuración de pago del evento requiere revisión.');
  return rows[0];
}
function eventWithPayment(row) {
  const { payment_config_id, ...event } = row;
  if (payment_config_id == null || [event.transfer_allowed, event.bizum_allowed, event.public_cartero].some(value => ![0, 1, '0', '1', false, true].includes(value)) ||
      typeof event.bizum_destination !== 'string') throw new HttpError(503, 'La configuración de pago del evento requiere revisión.');
  return event;
}

router.get('/member/events', requireUser, route(async (req, res) => {
  const family = familyId(req);
  const userId = positiveId(req.session.userId), role = req.session.role;
  const events = await transaction(db, async conn => {
    // Bloquear familia → cuenta antes de leer las reservas y datos familiares.
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
    if (!families[0]) throw new HttpError(403, 'La unidad familiar no existe.');
    if (!['pending', 'active'].includes(families[0].status)) throw new HttpError(403, 'La unidad familiar no está disponible.');
    const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [userId]);
    const account = accounts[0];
    if (!account || !account.active || Number(account.id) !== userId || account.family_id == null ||
        Number(account.family_id) !== family || account.role !== role || Number(req.session.userId) !== userId ||
        Number(req.session.familyId) !== family || req.session.role !== role) {
      throw new HttpError(409, 'Tu cuenta o familia ha cambiado; actualiza la página.');
    }
    const [rows] = await conn.execute(`
      SELECT e.*, p.event_id AS payment_config_id, p.transfer_allowed, p.bizum_allowed, p.bizum_destination, p.public_cartero,
        DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at, COALESCE(r.attending, 0) AS rsvp,
        (SELECT COUNT(*) FROM family_members fm WHERE fm.family_id = ?) AS memberLimit,
        COALESCE((SELECT SUM(t.member_qty) FROM ticket_orders t WHERE t.event_id = e.id AND t.family_id = ?
          AND (t.status IN ('paid', 'needs_review') OR (t.status = 'pending' AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP())))), 0) AS memberBooked
      FROM events e LEFT JOIN event_payment_config p ON p.event_id = e.id LEFT JOIN event_rsvps r ON r.event_id = e.id AND r.family_id = ?
      WHERE e.published = 1 ORDER BY e.starts_at ASC, e.id ASC`, [family, family, family]);
    return rows.map(row => { const e = eventWithPayment(row); return { ...e, rsvp: Boolean(e.rsvp), memberLimit: Number(e.memberLimit), memberBooked: Number(e.memberBooked) }; });
  });
  res.json({ ok: true, events });
}));

router.post('/member/events/:id/rsvp', requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id);
  const family = familyId(req);
  const identity = { userId: positiveId(req.session.userId), familyId: family };
  const attending = bool(req.body?.attending, 'attending');
  await transaction(db, async conn => {
    await lockEvent(conn, id);
    await lockFamily(conn, family);
    await checkLockedIdentity(conn, req, identity);
    await lockRsvp(conn, id, family);
    await requireEventUpcoming(conn, id);
    await conn.execute(`INSERT INTO event_rsvps (event_id, family_id, attending) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE attending = VALUES(attending)`, [id, family, attending ? 1 : 0]);
    await clearAttendanceDetails(conn, id, family, true);
  });
  res.json({ ok: true });
}));

router.post('/member/events/:id/rsvp/v2', (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); }, requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id), family = familyId(req);
  // Headers are preconditions only. The family and account always come from
  // the authenticated session, and are checked again under their row locks.
  const identity = { userId: positiveId(req.get('X-Expected-User-Id')), familyId: positiveId(req.get('X-Expected-Family-Id')) };
  const sessionChanged = () => new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; recarga la página o inicia sesión de nuevo.');
  if (identity.userId !== Number(req.session.userId) || identity.familyId !== family) throw sessionChanged();
  const attending = bool(req.body?.attending, 'attending');
  await transaction(db, async conn => {
    // Preserve the event → family order also used by ticket orders.
    await lockEvent(conn, id);
    await lockFamily(conn, family);
    const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [req.session.userId]);
    const account = accounts[0];
    if (!account || !account.active || Number(account.id) !== identity.userId || account.family_id == null ||
        Number(account.family_id) !== family || account.role !== req.session.role ||
        Number(req.session.userId) !== identity.userId || Number(req.session.familyId) !== family) throw sessionChanged();
    await lockRsvp(conn, id, family);
    await requireEventUpcoming(conn, id);
    await conn.execute(`INSERT INTO event_rsvps (event_id, family_id, attending) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE attending = VALUES(attending)`, [id, family, attending ? 1 : 0]);
    await clearAttendanceDetails(conn, id, family, true);
  });
  res.json({ ok: true, identity });
}));

const privateNoStore = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };
const sessionChanged = () => new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; recarga la página o inicia sesión de nuevo.');
const emptyNotificationSettings = Object.freeze({ pendingText: '', confirmedText: '' });

function expectedAdmin(req) {
  const id = positiveId(req.session.userId);
  if (positiveId(req.get('X-Expected-User-Id')) !== id) throw sessionChanged();
  return id;
}
async function checkLockedAdmin(conn, req, id) {
  const [admins] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [id]);
  if (admins.length !== 1 || Number(admins[0].id) !== id || Number(admins[0].active) !== 1 ||
      admins[0].role !== 'admin' || req.session.role !== 'admin' || Number(req.session.userId) !== id) {
    throw new HttpError(403, 'La cuenta administradora ya no está disponible.');
  }
}
function missingEventFeatureTable(error, table) {
  return error?.code === 'ER_NO_SUCH_TABLE' &&
    new RegExp(`^Table '[^']+\\.${table}' doesn't exist$`, 'i').test(error.sqlMessage || '');
}
function unavailableEventFeature(error, tables) {
  if (tables.some(table => missingEventFeatureTable(error, table))) {
    throw new HttpError(503, 'La funcionalidad de eventos no está instalada; consulta con administración.');
  }
  throw error;
}
async function requireTransactionalEventTables(conn, tables) {
  const [found] = await conn.execute(`SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${tables.map(() => '?').join(', ')})`, tables);
  if (tables.some(table => !found.some(row => row.TABLE_NAME === table && row.TABLE_TYPE === 'BASE TABLE' && String(row.ENGINE).toLowerCase() === 'innodb'))) {
    throw new HttpError(503, 'El esquema de entradas requiere revisión antes de continuar.');
  }
}
async function prepareManualOrderDetails(conn) {
  const tables = ['event_ticket_order_details', 'event_card_attempts', 'event_manual_payment_details'];
  try {
    // Mantener bloqueos de metadatos hasta COMMIT, incluso en una tabla vacía.
    await conn.execute('SELECT order_id, adult_qty, child_qty, guest_qty FROM event_ticket_order_details LIMIT 0 FOR UPDATE');
    await conn.execute('SELECT order_id FROM event_card_attempts LIMIT 0 FOR UPDATE');
    await conn.execute('SELECT order_id, method, destination FROM event_manual_payment_details LIMIT 0 FOR UPDATE');
  } catch (error) { unavailableEventFeature(error, tables); }
  await requireTransactionalEventTables(conn, tables);
}
async function requireNoCardAttempt(conn, orderId) {
  let attempts;
  try {
    [attempts] = await conn.execute('SELECT order_id FROM event_card_attempts WHERE order_id = ? FOR UPDATE', [orderId]);
  } catch (error) { unavailableEventFeature(error, ['event_card_attempts']); }
  await requireTransactionalEventTables(conn, ['event_card_attempts']);
  // No confiar solo en expires_at/stripe_session_id: un intento de tarjeta
  // aún sin sesión puede conservar ambos a NULL y estar pendiente de revisión.
  if (attempts.length) throw new HttpError(409, 'El pedido tiene un intento de tarjeta y no se puede gestionar como transferencia manual.');
}
function notificationText(value) {
  // Los mensajes se almacenan como texto, no como HTML ni como cabeceras.
  // Mantener exactamente los espacios y saltos introducidos por administración.
  if (typeof value !== 'string' || value.length > 4000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) || /<\/?[a-z][^>]*>/i.test(value)) {
    throw new HttpError(400, 'El mensaje debe ser texto plano de hasta 4000 caracteres.');
  }
  return value;
}
async function prepareEventNotices(conn) {
  let notices;
  try { notices = await import('../lib/event-notices.js'); }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw new HttpError(503, 'Los avisos de eventos no están disponibles; consulta con administración.');
    throw error;
  }
  if (typeof notices.enqueueEventNotice !== 'function' || typeof notices.kickEventNotices !== 'function') {
    throw new HttpError(503, 'Los avisos de eventos no están disponibles; consulta con administración.');
  }
  try {
    // Obtener bloqueos de metadatos antes de cualquier escritura de la reserva
    // o verificación; un DDL concurrente no puede retirar estas tablas hasta COMMIT.
    await conn.execute('SELECT event_id FROM event_notification_templates LIMIT 0 FOR UPDATE');
    await conn.execute('SELECT order_id FROM event_ticket_deliveries LIMIT 0 FOR UPDATE');
    await conn.execute('SELECT id FROM event_notice_outbox LIMIT 0 FOR UPDATE');
  } catch (error) { unavailableEventFeature(error, ['event_notification_templates', 'event_ticket_deliveries', 'event_notice_outbox']); }
  return notices;
}
function kickNoticesSafely(notices) {
  // La transacción ya terminó (también si COMMIT devolvió resultado incierto).
  // Jamás esperar al transporte ni registrar textos, direcciones o excepciones.
  if (notices) Promise.resolve().then(() => notices.kickEventNotices())
    .catch(() => console.error('No se pudo iniciar el procesamiento de avisos de eventos.'));
}
function expectedIdentity(req) {
  const identity = { userId: positiveId(req.get('X-Expected-User-Id')), familyId: positiveId(req.get('X-Expected-Family-Id')) };
  if (identity.userId !== Number(req.session.userId) || identity.familyId !== familyId(req)) throw sessionChanged();
  return identity;
}
async function checkLockedIdentity(conn, req, identity) {
  const [accounts] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [identity.userId]);
  const account = accounts[0];
  if (!account || !account.active || Number(account.id) !== identity.userId || account.family_id == null ||
      Number(account.family_id) !== identity.familyId || account.role !== req.session.role ||
      Number(req.session.userId) !== identity.userId || Number(req.session.familyId) !== identity.familyId) throw sessionChanged();
}

// Lectura separada de v2: permite distinguir una declaración histórica sin
// desglose (null) de una cantidad efectivamente declarada como cero.
router.get('/member/events/rsvps/v3', privateNoStore, requireUser, route(async (req, res) => {
  const family = familyId(req), identity = expectedIdentity(req);
  const result = await transaction(db, async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
    if (!families[0] || !['active', 'pending'].includes(families[0].status)) throw sessionChanged();
    await checkLockedIdentity(conn, req, identity);
    const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [family]);
    const [rows] = await conn.execute(`SELECT e.id AS eventId, COALESCE(r.attending, 0) AS attending,
      d.adult_qty AS adultQty, d.child_qty AS childQty, d.guest_qty AS guestQty
      FROM events e LEFT JOIN event_rsvps r ON r.event_id = e.id AND r.family_id = ?
      LEFT JOIN event_rsvp_details d ON d.rsvp_id = r.id AND r.attending = 1
      WHERE e.published = 1 ORDER BY e.id`, [family]);
    return { memberLimit: Number(limits[0].n), rsvps: rows.map(row => ({
      eventId: Number(row.eventId), attending: Boolean(row.attending),
      details: row.adultQty == null ? null : { adultQty: Number(row.adultQty), childQty: Number(row.childQty), guestQty: Number(row.guestQty) },
    })) };
  });
  res.json({ ok: true, identity, ...result });
}));

router.post('/member/events/:id/rsvp/v3', privateNoStore, requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id), family = familyId(req), identity = expectedIdentity(req);
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Datos de asistencia no válidos.');
  const attending = bool(body.attending, 'attending');
  const allowed = attending ? ['attending', 'adultQty', 'childQty', 'guestQty'] : ['attending'];
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new HttpError(400, 'Datos de asistencia no válidos.');
  let details = null;
  if (attending) {
    details = {
      adultQty: integer(body.adultQty, 'La cantidad de adultos', 0, MAX_QUANTITY),
      childQty: integer(body.childQty, 'La cantidad de niños', 0, MAX_QUANTITY),
      guestQty: integer(body.guestQty, 'La cantidad de invitados', 0, MAX_QUANTITY),
    };
    if (details.adultQty + details.childQty + details.guestQty === 0) throw new HttpError(400, 'Indica al menos una persona.');
  }
  await transaction(db, async conn => {
    // Orden compartido con pedidos: evento → familia → cuenta.
    await lockEvent(conn, id);
    await lockFamily(conn, family);
    await checkLockedIdentity(conn, req, identity);
    if (details) {
      const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [family]);
      if (details.adultQty + details.childQty > Number(limits[0].n)) throw new HttpError(422, 'Adultos y niños familiares superan las personas registradas en tu familia.');
    }
    await lockRsvp(conn, id, family);
    await requireEventUpcoming(conn, id);
    await conn.execute(`INSERT INTO event_rsvps (event_id, family_id, attending) VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE attending = VALUES(attending)`, [id, family, attending ? 1 : 0]);
    await clearAttendanceDetails(conn, id, family);
    if (details) {
      const [rsvps] = await conn.execute('SELECT id FROM event_rsvps WHERE event_id = ? AND family_id = ? FOR UPDATE', [id, family]);
      if (rsvps.length !== 1) throw new Error('No se pudo identificar la asistencia.');
      await conn.execute('INSERT INTO event_rsvp_details (rsvp_id, adult_qty, child_qty, guest_qty) VALUES (?, ?, ?, ?)',
        [rsvps[0].id, details.adultQty, details.childQty, details.guestQty]);
    }
  });
  res.json({ ok: true, identity, attending, details });
}));

function manualOrder(row, version) {
  const nums = [row.adult_qty, row.child_qty, row.guest_qty, row.member_qty, row.member_price_cents, row.guest_price_cents, row.amount_cents, row.snapshot_amount].map(Number);
  if (nums.some(n => !Number.isSafeInteger(n) || n < 0 || n > MAX_QUANTITY) ||
      nums[0] + nums[1] !== nums[3] || nums[6] !== nums[7] ||
      (nums[0] + nums[1]) * nums[4] + nums[2] * nums[5] !== nums[6] ||
      row.expires_at != null || row.stripe_session_id != null || row.card_attempt_order_id != null || Number(row.stripe_payment) !== 0 ||
      !['transfer', 'bizum'].includes(row.payment_method) || typeof row.payment_destination !== 'string' || row.payment_destination.length > 255 ||
      (row.payment_method === 'bizum' && !row.payment_destination.trim())) throw new HttpError(409, 'El pedido manual requiere revisión.');
  // La UI v3 presenta como transferencia al IBAN fijo. No mostrar Bizum ni
  // destinos históricos desconocidos como si se supiera que eran ese IBAN.
  if (version === 3 && (row.payment_method !== 'transfer' || row.payment_destination !== TRANSFER_DESTINATION)) {
    throw new HttpError(409, 'Este pedido requiere una versión actualizada de la página de eventos.');
  }
  return { id: Number(row.id), eventId: Number(row.event_id), status: row.status,
    adultQty: Number(row.adult_qty), childQty: Number(row.child_qty), guestQty: Number(row.guest_qty),
    memberPriceCents: Number(row.member_price_cents), guestPriceCents: Number(row.guest_price_cents),
    amountCents: Number(row.amount_cents), requestKey: row.request_key, createdAt: row.created_at,
    ...(version === 4 ? { paymentMethod: row.payment_method, paymentDestination: row.payment_destination } : {}) };
}
const manualOrderSelect = `SELECT t.id, t.event_id, t.family_id, t.status, t.member_qty, t.guest_qty, t.amount_cents, t.created_at, t.expires_at, t.stripe_session_id,
  m.request_key, m.adult_qty, m.child_qty, m.member_price_cents, m.guest_price_cents, m.amount_cents AS snapshot_amount,
  p.method AS payment_method, p.destination AS payment_destination, a.order_id AS card_attempt_order_id,
  EXISTS(SELECT 1 FROM payments sp WHERE sp.ticket_order_id = t.id AND sp.provider = 'stripe') AS stripe_payment
  FROM event_manual_orders m JOIN ticket_orders t ON t.id = m.order_id AND t.family_id = m.family_id
  LEFT JOIN event_manual_payment_details p ON p.order_id = t.id LEFT JOIN event_card_attempts a ON a.order_id = t.id`;

router.get(['/member/events/orders/v3', '/member/events/orders/v4'], privateNoStore, requireUser, route(async (req, res) => {
  const family = familyId(req), identity = expectedIdentity(req);
  const version = req.path.endsWith('/v4') ? 4 : 3;
  const orders = await transaction(db, async conn => {
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
    if (!families[0] || !['active', 'pending'].includes(families[0].status)) throw sessionChanged();
    await checkLockedIdentity(conn, req, identity);
    const [rows] = await conn.execute(`${manualOrderSelect} WHERE m.family_id = ? ORDER BY t.id DESC`, [family]);
    return rows.map(row => manualOrder(row, version));
  });
  res.json({ ok: true, identity, orders });
}));

// La clave representa UNA intención concreta. Su reutilización con otras
// cantidades o evento se rechaza; reintentar la misma petición es idempotente.
router.post(['/member/events/:id/orders/manual/v3', '/member/events/:id/orders/manual/v4'], privateNoStore, requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id), family = familyId(req), identity = expectedIdentity(req), body = req.body;
  const version = req.path.endsWith('/v4') ? 4 : 3;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['requestKey', 'adultQty', 'childQty', 'guestQty', 'expectedMemberPriceCents', 'expectedGuestPriceCents', ...(version === 4 ? ['method', 'expectedPaymentDestination'] : [])].includes(k))) throw new HttpError(400, 'Datos del pedido no válidos.');
  const method = version === 3 ? 'transfer' : body.method;
  if (!['transfer', 'bizum'].includes(method)) throw new HttpError(400, 'El método de pago no es válido.');
  const expectedDestination = body.expectedPaymentDestination;
  if (expectedDestination !== undefined && (typeof expectedDestination !== 'string' || expectedDestination.length > 255 || /[\x00-\x1f\x7f-\x9f]/u.test(expectedDestination))) throw new HttpError(400, 'El destino de pago esperado no es válido.');
  const requestKey = body.requestKey;
  if (typeof requestKey !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestKey)) throw new HttpError(400, 'Clave del pedido no válida.');
  const adultQty = integer(body.adultQty, 'La cantidad de adultos', 0, MAX_QUANTITY);
  const childQty = integer(body.childQty, 'La cantidad de niños', 0, MAX_QUANTITY);
  const guestQty = integer(body.guestQty, 'La cantidad de invitados', 0, MAX_QUANTITY);
  const expectedMemberPriceCents = integer(body.expectedMemberPriceCents, 'El precio familiar esperado', 0, MAX_QUANTITY);
  const expectedGuestPriceCents = integer(body.expectedGuestPriceCents, 'El precio de invitado esperado', 0, MAX_QUANTITY);
  const memberQty = adultQty + childQty;
  if (memberQty + guestQty === 0 || memberQty > MAX_QUANTITY || memberQty + guestQty > MAX_QUANTITY) throw new HttpError(400, 'Indica cantidades de entradas válidas.');
  let queuedNotices = null;
  const result = await transaction(db, async conn => {
    const event = await lockEvent(conn, id, false);
    await lockFamily(conn, family);
    await checkLockedIdentity(conn, req, identity);
    await assertNotRetiredOrderKey(conn, family, requestKey);
    const [previous] = await conn.execute(`${manualOrderSelect} WHERE m.family_id = ? AND m.request_key = ? FOR UPDATE`, [family, requestKey]);
    if (previous.length) {
      const row = previous[0];
      if (previous.length !== 1 || Number(row.event_id) !== id || Number(row.adult_qty) !== adultQty ||
          Number(row.child_qty) !== childQty || Number(row.guest_qty) !== guestQty || Number(row.member_price_cents) !== expectedMemberPriceCents ||
          Number(row.guest_price_cents) !== expectedGuestPriceCents || Number(row.amount_cents) !== Number(row.snapshot_amount) ||
          row.payment_method !== method || (expectedDestination !== undefined && row.payment_destination !== expectedDestination)) {
        throw new HttpError(409, 'Esta clave ya corresponde a otro pedido; revisa tus pedidos.');
      }
      return { order: manualOrder(row, version), replay: true };
    }
    if (!event.published) throw new HttpError(404, 'Evento no encontrado.');
    if (Number(event.tickets_enabled) !== 1 || Number(event.price_confirmed) !== 1) throw new HttpError(422, 'La venta o los precios de este evento aún no están confirmados.');
    await assertPaymentConfigSchema(conn);
    const config = await lockedPaymentConfig(conn, id);
    validatePaymentConfig(config, event.tickets_enabled);
    if (Number(config[method === 'transfer' ? 'transfer_allowed' : 'bizum_allowed']) !== 1) throw new HttpError(422, 'El método de pago seleccionado no está habilitado para este evento.');
    const destination = method === 'transfer' ? TRANSFER_DESTINATION : config.bizum_destination;
    if (expectedDestination !== undefined && destination !== expectedDestination) throw new HttpError(422, 'El destino de pago ha cambiado. Actualiza el evento y revísalo.');
    // Distintas pestañas pueden perder una clave antes de recibir la respuesta.
    // No crear otro pedido pendiente o por revisar, tampoco cambiando de método.
    const [open] = await conn.execute(`SELECT t.id FROM ticket_orders t
      WHERE t.event_id = ? AND t.family_id = ? AND (t.status = 'needs_review' OR
        (t.status = 'pending' AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP()))) FOR UPDATE`, [id, family]);
    if (open.length) throw new HttpError(422, 'Ya existe un pedido pendiente o en revisión para esta familia y evento. Consulta tus pedidos.');
    const memberPriceCents = integer(Number(event.member_price_cents), 'El precio familiar', 0, MAX_QUANTITY);
    const guestPriceCents = integer(Number(event.guest_price_cents), 'El precio de invitado', 0, MAX_QUANTITY);
    if (memberPriceCents !== expectedMemberPriceCents || guestPriceCents !== expectedGuestPriceCents) throw new HttpError(422, 'Los precios han cambiado. Actualiza el evento y revisa el importe.');
    const amountCents = memberQty * memberPriceCents + guestQty * guestPriceCents;
    if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > MAX_QUANTITY) throw new HttpError(422, 'El importe no permite un pedido manual; consulta con administración.');
    const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [family]);
    const [booked] = await conn.execute(`SELECT COALESCE(SUM(member_qty), 0) AS n FROM ticket_orders
      WHERE event_id = ? AND family_id = ? AND (status IN ('paid', 'needs_review') OR (status = 'pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())))`, [id, family]);
    if (Number(booked[0].n) + memberQty > Number(limits[0].n)) throw new HttpError(422, 'Superas el límite familiar incluyendo pedidos pendientes y pagados.');
    const occupied = await eventOccupancy(conn, id);
    if (event.capacity != null && occupied + BigInt(memberQty + guestQty) > BigInt(event.capacity)) throw new HttpError(422, 'No quedan suficientes plazas para este pedido.');
    await prepareManualOrderDetails(conn);
    const notices = await prepareEventNotices(conn);
    await requireEventUpcoming(conn, id);
    const [insert] = await conn.execute(`INSERT INTO ticket_orders (event_id, family_id, member_qty, guest_qty, amount_cents, status, expires_at)
      VALUES (?, ?, ?, ?, ?, 'pending', NULL)`, [id, family, memberQty, guestQty, amountCents]);
    const orderId = positiveId(insert.insertId);
    await conn.execute(`INSERT INTO event_manual_orders
      (order_id, family_id, request_key, adult_qty, child_qty, member_price_cents, guest_price_cents, amount_cents)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [orderId, family, requestKey, adultQty, childQty, memberPriceCents, guestPriceCents, amountCents]);
    await conn.execute('INSERT INTO event_manual_payment_details (order_id, method, destination) VALUES (?, ?, ?)', [orderId, method, destination]);
    const [paymentSnapshot] = await conn.execute('SELECT method, destination FROM event_manual_payment_details WHERE order_id = ? FOR UPDATE', [orderId]);
    if (paymentSnapshot.length !== 1 || paymentSnapshot[0].method !== method || paymentSnapshot[0].destination !== destination) throw new Error('No se pudo verificar el método del pedido.');
    try {
      await conn.execute('INSERT INTO event_ticket_order_details (order_id, adult_qty, child_qty, guest_qty) VALUES (?, ?, ?, ?)',
        [orderId, adultQty, childQty, guestQty]);
      const [saved] = await conn.execute('SELECT adult_qty, child_qty, guest_qty FROM event_ticket_order_details WHERE order_id = ? FOR UPDATE', [orderId]);
      if (saved.length !== 1 || Number(saved[0].adult_qty) !== adultQty || Number(saved[0].child_qty) !== childQty || Number(saved[0].guest_qty) !== guestQty) {
        throw new Error('No se pudo verificar el desglose del pedido.');
      }
    } catch (error) { unavailableEventFeature(error, ['event_ticket_order_details']); }
    await conn.execute('INSERT INTO event_ticket_deliveries (order_id, delivered, delivered_at, delivered_by) VALUES (?, 0, NULL, NULL)', [orderId]);
    await notices.enqueueEventNotice(conn, { eventId: id, orderId, familyId: family, userId: identity.userId, kind: 'pending' });
    queuedNotices = notices;
    return { order: { id: orderId, eventId: id, status: 'pending', adultQty, childQty, guestQty, memberPriceCents, guestPriceCents, amountCents, requestKey,
      ...(version === 4 ? { paymentMethod: method, paymentDestination: destination } : {}) }, replay: false };
  }).finally(() => kickNoticesSafely(queuedNotices));
  res.status(result.replay ? 200 : 201).json({ ok: true, identity, ...result });
}));

router.post('/member/events/:id/checkout', requireStripeConfig, requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id);
  const family = familyId(req);
  const memberQty = integer(req.body?.memberQty, 'La cantidad de socios', 0, MAX_QUANTITY);
  const guestQty = integer(req.body?.guestQty, 'La cantidad de invitados', 0, MAX_QUANTITY);
  if (memberQty + guestQty === 0) throw new HttpError(400, 'Selecciona al menos una entrada.');
  const { stripe, origin } = stripeConfig();
  // Tiempo suficiente para cumplir el mínimo de Checkout de 30 minutos incluso con pequeña latencia.
  const expiry = Math.floor(Date.now() / 1000) + 35 * 60;
  const expiryUtc = new Date(expiry * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const order = await transaction(db, async conn => {
    // Todas las compras de un evento se serializan también por aforo.
    const event = await lockEvent(conn, id);
    await lockFamily(conn, family);
    if (!event.tickets_enabled) throw new HttpError(409, 'Este evento no tiene venta de entradas habilitada.');
    if (!event.price_confirmed) throw new HttpError(409, 'Los precios son provisionales y todavía no han sido confirmados por administración.');
    const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [family]);
    const [familyOrders] = await conn.execute(`SELECT COALESCE(SUM(member_qty), 0) AS n FROM ticket_orders
      WHERE event_id = ? AND family_id = ? AND (status IN ('paid', 'needs_review') OR (status = 'pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())))`, [id, family]);
    if (memberQty > 0 && Number(familyOrders[0].n) + memberQty > Number(limits[0].n)) {
      throw new HttpError(409, 'Superas el número de entradas de socio disponibles para tu unidad familiar.');
    }
    const occupied = await eventOccupancy(conn, id);
    if (event.capacity != null && occupied + BigInt(memberQty + guestQty) > BigInt(event.capacity)) throw new HttpError(409, 'No quedan suficientes plazas.');
    const amount = memberQty * Number(event.member_price_cents) + guestQty * Number(event.guest_price_cents);
    if (!Number.isSafeInteger(amount) || amount < 50 || amount > MAX_STRIPE_AMOUNT) {
      throw new HttpError(400, 'El importe no permite un pago con tarjeta; consulta con administración.');
    }
    await requireEventUpcoming(conn, id);
    const [result] = await conn.execute(`INSERT INTO ticket_orders
      (event_id, family_id, member_qty, guest_qty, amount_cents, status, expires_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)`, [id, family, memberQty, guestQty, amount, expiryUtc]);
    return { id: Number(result.insertId), amount, title: event.title };
  });
  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment', payment_method_types: ['card'], expires_at: expiry,
      client_reference_id: `ticket:${order.id}`,
      metadata: { kind: 'ticket', order_id: String(order.id), event_id: String(id), family_id: String(family) },
      payment_intent_data: { metadata: { kind: 'ticket', order_id: String(order.id), event_id: String(id), family_id: String(family) } },
      line_items: [{ price_data: { currency: 'eur', unit_amount: order.amount, product_data: { name: `Entradas: ${order.title}`.slice(0, 120) } }, quantity: 1 }],
      success_url: `${origin}/socios/eventos?checkout=return`, cancel_url: `${origin}/socios/eventos?checkout=cancel`,
    }, { idempotencyKey: `ticket-order-${order.id}` });
  } catch (error) {
    // Si Stripe recibió la petición antes del fallo de red, puede llegar un webhook.
    // No liberamos la reserva anticipadamente ni afirmamos que no existió la sesión.
    console.error('No se pudo iniciar Stripe Checkout:', error?.type || error?.code || 'desconocido');
    throw new HttpError(502, 'No se pudo iniciar el pago. La reserva permanecerá bloqueada hasta su caducidad.');
  }
  if (!session?.id || !session.url) throw new HttpError(502, 'Stripe no devolvió una sesión de pago válida; la reserva caducará automáticamente.');
  await db.execute(`UPDATE ticket_orders SET stripe_session_id = COALESCE(stripe_session_id, ?) WHERE id = ? AND (stripe_session_id IS NULL OR stripe_session_id = ?)`, [session.id, order.id, session.id]);
  res.json({ ok: true, url: session.url });
}));

router.get('/admin/events', requireAdmin, route(async (_req, res) => {
  const [events] = await db.execute(`SELECT e.*, p.event_id AS payment_config_id, p.transfer_allowed, p.bizum_allowed, p.bizum_destination, p.public_cartero,
    DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at, ${eventSlugColumns}, ${eventMapsColumns} FROM events e
    LEFT JOIN event_payment_config p ON p.event_id = e.id ${eventSlugJoins} ${eventMapsJoin} ORDER BY e.starts_at DESC, e.id DESC`);
  res.json({ ok: true, events: events.map(event => withEventMaps(withEventSlug(eventWithPayment(event)))) });
}));

router.post('/admin/events', requireAdmin, route(async (req, res) => {
  const fields = eventFields(req.body, true), config = paymentFields(req.body, true);
  const slug = Object.hasOwn(req.body, 'slug') ? eventSlugInput(req.body.slug) : null;
  const mapsUrl = Object.hasOwn(req.body, 'mapsUrl') ? eventMapsInput(req.body.mapsUrl) : null;
  validatePaymentConfig(config, fields.tickets_enabled);
  const keys = Object.keys(fields);
  let id;
  try {
    id = await slugTransaction(db, async conn => {
      await assertPaymentConfigSchema(conn);
      // Incluso sin slug, no permitir que un evento nuevo herede un mapping
      // huérfano de un ID anteriormente usado.
      await assertEventSlugSchema(conn);
      const [result] = await conn.execute(`INSERT INTO events (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, Object.values(fields));
      const eventId = positiveId(result.insertId);
      await lockEvent(conn, eventId, false);
      await conn.execute(`INSERT INTO event_payment_config (event_id, transfer_allowed, bizum_allowed, bizum_destination, public_cartero)
        VALUES (?, ?, ?, ?, ?)`, [eventId, config.transfer_allowed, config.bizum_allowed, config.bizum_destination, config.public_cartero]);
      await setEventSlug(conn, eventId, slug, { creating: true });
      // También sin mapsUrl se comprueba que el ID nuevo no herede un enlace huérfano.
      await setEventMaps(conn, eventId, mapsUrl, { creating: true });
      return eventId;
    });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Ya hay un evento público habilitado.');
    throw error;
  }
  res.status(201).json({ ok: true, id });
}));

router.put('/admin/events/:id', requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id);
  const fields = eventFields(req.body, false), changes = paymentFields(req.body, false);
  const hasSlug = Object.hasOwn(req.body, 'slug');
  const hasPreviousSlug = Object.hasOwn(req.body, 'previousSlug');
  if (hasPreviousSlug && !hasSlug) throw new HttpError(400, 'Para indicar la dirección anterior también debes enviar la nueva dirección.');
  const slug = hasSlug ? eventSlugInput(req.body.slug) : null;
  const previousSlug = hasPreviousSlug ? eventSlugInput(req.body.previousSlug) : null;
  const hasMaps = Object.hasOwn(req.body, 'mapsUrl');
  const hasPreviousMaps = Object.hasOwn(req.body, 'previousMapsUrl');
  const mapsUrl = hasMaps ? eventMapsInput(req.body.mapsUrl) : null;
  const previousMapsUrl = hasPreviousMaps ? eventMapsInput(req.body.previousMapsUrl) : null;
  const keys = Object.keys(fields), paymentKeys = Object.keys(changes);
  if (!keys.length && !paymentKeys.length && !hasSlug && !hasMaps) throw new HttpError(400, 'No hay campos del evento para actualizar.');
  const useSettings = hasSlug || hasMaps || hasPreviousMaps;
  const transact = useSettings ? slugTransaction : transaction;
  try { await transact(db, async (conn, slugOptions = {}) => {
    await assertPaymentConfigSchema(conn);
    if (useSettings) await assertEventSlugSchema(conn);
    const event = await lockEvent(conn, id, false);
    if (hasSlug) await setEventSlug(conn, id, slug, { ...slugOptions, ...(hasPreviousSlug ? { previousSlug } : {}) });
    if (hasMaps || hasPreviousMaps) await setEventMaps(conn, id, mapsUrl, {
      checkOnly: !hasMaps, ...(hasPreviousMaps ? { previousMapsUrl } : {}),
    });
    const config = { ...await lockedPaymentConfig(conn, id), ...changes };
    validatePaymentConfig(config, fields.tickets_enabled ?? event.tickets_enabled);
    if (fields.starts_at != null) {
      const [same] = await conn.execute('SELECT (starts_at = ?) AS same_date FROM events WHERE id = ?', [fields.starts_at, id]);
      if (Number(same[0]?.same_date) !== 1) {
        const [pendingCards] = await conn.execute("SELECT order_id FROM event_card_attempts WHERE event_id = ? AND state IN ('created','open','needs_review') LIMIT 1 FOR UPDATE", [id]);
        if (pendingCards.length) throw new HttpError(409, 'No se puede cambiar la fecha mientras haya pagos de tarjeta abiertos o en revisión.');
      }
    }
    if (Object.hasOwn(fields, 'capacity')) {
      const occupied = await eventOccupancy(conn, id);
      if (fields.capacity != null && occupied > BigInt(fields.capacity)) throw new HttpError(409, 'El aforo es inferior a las plazas pagadas o reservadas.');
    }
    if (keys.length) await conn.execute(`UPDATE events SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(fields), id]);
    if (paymentKeys.length) await conn.execute(`UPDATE event_payment_config SET ${paymentKeys.map(k => `${k} = ?`).join(', ')} WHERE event_id = ?`, [...Object.values(changes), id]);
  }, ...(useSettings ? [{ optimizeNoop: hasSlug }] : [])); } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Ya hay un evento público habilitado.');
    throw error;
  }
  res.json({ ok: true });
}));

router.get('/admin/events/:id/notification-settings', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id);
  const [events] = await db.execute('SELECT id FROM events WHERE id = ?', [id]);
  if (events.length !== 1) throw new HttpError(404, 'Evento no encontrado.');
  let rows;
  try {
    [rows] = await db.execute('SELECT pending_text, confirmed_text FROM event_notification_templates WHERE event_id = ?', [id]);
  } catch (error) { unavailableEventFeature(error, ['event_notification_templates']); }
  if (rows.length > 1) throw new Error('Configuración de avisos incoherente.');
  res.json({ ok: true, ...(rows.length ? { pendingText: rows[0].pending_text, confirmedText: rows[0].confirmed_text } : emptyNotificationSettings) });
}));

router.put('/admin/events/:id/notification-settings', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id), adminId = expectedAdmin(req), body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['pendingText', 'confirmedText'].includes(k))) {
    throw new HttpError(400, 'Datos de los mensajes no válidos.');
  }
  const pendingText = notificationText(body.pendingText), confirmedText = notificationText(body.confirmedText);
  try {
    await transaction(db, async conn => {
      await lockEvent(conn, id, false);
      await checkLockedAdmin(conn, req, adminId);
      await conn.execute(`INSERT INTO event_notification_templates (event_id, pending_text, confirmed_text, updated_at)
        VALUES (?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE
        pending_text = VALUES(pending_text), confirmed_text = VALUES(confirmed_text), updated_at = VALUES(updated_at)`, [id, pendingText, confirmedText]);
      // El registro identifica actor y evento, sin duplicar el texto en auditoría.
      await conn.execute("INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, 'event_notification_settings_updated', 'event', ?, NULL)", [adminId, String(id)]);
    });
  } catch (error) { unavailableEventFeature(error, ['event_notification_templates']); }
  res.json({ ok: true });
}));

router.post('/admin/events/:eventId/orders/:orderId/delivery/v1', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), adminId = expectedAdmin(req), body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['delivered', 'confirmStripeDashboard', 'confirmStripeUnmatchedRisks'].includes(k)) ||
      ['confirmStripeDashboard', 'confirmStripeUnmatchedRisks'].some(k => Object.hasOwn(body, k) && typeof body[k] !== 'boolean')) throw new HttpError(400, 'Datos de entrega no válidos.');
  const delivered = bool(body.delivered, 'delivered');
  let result;
  try {
    result = await transaction(db, async conn => {
      await lockEvent(conn, id, false);
      // Esta primera lectura solo descubre qué familia bloquear. La pertenencia
      // se vuelve a comprobar después, bajo el bloqueo del pedido.
      const [owners] = await conn.execute('SELECT family_id FROM ticket_orders WHERE id = ? AND event_id = ?', [orderId, id]);
      if (owners.length !== 1) throw new HttpError(404, 'Pedido no encontrado.');
      const family = positiveId(owners[0].family_id);
      const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
      if (families.length !== 1) throw new HttpError(409, 'La familia del pedido requiere revisión.');
      await checkLockedAdmin(conn, req, adminId);
      const [orders] = await conn.execute('SELECT id, event_id, family_id, status, stripe_session_id FROM ticket_orders WHERE id = ? AND event_id = ? FOR UPDATE', [orderId, id]);
      if (orders.length !== 1 || Number(orders[0].family_id) !== family || Number(orders[0].event_id) !== id) throw new HttpError(404, 'Pedido no encontrado.');
      if (delivered && orders[0].status !== 'paid') throw new HttpError(409, 'Solo se puede registrar la entrega de un pedido pagado.');
      const [rows] = await conn.execute('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries WHERE order_id = ? FOR UPDATE', [orderId]);
      if (rows.length > 1) throw new Error('Registro de entrega incoherente.');
      const previous = rows[0];
      if (previous && (![0, 1].includes(Number(previous.delivered)) ||
          (Number(previous.delivered) === 1 ? previous.delivered_at == null || previous.delivered_by == null : previous.delivered_at != null || previous.delivered_by != null))) {
        throw new HttpError(409, 'El registro de entrega requiere revisión.');
      }
      const wasDelivered = previous ? Number(previous.delivered) === 1 : false;
      if (wasDelivered === delivered) return { delivered, deliveredAt: delivered ? previous.delivered_at : null, replay: true };
      let stripeReview = null;
      if (delivered) {
        // Incluso un intento que todavía no guardó sesión o un pago histórico
        // Stripe obliga a la revisión; no confiar en el método enviado por UI.
        // La ausencia de la tabla no prueba que el pedido no sea de tarjeta.
        const [attempts] = await conn.execute('SELECT order_id FROM event_card_attempts WHERE order_id = ? FOR UPDATE', [orderId]);
        const [stripePayments] = await conn.execute("SELECT id FROM payments WHERE ticket_order_id = ? AND provider = 'stripe' FOR UPDATE", [orderId]);
        if (orders[0].stripe_session_id != null || attempts.length || stripePayments.length) {
          if (body.confirmStripeDashboard !== true) throw new HttpError(409, 'Antes de entregar, comprueba en el Dashboard de Stripe el pago de este pedido, sus reembolsos y disputas, y confirma expresamente la revisión.');
          // No se asigna el evento a ningún pedido. La revisión es una
          // precondición por entrega, no modifica ni elimina la incidencia. La
          // consulta no identifica ni versiona lo revisado por la persona y no
          // impide que lleguen nuevos webhooks antes o después de la entrega.
          const [unmatched] = await conn.execute("SELECT event_id FROM event_card_webhook_events WHERE result = 'needs_review' AND reason = 'risk_unmatched' AND order_id IS NULL LIMIT 1 FOR UPDATE");
          const unmatchedPresent = unmatched.length > 0;
          if (unmatchedPresent && body.confirmStripeUnmatchedRisks !== true) throw new HttpError(409, 'Hay riesgos Stripe sin asociar. Revisa las incidencias y contrástalas con este pedido en Stripe antes de confirmar; no se atribuyen automáticamente a entradas.');
          // La auditoría solo conserva la declaración, no la presenta como
          // verificación de los eventos detectados por esta consulta posterior.
          stripeReview = { stripeDashboardReviewDeclared: true,
            stripeUnmatchedRisksDeclaration: body.confirmStripeUnmatchedRisks === true ? 'human_review_without_event_set_or_version' : 'none' };
        }
      }
      await conn.execute(`INSERT INTO event_ticket_deliveries (order_id, delivered, delivered_at, delivered_by)
        VALUES (?, ?, ${delivered ? 'UTC_TIMESTAMP()' : 'NULL'}, ?) ON DUPLICATE KEY UPDATE
        delivered = VALUES(delivered), delivered_at = VALUES(delivered_at), delivered_by = VALUES(delivered_by)`, [orderId, delivered ? 1 : 0, delivered ? adminId : null]);
      await conn.execute("INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, 'ticket_delivery_changed', 'ticket_order', ?, ?)",
        [adminId, String(orderId), JSON.stringify({ eventId: id, delivered, ...(stripeReview || {}) })]);
      const [saved] = await conn.execute('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries WHERE order_id = ? FOR UPDATE', [orderId]);
      if (saved.length !== 1 || Number(saved[0].delivered) !== Number(delivered) ||
          (delivered ? saved[0].delivered_at == null || Number(saved[0].delivered_by) !== adminId : saved[0].delivered_at != null || saved[0].delivered_by != null)) {
        throw new Error('No se pudo verificar el registro de entrega.');
      }
      return { delivered, deliveredAt: delivered ? saved[0].delivered_at : null, replay: false };
    });
  } catch (error) {
    if (error?.code === 'ER_LOCK_DEADLOCK') throw new HttpError(409, 'La operación entró en conflicto; comprueba el estado de entrega antes de repetir.');
    unavailableEventFeature(error, ['event_ticket_deliveries', 'event_card_attempts', 'event_card_webhook_events']);
  }
  res.json({ ok: true, orderId, ...result });
}));

// Solo administración, tras verificar realmente la transferencia. El importe
// facilitado es una precondición, no permite editar el precio del pedido.
router.post('/admin/events/:id/orders/:orderId/verify-manual/v1', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id), orderId = positiveId(req.params.orderId), adminId = positiveId(req.session.userId);
  if (positiveId(req.get('X-Expected-User-Id')) !== adminId) throw sessionChanged();
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['amountCents', 'reference'].includes(k))) throw new HttpError(400, 'Datos de verificación no válidos.');
  const amountCents = integer(body.amountCents, 'El importe', 1, MAX_QUANTITY);
  const reference = text(body.reference, 'La referencia', 255, true);
  let queuedNotices = null;
  const replay = await transaction(db, async conn => {
    await lockEvent(conn, id, false);
    const [owners] = await conn.execute('SELECT family_id FROM ticket_orders WHERE id = ? AND event_id = ?', [orderId, id]);
    if (owners.length !== 1) throw new HttpError(404, 'Pedido no encontrado.');
    const family = positiveId(owners[0].family_id);
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
    if (families.length !== 1) throw new HttpError(409, 'La familia del pedido requiere revisión.');
    const [admins] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [adminId]);
    if (!admins[0] || !admins[0].active || admins[0].role !== 'admin' || req.session.role !== 'admin' || Number(req.session.userId) !== adminId) throw new HttpError(403, 'La cuenta administradora ya no está disponible.');
    const [rows] = await conn.execute(`SELECT t.id, t.event_id, t.family_id, t.member_qty, t.guest_qty, t.amount_cents, t.status,
      t.expires_at, t.stripe_session_id, m.adult_qty, m.child_qty, m.member_price_cents, m.guest_price_cents, m.amount_cents AS snapshot_amount,
      p.method AS payment_method, p.destination AS payment_destination
      FROM ticket_orders t JOIN event_manual_orders m ON m.order_id = t.id AND m.family_id = t.family_id
      LEFT JOIN event_manual_payment_details p ON p.order_id = t.id
      WHERE t.id = ? AND t.event_id = ? FOR UPDATE`, [orderId, id]);
    const order = rows[0];
    if (rows.length !== 1 || Number(order.family_id) !== family) throw new HttpError(404, 'Pedido manual no encontrado.');
    await requireNoCardAttempt(conn, orderId);
    const calculated = (Number(order.adult_qty) + Number(order.child_qty)) * Number(order.member_price_cents) + Number(order.guest_qty) * Number(order.guest_price_cents);
    if (order.stripe_session_id != null || order.expires_at != null || !['transfer', 'bizum'].includes(order.payment_method) ||
        typeof order.payment_destination !== 'string' || (order.payment_method === 'bizum' && !order.payment_destination.trim()) ||
        Number(order.member_qty) !== Number(order.adult_qty) + Number(order.child_qty) ||
        Number(order.amount_cents) !== Number(order.snapshot_amount) || calculated !== amountCents || Number(order.amount_cents) !== amountCents) {
      throw new HttpError(409, 'El pedido o el importe no coinciden; requiere revisión manual.');
    }
    const [payments] = await conn.execute('SELECT id, amount_cents, provider, status, reference FROM payments WHERE ticket_order_id = ? FOR UPDATE', [orderId]);
    if (order.status === 'paid') {
      if (payments.length === 1 && payments[0].provider === 'manual' && payments[0].status === 'paid' &&
          Number(payments[0].amount_cents) === amountCents && payments[0].reference === reference) return true;
      throw new HttpError(409, 'El pedido ya fue procesado; revisa sus pagos.');
    }
    if (order.status !== 'pending' || payments.length) throw new HttpError(409, 'El pedido o sus pagos requieren revisión.');
    const notices = await prepareEventNotices(conn);
    if (!await claimManualBankReference(conn, reference, 'ticket_order', orderId)) throw new HttpError(409, 'Referencia bancaria no válida o ya imputada; requiere revisión especial, también si una transferencia cubre varios cargos.');
    await conn.execute("INSERT INTO payments (family_id, ticket_order_id, amount_cents, provider, status, reference, paid_at) VALUES (?, ?, ?, 'manual', 'paid', ?, NOW())", [family, orderId, amountCents, reference]);
    await conn.execute("UPDATE ticket_orders SET status = 'paid' WHERE id = ? AND status = 'pending'", [orderId]);
    await conn.execute("INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, 'ticket_manual_verified', 'ticket_order', ?, ?)", [adminId, String(orderId), JSON.stringify({ reference, amountCents })]);
    await notices.enqueueEventNotice(conn, { eventId: id, orderId, familyId: family, userId: null, kind: 'confirmed' });
    queuedNotices = notices;
    return false;
  }).finally(() => kickNoticesSafely(queuedNotices)).catch(error => {
    // transaction solo propaga el deadlock si confirmó el rollback. Otra
    // operación concurrente puede haber prosperado: no afirmar ausencia de pago.
    if (error?.code === 'ER_LOCK_DEADLOCK') throw new HttpError(409, 'La operación entró en conflicto; comprueba los pagos antes de repetir o solicita revisión.');
    throw error;
  });
  res.json({ ok: true, orderId, status: 'paid', replay, warning: 'Usa el identificador de operación bancaria, no el concepto. Referencias diferentes pueden corresponder a la misma transferencia; compruébalo manualmente.' });
}));

// Ninguna tarea automática caduca los pedidos manuales: solo administración
// puede cancelar tras confirmar expresamente que no existe pago recibido.
router.post('/admin/events/:id/orders/:orderId/cancel-manual/v1', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id), orderId = positiveId(req.params.orderId), adminId = positiveId(req.session.userId), body = req.body;
  if (positiveId(req.get('X-Expected-User-Id')) !== adminId) throw sessionChanged();
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !['reason', 'confirmNoPayment', 'confirmProofNoPayment'].includes(k)) || body.confirmNoPayment !== true ||
      (body.confirmProofNoPayment !== undefined && typeof body.confirmProofNoPayment !== 'boolean')) throw new HttpError(400, 'Confirma que no se ha recibido ningún pago.');
  const reason = text(body.reason, 'El motivo', 255, true);
  const replay = await transaction(db, async conn => {
    await lockEvent(conn, id, false);
    const [owners] = await conn.execute('SELECT family_id FROM ticket_orders WHERE id = ? AND event_id = ?', [orderId, id]);
    if (owners.length !== 1) throw new HttpError(404, 'Pedido no encontrado.');
    const family = positiveId(owners[0].family_id);
    const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [family]);
    if (families.length !== 1) throw new HttpError(409, 'La familia del pedido requiere revisión.');
    const [admins] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [adminId]);
    if (!admins[0] || !admins[0].active || admins[0].role !== 'admin' || req.session.role !== 'admin' || Number(req.session.userId) !== adminId) throw new HttpError(403, 'La cuenta administradora ya no está disponible.');
    const [rows] = await conn.execute(`SELECT t.id, t.family_id, t.status, t.expires_at, t.stripe_session_id
      FROM ticket_orders t JOIN event_manual_orders m ON m.order_id = t.id AND m.family_id = t.family_id
      WHERE t.id = ? AND t.event_id = ? FOR UPDATE`, [orderId, id]);
    const order = rows[0];
    if (rows.length !== 1 || Number(order.family_id) !== family) throw new HttpError(404, 'Pedido manual no encontrado.');
    await requireNoCardAttempt(conn, orderId);
    if (order.expires_at != null || order.stripe_session_id != null) throw new HttpError(409, 'El pedido requiere revisión manual.');
    const [payments] = await conn.execute('SELECT id FROM payments WHERE ticket_order_id = ? FOR UPDATE', [orderId]);
    if (payments.length) throw new HttpError(409, 'El pedido tiene pagos registrados y requiere revisión.');
    if (order.status === 'cancelled') return true;
    if (order.status !== 'pending') throw new HttpError(409, 'Solo se pueden cancelar pedidos manuales pendientes.');
    // Incluye justificantes familiares sin destino: no se puede descartar que
    // correspondan a este pedido. La familia bloqueada serializa las subidas.
    const [proofs] = await conn.execute(`SELECT p.id FROM transfer_proofs p
      LEFT JOIN transfer_proof_payment_links l ON l.proof_id = p.id AND l.family_id = p.family_id
      WHERE p.family_id = ? AND (l.ticket_order_id = ? OR l.proof_id IS NULL) LIMIT 1 FOR UPDATE`, [family, orderId]);
    if (proofs.length && body.confirmProofNoPayment !== true) throw new HttpError(409, 'Hay un justificante vinculado o sin destino. Comprueba que el dinero no llegó y confirma expresamente confirmProofNoPayment. Un pago tardío requiere revisión y posible reembolso, sin garantía de plaza.');
    await conn.execute("UPDATE ticket_orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'", [orderId]);
    await conn.execute("INSERT INTO audit_log (user_id, action, entity_type, entity_id, details) VALUES (?, 'ticket_manual_cancelled', 'ticket_order', ?, ?)", [adminId, String(orderId), JSON.stringify({ reason, confirmNoPayment: true, proofPresent: proofs.length > 0, confirmProofNoPayment: proofs.length > 0 ? true : undefined })]);
    return false;
  });
  res.json({ ok: true, orderId, status: 'cancelled', replay, warning: 'Un pago tardío o de un pedido cancelado requiere revisión y posible reembolso; no garantiza plaza.' });
}));

// El borrado definitivo es distinto de cancelar: no inicia ningún reembolso.
// Rechaza Stripe, pagos/referencias y SMTP incierto, y puede quedar pendiente
// de purga física con la reserva provisionalmente cancelada. Ver backend.
router.post('/admin/events/:eventId/orders/:orderId/delete/v1', privateNoStore, requireAdmin, route(async (req, res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), adminId = expectedAdmin(req);
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['confirmDelete', 'confirmDeleteAgain'].includes(k)) ||
      body.confirmDelete !== true || body.confirmDeleteAgain !== true) {
    throw new HttpError(400, 'Se requieren las dos confirmaciones expresas de borrado definitivo.');
  }
  const result = await deleteFamilyOrder(db, {
    eventId, orderId, adminId, checkAdmin: (conn, id) => checkLockedAdmin(conn, req, id),
  });
  if (!result.deleted) return res.status(202).json({ ok: false, orderId, deleted: false, purgePending: true,
    error: 'La reserva quedó cancelada, pero la purga física no está confirmada. Consulta las purgas y reintenta el borrado con administración.',
    warning: 'No se ha hecho ningún reembolso. Las copias de seguridad y réplicas pueden conservar datos.' });
  return res.json({ ok: true, orderId, deleted: true,
    warning: 'No se ha hecho ningún reembolso. Las copias de seguridad, réplicas y correos ya enviados pueden conservar datos.' });
}));

router.get('/admin/events/:id/attendees', privateNoStore, requireAdmin, route(async (req, res) => {
  const id = positiveId(req.params.id);
  const [events] = await db.execute('SELECT id FROM events WHERE id = ?', [id]);
  if (!events[0]) throw new HttpError(404, 'Evento no encontrado.');
  let rsvps;
  try {
    [rsvps] = await db.execute(`SELECT r.*, f.address, f.phone,
      d.adult_qty AS adultQty, d.child_qty AS childQty, d.guest_qty AS guestQty,
      (SELECT GROUP_CONCAT(u.name SEPARATOR ', ') FROM users u WHERE u.family_id = f.id) AS family_users
      FROM event_rsvps r JOIN families f ON f.id = r.family_id
      LEFT JOIN event_rsvp_details d ON d.rsvp_id = r.id AND r.attending = 1
      WHERE r.event_id = ? ORDER BY r.created_at DESC`, [id]);
  } catch (error) {
    if (!missingAttendanceTable(error)) throw error;
    [rsvps] = await db.execute(`SELECT r.*, f.address, f.phone, NULL AS adultQty, NULL AS childQty, NULL AS guestQty,
      (SELECT GROUP_CONCAT(u.name SEPARATOR ', ') FROM users u WHERE u.family_id = f.id) AS family_users
      FROM event_rsvps r JOIN families f ON f.id = r.family_id WHERE r.event_id = ? ORDER BY r.created_at DESC`, [id]);
  }
  let orders;
  try {
    [orders] = await db.execute(`SELECT t.*, f.address, f.phone,
      CASE WHEN t.status IN ('paid','needs_review') OR (t.status='pending' AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP())) THEN 1 ELSE 0 END AS occupies,
      m.adult_qty AS adultQty, m.child_qty AS childQty, m.member_price_cents AS memberPriceCents,
      m.guest_price_cents AS guestPriceCents, CASE WHEN m.order_id IS NULL THEN NULL ELSE 'manual' END AS orderMethod,
      p.method AS paymentMethod, p.destination AS paymentDestination,
      (SELECT GROUP_CONCAT(u.name SEPARATOR ', ') FROM users u WHERE u.family_id = f.id) AS family_users
      FROM ticket_orders t JOIN families f ON f.id = t.family_id LEFT JOIN event_manual_orders m ON m.order_id = t.id
      LEFT JOIN event_manual_payment_details p ON p.order_id = t.id
      WHERE t.event_id = ? ORDER BY t.created_at DESC`, [id]);
  } catch (error) {
    if (!(error?.code === 'ER_NO_SUCH_TABLE' && /^Table '[^']+\.event_manual_orders' doesn't exist$/i.test(error.sqlMessage || ''))) throw error;
    [orders] = await db.execute(`SELECT t.*, f.address, f.phone,
      CASE WHEN t.status IN ('paid','needs_review') OR (t.status='pending' AND (t.expires_at IS NULL OR t.expires_at > UTC_TIMESTAMP())) THEN 1 ELSE 0 END AS occupies,
      (SELECT GROUP_CONCAT(u.name SEPARATOR ', ') FROM users u WHERE u.family_id = f.id) AS family_users
      FROM ticket_orders t JOIN families f ON f.id = t.family_id WHERE t.event_id = ? ORDER BY t.created_at DESC`, [id]);
  }
  // Consultas independientes permiten conservar cada dato disponible si solo
  // falta una de las tablas nuevas. No se reconstruyen desgloses históricos.
  let detailRows, attemptRows, cardAttemptTrackingAvailable = true;
  try {
    [detailRows] = await db.execute(`SELECT d.order_id, d.adult_qty, d.child_qty, d.guest_qty
      FROM event_ticket_order_details d JOIN ticket_orders t ON t.id = d.order_id WHERE t.event_id = ?`, [id]);
  } catch (error) {
    if (!missingEventFeatureTable(error, 'event_ticket_order_details')) throw error;
    detailRows = [];
  }
  try {
    [attemptRows] = await db.execute(`SELECT a.order_id, a.event_id, a.family_id, a.state, a.review_reason,
      a.adult_qty, a.child_qty, a.guest_qty
      FROM event_card_attempts a JOIN ticket_orders t ON t.id = a.order_id WHERE t.event_id = ?`, [id]);
  } catch (error) {
    if (!missingEventFeatureTable(error, 'event_card_attempts')) throw error;
    attemptRows = []; cardAttemptTrackingAvailable = false;
  }
  const [stripePaymentRows] = await db.execute(`SELECT DISTINCT p.ticket_order_id AS order_id
    FROM payments p JOIN ticket_orders t ON t.id = p.ticket_order_id
    WHERE t.event_id = ? AND p.provider = 'stripe'`, [id]);
  const stripePaymentOrders = new Set(stripePaymentRows.map(row => String(row.order_id)));
  const uniqueByOrder = rows => {
    const result = new Map();
    for (const row of rows) {
      const key = String(row.order_id);
      if (result.has(key)) throw new Error('Registros de pedido incoherentes.');
      result.set(key, row);
    }
    return result;
  };
  const details = uniqueByOrder(detailRows), attempts = uniqueByOrder(attemptRows);
  let deliveryRows, deliveryTrackingAvailable = true;
  try {
    [deliveryRows] = await db.execute(`SELECT d.order_id, d.delivered, d.delivered_at, d.delivered_by
      FROM event_ticket_deliveries d JOIN ticket_orders t ON t.id = d.order_id WHERE t.event_id = ?`, [id]);
  } catch (error) {
    if (!missingEventFeatureTable(error, 'event_ticket_deliveries')) throw error;
    // Instalaciones históricas pueden seguir consultando asistentes. Una tabla
    // inexistente no permite certificar entregas: se expone la indisponibilidad.
    deliveryRows = []; deliveryTrackingAvailable = false;
  }
  const deliveries = new Map();
  for (const row of deliveryRows) {
    const key = String(row.order_id), flag = Number(row.delivered);
    if (deliveries.has(key) || ![0, 1].includes(flag) ||
        (flag === 1 ? row.delivered_at == null || row.delivered_by == null : row.delivered_at != null || row.delivered_by != null)) {
      throw new Error('Registro de entrega incoherente.');
    }
    deliveries.set(key, row);
  }
  orders = orders.map(order => {
    const delivery = deliveries.get(String(order.id));
    const ticketsDelivered = delivery == null ? null : Number(delivery.delivered) === 1;
    const detail = details.get(String(order.id)), attempt = attempts.get(String(order.id));
    const stripeEvidence = Boolean(attempt || order.stripe_session_id != null || stripePaymentOrders.has(String(order.id)));
    const methodMismatch = Boolean((attempt && (String(attempt.event_id) !== String(order.event_id) || String(attempt.family_id) !== String(order.family_id))) || (stripeEvidence && order.orderMethod === 'manual'));
    const quantitiesMatch = row => Number(row.adult_qty) + Number(row.child_qty) === Number(order.member_qty) && Number(row.guest_qty) === Number(order.guest_qty);
    const detailMismatch = Boolean(attempt && (!quantitiesMatch(attempt) || (detail && (!quantitiesMatch(detail) ||
      ['adult_qty', 'child_qty', 'guest_qty'].some(key => Number(attempt[key]) !== Number(detail[key]))))));
    const manualSnapshotValid = order.orderMethod === 'manual' && !stripeEvidence && ['transfer', 'bizum'].includes(order.paymentMethod) &&
      typeof order.paymentDestination === 'string' && (order.paymentMethod !== 'bizum' || Boolean(order.paymentDestination.trim()));
    // El intento guarda cantidades explícitas; no se extrapolan a pedidos
    // anteriores sin intento ni se mezclan registros de identidad incoherente.
    const known = detail || (attempt && !methodMismatch ? attempt : null);
    return { ...order,
      // El desglose manual previo sigue disponible si no hay fila compartida.
      adultQty: known ? known.adult_qty : !attempt ? order.adultQty ?? null : null,
      childQty: known ? known.child_qty : !attempt ? order.childQty ?? null : null,
      guestQty: known ? known.guest_qty : order.guest_qty,
      // La evidencia de tarjeta prevalece aunque haya datos manuales contradictorios.
      orderMethod: stripeEvidence ? 'card' : order.orderMethod === 'manual' ? 'manual' : null,
      paymentMethod: manualSnapshotValid ? order.paymentMethod : null,
      paymentDestination: manualSnapshotValid ? order.paymentDestination : null,
      cardAttemptState: attempt?.state ?? null, cardAttemptReason: attempt?.review_reason ?? null,
      cardAttemptMismatch: methodMismatch || detailMismatch,
      ticketsDelivered, deliveredAt: ticketsDelivered ? delivery.delivered_at : null };
  });
  res.json({ ok: true, rsvps, orders, deliveryTrackingAvailable, cardAttemptTrackingAvailable });
}));

export default router;
