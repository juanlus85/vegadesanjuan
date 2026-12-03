import { createHash } from 'node:crypto';
import db from './db.js';
import { getSettings, isEmail, mailConfigured, sendMail, validateSetting } from './mail.js';
import { eventEmailHtml } from './event-email-format.js';
import { HttpError } from './stripe.js';

// Contrato: el llamante mantiene abierta la MISMA transacción que crea el
// pedido o lo cambia a paid, y sigue el orden evento → familia → cuenta → pedido.
// Llamar a kickEventNotices solo tras COMMIT. En enqueue no se inicia SMTP.
// accepted es aceptación SMTP, no entrega. No se reintentan automáticamente
// resultados inciertos, rechazados, en revisión ni procesos caídos en sending.
// El aviso pending describe un estado histórico incluso si ya se ha pagado.
// Para cada pedido se terminan los pending antes de iniciar los confirmed, salvo
// los marcados para revisión/unknown/superseded; SMTP no garantiza orden de entrega.
const migrationMessage = 'Los avisos de eventos requieren migración; consulta con administración.';
const subjectOf = kind => kind === 'pending' ? 'Reserva pendiente' : 'Pedido confirmado';
const idOK = id => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
  (typeof id === 'string' && /^[1-9][0-9]*$/.test(id) && BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER));
