import { domainToASCII } from 'node:url';
import { isEmail } from './mail.js';
import { birthDateOf } from '../routes/core.js';

// Se reutilizan isEmail y birthDateOf del alta actual. text, teléfono y segundo
// correo reproducen core.js; la vista es más estricta: campos desconocidos,
// errores de CSV, UTF-16 defectuoso y ausencia de fuente son rechazados; los
// campos obligatorios ausentes se señalan para revisión, no se sustituyen.
export const MAX_CSV_BYTES = 64 * 1024;
export const MAX_JSON_BYTES = 120 * 1024;
export const MAX_ROWS = 50;
export const HEADERS = [
  'fuente', 'nombre_titular', 'correo_contacto', 'telefono', 'vivienda', 'fecha_nacimiento_titular',
  'preferencia_pago', 'segundo_asociado', 'segundo_nombre', 'segundo_apellidos',
  'segundo_telefono', 'segundo_correo', 'segundo_fecha_nacimiento', 'numero_hijos',
  ...Array.from({ length: 5 }, (_, i) => [`hijo_${i + 1}_nombre`, `hijo_${i + 1}_fecha_nacimiento`]).flat(),
  'otras_personas_json', 'comentarios', 'clave_fuente',
];
export class CsvInputError extends Error {}
const fail = text => { throw new CsvInputError(text); };
export function csvCell(value) {
  let text = value == null ? '' : String(value);
  if (/^[\s\x00-\x1f]*[=+\-@]/u.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
export function templateCsv() { return '\ufeff' + HEADERS.map(csvCell).join(';') + '\r\n'; }

// RFC 4180 estricto: se aceptan LF o CRLF, nunca CR aislado; el delimitador
// es explícito y las comillas solo pueden aparecer al comienzo del campo.
export function parseCsv(input, delimiter) {
  if (typeof input !== 'string' || ![';', ','].includes(delimiter)) fail('CSV o separador no válido.');
  if (Buffer.byteLength(input, 'utf8') > MAX_CSV_BYTES) fail('El CSV supera 64 KiB.');
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(input)) fail('El CSV no contiene Unicode válido.');
  if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
  if (input.includes('\ufeff')) fail('La marca BOM solo se admite al principio.');
  const rows = []; let row = [], cell = '', state = 'start', started = false;
  const addCell = () => { row.push(cell); cell = ''; if (row.length > HEADERS.length) fail('Una fila tiene demasiadas columnas.'); };
  const addRow = () => { addCell(); rows.push(row); row = []; if (rows.length > MAX_ROWS + 1) fail(`El CSV admite como máximo ${MAX_ROWS} familias.`); };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]; started = true;
    if (state === 'quoted') {
      if (ch === '"') { if (input[i + 1] === '"') { cell += '"'; i++; } else state = 'closed'; }
      else if (ch === '\r') { if (input[i + 1] !== '\n') fail('El CSV contiene un retorno de carro aislado.'); cell += '\r\n'; i++; }
      else cell += ch;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[++i] !== '\n') fail('El CSV contiene un retorno de carro aislado.');
      addRow(); state = 'start'; started = false; continue;
    }
    if (ch === delimiter) { addCell(); state = 'start'; continue; }
    if (state === 'closed') fail('Hay caracteres después de cerrar comillas.');
    if (ch === '"') { if (state !== 'start') fail('Comillas CSV mal colocadas.'); state = 'quoted'; }
    else { cell += ch; state = 'unquoted'; }
  }
  if (state === 'quoted') fail('Hay un campo entrecomillado sin cerrar.');
  if (started || row.length || cell) addRow();
  if (!rows.length) fail('El CSV está vacío.');
  const headers = rows.shift();
  if (![HEADERS.length, HEADERS.length - 1].includes(headers.length) || new Set(headers).size !== headers.length ||
      headers.some(h => !HEADERS.includes(h)) || HEADERS.some(h => h !== 'clave_fuente' && !headers.includes(h))) {
    fail('Cabeceras incorrectas o duplicadas: utiliza la plantilla y el separador seleccionado.');
  }
  if (!rows.length) fail('El CSV no contiene familias.');
  return rows.map((values, index) => {
    if (values.length !== headers.length) fail(`La fila ${index + 2} tiene ${values.length} columnas; se esperaban ${headers.length}.`);
    return { clave_fuente: '', ...Object.fromEntries(headers.map((h, i) => [h, values[i]])) };
  });
}

