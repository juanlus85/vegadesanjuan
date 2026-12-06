import { Router, raw } from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../lib/db.js';
import { requireAdmin } from '../lib/auth.js';
import { isEmail } from '../lib/mail.js';
import { HttpError, madridDateTime, positiveId, transaction } from '../lib/stripe.js';
import { eventOccupancy } from '../lib/event-card-store.js';
import { claimManualBankReference } from './events.js';
import { enqueuePublicCarteroNotices, kickPublicCarteroNotices } from '../lib/public-cartero-notices.js';

/* Integración: montar este router bajo /api DESPUÉS de sesión y ANTES de
 * checkOrigin (el filtro global actual rechaza octet-stream). Este router
 * exige Origin exacto y X-Requested-With por sí mismo en TODAS sus mutaciones.
 * El body parser JSON global debe ignorar application/octet-stream; no usar un
 * parser global de cuerpos binarios ni registrar headers/cuerpos/tokens.
 * No habilitar PUBLIC_CARTERO_CAPACITY_COORDINATED hasta desplegar en TODOS los
 * escritores el bloqueo de evento y la suma de ambas tablas, incluso ajustes de
 * aforo y pagos tardíos/needs_review. La variable es una declaración operativa,
 * NO una comprobación automática de los demás procesos.
 * Máximo 20 entradas y cinco solicitudes nuevas por IP y hora. Los intentos
 * validados se limitan por proceso en memoria; además hay límite compartido y
 * duradero de cinco reservas confirmadas. Replays no consumen cuota. El límite
 * de intentos no es compartido entre procesos y se pierde al reiniciar; los
 * rechazos de validación previos a la transacción no consumen cuota.
 * req.ip solo es fiable si el operador configura trust proxy y la red
 * correctamente; esto no está verificado.
 * IP compartidas pueden verse afectadas y un atacante distribuido eludir el límite:
 * hacen falta protección adicional, supervisión y limpieza de buckets antiguos.
 * Solo PROOF_STORAGE=filesystem explícito para justificantes públicos. Cambiar
 * el modo no migra archivos: conservar y migrar el directorio por separado.
 */
const router = Router();
const MAX_BYTES = 8 * 1024 * 1024, IBAN = 'ES22 0081 0265 9800 0147 6850';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const tokenPattern = /^[a-f0-9]{64}$/;
const storedPattern = /^[a-f0-9]{64}$/;
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const sha = value => createHash('sha256').update(value).digest();
const sameHash = (a, b) => Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
// Estas marcas usan un espacio de claves separado de los HMAC de límites. No
// contienen la solicitud, el token ni datos personales. La fecha futura las
// excluye de la limpieza de buckets antiguos: no deben borrarse por retención.
const deleteMarker = (kind, ...parts) => sha(['public-cartero-delete-v1',kind,...parts].join('\0'));
const markerDate = '9999-12-31 23:59:59';
const missing = () => new HttpError(404, 'Pedido o autorización no encontrados.');
// Solo se lanza antes de cualquier escritura; transaction() solo lo propaga
// tras confirmar rollback, no después de COMMIT o rollback inciertos.
class BeforeWriteRejection extends HttpError {}
function rejected(res, requestKey, status, error) {
  return res.status(status).json({ok:false,publicCarteroVersion:1,rejectedBeforeWrite:true,requestKey,error});
}
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); res.set('Referrer-Policy', 'no-referrer'); next(); });

