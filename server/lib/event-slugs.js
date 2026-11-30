import { HttpError, transaction } from './stripe.js';

const eventPrefix = 'event_slug_event:';
const slugPrefix = 'event_slug:';
const inconsistent = () => new HttpError(503, 'La dirección personalizada del evento requiere revisión.');
const retryWithSlugLocks = new Error('Reintentar con el protocolo de escritura de slugs.');

// La comparación con el texto completo evita que $ acepte un salto de línea final.
export function isEventSlug(value) {
  if (typeof value !== 'string' || value.length > 60) return false;
  const match = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(value);
  return !!match && match[0] === value && !/^[0-9]+$/.test(value);
}

export function eventSlugInput(value) {
  if (value === null || value === '') return null;
  if (!isEventSlug(value)) throw new HttpError(400, 'La dirección personalizada debe tener hasta 60 caracteres, usar solo minúsculas ASCII, números o guiones separados y no ser exclusivamente numérica.');
  return value;
}

// Se usan las dos claves y comparaciones binarias: la colación de settings puede
// ignorar mayúsculas, acentos o espacios. Los alias son privados a la consulta.
export const eventSlugJoins = `
  LEFT JOIN settings event_slug_by_event ON event_slug_by_event.setting_key = CONCAT('event_slug_event:', e.id)
    AND BINARY event_slug_by_event.setting_key = BINARY CONCAT('event_slug_event:', e.id)
  LEFT JOIN settings event_slug_by_slug ON event_slug_by_slug.setting_key = CONCAT('event_slug:', event_slug_by_event.setting_value)
    AND BINARY event_slug_by_slug.setting_key = BINARY CONCAT('event_slug:', event_slug_by_event.setting_value)
    AND BINARY event_slug_by_slug.setting_value = BINARY CAST(e.id AS CHAR)`;
export const eventSlugColumns = `event_slug_by_event.setting_value AS _slug_value, event_slug_by_slug.setting_key AS _slug_reverse_key`;

export function eventSlugFromRow(row) {
  return isEventSlug(row._slug_value) && row._slug_reverse_key === slugPrefix + row._slug_value ? row._slug_value : null;
}

export function withEventSlug(row) {
  const slug = eventSlugFromRow(row);
  const { _slug_value, _slug_reverse_key, ...event } = row;
  return { ...event, slug };
}

// Invocar dentro de la transacción, ANTES de escribir. Los SELECT adquieren
// bloqueo de metadatos hasta COMMIT, evitando que un DDL cambie las garantías
// entre esta comprobación y la escritura. También se verifica events: de otro
// modo un rollback de settings no podría revertir el evento.
export async function assertEventSlugSchema(conn) {
  try {
    await conn.execute('SELECT id FROM events LIMIT 0 FOR UPDATE');
    await conn.execute('SELECT setting_key, setting_value FROM settings LIMIT 0 FOR UPDATE');
    const [tables] = await conn.execute(`SELECT TABLE_NAME AS table_name, TABLE_TYPE AS table_type, ENGINE AS engine
      FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('events', 'settings')`);
    const [columns] = await conn.execute(`SELECT COLUMN_NAME AS column_name, DATA_TYPE AS data_type,
      CHARACTER_MAXIMUM_LENGTH AS max_length, IS_NULLABLE AS is_nullable, EXTRA AS extra
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'settings'
      AND COLUMN_NAME IN ('setting_key', 'setting_value')`);
    const [primary] = await conn.execute(`SELECT COLUMN_NAME AS column_name, SEQ_IN_INDEX AS seq_in_index,
      NON_UNIQUE AS non_unique, SUB_PART AS sub_part FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'settings' AND INDEX_NAME = 'PRIMARY'`);
    const tableOk = name => tables.filter(row => row.table_name === name && row.table_type === 'BASE TABLE' &&
      String(row.engine).toLowerCase() === 'innodb').length === 1;
    const key = columns.find(row => row.column_name === 'setting_key');
    const value = columns.find(row => row.column_name === 'setting_value');
    if (!tableOk('events') || !tableOk('settings') || columns.length !== 2 || !key || !value ||
        String(key.data_type).toLowerCase() !== 'varchar' || Number(key.max_length) !== 100 || key.is_nullable !== 'NO' ||
        String(value.data_type).toLowerCase() !== 'text' || !['YES', 'NO'].includes(value.is_nullable) ||
        /generated/i.test(String(key.extra || '')) || /generated/i.test(String(value.extra || '')) ||
        primary.length !== 1 || primary[0].column_name !== 'setting_key' || Number(primary[0].seq_in_index) !== 1 ||
        Number(primary[0].non_unique) !== 0 || primary[0].sub_part != null) throw inconsistent();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'La tabla de direcciones personalizadas no garantiza transacciones o clave primaria completas; requiere revisión.');
  }
}

function referencesId(value, id) {
  if (typeof value !== 'string') return false;
  // Detectar también referencias numéricas no canónicas como 001, sin convertir
  // a Number y sin confundir IDs grandes por pérdida de precisión.
  return /^[0-9]+$/.test(value) && value.replace(/^0+/, '') === id;
}