const forbidden = /[\x00-\x1f\x7f]/;
const forbiddenOptional = /[\x00-\x1f\x7f-\x9f]/;
function validPhone(value) {
  if (!value) return true;
  const digits = value.replace(/\D/g, '');
  if (value.length > 40 || digits.length < 7 || digits.length > 15 || !/^\+?(?:[0-9]|\([0-9]{1,4}\))[0-9 ().-]*$/.test(value)) return false;
  let depth = 0;
  for (const char of value) {
    if (char === '(' && ++depth !== 1) return false;
    if (char === ')' && --depth !== 0) return false;
  }
  return depth === 0 && !/\(\s*\)/.test(value);
}
function validSecondEmail(email) {
  if (!email) return true;
  if (!isEmail(email)) return false;
  const [local, domain] = email.split('@'); const ascii = domainToASCII(domain);
  return Buffer.byteLength(local) <= 64 && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') &&
    !!ascii && ascii.length <= 253 && ascii.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}
function dateValid(value) {
  // Excel español puede exportar DD/MM/AAAA. Es el único formato local
  // aceptado: nunca se interpreta como mes/día ni como número de serie Excel.
  const spanish = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  const iso = spanish ? `${spanish[3]}-${spanish[2]}-${spanish[1]}` : value;
  try { birthDateOf(iso); return true; } catch { return false; }
}
export function dateForDb(value) {
  if (!value) return null;
  const spanish = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value);
  const iso = spanish ? `${spanish[3]}-${spanish[2]}-${spanish[1]}` : value;
  return birthDateOf(iso);
}
export function normalizedRow(raw) {
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, key === 'comentarios' || key === 'otras_personas_json' ? value : value.trim()]));
}
function norm(value) { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase(); }