function originValue() {
  try {
    const v = process.env.APP_ORIGIN, u = new URL(v);
    if (u.origin !== v.replace(/\/$/, '') || (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) throw new Error();
    return u.origin;
  } catch { throw new HttpError(503, 'APP_ORIGIN no está configurado de forma segura.'); }
}
function strictOrigin(req, _res, next) {
  try {
    if (req.get('Origin') !== originValue() || req.get('X-Requested-With') !== 'XMLHttpRequest' || req.get('Sec-Fetch-Site') === 'cross-site') throw new HttpError(403, 'Origen de solicitud no autorizado.');
    next();
  } catch (error) { next(error); }
}
function jsonOnly(req, _res, next) {
  if ((req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') return next(new HttpError(415, 'Se requiere JSON.'));
  next();
}
function featureEnabled() {
  if (process.env.PUBLIC_CARTERO_CAPACITY_COORDINATED !== 'true') throw new HttpError(503, 'Inscripciones no disponibles: falta coordinación segura del aforo.');
  if (!process.env.PUBLIC_CARTERO_LIMIT_SECRET || Buffer.byteLength(process.env.PUBLIC_CARTERO_LIMIT_SECRET) < 32) throw new HttpError(503, 'Inscripciones no disponibles: faltan límites seguros.');
  originValue();
}
// Falla cerrado ante CREATE IF NOT EXISTS sobre tablas incompatibles. Las
// comprobaciones y los SELECT LIMIT 0 mantienen MDL hasta COMMIT.
async function schemaGate(conn) {
  const specs = {
    events: 'id,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity,starts_at,title,location',
    ticket_orders: 'id,event_id,status,member_qty,guest_qty',
    event_payment_config: 'event_id,public_cartero,transfer_allowed,bizum_allowed,bizum_destination',
    public_event_orders: 'id,event_id,request_key,token_hash,request_hash,status,declared_member,adult_qty,child_qty,guest_qty,amount_cents,member_price_cents,guest_price_cents,full_name,email,phone,urbanization,street,street_number,block,floor,letter,comments,payment_method,bizum_destination,bank_reference,paid_at,paid_by,delivered,delivered_at,delivered_by',
    public_event_proofs: 'order_id,stored_name,mime_type,size_bytes',
    public_event_notice_outbox: 'id,event_id,order_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state,reason',
    public_event_limits: 'bucket_key,window_start,attempts',
    manual_bank_references: 'reference_hash,target_type,target_id', users: 'id,active,role', audit_log: 'user_id,action,entity_type,entity_id,details',
    payments: 'reference,provider', charges: 'id,paid_reference', settings: 'setting_key,setting_value',
  };
  for (const [table, cols] of Object.entries(specs)) await conn.execute(`SELECT ${cols} FROM ${table} LIMIT 0`);
  const tables = Object.keys(specs);
  const [found] = await conn.execute(`SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${tables.map(() => '?').join(',')})`, tables);
  if (tables.some(t => !found.some(r => r.TABLE_NAME === t && r.TABLE_TYPE === 'BASE TABLE' && String(r.ENGINE).toLowerCase() === 'innodb'))) throw new HttpError(503, 'Esquema público incompatible.');
  const [idx] = await conn.execute(`SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, SUB_PART FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('event_payment_config','public_event_orders','public_event_proofs','public_event_limits','public_event_notice_outbox','manual_bank_references') ORDER BY SEQ_IN_INDEX`);
  for (const [table, columns] of [['event_payment_config',['event_id']], ['event_payment_config',['public_cartero_unique']], ['public_event_orders',['id']], ['public_event_orders',['request_key']], ['public_event_proofs',['order_id']], ['public_event_proofs',['stored_name']], ['public_event_limits',['bucket_key']], ['manual_bank_references',['reference_hash']], ['public_event_notice_outbox',['order_id','kind','recipient_key']]]) {
    const names = [...new Set(idx.filter(r => r.TABLE_NAME === table).map(r => r.INDEX_NAME))];
    if (!names.some(n => { const rs = idx.filter(r => r.TABLE_NAME === table && r.INDEX_NAME === n).sort((a,b) => Number(a.SEQ_IN_INDEX)-Number(b.SEQ_IN_INDEX)); return rs.length === columns.length && rs.every((r,i) => r.COLUMN_NAME === columns[i] && Number(r.NON_UNIQUE) === 0 && r.SUB_PART == null); })) throw new HttpError(503, 'Faltan claves de seguridad en el esquema público.');
  }
  const [generated] = await conn.execute("SELECT EXTRA,GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='event_payment_config' AND COLUMN_NAME='public_cartero_unique'");
  const expression = String(generated[0]?.GENERATION_EXPRESSION || '').toLowerCase().replace(/[\s`()]/g, '');
  if (generated.length !== 1 || !/generated/i.test(String(generated[0].EXTRA)) || expression !== 'casewhenpublic_cartero=1then1elsenullend') throw new HttpError(503, 'La selección pública única requiere revisión.');
  const [cols] = await conn.execute(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND ((TABLE_NAME='public_event_orders' AND COLUMN_NAME IN ('token_hash','request_hash','status','request_key')) OR (TABLE_NAME='manual_bank_references' AND COLUMN_NAME IN ('target_type','reference_hash')) OR (TABLE_NAME='public_event_limits' AND COLUMN_NAME='bucket_key'))`);
  for (const [table, col, type] of [['public_event_orders','token_hash','binary(32)'],['public_event_orders','request_hash','binary(32)'],['public_event_orders','request_key','char(36)'],['public_event_orders','status',"enum('pending','paid','needs_review','cancelled')"],['manual_bank_references','reference_hash','binary(32)'],['manual_bank_references','target_type',"enum('ticket_order','charge','public_event_order')"],['public_event_limits','bucket_key','binary(32)']]) {
    const c = cols.filter(r => r.TABLE_NAME === table && r.COLUMN_NAME === col);
    if (c.length !== 1 || String(c[0].COLUMN_TYPE).toLowerCase() !== type || c[0].IS_NULLABLE !== 'NO') throw new HttpError(503, 'Esquema público incompatible.');
  }
}
async function limit(scope, key, max) {
  if (!process.env.PUBLIC_CARTERO_LIMIT_SECRET || Buffer.byteLength(process.env.PUBLIC_CARTERO_LIMIT_SECRET) < 32) throw new HttpError(503, 'Límites no configurados.');
  const bucket = createHmac('sha256', process.env.PUBLIC_CARTERO_LIMIT_SECRET).update(scope + '\0' + key).digest();
  const count = await transaction(db, async conn => {
    await conn.execute(`INSERT INTO public_event_limits (bucket_key,window_start,attempts) VALUES (?,UTC_TIMESTAMP(),1)
      ON DUPLICATE KEY UPDATE attempts=IF(window_start < UTC_TIMESTAMP()-INTERVAL 1 HOUR,1,LEAST(attempts+1,4294967295)),
      window_start=IF(window_start < UTC_TIMESTAMP()-INTERVAL 1 HOUR,UTC_TIMESTAMP(),window_start)`, [bucket]);
    const [rows] = await conn.execute('SELECT attempts FROM public_event_limits WHERE bucket_key=? FOR UPDATE', [bucket]);
    if (rows.length !== 1) throw new HttpError(503, 'Límites no disponibles.');
    return Number(rows[0].attempts);
  });
  if (count > max) throw new HttpError(429, 'Demasiados intentos. Espera antes de volver a consultar.');
}
async function limits(req, scope, key, max) {
  // req.ip depende de trust proxy correcto; debe configurarse para la red real.
  if (!req.ip) throw new HttpError(503, 'No se pudo aplicar el límite de solicitudes.');
  await limit('ip:' + scope, req.ip, 120);
  if (key) await limit('order:' + scope, key, max);
}
// Complemento sin escrituras persistentes para solicitudes nuevas rechazadas.
// Mismas claves no consumen otra vez cuota; pedidos ya existentes se resuelven
// antes de llegar aquí. Memoria acotada, HMAC de IP y ventana fija por proceso.
const creationAttempts = new Map();
function limitNewAttempt(ip, requestKey) {
  const now = Date.now(), windowMs = 60 * 60 * 1000;
  for (const [key, item] of creationAttempts) if (now - item.started >= windowMs) creationAttempts.delete(key);
  const ipKey = createHmac('sha256', process.env.PUBLIC_CARTERO_LIMIT_SECRET).update('attempts\0' + ip).digest('hex');
  let item = creationAttempts.get(ipKey);
  if (!item) {
    if (creationAttempts.size >= 10000) throw new HttpError(503, 'Límite de solicitudes temporalmente no disponible. Conserva tu clave.');
    item = {started:now, keys:new Set()}; creationAttempts.set(ipKey, item);
  }
  const key = sha(requestKey).toString('hex');
  if (item.keys.has(key)) return;
  if (item.keys.size >= 5) throw new HttpError(429, 'Límite de 5 solicitudes nuevas por IP y hora. Espera y recupera esta misma solicitud; no crees otra clave.');
  item.keys.add(key);
}
function clean(value, label, max, required = false, multiline = false) {
  if (typeof value !== 'string' || value.length > max || (!multiline && /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) || (multiline && /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))) throw new HttpError(400, `${label} no válido.`);
  const v = value.trim(); if (required && !v) throw new HttpError(400, `${label} es obligatorio.`); return v;
}
function parseBody(b) {
  const allowed = ['requestKey','eventId','expectedStartsAt','expectedPaymentDestination','declaredMember','adultQty','childQty','guestQty','name','email','phone','urbanization','street','number','block','floor','letter','comments','paymentMethod'];
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !allowed.includes(k)) || !uuid.test(b.requestKey || '') || typeof b.declaredMember !== 'boolean') throw new HttpError(400, 'Solicitud no válida.');
  if (!Number.isSafeInteger(b.eventId) || b.eventId < 1 || typeof b.expectedStartsAt !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(b.expectedStartsAt)) throw new HttpError(400, 'El evento o su fecha no son válidos; actualiza la página.');
  const expectedPaymentDestination = clean(b.expectedPaymentDestination, 'Destino de pago', 255, true);
  for (const k of ['adultQty','childQty','guestQty']) if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 20) throw new HttpError(400, 'Cada cantidad debe estar entre 0 y 20.');
  if (b.adultQty + b.childQty + b.guestQty < 1) throw new HttpError(400, 'Indica al menos una persona.');
  if (b.adultQty + b.childQty + b.guestQty > 20) throw new HttpError(400, 'El máximo es de 20 entradas en total por solicitud.');
  const value = { requestKey:b.requestKey, eventId:b.eventId, expectedStartsAt:b.expectedStartsAt, expectedPaymentDestination, declaredMember:b.declaredMember, adultQty:b.adultQty, childQty:b.childQty, guestQty:b.guestQty,
    name:clean(b.name,'Nombre',160,true), email:clean(b.email,'Email',254,true), phone:clean(b.phone,'Teléfono',40,true),
    urbanization:clean(b.urbanization,'Urbanización',160,true), street:clean(b.street,'Calle',160,true), number:clean(b.number,'Número',40,true),
    block:clean(b.block ?? '','Bloque',40), floor:clean(b.floor ?? '','Piso',40), letter:clean(b.letter ?? '','Letra',40),
    comments:clean(b.comments ?? '','Comentarios',4000,false,true), paymentMethod:b.paymentMethod };
  if (!isEmail(value.email) || !['transfer','bizum'].includes(value.paymentMethod)) throw new HttpError(400, 'Email o método de pago no válido.');
  return value;
}
function tokenHash(req) {
  const token = req.get('X-Cartero-Token');
  if (!tokenPattern.test(token || '')) throw missing();
  return sha(Buffer.from(token, 'hex'));
}
function makeReceipt(o, replay) {
  return { id:Number(o.id), eventId:Number(o.event_id), status:o.status, amountCents:Number(o.amount_cents),
    paymentMethod:o.payment_method, iban:o.payment_method === 'transfer' ? IBAN : null,
    bizumDestination:o.payment_method === 'bizum' ? o.bizum_destination : null, replay };
}
async function enabledEvent(conn, reservation = false) {
  const now = new Date(), localNow = madridDateTime(now);
  const [rows] = await conn.execute(`SELECT e.id,e.title,e.location,DATE_FORMAT(e.starts_at,'%Y-%m-%d %H:%i:%s') AS starts_at,
    e.member_price_cents,e.guest_price_cents,e.capacity,c.transfer_allowed,c.bizum_allowed,c.bizum_destination
    FROM events e JOIN event_payment_config c ON c.event_id=e.id WHERE c.public_cartero=1 AND e.published=1
      AND e.tickets_enabled=1 AND e.price_confirmed=1 AND e.starts_at > ? ORDER BY e.id LIMIT 2 FOR UPDATE`, [localNow]);
  const unavailable = message => { if (reservation) throw new BeforeWriteRejection(409, message); throw new HttpError(503, message); };
  if (rows.length !== 1) unavailable('El evento público ha cambiado o ya no está disponible; actualiza la página.');
  const e = rows[0];
  if (madridDateTime(new Date(now.getTime() - 3600000)) === localNow && String(e.starts_at).slice(0,13) === localNow.slice(0,13)) unavailable('La hora del evento requiere revisión.');
  if (Number(e.member_price_cents) !== 250 || Number(e.guest_price_cents) !== 400) unavailable('Los precios del evento requieren revisión.');
  if (Number(e.transfer_allowed) !== 1 && Number(e.bizum_allowed) !== 1) unavailable('No hay métodos de pago habilitados.');
  if (Number(e.bizum_allowed) === 1 && (typeof e.bizum_destination !== 'string' || !e.bizum_destination.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(e.bizum_destination))) unavailable('El destino Bizum requiere revisión.');
  return e;
}

