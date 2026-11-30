import { Router, raw } from 'express';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from '../lib/db.js';
import { requireAdmin } from '../lib/auth.js';
import { madridDateTime } from '../lib/stripe.js';
import { eventSlugColumns, eventSlugFromRow, eventSlugJoins, isEventSlug } from '../lib/event-slugs.js';
import { eventMapsColumns, eventMapsFromRow, eventMapsJoin } from '../lib/event-maps.js';

const router = Router();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const maxBytes = 5 * 1024 * 1024;
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
function eventId(value) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) throw fail(400, 'Identificador de evento no válido.');
  return Number(value);
}
function typeOf(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
// Raíz privada ya empleada en Plesk; solo se sirve la imagen seleccionada, nunca el directorio ni justificantes.
async function imageDirectory(create = false) {
  const configured = process.env.UPLOADS_DIR;
  if (!configured || !path.isAbsolute(configured) || process.env.PROOF_STORAGE === 'mysql') throw fail(503, 'El almacenamiento persistente de imágenes no está configurado.');
  let parent, directory;
  try {
    const resolved = path.resolve(configured), canonical = await fs.realpath(resolved), project = await fs.realpath(root);
    const rel = path.relative(project, canonical);
    if (canonical !== resolved || rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) throw new Error('directorio inseguro');
    parent = await fs.open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = await parent.stat();
    if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || (process.getuid && stat.uid !== process.getuid()) || await fs.realpath(`/proc/self/fd/${parent.fd}`) !== canonical) throw new Error('directorio inseguro');
    const sub = `/proc/self/fd/${parent.fd}/event-images`;
    if (create) await fs.mkdir(sub, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    directory = await fs.open(sub, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const subStat = await directory.stat();
    if (!subStat.isDirectory() || (subStat.mode & 0o7777) !== 0o700 || (process.getuid && subStat.uid !== process.getuid())) throw new Error('subdirectorio inseguro');
    await parent.close();
    return { directory, base: `/proc/self/fd/${directory.fd}` };
  } catch (error) {
    await directory?.close().catch(() => {}); await parent?.close().catch(() => {});
    if (error.code === 'ENOENT' && !create) return null;
    throw fail(503, 'No se puede acceder al almacenamiento privado de imágenes.');
  }
}
async function imageData(id) {
  const opened = await imageDirectory();
  if (!opened) return null;
  let file;
  try {
    file = await fs.open(`${opened.base}/${id}`, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes) return null;
    const bytes = await file.readFile(), mime = typeOf(bytes);
    return mime ? { bytes, mime } : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { await file?.close().catch(() => {}); await opened.directory.close(); }
}
async function existingEvent(id, publicOnly = false) {
  const [rows] = await db.execute(`SELECT id FROM events WHERE id = ?${publicOnly ? ' AND published = 1' : ''}`, [id]);
  if (rows.length !== 1) throw fail(404, 'Evento no encontrado.');
}
function adminIdentity(req, _res, next) {
  if (req.get('X-Expected-User-Id') !== String(req.session.userId)) return next(fail(409, 'La sesión ha cambiado. Actualiza la página.'));
  next();
}
async function respondImage(req, res, publicOnly) {
  const id = eventId(req.params.id);
  await existingEvent(id, publicOnly);
  const image = await imageData(id);
  if (!image) throw fail(404, 'Imagen no encontrada.');
  res.set({ 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' });
  res.type(image.mime).send(image.bytes);
}
router.get('/public/events/:id/image', wrap((req, res) => respondImage(req, res, true)));
router.get('/admin/events/:id/image', requireAdmin, wrap((req, res) => respondImage(req, res, false)));
router.get('/public/events/:id', wrap(async (req, res) => {
  const selector = req.params.id;
  const numeric = /^[0-9]+$/.exec(selector);
  const isNumeric = !!numeric && numeric[0] === selector;
  const id = isNumeric ? eventId(selector) : null;
  if (!isNumeric && !isEventSlug(selector)) throw fail(400, 'Dirección de evento no válida.');
  const slugKey = isNumeric ? null : `event_slug:${selector}`;
  const [rows] = await db.execute(`SELECT e.id,e.title,e.description,e.location,DATE_FORMAT(e.starts_at, '%Y-%m-%d %H:%i:%s') AS starts_at,
    e.tickets_enabled,e.price_confirmed,e.member_price_cents,e.guest_price_cents,
    p.public_cartero,p.transfer_allowed,p.bizum_allowed,p.bizum_destination, ${eventMapsColumns}${isNumeric ? '' : `, ${eventSlugColumns}`}
    FROM events e LEFT JOIN event_payment_config p ON p.event_id=e.id ${isNumeric ? '' : eventSlugJoins} ${eventMapsJoin}
    WHERE ${isNumeric ? 'e.id=?' : 'event_slug_by_slug.setting_key = ? AND BINARY event_slug_by_slug.setting_key = BINARY ? AND BINARY event_slug_by_event.setting_value = BINARY ?'}
    AND e.published=1`, isNumeric ? [id] : [slugKey, slugKey, selector]);
  if (rows.length !== 1 || (!isNumeric && eventSlugFromRow(rows[0]) !== selector)) throw fail(404, 'Evento no encontrado.');
  const e = rows[0], now = new Date(), localNow = madridDateTime(now);
  const repeated = madridDateTime(new Date(now.getTime() - 3600000)) === localNow && String(e.starts_at).slice(0, 13) === localNow.slice(0, 13);
  const future = e.starts_at > localNow && !repeated;
  const publicBooking = future && Number(e.public_cartero) === 1 && Number(e.tickets_enabled) === 1 && Number(e.price_confirmed) === 1 && Number(e.member_price_cents) === 250 && Number(e.guest_price_cents) === 400 &&
    process.env.PUBLIC_CARTERO_CAPACITY_COORDINATED === 'true' && Buffer.byteLength(process.env.PUBLIC_CARTERO_LIMIT_SECRET || '') >= 32 &&
    (Number(e.transfer_allowed) === 1 || Number(e.bizum_allowed) === 1) &&
    (Number(e.bizum_allowed) !== 1 || (typeof e.bizum_destination === 'string' && !!e.bizum_destination.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(e.bizum_destination)));
  res.json({ ok: true, event: { id: Number(e.id), title: e.title, description: e.description, location: e.location, startsAt: e.starts_at,
    future, publicBooking, ticketsEnabled: Number(e.tickets_enabled) === 1, priceConfirmed: Number(e.price_confirmed) === 1,
    memberPriceCents: e.member_price_cents, guestPriceCents: e.guest_price_cents, mapsUrl: eventMapsFromRow(e) } });
}));
let activeUploads = 0;
router.put('/admin/events/:id/image', requireAdmin, adminIdentity, (req, res, next) => {
  if (activeUploads >= 4) return res.status(503).json({ ok: false, error: 'Hay varias imágenes subiendo. Vuelve a intentarlo.' });
  activeUploads++;
  res.once('close', () => { activeUploads--; });
  next();
}, raw({ type: 'application/octet-stream', limit: maxBytes }), wrap(async (req, res) => {
  const id = eventId(req.params.id);
  if (!Buffer.isBuffer(req.body) || !typeOf(req.body)) throw fail(400, 'Selecciona una imagen JPEG, PNG o WebP de hasta 5 MB.');
  await existingEvent(id);
  const opened = await imageDirectory(true), name = `${id}`, temp = `.tmp-${randomBytes(16).toString('hex')}`;
  let file;
  try {
    file = await fs.open(`${opened.base}/${temp}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    await file.writeFile(req.body); await file.close(); file = null;
    // rename reemplaza el archivo anterior de forma atómica sin acumular copias.
    await fs.rename(`${opened.base}/${temp}`, `${opened.base}/${name}`);
  } finally {
    await file?.close().catch(() => {}); await fs.unlink(`${opened.base}/${temp}`).catch(() => {}); await opened.directory.close();
  }
  res.json({ ok: true });
}));
router.delete('/admin/events/:id/image', requireAdmin, adminIdentity, wrap(async (req, res) => {
  const id = eventId(req.params.id); await existingEvent(id);
  const opened = await imageDirectory();
  if (opened) {
    try { await fs.unlink(`${opened.base}/${id}`).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    finally { await opened.directory.close(); }
  }
  res.json({ ok: true });
}));
export default router;