export function validateRows(inputRows) {
  const results = inputRows.map((raw, index) => {
    const r = normalizedRow(raw);
    const errors = [], review = [], warnings = [];
    const check = (field, label, max, optionalRule = false) => {
      const v = r[field];
      if (v.length > max || (optionalRule ? forbiddenOptional : forbidden).test(v)) errors.push(`${label}: longitud o caracteres no válidos.`);
    };
    check('fuente', 'Fuente', 255); if (!r.fuente) errors.push('Fuente: obligatoria para trazabilidad.');
    check('clave_fuente', 'Clave de fuente', 255);
    if (!r.clave_fuente) warnings.push('Sin clave externa: la detección de reimportaciones es menos segura.');
    check('nombre_titular', 'Nombre del titular', 160); if (!r.nombre_titular) review.push('Falta nombre del titular.');
    check('vivienda', 'Vivienda', 255); if (!r.vivienda) review.push('Falta vivienda.');
    check('correo_contacto', 'Correo de contacto', 254);
    if (!r.correo_contacto) review.push('Falta correo de contacto.');
    else if (!isEmail(r.correo_contacto.toLowerCase())) errors.push('Correo de contacto no válido.');
    if (!validPhone(r.telefono)) errors.push('Teléfono no válido.');
    if (!r.fecha_nacimiento_titular) review.push('Falta fecha de nacimiento del titular.');
    else if (!dateValid(r.fecha_nacimiento_titular)) errors.push('Fecha de nacimiento del titular: real y no futura, AAAA-MM-DD o DD/MM/AAAA.');
    if (!r.preferencia_pago) review.push('Falta preferencia de pago.');
    else if (!['manual', 'single_card', 'subscription'].includes(r.preferencia_pago)) errors.push('Preferencia de pago: usa manual, single_card o subscription.');
    const second = r.segundo_asociado.toLowerCase();
    if (!second) review.push('No se indicó si hay segundo asociado.');
    else if (!['si', 'sí', 'no'].includes(second)) errors.push('Segundo asociado: usa sí o no.');
    for (const [field, label, max] of [['segundo_nombre', 'Nombre del segundo asociado', 160], ['segundo_apellidos', 'Apellidos del segundo asociado', 160], ['segundo_telefono', 'Teléfono del segundo asociado', 40], ['segundo_correo', 'Correo del segundo asociado', 254]]) check(field, label, max, true);
    if (r.segundo_nombre && [r.segundo_nombre, r.segundo_apellidos].filter(Boolean).join(' ').length > 160) errors.push('Nombre completo del segundo asociado: máximo 160 caracteres.');
    if (!validPhone(r.segundo_telefono)) errors.push('Teléfono del segundo asociado no válido.');
    if (!validSecondEmail(r.segundo_correo.toLowerCase())) errors.push('Correo del segundo asociado no válido.');
    if (r.segundo_fecha_nacimiento && !dateValid(r.segundo_fecha_nacimiento)) errors.push('Fecha del segundo asociado: real y no futura, AAAA-MM-DD o DD/MM/AAAA.');
    if (second === 'no' && [r.segundo_nombre, r.segundo_apellidos, r.segundo_telefono, r.segundo_correo, r.segundo_fecha_nacimiento].some(Boolean)) errors.push('Hay datos del segundo asociado pero se indicó que no existe.');
    if (!r.numero_hijos) review.push('No se indicó el número de hijos.');
    else if (!/^[0-5]$/.test(r.numero_hijos)) errors.push('Número de hijos: indica un entero de 0 a 5.');
    for (let i = 1; i <= 5; i++) {
      const name = r[`hijo_${i}_nombre`], date = r[`hijo_${i}_fecha_nacimiento`];
      check(`hijo_${i}_nombre`, `Nombre del hijo ${i}`, 160);
      if (date && !dateValid(date)) errors.push(`Fecha del hijo ${i}: real y no futura, AAAA-MM-DD o DD/MM/AAAA.`);
      if (/^[0-5]$/.test(r.numero_hijos) && i > Number(r.numero_hijos) && (name || date)) errors.push(`Hijo ${i}: hay datos fuera del número de hijos indicado.`);
    }
    if (r.comentarios.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(r.comentarios)) errors.push('Comentarios: caracteres no válidos o más de 2000 caracteres.');
    if (r.otras_personas_json.trim()) {
      try {
        const others = JSON.parse(r.otras_personas_json);
        if (!Array.isArray(others) || others.length > 93) throw new Error();
        for (const person of others) {
          if (!person || typeof person !== 'object' || Array.isArray(person) || Object.keys(person).some(k => !['nombre', 'relacion', 'fecha_nacimiento'].includes(k)) ||
              typeof person.nombre !== 'string' || !person.nombre.trim() || person.nombre.trim().length > 160 || forbidden.test(person.nombre) ||
              typeof person.relacion !== 'string' || !person.relacion.trim() || person.relacion.trim().length > 80 || forbidden.test(person.relacion) || person.relacion.trim().toLowerCase() === 'titular' ||
              (person.fecha_nacimiento !== undefined && (typeof person.fecha_nacimiento !== 'string' || (person.fecha_nacimiento !== '' && !dateValid(person.fecha_nacimiento))))) throw new Error();
        }
      } catch { errors.push('Otras personas: JSON inválido; usa una lista de objetos con nombre, relacion y fecha_nacimiento opcional (máximo 93).'); }
    }
    return { row: index + 2, name: r.nombre_titular, address: r.vivienda, errors, review, warnings: [...new Set(warnings)], duplicates: [], _emails: [r.correo_contacto, r.segundo_correo].filter(Boolean), _name: r.nombre_titular, _address: r.vivienda };
  });
  // Heurística orientativa, nunca equivale a una garantía de ausencia.
  for (let i = 0; i < results.length; i++) for (let j = i + 1; j < results.length; j++) {
    const a = results[i], b = results[j];
    if (a._emails.some(e => b._emails.some(f => norm(e) === norm(f)))) {
      a.duplicates.push({ type: 'correo_csv', row: b.row }); b.duplicates.push({ type: 'correo_csv', row: a.row });
    }
    if (a._name && b._name && a._address && b._address && norm(a._name) === norm(b._name) && norm(a._address) === norm(b._address)) {
      a.duplicates.push({ type: 'vivienda_nombre_csv', row: b.row }); b.duplicates.push({ type: 'vivienda_nombre_csv', row: a.row });
    }
    const x = normalizedRow(inputRows[i]), y = normalizedRow(inputRows[j]);
    if (x.clave_fuente && y.clave_fuente && x.fuente.normalize('NFC') === y.fuente.normalize('NFC') && x.clave_fuente.normalize('NFC') === y.clave_fuente.normalize('NFC')) {
      a.duplicates.push({ type: 'clave_fuente_csv', row: b.row }); b.duplicates.push({ type: 'clave_fuente_csv', row: a.row });
    }
  }
  return results;
}