router.get('/public/cartero/event', wrap(async (req, res) => {
  featureEnabled(); await limits(req, 'event', null, 0);
  const e = await transaction(db, async conn => { await schemaGate(conn); return enabledEvent(conn); });
  res.json({ ok:true, event:{ id:Number(e.id), title:e.title, location:e.location, startsAt:e.starts_at,
    transferAllowed:Number(e.transfer_allowed) === 1, bizumAllowed:Number(e.bizum_allowed) === 1,
    transferDestination:Number(e.transfer_allowed) === 1 ? IBAN : null,
    bizumDestination:Number(e.bizum_allowed) === 1 ? e.bizum_destination.trim() : null } });
}));

router.post('/public/cartero/orders', strictOrigin, jsonOnly, wrap(async (req, res) => {
  featureEnabled();
  // Validación pura antes de abrir una transacción o modificar un bucket.
  let b;
  try { b = parseBody(req.body); } catch (error) {
    if (error instanceof HttpError && error.status === 400 && typeof req.body?.requestKey === 'string' && uuid.test(req.body.requestKey)) return rejected(res, req.body.requestKey, 400, error.message);
    throw error;
  }
  const secretHash = tokenHash(req), payloadHash = sha(JSON.stringify(b));
  let queued = false;
  let result;
  try { result = await transaction(db, async conn => {
    await schemaGate(conn);
    const [existing] = await conn.execute('SELECT * FROM public_event_orders WHERE request_key=? FOR UPDATE', [b.requestKey]);
    // El bloqueo del índice de request_key precede al de la lápida también en
    // el borrado; una creación concurrente no puede pasar entre ambos commits.
    const [deleted] = await conn.execute('SELECT bucket_key FROM public_event_limits WHERE bucket_key=? FOR UPDATE', [deleteMarker('request',b.requestKey)]);
    if (deleted.length) throw new HttpError(409, 'Esta solicitud fue eliminada y no se puede volver a utilizar. Consulta con administración.');
    if (existing.length) {
      const o = existing[0];
      if (existing.length !== 1 || !sameHash(o.token_hash, secretHash)) throw missing();
      if (!sameHash(o.request_hash, payloadHash)) throw new HttpError(409, 'La clave ya corresponde a otra solicitud. No crees otra reserva sin revisión.');
      return makeReceipt(o, true);
    }
    if (!req.ip) throw new HttpError(503, 'No se pudo aplicar el límite de solicitudes.');
    limitNewAttempt(req.ip, b.requestKey);
    const e = await enabledEvent(conn, true);
    if (String(e.id) !== String(b.eventId) || e.starts_at !== b.expectedStartsAt) throw new BeforeWriteRejection(409, 'El evento o su fecha han cambiado. Actualiza y revisa la solicitud.');
    if ((b.paymentMethod === 'transfer' && Number(e.transfer_allowed) !== 1) || (b.paymentMethod === 'bizum' && Number(e.bizum_allowed) !== 1)) throw new BeforeWriteRejection(409, 'El método de pago ya no está habilitado. Actualiza y elige otro.');
    const chosenDestination = b.paymentMethod === 'bizum' ? e.bizum_destination.trim() : IBAN;
    if (chosenDestination !== b.expectedPaymentDestination) throw new BeforeWriteRejection(409, 'El destino de pago ha cambiado. Actualiza y revísalo antes de continuar.');
    const total = b.adultQty + b.childQty + b.guestQty;
    const amount = (b.adultQty + b.childQty) * (b.declaredMember ? 250 : 400) + b.guestQty * 400;
    const occupied = await eventOccupancy(conn, e.id);
    if (e.capacity != null && !/^(0|[1-9][0-9]*)$/.test(String(e.capacity))) throw new HttpError(503, 'El aforo requiere revisión.');
    if (e.capacity != null && occupied + BigInt(total) > BigInt(e.capacity)) throw new BeforeWriteRejection(409, 'No quedan suficientes plazas.');
    // Recalcular el reloj tras esperar locks; fallar cerrado si cambió la selección.
    const fresh = await enabledEvent(conn, true);
    if (String(fresh.id) !== String(b.eventId) || fresh.starts_at !== b.expectedStartsAt ||
        (b.paymentMethod === 'transfer' ? Number(fresh.transfer_allowed) !== 1 || b.expectedPaymentDestination !== IBAN :
          Number(fresh.bizum_allowed) !== 1 || fresh.bizum_destination.trim() !== b.expectedPaymentDestination)) throw new BeforeWriteRejection(409, 'El evento o el destino han cambiado; actualiza la página.');
    // Primeras escrituras: después de aquí jamás se lanza BeforeWriteRejection.
    // El límite y la reserva se confirman o revierten juntos. El replay anterior
    // no consume cuota ni queda bloqueado por ella.
    const bucket = createHmac('sha256', process.env.PUBLIC_CARTERO_LIMIT_SECRET).update('ip:create\0' + req.ip).digest();
    await conn.execute(`INSERT INTO public_event_limits (bucket_key,window_start,attempts) VALUES (?,UTC_TIMESTAMP(),1)
      ON DUPLICATE KEY UPDATE attempts=IF(window_start < UTC_TIMESTAMP()-INTERVAL 1 HOUR,1,LEAST(attempts+1,4294967295)),
      window_start=IF(window_start < UTC_TIMESTAMP()-INTERVAL 1 HOUR,UTC_TIMESTAMP(),window_start)`, [bucket]);
    const [counts] = await conn.execute('SELECT attempts FROM public_event_limits WHERE bucket_key=? FOR UPDATE', [bucket]);
    if (counts.length !== 1) throw new HttpError(503, 'Límite de reservas no disponible.');
    if (Number(counts[0].attempts) > 5) throw new HttpError(429, 'Límite de 5 reservas nuevas por IP y hora. Espera y recupera esta misma solicitud; no crees otra clave.');
    const destination = b.paymentMethod === 'bizum' ? e.bizum_destination.trim() : '';
    const values = [e.id,b.requestKey,secretHash,payloadHash,'pending',b.declaredMember ? 1 : 0,b.adultQty,b.childQty,b.guestQty,
      250,400,amount,b.name,b.email,b.phone,b.urbanization,b.street,b.number,b.block,b.floor,b.letter,b.comments,b.paymentMethod,destination];
    const [insert] = await conn.execute(`INSERT INTO public_event_orders (event_id,request_key,token_hash,request_hash,status,declared_member,adult_qty,child_qty,guest_qty,
      member_price_cents,guest_price_cents,amount_cents,full_name,email,phone,urbanization,street,street_number,block,floor,letter,comments,payment_method,bizum_destination)
      VALUES (${values.map(() => '?').join(',')})`, values);
    const id = positiveId(insert.insertId);
    await enqueuePublicCarteroNotices(conn, e.id, id, 'pending'); queued = true;
    return makeReceipt({ id,event_id:e.id,status:'pending',amount_cents:amount,payment_method:b.paymentMethod,bizum_destination:destination }, false);
  }); } catch (error) {
    if (error instanceof BeforeWriteRejection && error.status === 409) return rejected(res, b.requestKey, 409, error.message);
    throw error;
  } finally { if (queued) kickPublicCarteroNotices(); }
  res.status(result.replay ? 200 : 201).json({ ok:true, order:result });
}));

