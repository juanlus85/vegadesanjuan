import { Router, raw } from 'express';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import db from '../lib/db.js';
import { requireAdmin } from '../lib/auth.js';
import { MAX_ANNOUNCEMENT_FILE, fileError, parseFileName, validateFile, isInlineImage, openAnnouncementDirectory, safeStoredName } from '../lib/announcement-files.js';

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const idOf = value => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw fileError(400, 'Identificador no válido.');
  return Number(value);
};
const notFound = () => fileError(404, 'No se encontró el comunicado o el archivo.');
function expectedAdmin(req, _res, next) {
  try {
    const id = idOf(req.get('X-Expected-User-Id'));
    if (id !== req.session?.userId) throw fileError(409, 'La sesión ha cambiado. Actualiza la página.');
    next();
  } catch (e) { next(e); }
}
const metaKey = id => `announcement_meta:${id}`;
const invalidMeta = () => fileError(503, 'Los metadatos del comunicado requieren revisión.');
function isCivilDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8, 10));
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
function buttonValues(text, link) {
  if ((text !== null && typeof text !== 'string') || (link !== null && typeof link !== 'string')) throw fileError(400, 'Indica el texto y el enlace del botón.');
  if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text || '') || /[\p{Cc}\p{Cf}\p{Cs}\\]/u.test(link || '')) throw fileError(400, 'Texto o enlace del botón no válidos.');
  const buttonText = (text || '').trim(), buttonUrl = (link || '').trim();
  if (!buttonText && !buttonUrl) return { buttonText: null, buttonUrl: null };
  if (!buttonText || !buttonUrl || Array.from(buttonText).length > 100 || buttonUrl.length > 2048) throw fileError(400, 'Indica el texto y el enlace del botón (máximo 100 y 2048 caracteres).');
  let valid = buttonUrl.startsWith('/') && !buttonUrl.startsWith('//');
  if (!valid && /^https?:\/\//i.test(buttonUrl)) {
    try { const url = new URL(buttonUrl); valid = ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password; } catch { /* URL inválida */ }
  }
  if (!valid) throw fileError(400, 'El enlace debe ser http://, https:// o una ruta interna que empiece por /.');
  return { buttonText, buttonUrl };
}
function parseMeta(value) {
  let meta;
  try { meta = JSON.parse(value); } catch { throw invalidMeta(); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
      (meta.displayDate !== null && !isCivilDate(meta.displayDate)) || typeof meta.archived !== 'boolean') throw invalidMeta();
  let button = { buttonText: null, buttonUrl: null };
  if (Object.hasOwn(meta, 'buttonText') || Object.hasOwn(meta, 'buttonUrl')) {
    if (!Object.hasOwn(meta, 'buttonText') || !Object.hasOwn(meta, 'buttonUrl')) throw invalidMeta();
    try { button = buttonValues(meta.buttonText, meta.buttonUrl); } catch { throw invalidMeta(); }
  }
  return { displayDate: meta.displayDate, archived: meta.archived, ...button };
}
function input(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.title !== 'string' || typeof body.body !== 'string' || typeof body.published !== 'boolean') throw fileError(400, 'Indica título, texto y estado de publicación.');
  const title = body.title.trim(), text = body.body.trim();
  if (!title || Array.from(title).length > 200 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(title) || !text || text.length > 100000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw fileError(400, 'Título o texto no válidos.');
  const data = { title, body: text, published: body.published };
  if (Object.hasOwn(body, 'displayDate')) {
    if (body.displayDate !== null && !isCivilDate(body.displayDate)) throw fileError(400, 'La fecha debe ser una fecha civil válida con formato AAAA-MM-DD, o null.');
    data.displayDate = body.displayDate;
  }
  if (Object.hasOwn(body, 'archived')) {
    if (typeof body.archived !== 'boolean') throw fileError(400, 'El estado de archivo debe ser booleano.');
    data.archived = body.archived;
  }
  if (Object.hasOwn(body, 'buttonText') || Object.hasOwn(body, 'buttonUrl')) {
    if (!Object.hasOwn(body, 'buttonText') || !Object.hasOwn(body, 'buttonUrl')) throw fileError(400, 'Indica tanto el texto como el enlace del botón.');
    Object.assign(data, buttonValues(body.buttonText, body.buttonUrl));
  }
  return data;
}
const attachment = a => ({ id: Number(a.a_id), name: a.original_name, mime: a.mime_type, size: Number(a.size_bytes) });
function rowsToAnnouncements(rows) {
  const result = new Map();
  for (const row of rows) {
    const id = Number(row.id);
    if (!result.has(id)) {
      const meta = row.meta_key == null ? { displayDate: null, archived: false, buttonText: null, buttonUrl: null } : parseMeta(row.meta_value);
      result.set(id, { id, title: row.title, body: row.body, published: Number(row.published) === 1,
        createdAt: row.created_at, updatedAt: row.updated_at, displayDate: meta.displayDate ?? row.created_at.slice(0, 10),
        archived: meta.archived, buttonText: meta.buttonText, buttonUrl: meta.buttonUrl, attachments: [] });
    }
    if (row.a_id != null) result.get(id).attachments.push(attachment(row));
  }
  return [...result.values()].sort((a, b) => a.displayDate < b.displayDate ? 1 : a.displayDate > b.displayDate ? -1 : b.id - a.id);
}
async function list(connection, publicOnly, id = null, archived = false) {
  const [rows] = await connection.execute(`SELECT n.id,n.title,n.body,n.published,n.created_at,n.updated_at,
    a.id AS a_id,a.original_name,a.mime_type,a.size_bytes,s.setting_key AS meta_key,s.setting_value AS meta_value FROM announcements n
    LEFT JOIN announcement_attachments a ON a.announcement_id=n.id AND a.state='ready'
    LEFT JOIN settings s ON s.setting_key=CONCAT('announcement_meta:',n.id)
      AND BINARY s.setting_key=BINARY CONCAT('announcement_meta:',n.id)
    WHERE n.deleted=0${publicOnly ? ' AND n.published=1' : ''}${id ? ' AND n.id=?' : ''}
    ORDER BY n.created_at DESC,n.id DESC,a.id ASC`, id ? [id] : []);
  const announcements = rowsToAnnouncements(rows);
  return publicOnly ? announcements.filter(item => item.archived === archived) : announcements;
}
async function saveMeta(conn, id, data, creating = false) {
  const hasDate = Object.hasOwn(data, 'displayDate'), hasArchived = Object.hasOwn(data, 'archived'), hasButton = Object.hasOwn(data, 'buttonText');
  if (!creating && !hasDate && !hasArchived && !hasButton) return;
  const key = metaKey(id);
  const [rows] = await conn.execute('SELECT setting_key,setting_value FROM settings WHERE setting_key=? FOR UPDATE', [key]);
  if (rows.length > 1 || (rows.length && (rows[0].setting_key !== key || creating))) throw invalidMeta();
  if (!hasDate && !hasArchived && !hasButton) return;
  const meta = rows.length ? parseMeta(rows[0].setting_value) : { displayDate: null, archived: false, buttonText: null, buttonUrl: null };
  if (hasDate) meta.displayDate = data.displayDate;
  if (hasArchived) meta.archived = data.archived;
  if (hasButton) { meta.buttonText = data.buttonText; meta.buttonUrl = data.buttonUrl; }
  const value = JSON.stringify(meta);
  if (rows.length) await conn.execute('UPDATE settings SET setting_value=? WHERE setting_key=? AND BINARY setting_key=BINARY ?', [value, key, key]);
  else await conn.execute('INSERT INTO settings (setting_key,setting_value) VALUES (?,?)', [key, value]);
}
async function transaction(pool, fn) {
  const conn = await pool.getConnection(); let commitStarted = false, destroyed = false;
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    commitStarted = true;
    await conn.commit();
    return result;
  } catch (error) {
    if (!commitStarted) { try { await conn.rollback(); } catch { destroyed = true; try { conn.destroy(); } catch {} } }
    else { destroyed = true; try { conn.destroy(); } catch {} throw fileError(503, 'No se pudo confirmar la operación. Consulta el estado antes de repetirla.'); }
    throw error;
  } finally { if (!destroyed) { try { conn.release(); } catch {} } }
}
async function lockParent(conn, id, allowDeleted = false) {
  const [rows] = await conn.execute('SELECT id,deleted FROM announcements WHERE id=? FOR UPDATE', [id]);
  if (rows.length !== 1 || (!allowDeleted && Number(rows[0].deleted) !== 0)) throw notFound();
  return rows[0];
}
async function unlinkStored(name) {
  safeStoredName(name);
  const opened = await openAnnouncementDirectory(false);
  if (!opened) return;
  try {
    const target = `${opened.base}/${name}`;
    let stat;
    try { stat = await fs.lstat(target); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o600 || (process.getuid && stat.uid !== process.getuid()) || stat.nlink !== 1) throw fileError(503, 'El archivo privado requiere revisión manual.');
    await fs.unlink(target); await opened.dir.sync();
  } finally { await opened.dir.close(); }
}
async function purgeAttachment(pool, parentId, attachmentId, stalePending = false) {
  return transaction(pool, async conn => {
    const parent = await lockParent(conn, parentId, true);
    const [rows] = await conn.execute('SELECT id,stored_name,state,created_at FROM announcement_attachments WHERE id=? AND announcement_id=? FOR UPDATE', [attachmentId, parentId]);
    const row = rows[0]; if (!row) return;
    if (row.state !== 'deleting' && !(stalePending && row.state === 'pending') && !Number(parent.deleted)) return;
    await unlinkStored(row.stored_name);
    await conn.execute('DELETE FROM announcement_attachments WHERE id=? AND announcement_id=?', [attachmentId, parentId]);
  });
}
async function purgeParent(pool, id) {
  return transaction(pool, async conn => {
    const parent = await lockParent(conn, id, true);
    if (!Number(parent.deleted)) return;
    const [rows] = await conn.execute('SELECT id,stored_name FROM announcement_attachments WHERE announcement_id=? ORDER BY id FOR UPDATE', [id]);
    for (const row of rows) await unlinkStored(row.stored_name);
    await conn.execute('DELETE FROM announcement_attachments WHERE announcement_id=?', [id]);
    const key = metaKey(id);
    await conn.execute('DELETE FROM settings WHERE setting_key=? AND BINARY setting_key=BINARY ?', [key, key]);
    await conn.execute('DELETE FROM announcements WHERE id=? AND deleted=1', [id]);
  });
}
// Solo procesa nombres pertenecientes a filas del diario; nunca escanea ni borra otros archivos.
export async function cleanupAnnouncements(pool = db) {
  const [parents] = await pool.execute('SELECT id FROM announcements WHERE deleted=1 ORDER BY id LIMIT 25');
  for (const p of parents) {
    try { await purgeParent(pool, Number(p.id)); } catch (e) { if (e.status !== 404) console.error('Limpieza de comunicado pendiente; revisar almacenamiento.'); }
  }
  const [rows] = await pool.execute("SELECT id,announcement_id,state FROM announcement_attachments WHERE state='deleting' OR (state='pending' AND created_at < DATE_SUB(NOW(), INTERVAL 15 MINUTE)) ORDER BY id LIMIT 25");
  for (const row of rows) {
    try { await purgeAttachment(pool, Number(row.announcement_id), Number(row.id), row.state === 'pending'); } catch (e) { if (e.status !== 404) console.error('Limpieza de adjunto pendiente; revisar almacenamiento.'); }
  }
}
export function startAnnouncementCleanup(pool = db) {
  let busy = false;
  const run = async () => {
    if (busy) return; busy = true;
    try { await cleanupAnnouncements(pool); } catch { console.error('No se pudo revisar la limpieza de comunicados.'); } finally { busy = false; }
  };
  void run();
  const timer = setInterval(run, 60_000); timer.unref();
  return () => clearInterval(timer);
}