// CREATE TABLE IF NOT EXISTS no repara tablas anteriores. El migrador debe
// ejecutar esta inspección antes del DDL (requireAll:false) y después (true),
// en una ventana sin otros cambios de esquema o escrituras. No realiza DDL.
const IMPORT_SCHEMA = {
  family_csv_import_guard: {
    columns: { id: ['tinyint unsigned', false] },
    indexes: { PRIMARY: ['id'] }, fks: {},
  },
  family_csv_import_batches: {
    columns: {
      request_id: ['char(36)', false, 'ascii_bin'], admin_id: ['bigint unsigned', false],
      payload_hash: ['char(64)', false, 'ascii_bin'], response_status: ['smallint unsigned', true],
      receipt_json: ['text', true, 'utf8mb4_unicode_ci'], created_at: ['datetime', false, null, 'current_timestamp'],
    },
    indexes: { PRIMARY: ['request_id'] },
    fks: { fk_family_csv_batch_admin: ['admin_id', 'users', 'id'] },
  },
  family_csv_import_items: {
    columns: {
      request_id: ['char(36)', false, 'ascii_bin'], csv_row: ['smallint unsigned', false],
      family_id: ['bigint unsigned', false], source_hash: ['char(64)', false, 'ascii_bin'],
      source_key_hash: ['char(64)', true, 'ascii_bin'],
    },
    indexes: { PRIMARY: ['request_id', 'csv_row'], uq_family_csv_family: ['family_id'], uq_family_csv_source_key: ['source_key_hash'] },
    fks: { fk_family_csv_item_batch: ['request_id', 'family_csv_import_batches', 'request_id'], fk_family_csv_item_family: ['family_id', 'families', 'id'] },
  },
};
export async function inspectFamilyCsvImportSchema(conn, { requireAll = false } = {}) {
  const names = Object.keys(IMPORT_SCHEMA), placeholders = names.map(() => '?').join(',');
  const failSchema = table => { throw new Error(`Esquema de importación CSV incompatible: ${table}.`); };
  const [tables] = await conn.execute(`SELECT TABLE_NAME AS name, TABLE_TYPE AS table_type, ENGINE AS engine, TABLE_COLLATION AS table_collation
    FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`, names);
  const present = new Set();
  for (const table of tables) {
    const name = String(table.name).toLowerCase();
    if (!IMPORT_SCHEMA[name] || table.table_type !== 'BASE TABLE' || String(table.engine).toLowerCase() !== 'innodb' || String(table.table_collation).toLowerCase() !== 'utf8mb4_unicode_ci') failSchema(name);
    present.add(name);
  }
  if (requireAll && names.some(name => !present.has(name))) failSchema('faltan tablas');
  if (!present.size) return { present: [] };
  const [columns] = await conn.execute(`SELECT TABLE_NAME AS table_name, COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, IS_NULLABLE AS is_nullable,
    COLUMN_DEFAULT AS column_default, COLLATION_NAME AS collation_name, EXTRA AS extra
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`, names);
  const [indexes] = await conn.execute(`SELECT TABLE_NAME AS table_name, INDEX_NAME AS index_name, NON_UNIQUE AS non_unique, COLUMN_NAME AS column_name,
    SEQ_IN_INDEX AS sequence_number, SUB_PART AS sub_part, INDEX_TYPE AS index_type
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders}) ORDER BY SEQ_IN_INDEX`, names);
  const [foreignKeys] = await conn.execute(`SELECT k.TABLE_NAME AS table_name, k.CONSTRAINT_NAME AS constraint_name, k.COLUMN_NAME AS column_name,
    k.REFERENCED_TABLE_SCHEMA AS referenced_schema, k.REFERENCED_TABLE_NAME AS referenced_table, k.REFERENCED_COLUMN_NAME AS referenced_column,
    k.ORDINAL_POSITION AS ordinal_position, r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule,
    DATABASE() AS database_name FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME IN (${placeholders}) AND k.REFERENCED_TABLE_NAME IS NOT NULL`, names);
  const [triggers] = await conn.execute(`SELECT EVENT_OBJECT_TABLE AS table_name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE IN (${placeholders})`, names);
  if (triggers.length) failSchema('triggers no autorizados');
  for (const name of present) {
    const spec = IMPORT_SCHEMA[name];
    const cols = columns.filter(c => String(c.table_name).toLowerCase() === name);
    if (cols.length !== Object.keys(spec.columns).length) failSchema(name);
    for (const col of cols) {
      const expected = spec.columns[col.column_name];
      if (!expected) failSchema(name);
      const normalizedType = String(col.column_type).toLowerCase().replace(/^(tinyint|smallint|bigint)\(\d+\)/, '$1');
      const normalizedDefault = col.column_default == null || /^null$/i.test(String(col.column_default)) ? null : String(col.column_default).toLowerCase().replace(/\(\)$/, '');
      const extra = String(col.extra || '').toLowerCase();
      if (normalizedType !== expected[0] || (col.is_nullable === 'YES') !== expected[1] ||
          String(col.collation_name || '').toLowerCase() !== (expected[2] || '') || normalizedDefault !== (expected[3] || null) ||
          (extra && !(col.column_name === 'created_at' && extra === 'default_generated'))) failSchema(name);
    }
    const idx = indexes.filter(i => String(i.table_name).toLowerCase() === name && Number(i.non_unique) === 0);
    const grouped = new Map();
    for (const item of idx) {
      if (item.sub_part != null || String(item.index_type).toUpperCase() !== 'BTREE') failSchema(name);
      const group = grouped.get(item.index_name) || []; group.push(item.column_name); grouped.set(item.index_name, group);
    }
    if (grouped.size !== Object.keys(spec.indexes).length) failSchema(name);
    for (const [key, expected] of Object.entries(spec.indexes)) if (JSON.stringify(grouped.get(key)) !== JSON.stringify(expected)) failSchema(name);
    const fks = foreignKeys.filter(f => String(f.table_name).toLowerCase() === name);
    if (fks.length !== Object.keys(spec.fks).length) failSchema(name);
    for (const fk of fks) {
      const expected = spec.fks[fk.constraint_name];
      if (!expected || Number(fk.ordinal_position) !== 1 || fk.referenced_schema !== fk.database_name ||
          !['RESTRICT', 'NO ACTION'].includes(String(fk.update_rule).toUpperCase()) || !['RESTRICT', 'NO ACTION'].includes(String(fk.delete_rule).toUpperCase()) ||
          JSON.stringify([fk.column_name, fk.referenced_table, fk.referenced_column]) !== JSON.stringify(expected)) failSchema(name);
    }
  }
  if (present.has('family_csv_import_guard')) {
    const [guards] = await conn.execute('SELECT id FROM family_csv_import_guard LIMIT 2');
    if (guards.some(row => Number(row.id) !== 1) || guards.length > 1 || (requireAll && guards.length !== 1)) failSchema('control');
  }
  return { present: [...present].sort() };
}