// Un acceso de escritura de archivo requiere más que UPLOADS_DIR: el operador
// debe confirmar que ningún servidor web sirve ese árbol, incluidos alias, bind
// mounts y document roots externos. Si no puede garantizarlo, dejarlo apagado.
function inside(parent, child) { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r)); }
async function uploadDir(write = true) {
  assertPublicFilesystem();
  if ((write && process.env.PUBLIC_CARTERO_UPLOADS_ENABLED !== 'true') || process.env.PUBLIC_CARTERO_PRIVATE_STORAGE_CONFIRMED !== 'true') throw new HttpError(503, 'Almacenamiento privado deshabilitado o pendiente de revisión.');
  const configured = process.env.UPLOADS_DIR;
  if (!configured || !path.isAbsolute(configured)) throw new HttpError(503, 'El directorio privado de justificantes no está configurado.');
  const resolved = path.resolve(configured); let dir;
  try {
    if (await fs.realpath(resolved) !== resolved || inside(await fs.realpath(root), resolved)) throw new Error();
    for (let p = resolved; ; p = path.dirname(p)) {
      const s = await fs.lstat(p);
      if (s.isSymbolicLink() || !s.isDirectory() || (s.uid !== 0 && s.uid !== process.getuid()) || (s.mode & 0o022) !== 0) throw new Error();
      if (p === path.dirname(p)) break;
    }
    dir = await fs.open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const s = await dir.stat(), anchored = `/proc/self/fd/${dir.fd}`;
    if (!s.isDirectory() || (s.mode & 0o7777) !== 0o700 || s.uid !== process.getuid() || await fs.realpath(anchored) !== resolved) throw new Error();
    return {dir, anchored};
  } catch { if (dir) await dir.close().catch(() => {}); throw new HttpError(503, 'El directorio privado de justificantes no es seguro o no está disponible.'); }
}
function detect(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length >= 5 && bytes.subarray(0,5).equals(Buffer.from('%PDF-'))) return 'application/pdf';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  return null;
}
async function authorizedOrder(conn, requestKey, secretHash, lock = true) {
  const [rows] = await conn.execute(`SELECT id,event_id,status,token_hash FROM public_event_orders WHERE request_key=? ${lock ? 'FOR UPDATE' : ''}`, [requestKey]);
  if (rows.length !== 1 || !sameHash(rows[0].token_hash, secretHash)) throw missing();
  return rows[0];
}
// Estado sin PII, autenticado por hash, sin depender del evento vigente.
// Límites: 120 consultas/IP/hora y 30 consultas/clave/hora.
router.get('/public/cartero/orders/:requestKey', wrap(async (req, res) => {
  if (!uuid.test(req.params.requestKey || '')) throw missing();
  const hash = tokenHash(req); await limits(req, 'status', req.params.requestKey, 30);
  const order = await transaction(db, async conn => {
    await schemaGate(conn);
    const [rows] = await conn.execute('SELECT id,event_id,status,amount_cents,payment_method,bizum_destination,token_hash FROM public_event_orders WHERE request_key=? FOR UPDATE', [req.params.requestKey]);
    if (rows.length !== 1 || !sameHash(rows[0].token_hash, hash)) throw missing();
    return makeReceipt(rows[0], true);
  });
  res.json({ok:true,order});
}));
function assertPublicFilesystem() {
  if (process.env.PROOF_STORAGE !== 'filesystem') throw new HttpError(503, 'Los justificantes públicos requieren PROOF_STORAGE=filesystem; cambiar de modo no migra archivos.');
}
let activeUploads = 0;
const parseRaw = raw({ type:'application/octet-stream', limit:MAX_BYTES, inflate:false });
router.post('/public/cartero/orders/:requestKey/proof', strictOrigin, wrap(async (req, res) => {
  featureEnabled();
  assertPublicFilesystem();
  if (!uuid.test(req.params.requestKey || '')) throw missing();
  if ((req.get('Content-Type') || '').split(';',1)[0].trim().toLowerCase() !== 'application/octet-stream') throw new HttpError(415, 'Se requiere application/octet-stream.');
  const hash = tokenHash(req); await limits(req, 'proof', req.params.requestKey, 8);
  // Autorización antes de leer hasta 8 MiB; de nuevo bajo lock al guardar.
  await transaction(db, async conn => { await schemaGate(conn); await authorizedOrder(conn, req.params.requestKey, hash); });
  if (activeUploads >= 4) throw new HttpError(503, 'Hay demasiadas subidas simultáneas; consulta antes de repetir.');
  activeUploads++;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => req.destroy(), 120000); timer.unref();
      parseRaw(req, res, err => { clearTimeout(timer); err ? reject(err) : resolve(); });
    });
    const mime = detect(req.body);
    if (!mime) throw new HttpError(415, 'Solo se admiten PDF, JPEG o PNG con firma válida.');
    const {dir, anchored} = await uploadDir();
    const name = randomBytes(32).toString('hex'), filePath = `${anchored}/${name}`;
    let conn, file, began = false, created = false, commitStarted = false, rolledBack = false;
    try {
      conn = await db.getConnection(); await conn.beginTransaction(); began = true;
      await schemaGate(conn);
      const o = await authorizedOrder(conn, req.params.requestKey, hash);
      if (!['pending','needs_review'].includes(o.status)) throw new HttpError(409, 'Este pedido no admite otra subida; consulta con administración.');
      const [prev] = await conn.execute('SELECT order_id FROM public_event_proofs WHERE order_id=? FOR UPDATE', [o.id]);
      if (prev.length) throw new HttpError(409, 'Ya consta un justificante. No vuelvas a enviarlo.');
      file = await fs.open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); created = true;
      await file.writeFile(req.body); await file.sync(); await file.close(); file = null; await dir.sync();
      await conn.execute('INSERT INTO public_event_proofs (order_id,stored_name,mime_type,size_bytes) VALUES (?,?,?,?)', [o.id,name,mime,req.body.length]);
      commitStarted = true; await conn.commit(); conn.release(); conn = null;
      res.status(201).json({ ok:true, message:'Archivo recibido. Su recepción no confirma el pago.' });
    } catch (error) {
      if (file) await file.close().catch(() => {});
      if (conn) {
        if (began && !commitStarted) { try { await conn.rollback(); rolledBack = true; conn.release(); } catch { conn.destroy(); } }
        else conn.destroy();
      }
      if (created && rolledBack) { try { await fs.unlink(filePath); await dir.sync(); } catch { /* archivo huérfano privado: revisión */ } }
      if (created && !rolledBack) throw new HttpError(503, 'Resultado de la subida incierto. No la repitas; consulta con administración.');
      throw error;
    } finally { await dir.close().catch(() => {}); }
  } finally { activeUploads--; }
}));

