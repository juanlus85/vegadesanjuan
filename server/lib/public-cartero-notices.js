import { createHash } from 'node:crypto';
import db from './db.js';
import { getSettings, isEmail, mailConfigured, sendMail, validateSetting } from './mail.js';
import { eventEmailHtml } from './event-email-format.js';

// Se llama dentro de la MISMA transacción que inserta o confirma el pedido.
// Los textos son instantáneas históricas; nunca se adjunta el justificante.
function line(value) { return String(value ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').slice(0, 4000); }
function field(label, value) {
  const safe = line(value);
  return safe.trim() ? `${label}: ${safe}` : null;
}
function eventDate(value) {
  if (value == null || !String(value).trim()) return '';
  // DATE_FORMAT entrega componentes locales del evento, no un instante UTC.
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(value));
  const months = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  if (!match || !months[Number(match[2]) - 1]) return line(String(value).replace(/ 00:00:00$/, ''));
  const [, year, month, day, hour, minute, second] = match;
  const date = `${Number(day)} de ${months[Number(month) - 1]} de ${year}`;
  if (hour === '00' && minute === '00' && second === '00') return date;
  return `${date} a las ${hour}:${minute}${second === '00' ? '' : `:${second}`}`;
}
function site() {
  const value = process.env.APP_ORIGIN;
  try {
    const u = new URL(value);
    if (u.origin !== value.replace(/\/$/, '') || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) throw new Error();
    return u.origin + '/';
  } catch { throw new Error('APP_ORIGIN no válido'); }
}

export async function enqueuePublicCarteroNotices(conn, eventId, orderId, kind) {
  if (!['pending', 'confirmed'].includes(kind)) throw new Error('Aviso no válido');
  const [rows] = await conn.execute(`SELECT o.*, e.title, e.location, DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS event_date
    FROM public_event_orders o JOIN events e ON e.id=o.event_id WHERE o.id=? AND o.event_id=? FOR UPDATE`, [orderId, eventId]);
  const o = rows[0];
  if (rows.length !== 1 || o.status !== (kind === 'pending' ? 'pending' : 'paid')) throw new Error('Pedido no coincide con aviso');
  const [templates] = await conn.execute('SELECT pending_text, confirmed_text FROM event_notification_templates WHERE event_id = ?', [eventId]);
  const extra = templates[0]?.[kind === 'pending' ? 'pending_text' : 'confirmed_text'] || '';
  const settings = await getSettings(conn);
  let organizations = [];
  try { organizations = validateSetting('contactRecipients', settings.contactRecipients || '').split(',').map(x => x.trim()).filter(Boolean); } catch { /* revisión */ }
  const recipients = [{ role: 'applicant', key: 'applicant', email: o.email }];
  if (!organizations.length) recipients.push({ role: 'organization', key: 'organization:missing', email: null });
  for (const email of organizations) recipients.push({ role: 'organization', key: 'organization:' + createHash('sha256').update(email.toLowerCase()).digest('hex'), email });
  const amount = o.amount_cents == null || String(o.amount_cents).trim() === '' ? '' : `${(Number(o.amount_cents) / 100).toFixed(2).replace('.', ',')} €`;
  const method = o.payment_method === 'transfer' ? 'transferencia' : o.payment_method === 'bizum' ? 'Bizum' : '';
  const body = [
    ...(extra ? [String(extra).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ').slice(0, 4000), ''] : []),
    'DETALLES DE LA RESERVA',
    field('Evento', o.title), field('Fecha', eventDate(o.event_date)), field('Lugar', o.location),
    field('Pedido', o.id), `Estado al crear este aviso: ${kind === 'pending' ? 'pendiente de verificación' : 'pago confirmado por administración'}`,
    ...(kind === 'confirmed' ? ['Muestra este correo de confirmación en el evento para recoger tus entradas.'] : []),
    field('Declara ser socio', o.declared_member == null || String(o.declared_member).trim() === '' ? '' : Number(o.declared_member) === 1 ? 'sí' : 'no'),
    field('Adultos', o.adult_qty), field('Niños', o.child_qty), field('Invitados', o.guest_qty),
    field('Importe', amount), field('Método', method),
    field('Destino del pedido', o.payment_method === 'transfer' ? 'ES22 0081 0265 9800 0147 6850' : o.payment_method === 'bizum' ? o.bizum_destination : ''),
    ...(o.payment_method === 'transfer' ? ['Titular: ASOC DE VECINOS VEGA DE SAN JUAN'] : []),
    field('Nombre', o.full_name), field('Email', o.email), field('Teléfono', o.phone),
    field('Urbanización', o.urbanization), field('Calle', o.street), field('Número', o.street_number),
    field('Bloque', o.block), field('Piso', o.floor), field('Letra', o.letter), field('Comentarios', o.comments),
    '', `Ver el evento: ${site()}eventos/${encodeURIComponent(String(eventId))}`,
  ].filter(value => value !== null).join('\n');
  for (const r of recipients) {
    const reason = !r.email || !isEmail(r.email) ? 'recipient_missing' : !mailConfigured(settings, false) ? 'smtp_not_configured' : null;
    await conn.execute(`INSERT INTO public_event_notice_outbox
      (event_id,order_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, [eventId, orderId, kind, r.role, r.key, r.email,
      kind === 'pending' ? 'Solicitud de entradas pendiente' : 'Pago de entradas confirmado', body,
      reason ? 'needs_review' : 'queued', reason]);
  }
}

let started = false, busy = false, timer;
async function processQueue() {
  if (busy) return;
  busy = true;
  try {
    // Nunca reintentar aunque no sepamos si el SMTP recibió el mensaje.
    await db.execute("UPDATE public_event_notice_outbox SET state='unknown',reason='abandoned_sending',completed_at=UTC_TIMESTAMP() WHERE state='sending' AND claimed_at < UTC_TIMESTAMP() - INTERVAL 10 MINUTE");
    // No emitir avisos que todavía estén en cola si el pedido ya no permite ese estado.
    await db.execute(`UPDATE public_event_notice_outbox n JOIN public_event_orders o ON o.id=n.order_id AND o.event_id=n.event_id
      SET n.state='needs_review',n.reason='order_state_changed',n.completed_at=UTC_TIMESTAMP()
      WHERE n.state='queued' AND NOT ((n.kind='pending' AND o.status IN ('pending','paid')) OR (n.kind='confirmed' AND o.status='paid'))`);
    for (let i = 0; i < 50; i++) {
      const [rows] = await db.execute(`SELECT id FROM public_event_notice_outbox n WHERE n.state='queued'
        AND (n.kind<>'confirmed' OR NOT EXISTS (SELECT 1 FROM public_event_notice_outbox p
          WHERE p.order_id=n.order_id AND p.kind='pending' AND p.state IN ('queued','sending'))) ORDER BY n.id LIMIT 1`);
      if (!rows.length) break;
      const id = rows[0].id;
      // Autocommit duradero antes de SMTP. Si falla la respuesta de esta escritura,
      // no se envía; si se aplicó, quedará sending/unknown y no será reintentado.
      const [claimed] = await db.execute(`UPDATE public_event_notice_outbox n JOIN public_event_orders o ON o.id=n.order_id AND o.event_id=n.event_id
        SET n.state='sending',n.claimed_at=UTC_TIMESTAMP() WHERE n.id=? AND n.state='queued'
        AND ((n.kind='pending' AND o.status IN ('pending','paid')) OR (n.kind='confirmed' AND o.status='paid'))`, [id]);
      if (claimed.affectedRows !== 1) continue;
      const [found] = await db.execute("SELECT recipient_email,subject,body FROM public_event_notice_outbox WHERE id=? AND state='sending'", [id]);
      if (found.length !== 1) continue;
      const notice = found[0];
      let state = 'unknown', reason = 'smtp_uncertain';
      try {
        const settings = await getSettings();
        if (!mailConfigured(settings, false) || !isEmail(notice.recipient_email)) { state = 'needs_review'; reason = 'smtp_or_recipient_missing'; }
        else {
          const result = await sendMail({ to: notice.recipient_email, subject: notice.subject, text: notice.body, html: eventEmailHtml({ subject: notice.subject, text: notice.body }), settings });
          if (result.deliveries?.[0]?.status === 'accepted') { state = 'accepted'; reason = null; }
          else if (result.deliveries?.[0]?.status === 'rejected') { state = 'rejected'; reason = 'smtp_rejected'; }
        }
      } catch (error) {
        if (error?.deliveries?.[0]?.status === 'rejected') { state = 'rejected'; reason = 'smtp_rejected'; }
      }
      // Un fallo aquí deja sending o unknown. Nunca volver a transmitir.
      await db.execute("UPDATE public_event_notice_outbox SET state=?,reason=?,completed_at=UTC_TIMESTAMP() WHERE id=? AND state='sending'", [state, reason, id]);
    }
  } catch { console.error('Avisos públicos no disponibles; revisar configuración y cola.'); }
  finally { busy = false; }
}
export function kickPublicCarteroNotices() {
  if (!started) return;
  const job = setImmediate(() => { void processQueue(); }); job.unref();
}
export function startPublicCarteroNoticeWorker() {
  if (started || process.env.PUBLIC_CARTERO_NOTICES_ENABLED !== 'true') return timer;
  started = true; timer = setInterval(kickPublicCarteroNotices, 30000); timer.unref(); kickPublicCarteroNotices(); return timer;
}
