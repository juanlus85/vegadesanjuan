import { createCheckoutReference, HttpError, integer, madridDateTime, positiveId } from './stripe.js';
import { assertEventCardSchema, eventCardTransaction, isUuid } from './event-card-config.js';

const MAX = 4294967295;
const changed = () => new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; actualiza la página.');

// El llamante YA tiene events.id FOR UPDATE. Todos los escritores públicos y
// familiares deben tomar ese mismo lock antes de leer o cambiar ocupación.
// Las lecturas bloqueantes son actuales también bajo REPEATABLE READ; una suma
// consistente podría usar una instantánea tomada antes de esperar al evento.
export async function eventOccupancy(conn, eventId) {
  try {
    await conn.execute('SELECT event_id, status, adult_qty, child_qty, guest_qty FROM public_event_orders LIMIT 0 FOR UPDATE');
    const [tables] = await conn.execute("SELECT TABLE_TYPE, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'public_event_orders'");
    if (tables.length !== 1 || tables[0].TABLE_TYPE !== 'BASE TABLE' || String(tables[0].ENGINE).toLowerCase() !== 'innodb') throw new Error();
    const [tickets] = await conn.execute(`SELECT member_qty, guest_qty FROM ticket_orders WHERE event_id = ?
      AND (status IN ('paid','needs_review') OR (status = 'pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP()))) FOR UPDATE`, [eventId]);
    const [publicOrders] = await conn.execute(`SELECT status, adult_qty, child_qty, guest_qty FROM public_event_orders
      WHERE event_id = ? FOR UPDATE`, [eventId]);
    let total = 0n;
    const add = value => {
      if (!/^(0|[1-9][0-9]*)$/.test(String(value))) throw new Error();
      total += BigInt(value);
    };
    for (const row of tickets) { add(row.member_qty); add(row.guest_qty); }
    for (const row of publicOrders) {
      if (!['pending', 'paid', 'needs_review', 'cancelled'].includes(row.status)) throw new Error();
      if (row.status !== 'cancelled') { add(row.adult_qty); add(row.child_qty); add(row.guest_qty); }
    }
    return total;
  } catch {
    // La ausencia o incompatibilidad del esquema público nunca significa cero.
    throw new HttpError(503, 'El aforo público requiere una migración y revisión coordinadas.');
  }
}
export function identityFrom(req) {
  const userId = positiveId(req.session?.userId), familyId = positiveId(req.session?.familyId);
  if (positiveId(req.get('X-Expected-User-Id')) !== userId || positiveId(req.get('X-Expected-Family-Id')) !== familyId) throw changed();
  return { userId, familyId, role: req.session.role };
}
export function parseOrder(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(k => !['requestKey','adultQty','childQty','guestQty','expectedMemberPriceCents','expectedGuestPriceCents'].includes(k))) throw new HttpError(400, 'Datos del pedido no válidos.');
  if (!isUuid(body.requestKey)) throw new HttpError(400, 'Clave del pedido no válida.');
  const adultQty = integer(body.adultQty, 'La cantidad de adultos', 0, MAX);
  const childQty = integer(body.childQty, 'La cantidad de niños', 0, MAX);
  const guestQty = integer(body.guestQty, 'La cantidad de invitados', 0, MAX);
  if (adultQty + childQty + guestQty < 1 || adultQty + childQty > MAX || adultQty + childQty + guestQty > MAX) throw new HttpError(400, 'Selecciona cantidades válidas.');
  return { requestKey: body.requestKey, adultQty, childQty, guestQty,
    expectedMemberPriceCents: integer(body.expectedMemberPriceCents, 'El precio familiar esperado', 0, MAX),
    expectedGuestPriceCents: integer(body.expectedGuestPriceCents, 'El precio de invitado esperado', 0, MAX) };
}
export async function lockContext(conn, eventId, familyId, userId) {
  const [events] = await conn.execute('SELECT *, DATE_FORMAT(starts_at, \'%Y-%m-%d %H:%i:%s\') AS starts_local FROM events WHERE id = ? FOR UPDATE', [eventId]);
  if (events.length !== 1) throw new HttpError(404, 'Evento no encontrado.');
  const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [familyId]);
  if (families.length !== 1) throw new HttpError(403, 'Familia no disponible.');
  const [users] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [userId]);
  return { event: events[0], family: families[0], user: users[0] || null };
}
export function checkIdentity(context, identity, req, active = true) {
  const u = context.user;
  if (!u || Number(u.id) !== identity.userId || Number(u.family_id) !== identity.familyId || Number(u.active) !== 1 ||
      u.role !== identity.role || Number(req.session.userId) !== identity.userId || Number(req.session.familyId) !== identity.familyId || req.session.role !== identity.role) throw changed();
  if (active && context.family.status !== 'active') throw new HttpError(403, 'La unidad familiar debe estar activa.');
}
export async function upcoming(conn, eventId, now = new Date()) {
  const local = madridDateTime(now);
  const [rows] = await conn.execute('SELECT DATE_FORMAT(starts_at, \'%Y-%m-%d %H:%i:%s\') AS starts_local, (starts_at > ?) AS upcoming FROM events WHERE id = ? FOR UPDATE', [local, eventId]);
  const repeated = madridDateTime(new Date(now.getTime() - 3600000)) === local;
  return rows.length === 1 && Number(rows[0].upcoming) === 1 && !(repeated && String(rows[0].starts_local).slice(0,13) === local.slice(0,13));
}
// starts_at es DATETIME civil, no un instante UTC. Se prueban los desplazamientos
// de Madrid alrededor de esa fecha y se exige exactamente un instante que, al
// volver a Madrid, produzca la misma hora (cero = hueco, dos = repetida).
function uniqueMadridCivilTime(local, zone) {
  if (typeof local !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(local)) return false;
  const iso = local.replace(' ', 'T');
  const civil = Date.parse(`${iso}Z`); // solo sirve como representación numérica de los campos civiles
  if (!Number.isFinite(civil) || new Date(civil).toISOString().slice(0, 19) !== iso) return false;
  const offsets = new Set();
  // En los datos IANA de Europe/Madrid los cambios están separados más de seis
  // horas. Muestrear a ambos lados recoge también desplazamientos históricos con segundos.
  for (let hours = -48; hours <= 48; hours += 6) {
    const name = zone.formatToParts(new Date(civil + hours * 3600000)).find(part => part.type === 'timeZoneName')?.value;
    const match = /^GMT(?:([+-])(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?)?$/.exec(name || '');
    if (!match || Number(match[3] || 0) > 59 || Number(match[4] || 0) > 59) return false;
    const seconds = Number(match[2] || 0) * 3600 + Number(match[3] || 0) * 60 + Number(match[4] || 0);
    offsets.add((match[1] === '-' ? -1 : 1) * seconds * 1000);
  }
  let matches = 0;
  for (const offset of offsets) {
    if (madridDateTime(new Date(civil - offset)) === local) matches++;
  }
  return matches === 1;
}
// Checkout dura 35 minutos; exigir otros 15 de margen. Si el margen cruza un
// cambio de hora o la hora civil del evento no es única, se rechaza.
export async function cardCheckoutTimeAllowed(conn, eventId, now = new Date()) {
  const horizon = new Date(now.getTime() + 50 * 60 * 1000);
  const zone = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Madrid', timeZoneName: 'shortOffset' });
  const offset = d => zone.formatToParts(d).find(part => part.type === 'timeZoneName')?.value;
  if (!offset(now) || offset(now) !== offset(horizon) || !await upcoming(conn, eventId, now)) return false;
  const [rows] = await conn.execute('SELECT DATE_FORMAT(starts_at, \'%Y-%m-%d %H:%i:%s\') AS starts_local, (starts_at > ?) AS allowed FROM events WHERE id = ? FOR UPDATE', [madridDateTime(horizon), eventId]);
  return rows.length === 1 && Number(rows[0].allowed) === 1 && uniqueMadridCivilTime(rows[0].starts_local, zone);
}
export function publicOrder(row) {
  return { id: Number(row.order_id), eventId: Number(row.event_id), requestKey: row.request_key,
    adultQty: Number(row.adult_qty), childQty: Number(row.child_qty), guestQty: Number(row.guest_qty),
    memberPriceCents: Number(row.member_price_cents), guestPriceCents: Number(row.guest_price_cents), amountCents: Number(row.amount_cents),
    state: row.state, orderStatus: row.order_status, reviewReason: row.review_reason || null,
    url: row.state === 'open' && row.order_status === 'pending' ? row.checkout_url : null };
}
export async function readAttempt(conn, family, requestKey, lock = false) {
  const [rows] = await conn.execute(`SELECT a.*, t.status AS order_status FROM event_card_attempts a JOIN ticket_orders t ON t.id = a.order_id AND t.family_id = a.family_id
    WHERE a.family_id = ? AND a.request_key = ?${lock ? ' FOR UPDATE' : ''}`, [family, requestKey]);
  if (rows.length > 1) throw new Error('Solicitud duplicada.');
  return rows[0] || null;
}
function sameOrder(row, eventId, input) {
  return Number(row.event_id) === eventId && Number(row.adult_qty) === input.adultQty && Number(row.child_qty) === input.childQty &&
    Number(row.guest_qty) === input.guestQty && Number(row.member_price_cents) === input.expectedMemberPriceCents && Number(row.guest_price_cents) === input.expectedGuestPriceCents;
}
export async function createReservation(pool, req, eventId, identity, input, mode, notices) {
  let queued = false;
  try {
    return await eventCardTransaction(pool, async conn => {
      await assertEventCardSchema(conn);
      const ctx = await lockContext(conn, eventId, identity.familyId, identity.userId);
      checkIdentity(ctx, identity, req, false);
      if (identity.role !== 'member') throw new HttpError(403, 'El pago de entradas solo está disponible para socios.');
      const prior = await readAttempt(conn, identity.familyId, input.requestKey, true);
      if (prior) {
        if (!sameOrder(prior, eventId, input)) throw new HttpError(409, 'Esta clave corresponde a otro pedido.');
        return { replay: true, order: publicOrder(prior) };
      }
      if (ctx.family.status !== 'active') throw new HttpError(403, 'La unidad familiar debe estar activa.');
      const event = ctx.event;
      if (Number(event.published) !== 1) throw new HttpError(404, 'Evento no encontrado.');
      if (Number(event.tickets_enabled) !== 1 || Number(event.price_confirmed) !== 1) throw new HttpError(422, 'La venta o los precios todavía no están confirmados.');
      const [open] = await conn.execute(`SELECT id FROM ticket_orders WHERE event_id = ? AND family_id = ? AND
        (status = 'pending' OR status = 'needs_review') LIMIT 1 FOR UPDATE`, [eventId, identity.familyId]);
      if (open.length) throw new HttpError(409, 'Ya hay un pedido pendiente o en revisión para este evento; consulta su estado.');
      const memberPrice = Number(event.member_price_cents), guestPrice = Number(event.guest_price_cents);
      if (memberPrice !== input.expectedMemberPriceCents || guestPrice !== input.expectedGuestPriceCents) throw new HttpError(422, 'Los precios han cambiado. Actualiza y revisa el importe.');
      const members = input.adultQty + input.childQty, total = members * memberPrice + input.guestQty * guestPrice;
      if (!Number.isSafeInteger(total) || total < 50 || total > 99999999) throw new HttpError(422, 'El importe no permite un pago con tarjeta.');
      const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [identity.familyId]);
      const [booked] = await conn.execute(`SELECT COALESCE(SUM(member_qty), 0) AS n FROM ticket_orders WHERE event_id = ? AND family_id = ?
        AND (status IN ('paid','needs_review') OR (status='pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())))`, [eventId, identity.familyId]);
      if (Number(booked[0].n) + members > Number(limits[0].n)) throw new HttpError(422, 'Superas el límite familiar incluyendo pedidos pendientes o en revisión.');
      const occupied = await eventOccupancy(conn, eventId);
      if (event.capacity != null && occupied + BigInt(members + input.guestQty) > BigInt(event.capacity)) throw new HttpError(422, 'No quedan suficientes plazas.');
      if (!await cardCheckoutTimeAllowed(conn, eventId)) throw new HttpError(409, 'El pago con tarjeta debe iniciarse con al menos 50 minutos de antelación al evento.');
      const [insert] = await conn.execute(`INSERT INTO ticket_orders (event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at)
        VALUES (?,?,?,?,?,'pending',NULL)`, [eventId, identity.familyId, members, input.guestQty, total]);
      const orderId = positiveId(insert.insertId), reference = createCheckoutReference();
      await conn.execute('INSERT INTO event_ticket_deliveries (order_id,delivered,delivered_at,delivered_by) VALUES (?,0,NULL,NULL)', [orderId]);
      await conn.execute('INSERT INTO event_ticket_order_details (order_id,adult_qty,child_qty,guest_qty) VALUES (?,?,?,?)', [orderId,input.adultQty,input.childQty,input.guestQty]);
      await conn.execute(`INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,
        member_price_cents,guest_price_cents,amount_cents,state,created_at_utc,updated_at_utc)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'created',UTC_TIMESTAMP(),UTC_TIMESTAMP())`,
      [orderId,eventId,identity.familyId,identity.userId,input.requestKey,reference,mode,input.adultQty,input.childQty,input.guestQty,memberPrice,guestPrice,total]);
      await notices.enqueueEventNotice(conn, { eventId, orderId, familyId: identity.familyId, userId: identity.userId, kind: 'pending' });
      queued = true;
      return { replay: false, orderId, reference, eventTitle: event.title, amount: total };
    });
  } finally { if (queued) Promise.resolve().then(() => notices.kickEventNotices()).catch(() => {}); }
}
export async function getOrderStatus(pool, req, eventId, identity, requestKey) {
  if (!isUuid(requestKey)) throw new HttpError(400, 'Clave del pedido no válida.');
  return eventCardTransaction(pool, async conn => {
    await assertEventCardSchema(conn);
    const ctx = await lockContext(conn, eventId, identity.familyId, identity.userId);
    checkIdentity(ctx, identity, req, false);
    const row = await readAttempt(conn, identity.familyId, requestKey, true);
    if (!row || Number(row.event_id) !== eventId) throw new HttpError(404, 'Pedido no encontrado.');
    const order = publicOrder(row);
    if (identity.role !== 'member') order.url = null;
    return order;
  });
}
