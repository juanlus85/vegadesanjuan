import { createHash } from 'node:crypto';
import db from './db.js';
import { getSettings, isEmail, mailConfigured, sendMail, validateSetting } from './mail.js';

// Se llama dentro de la MISMA transacción que inserta o confirma el pedido.
// Los textos son instantáneas históricas; nunca se adjunta el justificante.
function line(value) { return String(value ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ').slice(0, 4000); }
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
  // Las 00:00 utilizadas como marcador no deben presentarse como hora cierta.
  const eventDate = / 00:00:00$/.test(String(o.event_date)) ? String(o.event_date).slice(0, 10) : o.event_date;
  const body = [
    ...(extra ? ['Mensaje adicional de administración (no modifica el estado indicado):', String(extra).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ').slice(0, 4000), ''] : []),
    'El estado podría haber cambiado. La declaración de socio no es una membresía verificada ni crea una familia.',
    'La recepción de un archivo no demuestra el pago. Contacta con la organización ante cualquier duda.',
    ...(kind === 'confirmed' ? ['Muestra este correo de confirmación en el evento para recibir tus entradas. Administración comprobará el estado del pedido antes de entregarlas.'] : []),
    '',
    `Evento: ${line(o.title)}`, `Fecha: ${line(eventDate)}`, `Lugar: ${line(o.location || 'Por confirmar')}`,
    `Pedido: ${o.id}`, `Estado en el momento de este aviso: ${kind === 'pending' ? 'pendiente de verificación' : 'pago confirmado por administración'}`,
    `Declara ser socio: ${Number(o.declared_member) === 1 ? 'sí' : 'no'}`,
    `Adultos: ${o.adult_qty}`, `Niños: ${o.child_qty}`, `Invitados: ${o.guest_qty}`,
    `Importe: ${(Number(o.amount_cents) / 100).toFixed(2)} EUR`, `Método: ${o.payment_method === 'transfer' ? 'transferencia' : 'Bizum'}`,
    `Destino del pedido: ${line(o.payment_method === 'transfer' ? 'ES22 0081 0265 9800 0147 6850' : o.bizum_destination)}`,
    ...(o.payment_method === 'transfer' ? ['Titular: ASOC DE VECINOS VEGA DE SAN JUAN'] : []),
    `Nombre: ${line(o.full_name)}`, `Email: ${line(o.email)}`, `Teléfono: ${line(o.phone)}`,
    `Urbanización: ${line(o.urbanization)}`, `Calle: ${line(o.street)}`, `Número: ${line(o.street_number)}`,
    `Bloque: ${line(o.block)}`, `Piso: ${line(o.floor)}`, `Letra: ${line(o.letter)}`, `Comentarios: ${line(o.comments)}`,
    `Web: ${site()}`,
  ].join('\n');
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
          const result = await sendMail({ to: notice.recipient_email, subject: notice.subject, text: notice.body, settings });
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