// El llamador ya tiene bloqueada la fila del evento. Todos los escritores de
// estos prefijos deben cumplir el mismo protocolo. Nunca se usa UPSERT: una
// colisión en la clave primaria reserva el slug de forma atómica.
export async function setEventSlug(conn, eventId, slug, options = {}) {
  const { creating = false, readCommittedNoopOnly = false } = options;
  const id = String(eventId), eventKey = eventPrefix + id;
  const [oldRows] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [eventKey]);
  if (oldRows.length > 1 || (oldRows.length && (oldRows[0].setting_key !== eventKey || !isEventSlug(oldRows[0].setting_value)))) throw inconsistent();
  const oldSlug = oldRows.length ? oldRows[0].setting_value : null;
  if (Object.hasOwn(options, 'previousSlug') && options.previousSlug !== oldSlug) {
    throw new HttpError(409, 'La dirección del evento ha cambiado; actualiza la lista y vuelve a editar.');
  }

  // Esta vía solo se usa con READ COMMITTED y no permite escribir mappings.
  // El bloqueo del evento serializa todos los escritores de referencias a su
  // ID; la lectura actual detecta huérfanos sin bloquear los demás slugs.
  if (readCommittedNoopOnly) {
    if (creating || slug !== oldSlug) throw retryWithSlugLocks;
    const [reverseRows] = await conn.execute(`SELECT setting_key, setting_value FROM settings
      WHERE setting_key LIKE ? ESCAPE '=' ORDER BY setting_key`, ['event=_slug:%']);
    const references = reverseRows.filter(row => typeof row.setting_key === 'string' &&
      row.setting_key.startsWith(slugPrefix) && referencesId(row.setting_value, id));
    if (oldSlug === null ? references.length !== 0 :
      references.length !== 1 || references[0].setting_key !== slugPrefix + oldSlug || references[0].setting_value !== id) throw inconsistent();
    if (oldSlug !== null) {
      const [oldReverse] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [slugPrefix + oldSlug]);
      if (oldReverse.length !== 1 || oldReverse[0].setting_key !== slugPrefix + oldSlug || oldReverse[0].setting_value !== id) throw inconsistent();
    }
    return;
  }

  // Se buscan también índices inversos huérfanos o adicionales de este ID.
  // Bloquear en orden de clave permite inspeccionar una lectura actual, no un
  // snapshot anterior; no se modifica ningún registro de otro evento.
  const [reverseRows] = await conn.execute(`SELECT setting_key, setting_value FROM settings
    WHERE setting_key LIKE ? ESCAPE '=' ORDER BY setting_key FOR UPDATE`, ['event=_slug:%']);
  const references = reverseRows.filter(row => typeof row.setting_key === 'string' &&
    row.setting_key.startsWith(slugPrefix) && referencesId(row.setting_value, id));
  if (creating && (oldRows.length || references.length)) throw inconsistent();
  if (oldSlug === null ? references.length !== 0 :
    references.length !== 1 || references[0].setting_key !== slugPrefix + oldSlug || references[0].setting_value !== id) throw inconsistent();
  // La colación puede encontrar una clave distinta por mayúsculas o acentos;
  // verificar también la clave inversa por su índice y cotejar los bytes.
  if (oldSlug !== null) {
    const [oldReverse] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [slugPrefix + oldSlug]);
    if (oldReverse.length !== 1 || oldReverse[0].setting_key !== slugPrefix + oldSlug || oldReverse[0].setting_value !== id) throw inconsistent();
  }
  if (slug === oldSlug) return;

  if (slug !== null) {
    try {
      await conn.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', [slugPrefix + slug, id]);
    } catch (error) {
      if (error?.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'La dirección personalizada ya está reservada por otro evento.');
      throw error;
    }
  }
  if (oldSlug !== null) {
    for (const [key, value] of [[slugPrefix + oldSlug, id], [eventKey, oldSlug]]) {
      const [deleted] = await conn.execute(`DELETE FROM settings WHERE setting_key = ?
        AND BINARY setting_key = BINARY ? AND BINARY setting_value = BINARY ?`, [key, key, value]);
      if (Number(deleted.affectedRows) !== 1) throw inconsistent();
    }
  }
  if (slug !== null) {
    // Si apareciera una clave por evento inconsistente, INSERT falla sin sustituirla.
    await conn.execute('INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)', [eventKey, slug]);
    for (const [key, value] of [[eventKey, slug], [slugPrefix + slug, id]]) {
      const [saved] = await conn.execute('SELECT setting_key, setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [key]);
      if (saved.length !== 1 || saved[0].setting_key !== key || saved[0].setting_value !== value) throw inconsistent();
    }
  }
}

// Los bloqueos de huecos de InnoDB pueden provocar interbloqueos incluso entre
// dos INSERT concurrentes del mismo slug. Solo se reintenta una transacción que
// MySQL ha abortado inequívocamente; COMMIT incierto ya se transforma en 503.
export async function slugTransaction(pool, fn, { optimizeNoop = false } = {}) {
  if (optimizeNoop) {
    const readCommittedPool = {
      async getConnection() {
        const conn = await pool.getConnection();
        try {
          // Afecta solo a la siguiente transacción, no a la sesión reutilizada.
          await conn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
          return conn;
        } catch (error) {
          conn.release();
          throw error;
        }
      },
    };
    try {
      return await transaction(readCommittedPool, conn => fn(conn, { readCommittedNoopOnly: true }));
    } catch (error) {
      if (error !== retryWithSlugLocks) throw error;
      // No se ha modificado ningún mapping: reiniciar con el aislamiento y el
      // protocolo original antes de reservar o liberar una dirección.
    }
  }
  for (let attempt = 0; ; attempt++) {
    try { return await transaction(pool, fn); }
    catch (error) {
      if (error?.code !== 'ER_LOCK_DEADLOCK' || attempt >= 3) throw error;
    }
  }
}