export function createAnnouncementsRouter({ pool = db, authenticate = requireAdmin } = {}) {
  const router = Router();
  router.get('/public/announcements', wrap(async (req, res) => res.json({ ok: true, announcements: await list(pool, true, null, req.query.archived === '1') })));
  router.get('/admin/announcements', authenticate, wrap(async (_req, res) => res.json({ ok: true, announcements: await list(pool, false) })));
  router.post('/admin/announcements', authenticate, expectedAdmin, wrap(async (req, res) => {
    const data = input(req.body);
    const result = await transaction(pool, async conn => {
      const [created] = await conn.execute('INSERT INTO announcements (title,body,published) VALUES (?,?,?)', [data.title, data.body, Number(data.published)]);
      await saveMeta(conn, Number(created.insertId), data, true);
      return (await list(conn, false, Number(created.insertId)))[0];
    });
    res.status(201).json({ ok: true, announcement: result });
  }));
  router.put('/admin/announcements/:id', authenticate, expectedAdmin, wrap(async (req, res) => {
    const id = idOf(req.params.id), data = input(req.body);
    const result = await transaction(pool, async conn => {
      await lockParent(conn, id);
      await conn.execute('UPDATE announcements SET title=?,body=?,published=? WHERE id=?', [data.title, data.body, Number(data.published), id]);
      await saveMeta(conn, id, data);
      return (await list(conn, false, id))[0];
    });
    res.json({ ok: true, announcement: result });
  }));
  router.delete('/admin/announcements/:id', authenticate, expectedAdmin, wrap(async (req, res) => {
    const id = idOf(req.params.id);
    await transaction(pool, async conn => {
      await lockParent(conn, id, true);
      await conn.execute('UPDATE announcements SET deleted=1 WHERE id=?', [id]);
      await conn.execute("UPDATE announcement_attachments SET state='deleting' WHERE announcement_id=?", [id]);
    });
    await purgeParent(pool, id);
    res.json({ ok: true });
  }));
  let uploads = 0;
  router.post('/admin/announcements/:id/attachments', authenticate, expectedAdmin, (req, res, next) => {
    if (uploads >= 4) return res.status(503).json({ ok: false, error: 'Hay varias subidas en curso. Inténtalo más tarde.' });
    uploads++; let ended = false;
    const release = () => { if (!ended) { ended = true; uploads--; } };
    res.once('finish', release); res.once('close', release); next();
  }, raw({ type: 'application/octet-stream', limit: MAX_ANNOUNCEMENT_FILE, inflate: false }), wrap(async (req, res) => {
    const id = idOf(req.params.id), name = parseFileName(req.get('X-File-Name')), mime = validateFile(name, req.body);
    const stored = randomBytes(32).toString('hex');
    // La fila pendiente se confirma antes de crear cualquier archivo: permite recuperar caídas.
    const attachmentId = await transaction(pool, async conn => {
      await lockParent(conn, id);
      const [created] = await conn.execute("INSERT INTO announcement_attachments (announcement_id,original_name,stored_name,mime_type,size_bytes,state) VALUES (?,?,?,?,?,'pending')", [id, name, stored, mime, req.body.length]);
      return Number(created.insertId);
    });
    await transaction(pool, async conn => {
      await lockParent(conn, id);
      const [rows] = await conn.execute('SELECT id,state FROM announcement_attachments WHERE id=? AND announcement_id=? FOR UPDATE', [attachmentId, id]);
      if (rows.length !== 1 || rows[0].state !== 'pending') throw notFound();
      const opened = await openAnnouncementDirectory(true); let file;
      try {
        file = await fs.open(`${opened.base}/${safeStoredName(stored)}`, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
        await file.writeFile(req.body); await file.sync(); await file.close(); file = null; await opened.dir.sync();
        await conn.execute("UPDATE announcement_attachments SET state='ready' WHERE id=? AND state='pending'", [attachmentId]);
      } finally { await file?.close().catch(() => {}); await opened.dir.close(); }
    });
    res.status(201).json({ ok: true, attachment: { id: attachmentId, name, mime, size: req.body.length } });
  }));
  router.delete('/admin/announcements/:id/attachments/:attachmentId', authenticate, expectedAdmin, wrap(async (req, res) => {
    const parentId = idOf(req.params.id), id = idOf(req.params.attachmentId);
    await transaction(pool, async conn => {
      await lockParent(conn, parentId);
      const [rows] = await conn.execute('SELECT id FROM announcement_attachments WHERE id=? AND announcement_id=? FOR UPDATE', [id, parentId]);
      if (rows.length !== 1) throw notFound();
      await conn.execute("UPDATE announcement_attachments SET state='deleting' WHERE id=? AND announcement_id=?", [id, parentId]);
    });
    await purgeAttachment(pool, parentId, id);
    res.json({ ok: true });
  }));
  async function download(req, res, publicOnly) {
    const id = idOf(req.params.attachmentId);
    const [rows] = await pool.execute(`SELECT a.original_name,a.stored_name,a.mime_type,a.size_bytes FROM announcement_attachments a
      JOIN announcements n ON n.id=a.announcement_id WHERE a.id=? AND a.state='ready' AND n.deleted=0${publicOnly ? ' AND n.published=1' : ''}`, [id]);
    if (rows.length !== 1) throw notFound();
    const row = rows[0], name = safeStoredName(row.stored_name), opened = await openAnnouncementDirectory(false);
    if (!opened) throw notFound();
    let file, bytes;
    try {
      try { file = await fs.open(`${opened.base}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (e) { if (e.code === 'ENOENT') throw notFound(); throw e; }
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || (process.getuid && stat.uid !== process.getuid()) || stat.size !== Number(row.size_bytes) || stat.size < 1 || stat.size > MAX_ANNOUNCEMENT_FILE) throw fileError(503, 'El archivo privado requiere revisión manual.');
      bytes = await file.readFile();
      if (isInlineImage(row.mime_type) && validateFile(row.original_name, bytes) !== row.mime_type) throw fileError(503, 'La imagen requiere revisión manual.');
    } finally { await file?.close().catch(() => {}); await opened.dir.close(); }
    const isPdf = row.mime_type === 'application/pdf';
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': isPdf
        ? "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        : "default-src 'none'; sandbox; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    if (isPdf || isInlineImage(row.mime_type)) res.set('Content-Disposition', 'inline').type(row.mime_type);
    else { res.attachment(row.original_name); res.type('application/octet-stream'); }
    res.send(bytes);
  }
  router.get('/public/announcements/attachments/:attachmentId', wrap((req, res) => download(req, res, true)));
  router.get('/admin/announcements/attachments/:attachmentId', authenticate, wrap((req, res) => download(req, res, false)));
  return router;
}
export default createAnnouncementsRouter();