function adminIdentity(req, allowProofQuery = false) {
  const header = req.get('X-Expected-User-Id');
  const query = allowProofQuery ? req.query.adminId : undefined;
  if (!header && query === undefined) throw new HttpError(403, 'Falta la identidad administrativa esperada.');
  if (query !== undefined && typeof query !== 'string') throw new HttpError(403, 'Identidad administrativa no válida.');
  const id = positiveId(header || query);
  if (header && query !== undefined && positiveId(query) !== id) throw new HttpError(403, 'La identidad administrativa no coincide.');
  if (Number(req.session?.userId) !== id || req.session?.role !== 'admin') throw new HttpError(403, 'La sesión administrativa ha cambiado.');
  return id;
}
async function lockedAdmin(conn, req, id) {
  const [u] = await conn.execute('SELECT id,role,active FROM users WHERE id=? FOR UPDATE', [id]);
  if (u.length !== 1 || u[0].role !== 'admin' || Number(u[0].active) !== 1 || Number(req.session.userId) !== id || req.session.role !== 'admin') throw new HttpError(403, 'La sesión administrativa ya no es válida.');
}
async function lockAdminOrder(conn, req, eventId, orderId, allowProofQuery = false) {
  await schemaGate(conn);
  const [events] = await conn.execute('SELECT id FROM events WHERE id=? FOR UPDATE', [eventId]);
  if (events.length !== 1) throw missing();
  const admin = adminIdentity(req, allowProofQuery); await lockedAdmin(conn, req, admin);
  const [orders] = await conn.execute('SELECT * FROM public_event_orders WHERE id=? AND event_id=? FOR UPDATE', [orderId,eventId]);
  if (orders.length !== 1) throw missing();
  return {order:orders[0],admin};
}

// El protocolo requiere que TODAS las instancias creadoras lo ejecuten antes
// de habilitarlo. No hay migración: las marcas de purga pendientes usan la
// tabla InnoDB de límites, y se eliminan tras el commit final. La única marca
// permanente es SHA-256 de la requestKey, con separación de dominio.
async function getDeleteMarker(conn, key) {
  const [rows] = await conn.execute("SELECT DATE_FORMAT(window_start,'%Y-%m-%d %H:%i:%s') AS stamp,attempts FROM public_event_limits WHERE bucket_key=? FOR UPDATE", [key]);
  if (rows.length > 1 || (rows.length && (rows[0].stamp !== markerDate || Number(rows[0].attempts) !== 0))) throw new HttpError(503, 'Las marcas de eliminación requieren revisión.');
  return rows.length === 1;
}
async function putDeleteMarker(conn, key) {
  const [r] = await conn.execute('INSERT INTO public_event_limits (bucket_key,window_start,attempts) VALUES (?,?,0)', [key,markerDate]);
  if (r.affectedRows !== 1) throw new HttpError(503, 'No se pudo registrar la eliminación.');
}
async function removeDeleteMarker(conn, key) {
  const [r] = await conn.execute('DELETE FROM public_event_limits WHERE bucket_key=? AND window_start=? AND attempts=0', [key,markerDate]);
  if (r.affectedRows !== 1) throw new HttpError(503, 'La purga requiere revisión.');
}

// No permitir que un esquema local con cascadas o triggers desconocidos borre
// otras entidades. Las dos FK conocidas deben ser restrictivas, no cascadas.
async function deleteSchemaGate(conn) {
  const [refs] = await conn.execute(`SELECT k.TABLE_NAME,k.COLUMN_NAME,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,r.DELETE_RULE
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.REFERENCED_TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IN
      ('public_event_orders','public_event_proofs','public_event_notice_outbox','public_event_limits','manual_bank_references','audit_log')`);
  for (const r of refs) {
    if (r.REFERENCED_TABLE_NAME !== 'public_event_orders' || r.REFERENCED_COLUMN_NAME !== 'id' ||
        !['public_event_proofs','public_event_notice_outbox'].includes(r.TABLE_NAME) || r.COLUMN_NAME !== 'order_id' ||
        !['RESTRICT','NO ACTION'].includes(String(r.DELETE_RULE).toUpperCase())) throw new HttpError(503, 'Hay dependencias de borrado que requieren revisión.');
  }
  const [triggers] = await conn.execute(`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
    AND EVENT_OBJECT_TABLE IN ('public_event_orders','public_event_proofs','public_event_notice_outbox','public_event_limits','manual_bank_references','audit_log')`);
  if (triggers.length) throw new HttpError(503, 'Hay disparadores de borrado que requieren revisión.');
}
async function deleteGuards(conn, o, eventId, orderId) {
  await deleteSchemaGate(conn);
  if (!uuid.test(o.request_key || '')) throw new HttpError(409, 'La clave de la reserva requiere revisión.');
  // El administrador ha elegido también borrar los datos del pago. Se bloquean
  // las referencias del pedido antes de eliminar solo las que le pertenecen.
  // Después de eliminarlas no queda protección contra reutilizar esa referencia.
  await conn.execute("SELECT reference_hash FROM manual_bank_references WHERE target_type='public_event_order' AND target_id=? FOR UPDATE", [orderId]);
  const [notices] = await conn.execute('SELECT event_id,state FROM public_event_notice_outbox WHERE order_id=? FOR UPDATE', [orderId]);
  if (notices.some(n => String(n.event_id) !== String(eventId))) throw new HttpError(409, 'Los avisos no coinciden con el evento; requieren revisión.');
  // El worker puede convertir sending en unknown por timeout aunque SMTP siga
  // activo. Por ello unknown también bloquea, incluso si parece histórico.
  if (notices.some(n => ['sending','unknown'].includes(n.state))) throw new HttpError(409, 'Hay un aviso en envío o de resultado incierto; detén y revisa todos los workers antes de resolverlo.');
  if (notices.some(n => !['queued','accepted','rejected','needs_review'].includes(n.state))) throw new HttpError(409, 'El estado de un aviso requiere revisión.');
  const [proofs] = await conn.execute('SELECT stored_name,mime_type,size_bytes FROM public_event_proofs WHERE order_id=? FOR UPDATE', [orderId]);
  if (proofs.length > 1) throw new HttpError(409, 'Los justificantes requieren revisión.');
  if (proofs.length && (typeof proofs[0].stored_name !== 'string' || !storedPattern.test(proofs[0].stored_name) ||
      !['application/pdf','image/jpeg','image/png'].includes(proofs[0].mime_type) || !Number.isSafeInteger(Number(proofs[0].size_bytes)) ||
      Number(proofs[0].size_bytes) < 1 || Number(proofs[0].size_bytes) > MAX_BYTES)) throw new HttpError(409, 'Los metadatos del justificante requieren revisión.');
  return proofs[0] || null;
}

