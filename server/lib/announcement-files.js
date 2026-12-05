import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_ANNOUNCEMENT_FILE = 8 * 1024 * 1024;
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const fileError = (status, message) => Object.assign(new Error(message), { status });

const types = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};
const officeZip = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);
const officeOle = new Set(['doc', 'xls', 'ppt']);
const imageMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);
export const isInlineImage = mime => imageMimes.has(mime);

export function parseFileName(header) {
  if (typeof header !== 'string' || !header || header.length > 3000) throw fileError(400, 'Falta un nombre de archivo válido.');
  let name;
  try { name = decodeURIComponent(header).normalize('NFC'); } catch { throw fileError(400, 'El nombre debe estar codificado con encodeURIComponent.'); }
  if (!name || Array.from(name).length > 200 || name === '.' || name === '..' || /[/\\\p{Cc}\p{Cf}\p{Cs}<>:"|?*]/u.test(name) || /^\s|\s$/.test(name)) {
    throw fileError(400, 'El nombre del archivo no es válido.');
  }
  return name;
}

// Comprobación estructural acotada, no un decodificador ni un antivirus.
function pngValid(b) {
  if (b.length < 57 || !b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return false;
  let pos = 8, ihdr = false, data = false, end = false;
  while (pos + 12 <= b.length) {
    const len = b.readUInt32BE(pos); if (len > b.length - pos - 12) return false;
    const tag = b.toString('ascii', pos + 4, pos + 8), start = pos + 8;
    if (!ihdr) {
      if (tag !== 'IHDR' || len !== 13 || !b.readUInt32BE(start) || !b.readUInt32BE(start + 4)) return false;
      ihdr = true;
    } else if (tag === 'IHDR') return false;
    if (tag === 'IDAT' && len) data = true;
    if (tag === 'IEND') { if (len !== 0 || !data || pos + 12 !== b.length) return false; end = true; break; }
    pos += len + 12;
  }
  return ihdr && data && end;
}
function jpegValid(b) {
  if (b.length < 20 || b[0] !== 0xff || b[1] !== 0xd8 || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return false;
  let pos = 2, frame = false;
  while (pos + 1 < b.length) {
    if (b[pos++] !== 0xff) return false;
    while (b[pos] === 0xff) pos++;
    const marker = b[pos++];
    if (marker === 0xd9) return false;
    if (marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    if (pos + 2 > b.length) return false;
    const len = b.readUInt16BE(pos); if (len < 2 || pos + len > b.length) return false;
    if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      if (len < 8 || !b.readUInt16BE(pos + 3) || !b.readUInt16BE(pos + 5)) return false;
      frame = true;
    }
    if (marker === 0xda) return frame && len >= 6 && pos + len < b.length - 2;
    pos += len;
  }
  return false;
}
function webpValid(b) {
  if (b.length < 25 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP' || b.readUInt32LE(4) + 8 !== b.length) return false;
  let pos = 12, image = false;
  while (pos + 8 <= b.length) {
    const tag = b.toString('ascii', pos, pos + 4), len = b.readUInt32LE(pos + 4), start = pos + 8;
    if (len > b.length - start || start + len + (len & 1) > b.length) return false;
    if (tag === 'VP8 ' && len >= 10 && b[start + 3] === 0x9d && b[start + 4] === 0x01 && b[start + 5] === 0x2a && (b.readUInt16LE(start + 6) & 0x3fff) && (b.readUInt16LE(start + 8) & 0x3fff)) image = true;
    if (tag === 'VP8L' && len >= 5 && b[start] === 0x2f) image = true;
    pos = start + len + (len & 1);
  }
  return pos === b.length && image;
}
export function validateFile(name, bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ANNOUNCEMENT_FILE) throw fileError(400, 'El archivo debe tener entre 1 byte y 8 MiB.');
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase(), mime = types[ext];
  if (!mime) throw fileError(415, 'Este tipo de archivo no está permitido.');
  let valid = true;
  if (mime === 'image/png') valid = pngValid(bytes);
  if (mime === 'image/jpeg') valid = jpegValid(bytes);
  if (mime === 'image/webp') valid = webpValid(bytes);
  if (ext === 'pdf') valid = bytes.subarray(0, 5).toString('ascii') === '%PDF-';
  if (officeZip.has(ext)) valid = bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x50,0x4b,0x03,0x04]));
  if (officeOle.has(ext)) valid = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
  if (['txt', 'csv'].includes(ext)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); valid = !bytes.includes(0); } catch { valid = false; }
  }
  if (!valid) throw fileError(400, 'El contenido no coincide con el tipo del archivo o está incompleto.');
  return mime;
}

// Fija el directorio con descriptor O_NOFOLLOW: nunca usar nombres proporcionados por usuarios como rutas.
export async function openAnnouncementDirectory(create = false) {
  let parent, dir;
  try {
    const configured = process.env.UPLOADS_DIR;
    if (!configured || !path.isAbsolute(configured)) throw new Error('sin ruta');
    const resolved = path.resolve(configured), canonical = await fs.realpath(resolved), repository = await fs.realpath(project);
    const relative = path.relative(repository, canonical);
    if (canonical !== resolved || relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) throw new Error('ruta insegura');
    parent = await fs.open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = await parent.stat();
    if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || (process.getuid && stat.uid !== process.getuid()) || await fs.realpath(`/proc/self/fd/${parent.fd}`) !== canonical) throw new Error('permisos inseguros');
    const sub = `/proc/self/fd/${parent.fd}/announcements`;
    if (create) await fs.mkdir(sub, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    try { dir = await fs.open(sub, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch (e) { if (e.code === 'ENOENT' && !create) { await parent.close(); return null; } throw e; }
    const ds = await dir.stat();
    if (!ds.isDirectory() || (ds.mode & 0o7777) !== 0o700 || (process.getuid && ds.uid !== process.getuid())) throw new Error('permisos inseguros');
    await parent.close();
    return { dir, base: `/proc/self/fd/${dir.fd}` };
  } catch {
    await dir?.close().catch(() => {}); await parent?.close().catch(() => {});
    throw fileError(503, 'El almacenamiento privado de comunicados no está disponible o no es seguro.');
  }
}
export function safeStoredName(name) {
  if (typeof name !== 'string' || !/^[a-f0-9]{64}$/.test(name)) throw fileError(503, 'Los metadatos del archivo requieren revisión.');
  return name;
}