const safeLine = value => String(value ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').slice(0, 255);
const mailKey = address => createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
const sameId = (a, b) => a != null && b != null && String(a) === String(b);

// Las fechas de eventos son horas civiles locales, no instantes UTC.
function eventDate(value) {
  const raw = String(value ?? '');
  const parts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
  if (!parts) return safeLine(raw);
  const [, year, month, day, hour, minute, second] = parts;
  return `${day}/${month}/${year}${hour === '00' && minute === '00' && second === '00' ? '' : ` ${hour}:${minute} h`}`;
}

// Mismas reglas que public-cartero-notices.js, pero la falta de origen no
// puede impedir la creación de un pedido familiar ni de su instantánea.
function eventLink(eventId) {
  const value = process.env.APP_ORIGIN;
  try {
    const u = new URL(value);
    if (u.origin !== value.replace(/\/$/, '') || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) return null;
    return `${u.origin}/eventos/${eventId}`;
  } catch { return null; }
}

function bodyFor(order, family, contact, comments, kind, extra) {
  const message = String(extra ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ');
  const payment = order.payment_method === 'transfer' || order.payment_method === 'bizum' ? [
    `Método del pedido: ${order.payment_method === 'transfer' ? 'Transferencia' : 'Bizum'}`,
    `Destino del pedido: ${order.payment_destination ? safeLine(order.payment_destination) : 'No consta (histórico)'}`,
    ...(order.payment_method === 'transfer' && order.payment_destination === 'ES22 0081 0265 9800 0147 6850' ? ['Titular: ASOC DE VECINOS VEGA DE SAN JUAN'] : []),
  ] : [];
  // La dirección se almacena como UNA cadena completa: conserva urbanización,
  // calle, número, bloque, piso y letra cuando se declararon, sin inferirlos ni
  // truncar pares Unicode: VARCHAR(255) cuenta caracteres, no unidades UTF-16.
  const address = String(family.address || 'No consta').replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ');
  const link = eventLink(order.event_id);
  return [
    ...(message ? [message, ''] : []),
    'DETALLES DE LA RESERVA',
    `Evento: ${safeLine(order.title)}`,
    `Fecha: ${eventDate(order.starts_at)}`,
    `Lugar: ${safeLine(order.location || 'Por confirmar')}`,
    `Pedido nº: ${order.id}`,
    `Estado en el momento del aviso: ${kind === 'pending' ? 'Pendiente de confirmación del pago' : 'Confirmado (pago confirmado)'}`,
    ...(kind === 'confirmed' ? ['Debes mostrar este correo en el evento para recibir las entradas.'] : []),
    `Socios: ${order.member_qty}`,
    `Invitados: ${order.guest_qty}`,
    `Importe: ${(Number(order.amount_cents) / 100).toFixed(2).replace('.', ',')} €`,
    ...payment,
    '',
    'Datos familiares:',
    `Nombre: ${safeLine(contact?.name || 'No consta')}`,
    `Correo: ${safeLine(contact?.email || 'No consta')}`,
    `Teléfono: ${safeLine(family.phone || 'No consta')}`,
    `Dirección completa: ${address}`,
    ...(comments ? [`Comentarios: ${String(comments).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ').slice(0, 2000)}`] : []),
    ...(link ? ['', `Ver el evento: ${link}`] : []),
  ].join('\n');
}

async function accountFor(conn, id, familyId) {
  if (!id) return null;
  // Una lectura bloqueante es actual también bajo REPEATABLE READ; una lectura
  // consistente normal podría devolver la dirección anterior de la transacción.
  const [rows] = await conn.execute('SELECT id, family_id, role, active, name, email FROM users WHERE id = ? FOR UPDATE', [id]);
  const u = rows[0];
  return rows.length === 1 && sameId(u.family_id, familyId) && Number(u.active) === 1 &&
    ['member', 'admin'].includes(u.role) ? u : null;
}

async function findCreator(conn, orderId, familyId) {
  // También esta lectura debe ser actual, aunque la transacción del llamante ya
  // tuviera una instantánea REPEATABLE READ anterior a la creación del aviso.
  const [snapshots] = await conn.execute("SELECT recipient_user_id, recipient_email FROM event_notice_outbox WHERE order_id = ? AND kind = 'pending' AND recipient_role = 'member' FOR UPDATE", [orderId]);
  // Quien sube un justificante no demuestra ser quien hizo la reserva. Para
  // históricos sin instantánea del creador no se infiere una identidad.
  if (snapshots.length !== 1 || snapshots[0].recipient_user_id == null) return null;
  const saved = snapshots[0];
  const current = await accountFor(conn, saved.recipient_user_id, familyId);
  const unchanged = current && typeof current.email === 'string' && typeof saved.recipient_email === 'string' &&
    current.email === saved.recipient_email;
  // Conservar el destinatario histórico para decidir el envío; el cuerpo de
  // organización puede reflejar el contacto actual si sigue en esta familia.
  return { id: saved.recipient_user_id, email: saved.recipient_email,
    name: current?.name ?? null, currentEmail: current?.email ?? null,
    issue: unchanged ? null : 'creator_account_changed' };
}

export async function enqueueEventNotice(conn, { eventId, orderId, familyId, userId, kind }) {
  if (!conn || !['pending', 'confirmed'].includes(kind) || ![eventId, orderId, familyId].every(idOK) ||
      (kind === 'pending' ? !idOK(userId) : userId != null)) throw new Error('Datos de aviso de evento no válidos.');
  try {
    // Además de comprobar existencia, retiene MDL hasta el fin de la transacción.
    await conn.execute('SELECT order_id, delivered, delivered_at, delivered_by FROM event_ticket_deliveries LIMIT 0');
    // Los llamantes ya bloquean evento y familia antes de pedido. Repetirlo es
    // inocuo y preserva ese orden para invocaciones directas transaccionales.
    await conn.execute('SELECT id FROM events WHERE id = ? FOR UPDATE', [eventId]);
    const [families] = await conn.execute('SELECT id, address, phone FROM families WHERE id = ? FOR UPDATE', [familyId]);
    if (families.length !== 1) throw new Error('La familia del aviso no existe.');
    const memberForPending = kind === 'pending' ? await accountFor(conn, userId, familyId) : null;
    const [orders] = await conn.execute(`SELECT o.id, o.family_id, o.event_id, o.status, o.member_qty, o.guest_qty, o.amount_cents,
      e.title, e.location, DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at,
      CASE WHEN m.order_id IS NOT NULL AND a.order_id IS NULL AND o.stripe_session_id IS NULL AND NOT EXISTS
        (SELECT 1 FROM payments sp WHERE sp.ticket_order_id = o.id AND sp.provider = 'stripe') THEN p.method ELSE NULL END AS payment_method,
      CASE WHEN m.order_id IS NOT NULL AND a.order_id IS NULL AND o.stripe_session_id IS NULL AND NOT EXISTS
        (SELECT 1 FROM payments sp WHERE sp.ticket_order_id = o.id AND sp.provider = 'stripe') THEN p.destination ELSE NULL END AS payment_destination
      FROM ticket_orders o JOIN events e ON e.id = o.event_id
      LEFT JOIN event_manual_orders m ON m.order_id = o.id AND m.family_id = o.family_id
      LEFT JOIN event_card_attempts a ON a.order_id = o.id
      LEFT JOIN event_manual_payment_details p ON p.order_id = o.id WHERE o.id = ? FOR UPDATE`, [orderId]);
    const order = orders[0];
    if (orders.length !== 1 || String(order.event_id) !== String(eventId) || String(order.family_id) !== String(familyId) ||
        order.status !== (kind === 'pending' ? 'pending' : 'paid')) throw new Error('El pedido no coincide con el aviso.');
    const [templates] = await conn.execute('SELECT pending_text, confirmed_text FROM event_notification_templates WHERE event_id = ?', [eventId]);
    // El bloqueo del pedido serializa llamadas; replay no añade destinatarios de
    // ajustes posteriores ni reactiva estados inciertos o pendientes de revisión.
    const [existing] = await conn.execute('SELECT id FROM event_notice_outbox WHERE order_id = ? AND kind = ? LIMIT 1 FOR UPDATE', [orderId, kind]);
    if (existing.length) return;
    if (kind === 'pending' && !memberForPending) throw new Error('El creador del pedido no coincide con la familia.');
    const settings = await getSettings(conn);
    const configured = mailConfigured(settings, false);
    const member = kind === 'pending' ? memberForPending : await findCreator(conn, orderId, familyId);
    let comments = '';
    try {
      const [details] = await conn.execute('SELECT comments FROM family_registration_details WHERE family_id = ? FOR UPDATE', [familyId]);
      if (details.length > 1) throw new Error('Datos familiares incoherentes.');
      comments = details[0]?.comments || '';
    } catch (error) {
      if (!(error?.code === 'ER_NO_SUCH_TABLE' && /^Table '[^']+\.family_registration_details' doesn't exist$/i.test(error.sqlMessage || ''))) throw error;
    }
    // Si el creador histórico no puede identificarse, no inventar su identidad.
    const contact = kind === 'pending' ? memberForPending : member?.currentEmail ? { name: member.name, email: member.currentEmail } : null;
    const body = bodyFor(order, families[0], contact, comments, kind, templates[0]?.[kind === 'pending' ? 'pending_text' : 'confirmed_text'] || '');
    const recipients = [{ role: 'member', key: 'member', userId: member?.id ?? null,
      address: member && isEmail(member.email) ? member.email : null,
      reason: member ? (member.issue || 'member_email_missing') : 'creator_unknown', issue: member?.issue }];
    {
      let addresses = [];
      try {
        const value = validateSetting('contactRecipients', settings.contactRecipients || '');
        if (value) addresses = value.split(',').map(x => x.trim());
      } catch { /* Ajustes corruptos: revisión, nunca enviar a una dirección inventada. */ }
      if (!addresses.length) recipients.push({ role: 'organization', key: 'organization:missing', address: null, reason: 'organization_missing' });
      for (const address of addresses) {
        if (recipients.some(r => r.address && r.address.toLowerCase() === address.toLowerCase())) continue;
        recipients.push({ role: 'organization', key: `organization:${mailKey(address)}`, address });
      }
    }
    for (const recipient of recipients) {
      const reason = recipient.issue || (!recipient.address ? recipient.reason : !configured ? 'smtp_not_configured' : null);
      await conn.execute(`INSERT INTO event_notice_outbox
        (event_id, order_id, family_id, recipient_user_id, kind, recipient_role, recipient_key, recipient_email, subject, body, state, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [eventId, orderId, familyId, recipient.userId ?? null, kind, recipient.role, recipient.key, recipient.address,
        subjectOf(kind), body, reason ? 'needs_review' : 'queued', reason]);
    }
  } catch (error) {
    if (['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error?.code)) {
      const result = new HttpError(503, migrationMessage);
      result.code = 'EVENT_NOTICE_MIGRATION_REQUIRED';
      throw result;
    }
    throw error;
  }
}

// Las referencias se leen sin bloqueo solo para determinar el orden de locks;
// tras bloquear se vuelve a comprobar toda la fila, sin confiar en esa lectura.
async function lockNotice(conn, candidate, withAccount) {
  const [families] = await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [candidate.family_id]);
  const account = withAccount && candidate.recipient_role === 'member'
    ? await accountFor(conn, candidate.recipient_user_id, candidate.family_id) : null;
  const [orders] = await conn.execute(`SELECT id, event_id, family_id, status,
    (expires_at IS NULL OR expires_at > UTC_TIMESTAMP()) AS live FROM ticket_orders WHERE id = ? FOR UPDATE`, [candidate.order_id]);
  const [notices] = await conn.execute('SELECT * FROM event_notice_outbox WHERE id = ? FOR UPDATE', [candidate.id]);
  const notice = notices[0], order = orders[0], family = families[0];
  const same = notices.length === 1 && sameId(notice.family_id, candidate.family_id) &&
    sameId(notice.order_id, candidate.order_id) && sameId(notice.event_id, candidate.event_id) &&
    notice.recipient_role === candidate.recipient_role &&
    (notice.recipient_user_id == null ? candidate.recipient_user_id == null : sameId(notice.recipient_user_id, candidate.recipient_user_id));
  return { family, account, order, notice, same };
}
function orderAllows(notice, order) {
  if (!order || !sameId(order.family_id, notice.family_id) || !sameId(order.event_id, notice.event_id)) return false;
  return notice.kind === 'pending'
    ? order.status === 'paid' || (order.status === 'pending' && Number(order.live) === 1)
    : notice.kind === 'confirmed' && order.status === 'paid';
}
async function finishWithoutMail(conn, id, state, reason) {
  await conn.execute('UPDATE event_notice_outbox SET state=?, reason=?, completed_at=UTC_TIMESTAMP() WHERE id=?', [state, reason, id]);
}

async function claimNotice(candidate) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // familia → pedido → outbox, igual que las operaciones de pedidos. La
    // segunda transacción añade cuenta entre familia y pedido antes del SMTP.
    const { order, notice, same } = await lockNotice(conn, candidate, false);
    if (!same || notice.state !== 'queued') { await conn.commit(); return false; }
    if (!orderAllows(notice, order)) {
      await finishWithoutMail(conn, notice.id, 'superseded', 'order_state_changed');
      await conn.commit(); return false;
    }
    if (notice.kind === 'confirmed') {
      const [earlier] = await conn.execute("SELECT id FROM event_notice_outbox WHERE order_id=? AND kind='pending' AND state IN ('queued','sending') LIMIT 1 FOR UPDATE", [notice.order_id]);
      if (earlier.length) { await conn.commit(); return false; }
    }
    await conn.execute("UPDATE event_notice_outbox SET state='sending', claimed_at=UTC_TIMESTAMP(), attempts=attempts+1 WHERE id=?", [notice.id]);
    // La reclamación es duradera ANTES de iniciar SMTP: nunca se reenvía una
    // posible entrega si el proceso o la actualización final fallan.
    await conn.commit();
    return true;
  } catch (error) {
    try { await conn.rollback(); } catch {}
    throw error;
  } finally { conn.release(); }
}

async function transmitNotice(candidate, settings) {
  const conn = await db.getConnection();
  let delivery = null;
  try {
    await conn.beginTransaction();
    // No mantener un bloqueo de cuenta mientras se obtiene configuración ni
    // durante toda la red SMTP. Orden: familia → cuenta → pedido → outbox.
    const { family, account, order, notice, same } = await lockNotice(conn, candidate, true);
    if (!same || notice.state !== 'sending') { await conn.commit(); return; }
    if (!orderAllows(notice, order)) {
      await finishWithoutMail(conn, notice.id, 'superseded', 'order_state_changed');
    } else if (notice.recipient_role === 'member' && (!family || !['pending', 'active'].includes(family.status) ||
        !account || typeof account.email !== 'string' || account.email !== notice.recipient_email)) {
      await finishWithoutMail(conn, notice.id, 'needs_review', 'creator_account_changed');
    } else if (!isEmail(notice.recipient_email) || !mailConfigured(settings, false)) {
      await finishWithoutMail(conn, notice.id, 'needs_review', 'smtp_or_recipient_missing');
    } else {
      // sendMail invoca el transporte antes de su primer await. Iniciarlo con
      // los locks aún retenidos minimiza la ventana de carrera: después de
      // iniciado, un cambio de cuenta, cancelación o fallo de COMMIT no puede
      // retirar SMTP ni demostrar que no se entregó. Nunca se reintenta.
      delivery = sendMail({ to: notice.recipient_email, subject: notice.subject, text: notice.body,
        html: eventEmailHtml({ subject: notice.subject, text: notice.body }), settings }).then(
        result => result.deliveries?.[0]?.status === 'accepted' ? { state: 'accepted', reason: null }
          : result.deliveries?.[0]?.status === 'rejected' ? { state: 'rejected', reason: 'smtp_rejected' }
            : { state: 'unknown', reason: 'smtp_uncertain' },
        error => error?.deliveries?.[0]?.status === 'rejected' ? { state: 'rejected', reason: 'smtp_rejected' }
          : { state: 'unknown', reason: 'smtp_uncertain' });
    }
    await conn.commit();
  } catch (error) {
    try { await conn.rollback(); } catch {}
    // Si SMTP ya comenzó, su resultado sigue siendo relevante aunque fallara
    // COMMIT. La reclamación previa permanece y jamás se vuelve a transmitir.
    if (!delivery) throw error;
  } finally { conn.release(); }
  if (delivery) {
    const { state, reason } = await delivery;
    await db.execute("UPDATE event_notice_outbox SET state=?, reason=?, completed_at=UTC_TIMESTAMP() WHERE id=? AND state='sending'", [state, reason, candidate.id]);
  }
}

let started = false, busy = false, pendingKick = false, timer;
async function processQueue() {
  if (busy) { pendingKick = true; return; }
  busy = true;
  try {
    // No se reenvía jamás el trabajo abandonado. El plazo es solo para que
    // administración pueda detectar procesos caídos; puede incluir uno lento.
    await db.execute("UPDATE event_notice_outbox SET state='unknown', reason='abandoned_sending', completed_at=UTC_TIMESTAMP() WHERE state='sending' AND claimed_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE");
    // Cota para no monopolizar el proceso; el temporizador recoge el resto.
    let exhausted = true;
    for (let i = 0; i < 50; i++) {
      const [rows] = await db.execute(`SELECT n.id, n.event_id, n.order_id, n.family_id, n.recipient_user_id, n.recipient_role
        FROM event_notice_outbox n WHERE n.state='queued' AND (n.kind <> 'confirmed' OR NOT EXISTS
          (SELECT 1 FROM event_notice_outbox p WHERE p.order_id=n.order_id AND p.kind='pending' AND p.state IN ('queued','sending')))
        ORDER BY n.id LIMIT 1`);
      if (!rows.length) { exhausted = false; break; }
      const candidate = rows[0];
      if (!await claimNotice(candidate)) continue;
      // La configuración se obtiene fuera de los bloqueos de identidad.
      const settings = await getSettings();
      await transmitNotice(candidate, settings);
    }
    // Si se alcanzó la cota, ceder el turno y continuar sin esperar 30 s. Esto
    // también cubre varios intentos de reclamar la misma fila por dos workers.
    if (exhausted) pendingKick = true;
  } catch {
    // No registrar mensajes SQL, SMTP, direcciones, ni contraseñas.
    console.error('Avisos de eventos: worker no disponible; revisar migración y configuración.');
  } finally {
    busy = false;
    if (pendingKick) { pendingKick = false; kickEventNotices(); }
  }
}

// Son solo señales locales: los demás procesos tienen su propio temporizador.
export function kickEventNotices() {
  if (!started) return;
  const immediate = setImmediate(() => { void processQueue(); });
  immediate.unref();
}
export function startEventNoticeWorker() {
  if (started) return timer;
  started = true;
  timer = setInterval(kickEventNotices, 30000);
  timer.unref();
  kickEventNotices();
  return timer;
}