// Los justificantes familiares comparten el directorio. Bloquear y comprobar
// también su metadata y diario, sin alterar ninguna de esas tablas. Si falta
// una tabla no puede contener referencias; una tabla incompatible falla cerrada.
async function assertUnsharedProof(conn, name) {
  const [tables] = await conn.execute("SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('transfer_proofs','transfer_proof_purges')");
  for (const table of tables) {
    if (!['transfer_proofs','transfer_proof_purges'].includes(table.TABLE_NAME) || table.TABLE_TYPE !== 'BASE TABLE' || String(table.ENGINE).toLowerCase() !== 'innodb') throw new HttpError(503, 'El almacén compartido requiere revisión.');
    const [rows] = await conn.execute(`SELECT stored_name FROM ${table.TABLE_NAME} WHERE stored_name=? FOR UPDATE`, [name]);
    if (rows.length) throw new HttpError(409, 'El archivo coincide con otro justificante; no se ha eliminado.');
  }
}
async function inspectDeleteFile(anchored, proof, allowMissing) {
  const filePath = `${anchored}/${proof.stored_name}`; let file;
  try {
    try { file = await fs.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (allowMissing && error.code === 'ENOENT') return false; throw error; }
    const s = await file.stat(), current = await fs.lstat(filePath);
    if (!s.isFile() || !current.isFile() || s.dev !== current.dev || s.ino !== current.ino || s.nlink !== 1 ||
        (s.mode & 0o077) !== 0 || s.uid !== process.getuid() || s.size !== Number(proof.size_bytes) || detect(await file.readFile()) !== proof.mime_type) throw new Error();
    return true;
  } catch { throw new HttpError(503, 'El justificante no está disponible o no es seguro; la purga requiere revisión.'); }
  finally { if (file) await file.close().catch(() => {}); }
}
function pendingDeleteKeys(eventId, orderId, proof, dirStat) {
  return [deleteMarker('pending',String(eventId),String(orderId)),
    deleteMarker('file',String(eventId),String(orderId),proof.stored_name,String(dirStat.dev),String(dirStat.ino))];
}
async function finishDelete(conn, o, eventId, orderId, proof, markerKeys) {
  const requestMarker = deleteMarker('request',o.request_key);
  if (await getDeleteMarker(conn, requestMarker)) throw new HttpError(409, 'La clave de la reserva ya está marcada como eliminada; requiere revisión.');
  await putDeleteMarker(conn, requestMarker);
  await conn.execute('DELETE FROM public_event_notice_outbox WHERE order_id=?', [orderId]);
  await conn.execute("DELETE FROM manual_bank_references WHERE target_type='public_event_order' AND target_id=?", [orderId]);
  // La auditoría histórica puede contener referencia bancaria o motivo libre.
  // Solo las filas de esta entidad exacta se eliminan; no se crea otra con PII.
  await conn.execute('DELETE FROM audit_log WHERE BINARY entity_type=BINARY ? AND BINARY entity_id=BINARY ?', ['public_event_order',String(orderId)]);
  if (proof) {
    const [p] = await conn.execute('DELETE FROM public_event_proofs WHERE order_id=? AND stored_name=?', [orderId,proof.stored_name]);
    if (p.affectedRows !== 1) throw new HttpError(503, 'El justificante requiere revisión.');
  }
  const [deleted] = await conn.execute('DELETE FROM public_event_orders WHERE id=? AND event_id=?', [orderId,eventId]);
  if (deleted.affectedRows !== 1) throw new HttpError(503, 'La reserva requiere revisión.');
  for (const key of markerKeys) await removeDeleteMarker(conn,key);
}

