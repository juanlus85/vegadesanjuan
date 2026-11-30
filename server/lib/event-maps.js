import { HttpError } from './stripe.js';

const prefix = 'event_maps:';
const inconsistent = () => new HttpError(503, 'El enlace de Google Maps del evento requiere revisión.');
const conflict = () => new HttpError(409, 'El enlace de Google Maps ha cambiado; actualiza la lista y vuelve a editar.');

// Solo se permiten los dominios explícitos, sin credenciales ni puertos. No se
// consulta ni se sigue la URL: los enlaces cortos se conservan tal como llegan.
export function isEventMapsUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 ||
      /[\s\\\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return false;
  try {
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(decodeURIComponent(value))) return false;
  } catch { return false; }
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || !/^(?:maps\.app\.goo\.gl|goo\.gl|(?:www\.)?google\.(?:com|es)|maps\.google\.(?:com|es))$/i.test(authority)) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname !== authority.toLowerCase()) return false;
  if (url.hostname === 'goo.gl') return url.pathname.startsWith('/maps/') && url.pathname.length > '/maps/'.length;
  if (['google.com', 'www.google.com', 'google.es', 'www.google.es'].includes(url.hostname)) {
    return url.pathname === '/maps' || url.pathname.startsWith('/maps/');
  }
  return true;
}

export function eventMapsInput(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 2048 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) {
    throw new HttpError(400, 'El enlace de Google Maps debe ser una URL HTTPS válida de Google Maps de hasta 2048 caracteres.');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!isEventMapsUrl(trimmed)) throw new HttpError(400, 'El enlace de Google Maps debe ser una URL HTTPS válida de Google Maps de hasta 2048 caracteres, sin credenciales.');
  return trimmed;
}

// La colación de settings puede ignorar mayúsculas, acentos y espacios: la
// comparación binaria impide atribuir al evento una clave parecida pero distinta.
export const eventMapsJoin = `LEFT JOIN settings event_maps ON event_maps.setting_key = CONCAT('event_maps:', e.id)
  AND BINARY event_maps.setting_key = BINARY CONCAT('event_maps:', e.id)`;
export const eventMapsColumns = 'event_maps.setting_key AS _maps_key, event_maps.setting_value AS _maps_value';

export function eventMapsFromRow(row) {
  return row._maps_key === prefix + String(row.id) && isEventMapsUrl(row._maps_value) ? row._maps_value : null;
}

export function withEventMaps(row) {
  const mapsUrl = eventMapsFromRow(row);
  const { _maps_key, _maps_value, ...event } = row;
  return { ...event, mapsUrl };
}

// El llamador ya ha verificado assertEventSlugSchema y bloqueado el evento. Los
// escritores de este prefijo deben seguir el mismo protocolo. La búsqueda por
// índice también detecta una clave distinta que colisione según la colación.
export async function setEventMaps(conn, eventId, mapsUrl, options = {}) {
  const key = prefix + String(eventId);
  const [rows] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [key]);
  if (rows.length > 1 || (rows.length && (rows[0].setting_key !== key || !isEventMapsUrl(rows[0].setting_value)))) throw inconsistent();
  if (options.creating && rows.length) throw inconsistent();
  const old = rows.length ? rows[0].setting_value : null;
  if (Object.hasOwn(options, 'previousMapsUrl') && options.previousMapsUrl !== old) throw conflict();
  if (options.checkOnly || mapsUrl === old) return;

  if (old === null) {
    try {
      await conn.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', [key, mapsUrl]);
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY') throw conflict();
      throw error;
    }
  } else if (mapsUrl === null) {
    const [deleted] = await conn.execute(`DELETE FROM settings WHERE setting_key = ?
      AND BINARY setting_key = BINARY ? AND BINARY setting_value = BINARY ?`, [key, key, old]);
    if (Number(deleted.affectedRows) !== 1) throw inconsistent();
  } else {
    const [updated] = await conn.execute(`UPDATE settings SET setting_value = ? WHERE setting_key = ?
      AND BINARY setting_key = BINARY ? AND BINARY setting_value = BINARY ?`, [mapsUrl, key, key, old]);
    if (Number(updated.affectedRows) !== 1) throw inconsistent();
  }
  const [saved] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [key]);
  if (mapsUrl === null ? saved.length !== 0 :
      saved.length !== 1 || saved[0].setting_key !== key || saved[0].setting_value !== mapsUrl) throw inconsistent();
}