router.post('/admin/events/:eventId/public-orders/:orderId/delete', strictOrigin, jsonOnly, requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !['confirmDelete','confirmDeleteAgain'].includes(k)) ||
      b.confirmDelete !== true || b.confirmDeleteAgain !== true) throw new HttpError(400, 'Se requieren las dos confirmaciones de borrado definitivo.');
  // Declaración operativa, igual que la coordinación de aforo: desplegar este
  // código en todos los creadores ANTES de habilitar, y conservar las marcas.
  if (process.env.PUBLIC_CARTERO_DELETE_COORDINATED !== 'true') throw new HttpError(503, 'El borrado requiere desplegar la protección de reintentos en todas las instancias.');
  await limits(req,'admin',null,0);
  let pending;
  try { pending = await transaction(db, async conn => {
    const {order:o} = await lockAdminOrder(conn,req,eventId,orderId);
    const proof = await deleteGuards(conn,o,eventId,orderId);
    const master = deleteMarker('pending',String(eventId),String(orderId));
    const hasMaster = await getDeleteMarker(conn,master);
    if (!proof) {
      if (hasMaster) throw new HttpError(409, 'La purga pendiente no coincide con el justificante; requiere revisión.');
      await finishDelete(conn,o,eventId,orderId,null,[]); return false;
    }
    await assertUnsharedProof(conn,proof.stored_name);
    const {dir,anchored} = await uploadDir(false);
    try {
      const keys = pendingDeleteKeys(eventId,orderId,proof,await dir.stat());
      const hasFileMarker = await getDeleteMarker(conn,keys[1]);
      if (hasMaster !== hasFileMarker) throw new HttpError(409, 'El directorio o justificante de la purga ha cambiado; requiere revisión.');
      if (!hasMaster) {
        // Antes de confirmar la intención, verificar que el archivo existe y
        // pertenece a esta metadata. ENOENT solo es recuperable DESPUÉS.
        await inspectDeleteFile(anchored,proof,false);
        await putDeleteMarker(conn,keys[0]); await putDeleteMarker(conn,keys[1]);
      }
      return true;
    } finally { await dir.close().catch(() => {}); }
  }); } catch (error) {
    if (error instanceof HttpError && error.status === 503) return res.status(503).json({ok:false,error:error.message});
    throw error;
  }
  if (pending) {
    try { await transaction(db, async conn => {
      const {order:o} = await lockAdminOrder(conn,req,eventId,orderId);
      const proof = await deleteGuards(conn,o,eventId,orderId);
      if (!proof) throw new HttpError(409, 'La purga pendiente requiere revisión.');
      await assertUnsharedProof(conn,proof.stored_name);
      const {dir,anchored} = await uploadDir(false);
      try {
        const keys = pendingDeleteKeys(eventId,orderId,proof,await dir.stat());
        if (!await getDeleteMarker(conn,keys[0]) || !await getDeleteMarker(conn,keys[1])) throw new HttpError(409, 'El directorio o justificante de la purga ha cambiado; requiere revisión.');
        const present = await inspectDeleteFile(anchored,proof,true);
        try {
          if (present) await fs.unlink(`${anchored}/${proof.stored_name}`);
          // Aun en ENOENT: asegura el unlink anterior antes de retirar metadata.
          await dir.sync();
        } catch { throw new HttpError(503, 'No se pudo completar la purga del archivo; conserva la reserva y reintenta tras revisar el almacén.'); }
        await finishDelete(conn,o,eventId,orderId,proof,keys);
      } finally { await dir.close().catch(() => {}); }
    }); } catch (error) {
      // La primera transacción ya pudo confirmar una intención y la segunda
      // pudo hacer unlink o COMMIT. Nunca presentarlo como rechazo sin cambios.
      const detail = error instanceof HttpError && error.status < 500 ? ` ${error.message}` : '';
      return res.status(503).json({ok:false,purgePendingOrUnknown:true,error:`Borrado incompleto o resultado incierto. Revisa la reserva y el almacén; si sigue existiendo, repite el borrado con las dos confirmaciones.${detail}`});
    }
  }
  res.json({ok:true,orderId,deleted:true});
}));
router.get('/admin/events/:eventId/public-orders', requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), admin = adminIdentity(req);
  const before = req.query.before === undefined ? null : positiveId(req.query.before);
  await limits(req,'admin',null,0);
  const orders = await transaction(db, async conn => {
    await schemaGate(conn); const [e] = await conn.execute('SELECT id FROM events WHERE id=? FOR UPDATE',[eventId]); if (e.length !== 1) throw missing();
    await lockedAdmin(conn,req,admin);
    const [rows] = await conn.execute(`SELECT o.id,o.event_id,o.status,o.declared_member,o.adult_qty,o.child_qty,o.guest_qty,o.amount_cents,
      o.full_name,o.email,o.phone,o.urbanization,o.street,o.street_number,o.block,o.floor,o.letter,o.comments,o.payment_method,o.bizum_destination,
      o.bank_reference,o.paid_at,o.delivered,o.delivered_at,o.created_at,(p.order_id IS NOT NULL) AS has_proof,
      (SELECT GROUP_CONCAT(CONCAT(n.recipient_role, ':', n.state) ORDER BY n.recipient_role SEPARATOR ', ')
        FROM public_event_notice_outbox n WHERE n.order_id=o.id AND n.kind='pending') AS pending_notices,
      (SELECT GROUP_CONCAT(CONCAT(n.recipient_role, ':', n.state) ORDER BY n.recipient_role SEPARATOR ', ')
        FROM public_event_notice_outbox n WHERE n.order_id=o.id AND n.kind='confirmed') AS confirmed_notices
      FROM public_event_orders o LEFT JOIN public_event_proofs p ON p.order_id=o.id WHERE o.event_id=? AND (? IS NULL OR o.id < ?) ORDER BY o.id DESC LIMIT 101`,[eventId,before,before]);
    return rows;
  });
  const more = orders.length > 100, page = orders.slice(0,100);
  res.json({ok:true,orders:page,nextBefore:more ? String(page[page.length-1].id) : null});
}));
router.get('/admin/events/:eventId/public-orders/overview', requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), admin = adminIdentity(req);
  await limits(req,'admin',null,0);
  const orders = await transaction(db, async conn => {
    await schemaGate(conn); const [e] = await conn.execute('SELECT id FROM events WHERE id=? FOR UPDATE',[eventId]); if (e.length !== 1) throw missing();
    await lockedAdmin(conn,req,admin);
    // schemaGate comprueba que order_id es único: este JOIN no multiplica pedidos.
    const [rows] = await conn.execute(`SELECT o.id,o.event_id,o.status,o.declared_member,o.adult_qty,o.child_qty,o.guest_qty,o.amount_cents,
      o.full_name,o.email,o.phone,o.urbanization,o.street,o.street_number,o.block,o.floor,o.letter,
      o.payment_method,o.delivered,o.created_at,(p.order_id IS NOT NULL) AS has_proof
      FROM public_event_orders o LEFT JOIN public_event_proofs p ON p.order_id=o.id
      WHERE o.event_id=? ORDER BY o.id DESC LIMIT 50001`,[eventId]);
    if (rows.length > 50000) throw new HttpError(503, 'Demasiados pedidos para mostrar el resumen completo.');
    return rows;
  });
  res.json({ok:true,orders});
}));
router.get('/admin/events/:eventId/public-orders/:orderId/proof', requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId);
  assertPublicFilesystem();
  await limits(req,'admin',null,0);
  const proof = await transaction(db, async conn => {
    const {admin} = await lockAdminOrder(conn,req,eventId,orderId,true);
    const [p] = await conn.execute('SELECT stored_name,mime_type,size_bytes FROM public_event_proofs WHERE order_id=? FOR UPDATE',[orderId]);
    if (p.length !== 1 || !storedPattern.test(p[0].stored_name)) throw missing();
    await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_proof_access','public_event_order',?,NULL)",[admin,String(orderId)]);
    return p[0];
  });
  const {dir,anchored} = await uploadDir(false); let file;
  try {
    file = await fs.open(`${anchored}/${proof.stored_name}`,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.size !== Number(proof.size_bytes) || stat.size < 1 || stat.size > MAX_BYTES) throw missing();
    const data = await file.readFile(); if (detect(data) !== proof.mime_type) throw missing();
    const ext = {'application/pdf':'pdf','image/jpeg':'jpg','image/png':'png'}[proof.mime_type]; if (!ext) throw missing();
    // Vista aislada opcional; por defecto descarga. Sin nombre suministrado por cliente.
    const inline = req.query.disposition === 'inline';
    // Chrome puede bloquear su visor de PDF con sandbox. La excepción se limita
    // al PDF inline validado; imágenes y descargas conservan el sandbox.
    const csp = inline && proof.mime_type === 'application/pdf'
      ? "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      : "default-src 'none'; sandbox; frame-ancestors 'none'";
    res.set('Content-Security-Policy', csp); res.set('X-Frame-Options','DENY'); res.set('X-Content-Type-Options','nosniff');
    res.set('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="justificante.${ext}"`); res.type(proof.mime_type).send(data);
  } finally { if (file) await file.close().catch(() => {}); await dir.close().catch(() => {}); }
}));
router.post('/admin/events/:eventId/public-orders/:orderId/confirm', strictOrigin, jsonOnly, requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !['amountCents','reference'].includes(k)) || !Number.isSafeInteger(b.amountCents) || b.amountCents < 1) throw new HttpError(400, 'Datos de confirmación no válidos.');
  const reference = clean(b.reference,'Referencia bancaria',255,true);
  await limits(req,'admin',null,0); let queued = false;
  const replay = await transaction(db, async conn => {
    const {order:o,admin} = await lockAdminOrder(conn,req,eventId,orderId);
    const calc = (Number(o.adult_qty)+Number(o.child_qty)) * (Number(o.declared_member) === 1 ? 250 : 400) + Number(o.guest_qty)*400;
    if (Number(o.member_price_cents) !== 250 || Number(o.guest_price_cents) !== 400 || Number(o.amount_cents) !== calc || b.amountCents !== calc) throw new HttpError(409, 'El importe o pedido no coinciden; revisar.');
    if (o.status === 'paid') { if (o.bank_reference === reference) return true; throw new HttpError(409, 'Este pedido ya está confirmado con otra referencia.'); }
    if (o.status !== 'pending' && o.status !== 'needs_review') throw new HttpError(409, 'Estado incompatible con confirmación.');
    // Misma normalización y tabla única que los pagos manuales existentes.
    if (!await claimManualBankReference(conn,reference,'public_event_order',orderId)) throw new HttpError(409, 'Referencia ya utilizada o no válida; requiere revisión.');
    await conn.execute("UPDATE public_event_orders SET status='paid',bank_reference=?,paid_at=UTC_TIMESTAMP(),paid_by=? WHERE id=?",[reference,admin,orderId]);
    await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_paid','public_event_order',?,?)",[admin,String(orderId),JSON.stringify({reference,amountCents:calc})]);
    await enqueuePublicCarteroNotices(conn,eventId,orderId,'confirmed'); queued = true; return false;
  }).finally(() => { if (queued) kickPublicCarteroNotices(); });
  res.json({ok:true,status:'paid',replay,warning:'Una referencia bancaria diferente no demuestra que corresponda a otra transferencia; verifica el movimiento.'});
}));
// Cancelar no borra el pedido ni el justificante: se conserva evidencia por si
// llega un pago tardío, y solo administración puede liberar las plazas.
router.post('/admin/events/:eventId/public-orders/:orderId/cancel', strictOrigin, jsonOnly, requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), b = req.body;
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !['reason','confirmNoPayment','confirmProofNoPayment'].includes(k)) ||
      b.confirmNoPayment !== true || (b.confirmProofNoPayment !== undefined && typeof b.confirmProofNoPayment !== 'boolean')) {
    throw new HttpError(400, 'Confirma que no se ha recibido ningún pago.');
  }
  const reason = clean(b.reason, 'Motivo', 255, true);
  await limits(req,'admin',null,0);
  const replay = await transaction(db, async conn => {
    const {order:o,admin} = await lockAdminOrder(conn,req,eventId,orderId);
    if (o.status === 'cancelled') return true;
    if (o.status !== 'pending') throw new HttpError(409, 'Solo se pueden cancelar pedidos pendientes sin pago confirmado.');
    const [proofs] = await conn.execute('SELECT order_id FROM public_event_proofs WHERE order_id=? FOR UPDATE',[orderId]);
    if (proofs.length && b.confirmProofNoPayment !== true) throw new HttpError(409, 'Hay un justificante: comprueba el extracto y confirma que no se ha recibido dinero.');
    await conn.execute("UPDATE public_event_orders SET status='cancelled' WHERE id=? AND status='pending'",[orderId]);
    await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_cancelled','public_event_order',?,?)",
      [admin,String(orderId),JSON.stringify({reason,confirmNoPayment:true,proofPresent:proofs.length > 0,confirmProofNoPayment:proofs.length > 0 ? true : undefined})]);
    return false;
  });
  res.json({ok:true,status:'cancelled',replay,warning:'Un pago tardío requiere revisión y posible reembolso; no garantiza plaza.'});
}));
router.post('/admin/events/:eventId/public-orders/:orderId/deliver', strictOrigin, jsonOnly, requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId);
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== 1 || typeof req.body.delivered !== 'boolean') throw new HttpError(400, 'Indica si las entradas se han entregado.');
  const delivered = req.body.delivered;
  await limits(req,'admin',null,0);
  const replay = await transaction(db, async conn => {
    const {order:o,admin} = await lockAdminOrder(conn,req,eventId,orderId);
    if (delivered) {
      if (o.status !== 'paid') throw new HttpError(409, 'Solo se entregan entradas de pedidos con pago confirmado.');
      if (Number(o.delivered) === 1) return true;
      await conn.execute('UPDATE public_event_orders SET delivered=1,delivered_at=UTC_TIMESTAMP(),delivered_by=? WHERE id=?',[admin,orderId]);
      await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_delivered','public_event_order',?,NULL)",[admin,String(orderId)]); return false;
    }
    if (Number(o.delivered) === 0 && o.delivered_at == null && o.delivered_by == null) return true;
    if (Number(o.delivered) !== 1) throw new HttpError(409, 'El estado de entrega requiere revisión.');
    await conn.execute('UPDATE public_event_orders SET delivered=0,delivered_at=NULL,delivered_by=NULL WHERE id=?',[orderId]);
    await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_delivery_corrected','public_event_order',?,NULL)",[admin,String(orderId)]); return false;
  });
  res.json({ok:true,delivered,replay});
}));
router.post('/admin/events/:eventId/public-orders/:orderId/address', strictOrigin, jsonOnly, requireAdmin, wrap(async (req,res) => {
  const eventId = positiveId(req.params.eventId), orderId = positiveId(req.params.orderId), b = req.body;
  const fields = ['urbanization','street','street_number','block','floor','letter'];
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== fields.length || fields.some(k => !Object.hasOwn(b,k))) throw new HttpError(400, 'Datos de dirección no válidos.');
  // Los mismos límites, controles y normalización que la creación del pedido.
  const address = {
    urbanization:clean(b.urbanization,'Urbanización',160,true), street:clean(b.street,'Calle',160,true),
    street_number:clean(b.street_number,'Número',40,true), block:clean(b.block ?? '','Bloque',40),
    floor:clean(b.floor ?? '','Piso',40), letter:clean(b.letter ?? '','Letra',40),
  };
  await limits(req,'admin',null,0);
  const replay = await transaction(db, async conn => {
    const {order:o,admin} = await lockAdminOrder(conn,req,eventId,orderId);
    if (fields.every(k => o[k] === address[k])) return true;
    await conn.execute('UPDATE public_event_orders SET urbanization=?,street=?,street_number=?,block=?,floor=?,letter=? WHERE id=?',
      fields.map(k => address[k]).concat(orderId));
    // La auditoría identifica la corrección, pero no guarda la dirección ni otros datos personales.
    await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'public_order_address_corrected','public_event_order',?,NULL)",[admin,String(orderId)]);
    return false;
  });
  res.json({ok:true,orderId,replay});
}));
// No reflejar errores SQL, rutas de disco, cabeceras, tokens ni cuerpos. Los
// mensajes HttpError de este módulo y transaction son constantes controladas.
router.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === 'entity.too.large') return res.status(413).json({ok:false,error:'El archivo supera los 8 MiB.'});
  if (error instanceof HttpError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599) {
    return res.status(error.status).json({ok:false,error:error.message});
  }
  return res.status(503).json({ok:false,error:'No se pudo completar o comprobar la operación. No repitas a ciegas; consulta con administración.'});
});
export default router;
