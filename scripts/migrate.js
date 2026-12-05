import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CarteroSafetyError, loadCarteroStatements, preflightCartero, runCartero } from './cartero-migrate.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// CSV requiere el alta v2; checkout requiere asistencia y comunicaciones.
const files = ['schema.sql', 'history.sql', 'subscriptions.sql', 'stripe_manual_intents.sql', 'birth_dates.sql', 'payment_preferences.sql', 'transfer_proofs.sql', 'transfer_proof_data.sql', 'registration_details.sql', 'admin_family_contacts.sql', 'event_attendance_details.sql', 'proof_payment_links.sql', 'manual_bank_references.sql', 'event_communications.sql', 'family_csv_import.sql', 'event_card_checkout.sql', 'announcements.sql'];
// El alcance de privilegios siguiente solo cubre estas instrucciones revisadas.
const migrationHashes = [
  '0c9684e9aa63b9936601248728bbfba455d9e5a0c816c261444a3b2e286c3971', '88401ab52f255f6dc71e3daf0872ecc50f53a21c7c7ea5e23994e7b54b1fd255',
  '3cab8059751495d041972a1c9ffc568bedc6a524c9ae6198c2ec966b954556db', '5c77572f5537daf7e71863f391b8b2b3f48bfe28764275fa15ce675b206fab34',
  'c9eb825f4025f49ea1d86423ddbd046b76e5ab46a00b676745f2dfac0a07e87c', '163460414c4d1c24b4fa8b116a2b71fa0a2e9d18329956bb3b7f3c393eb0f2fb',
  'abbba6d68c596b60d93e1b53e52c2b6cbb32a4eaeedc13fed01822f2ab6088a6', '5a8fe254d105930546332aa5698df1fb478a886e4c527c4b370a3c7e97e931e0',
  'e85f2e44ba1c99d3ca3aad27096352c756452ec4f08d6ae9b180fac31dd11849', 'c6b4fa587fe1ead7ea068ad528f9f0b35a3986f317d3d0ce889012adea586768',
  '6e523ce8478e1cde2543ee036bc751e73f5b5442e06c56979f80c23211081c09', 'af414c0009d68e92f7a9f07e0200d680e17e14857b5cde9a620b60dc80ca5b71',
  'b0f9cb71f25a144ca5dbb39408762331f712fa5102881bee66b40085de4a4fca', 'ae72184c553c5437243530c903e0ad1a9dcf863bcda3565b192caafe04898e24',
  '8423c08ed6445253b4fb68fc4ab02ed3b9917b39fce9581f6d7b19be5e925680', '5aa725683c6f59504b6d794ebf2fc36a9877adfd424681262b45d0cbb181cb63',
  '4bb068c06d8e6dd1be3f27d0c00d9bbf41ac430a5eefe95cdbb4d3769ca3a4a3',
];
const inspectedTriggers = ['family_csv_import_guard', 'family_csv_import_batches', 'family_csv_import_items',
  'event_ticket_order_details', 'event_card_attempts', 'event_card_pi_locks', 'event_card_webhook_events'];
const validatorHashes = [
  ['server/lib/family-csv-import.js', '378cc88d43813dde1c932a2f33eedeea4978dd4930fcea2b49335a6bf9efe757'],
  ['server/lib/event-card-schema.js', '49519998eefbf10497eee1ad25721e70cdef643468eaea1f43c7845765727d17'],
  ['scripts/announcement-schema.js', '6be430693cd99fb6585ceea88b3aabcf0324f2bcbc60aa082426f9ea19c8e6e4'],
];
const linkTable = 'transfer_proof_payment_links';
const checkName = 'chk_proof_link_exactly_one';
const manualTable = 'stripe_manual_intents';
const familySubscriptionIndex = 'uq_family_stripe_subscription';
// Solo estas columnas y esta collation histórica están autorizadas para ALTER.
const stripeColumns = [
  { table: 'families', column: 'stripe_subscription_id', index: familySubscriptionIndex },
  { table: 'payments', column: 'stripe_payment_intent_id', index: 'uq_payment_intent' },
  { table: 'subscription_attempts', column: 'stripe_subscription_id', index: 'uq_subscription_attempt_subscription' },
  // Ambos UNIQUE ya forman parte del contrato histórico: nunca crearlos ni
  // repararlos aquí si faltan. Tampoco convertir los otros IDs históricos.
  { table: 'ticket_orders', column: 'stripe_session_id', index: 'uq_ticket_stripe_session', requiredIndex: true },
  { table: 'payments', column: 'stripe_session_id', index: 'uq_payment_session', requiredIndex: true },
];
const requiredIndexes = [
  ['transfer_proofs', 'uq_proof_id_family'],
  ['charges', 'uq_charge_id_family'],
  ['ticket_orders', 'uq_ticket_order_id_family'],
];

// Solo se acepta una gramática reducida de IS [NOT] NULL, AND, OR y paréntesis.
// No se ejecuta la expresión obtenida de la BD; se comprueba su tabla de verdad.
export function isExactlyOneCheck(clause) {
  if (typeof clause !== 'string') return false;
  const tokens = [];
  const re = /\s*(\(|\)|`(?:charge_id|ticket_order_id)`|[a-z_]+)\s*/igy;
  let pos = 0;
  while (pos < clause.length) {
    re.lastIndex = pos;
    const match = re.exec(clause);
    if (!match) return false;
    tokens.push(match[1].replace(/`/g, '').toLowerCase());
    pos = re.lastIndex;
  }
  let i = 0;
  const atom = () => {
    if (tokens[i] === '(') {
      i++;
      const node = or();
      if (tokens[i++] !== ')') throw new Error('paréntesis');
      return node;
    }
    const column = tokens[i++];
    if (!['charge_id', 'ticket_order_id'].includes(column) || tokens[i++] !== 'is') throw new Error('predicado');
    const not = tokens[i] === 'not';
    if (not) i++;
    if (tokens[i++] !== 'null') throw new Error('null');
    return values => not ? !values[column] : values[column]; // true significa NULL
  };
  const and = () => {
    let left = atom();
    while (tokens[i] === 'and') {
      i++;
      const previous = left, right = atom();
      left = values => previous(values) && right(values);
    }
    return left;
  };
  const or = () => {
    let left = and();
    while (tokens[i] === 'or') {
      i++;
      const previous = left, right = and();
      left = values => previous(values) || right(values);
    }
    return left;
  };
  try {
    const expression = or();
    return i === tokens.length && [false, true].every(a => [false, true].every(b =>
      expression({ charge_id: a, ticket_order_id: b }) === (a !== b)));
  } catch {
    return false;
  }
}

function versionAtLeast(parts, required) {
  for (let i = 0; i < required.length; i++) {
    if (parts[i] !== required[i]) return parts[i] > required[i];
  }
  return true;
}

// Solo la conexión dedicada: conservar todos los modos, añadir el solicitado y
// comprobar el valor real devuelto por el servidor; jamás alterar @@GLOBAL.
async function enableStrictSession(connection) {
  const [[before]] = await connection.query('SELECT @@SESSION.sql_mode AS mode');
  if (typeof before?.mode !== 'string') throw new CarteroSafetyError('No se puede leer SQL_MODE de la sesión.');
  const modes = before.mode.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (modes.some(s => !/^[A-Z0-9_]+$/.test(s))) throw new CarteroSafetyError('SQL_MODE de sesión no reconocible.');
  const desired = [...new Set([...modes, 'STRICT_TRANS_TABLES'])];
  await connection.query('SET SESSION sql_mode = ?', [desired.join(',')]);
  const [[after]] = await connection.query('SELECT @@SESSION.sql_mode AS mode');
  if (typeof after?.mode !== 'string') throw new CarteroSafetyError('No se pudo verificar SQL_MODE de la sesión.');
  const actual = new Set(after.mode.split(',').map(s => s.trim().toUpperCase()).filter(Boolean));
  if (desired.some(mode => !actual.has(mode))) throw new CarteroSafetyError('No se conservaron todos los modos o falta STRICT_TRANS_TABLES en la sesión.');
}

// Exigir concesiones directas en todo el esquema (o globales), incluso para
// tablas aún no creadas. Es deliberadamente más restrictivo que privilegios por
// columna/tabla o roles: así se demuestra cada CREATE/ALTER/FK/INSERT/índice y
// el UPDATE de ON DUPLICATE del guard CSV sin interpretar concesiones ambiguas.
async function requireMigrationPrivileges(connection) {
  const [[identity]] = await connection.query('SELECT CURRENT_USER() AS identity');
  const account = identity?.identity || '', at = account.lastIndexOf('@');
  if (at < 1 || /['\\]/.test(account)) throw new CarteroSafetyError('No se puede identificar la cuenta para verificar privilegios directos.');
  const grantee = `'${account.slice(0, at)}'@'${account.slice(at + 1)}'`;
  const [shown] = await connection.query('SHOW GRANTS FOR CURRENT_USER');
  if (!shown.length || shown.some(row => Object.values(row).some(value => typeof value === 'string' && /^\s*REVOKE\b/i.test(value)))) {
    throw new CarteroSafetyError('No se pueden descartar revocaciones parciales de privilegios.');
  }
  const [grants] = await connection.query(`SELECT PRIVILEGE_TYPE AS privilege FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=?
    UNION ALL SELECT PRIVILEGE_TYPE AS privilege FROM information_schema.SCHEMA_PRIVILEGES
    WHERE GRANTEE=? AND BINARY TABLE_SCHEMA=BINARY DATABASE()`, [grantee, grantee]);
  const available = new Set(grants.map(row => String(row.privilege).toUpperCase()));
  const needed = ['CREATE', 'ALTER', 'REFERENCES', 'INSERT', 'UPDATE', 'INDEX'];
  if (needed.some(privilege => !available.has(privilege))) {
    throw new CarteroSafetyError('Se requieren concesiones directas CREATE, ALTER, REFERENCES, INSERT, UPDATE e INDEX a nivel de esquema o global; no se asumen roles ni concesiones por tabla.');
  }
}

export async function inspectServer(connection) {
  const [rows] = await connection.query('SELECT VERSION() AS version, @@version_comment AS version_comment, DATABASE() AS database_name');
  const { version = '', version_comment: comment = '', database_name: database } = rows[0] || {};
  if (!database) throw new Error('DATABASE_URL debe seleccionar una base de datos.');
  if (/tidb/i.test(`${version} ${comment}`)) throw new Error('TiDB no está verificado para esta migración.');
  const isMaria = /mariadb/i.test(version);
  const match = isMaria ? /^(?:5\.5\.5-)?(\d+)\.(\d+)\.(\d+)[^\s]*mariadb/i.exec(version) : /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  const parts = match?.slice(1).map(Number);
  if (!parts || !versionAtLeast(parts, isMaria ? [10, 2, 1] : [8, 0, 16])) {
    throw new Error('La migración requiere MySQL 8.0.16+ o MariaDB 10.2.1+ con CHECK efectivos.');
  }
  // No inferir que un motor compatible es MySQL por su número de versión.
  if (!isMaria && !/mysql (community|enterprise) server/i.test(comment)) {
    throw new Error('No se ha identificado un servidor MySQL oficial ni MariaDB; no se puede verificar CHECK con seguridad.');
  }
  try {
    const [fk] = await connection.query('SELECT @@SESSION.foreign_key_checks AS enabled');
    if (Number(fk[0]?.enabled) !== 1) throw new Error('foreign_key_checks está desactivado en la sesión');
    if (isMaria) {
      const [check] = await connection.query('SELECT @@SESSION.check_constraint_checks AS enabled');
      if (Number(check[0]?.enabled) !== 1) throw new Error('check_constraint_checks está desactivado en la sesión');
      // En versiones antiguas de MariaDB esta tabla puede no existir. Fallar ANTES del DDL.
      await connection.query('SELECT CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE 1=0');
    } else {
      // MySQL oficial no tiene check_constraint_checks: CHECK se habilita por
      // restricción. La columna ENFORCED se verifica individualmente más abajo.
      await connection.query('SELECT CONSTRAINT_SCHEMA, CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE 1=0');
      await connection.query('SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE, ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE 1=0');
    }
  } catch (error) {
    throw new Error(`No se puede verificar CHECK y claves foráneas activas o sus metadatos antes del DDL: ${error.message}`);
  }
  return { isMaria };
}

async function checkEngines(connection, tableNames) {
  const [rows] = await connection.query(`SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine
    FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`, [tableNames]);
  const found = new Set();
  for (const row of rows) {
    found.add(row.name);
    if (row.type !== 'BASE TABLE' || String(row.engine).toLowerCase() !== 'innodb') {
      throw new Error(`La tabla existente ${row.name} no es una tabla InnoDB; revisar antes de migrar.`);
    }
  }
  return found;
}

async function checkNamedIndexes(connection, existing, requireAll) {
  for (const [table, name] of requiredIndexes) {
    if (!existing.has(table)) {
      if (requireAll) throw new Error(`Falta la tabla ${table}.`);
      continue;
    }
    const [rows] = await connection.query(`SELECT COLUMN_NAME AS column_name, SEQ_IN_INDEX AS seq,
      NON_UNIQUE AS non_unique, SUB_PART AS sub_part FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`, [table, name]);
    if (!rows.length && !requireAll) continue;
    if (rows.length !== 2 || rows.some((r, i) => r.column_name !== ['id', 'family_id'][i] ||
        Number(r.seq) !== i + 1 || Number(r.non_unique) !== 0 || r.sub_part != null)) {
      throw new Error(`El índice ${name} de ${table} no es UNIQUE (id, family_id) completo.`);
    }
  }
}

async function checkExistingParents(connection, existing) {
  const parents = [
    ['families', ['id']],
    ['users', ['id']],
    ['events', ['id']],
    ['charges', ['id', 'family_id']],
    ['ticket_orders', ['id', 'family_id']],
    ['transfer_proofs', ['id', 'family_id']],
  ];
  for (const [table, names] of parents) {
    if (!existing.has(table)) continue;
    const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type,
      IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, EXTRA AS extra
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
    const byName = new Map(columns.map(c => [c.name, c]));
    for (const name of names) {
      const c = byName.get(name);
      const isProofId = table === 'transfer_proofs' && name === 'id';
      const typeOK = isProofId
        ? /^char\(36\)$/i.test(c?.type || '') && c?.charset === 'ascii' && c?.collation === 'ascii_bin'
        : /^bigint(?:\(\d+\))? unsigned$/i.test(c?.type || '');
      if (!c || !typeOK || c.nullable !== 'NO' || /generated/i.test(c.extra || '')) {
        throw new Error(`La columna referenciada ${table}.${name} no coincide con la definición segura esperada.`);
      }
    }
    const [pk] = await connection.query(`SELECT COLUMN_NAME AS name, SEQ_IN_INDEX AS seq, SUB_PART AS sub_part
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`, [table]);
    if (pk.length !== 1 || pk[0].name !== 'id' || Number(pk[0].seq) !== 1 || pk[0].sub_part != null) {
      throw new Error(`La clave primaria de ${table} debe ser exactamente id.`);
    }
  }
  if (existing.has('manual_bank_references')) {
    const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, EXTRA AS extra
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'reference_hash'`, ['manual_bank_references']);
    const c = columns[0];
    const [pk] = await connection.query(`SELECT COLUMN_NAME AS name, SEQ_IN_INDEX AS seq, SUB_PART AS sub_part
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`, ['manual_bank_references']);
    if (columns.length !== 1 || !/^binary\(32\)$/i.test(c.type) || c.nullable !== 'NO' || /generated/i.test(c.extra || '') ||
        pk.length !== 1 || pk[0].name !== 'reference_hash' || Number(pk[0].seq) !== 1 || pk[0].sub_part != null) {
      throw new Error('manual_bank_references requiere reference_hash BINARY(32) NOT NULL como única clave primaria.');
    }
  }
}

async function checkLinkTable(connection, isMaria) {
  const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type,
    IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, EXTRA AS extra
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [linkTable]);
  const byName = new Map(columns.map(c => [c.name, c]));
  for (const [name, nullable] of [['proof_id', 'NO'], ['family_id', 'NO'], ['charge_id', 'YES'], ['ticket_order_id', 'YES']]) {
    const c = byName.get(name);
    const typeOK = name === 'proof_id'
      ? /^char\(36\)$/i.test(c?.type || '') && c?.charset === 'ascii' && c?.collation === 'ascii_bin'
      : /^bigint(?:\(\d+\))? unsigned$/i.test(c?.type || '');
    if (!c || !typeOK || c.nullable !== nullable || /generated/i.test(c.extra || '')) {
      throw new Error(`La columna ${linkTable}.${name} no coincide con la definición segura esperada.`);
    }
  }
  const [pk] = await connection.query(`SELECT COLUMN_NAME AS name, SEQ_IN_INDEX AS seq, SUB_PART AS sub_part
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`, [linkTable]);
  if (pk.length !== 1 || pk[0].name !== 'proof_id' || Number(pk[0].seq) !== 1 || pk[0].sub_part != null) {
    throw new Error(`La clave primaria de ${linkTable} debe ser exactamente proof_id.`);
  }
  const [fks] = await connection.query(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS column_name,
    k.REFERENCED_TABLE_NAME AS parent_table, k.REFERENCED_COLUMN_NAME AS parent_column,
    k.ORDINAL_POSITION AS position, r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_SCHEMA = DATABASE()
    ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [linkTable]);
  const groups = new Map();
  for (const row of fks) groups.set(row.name, [...(groups.get(row.name) || []), row]);
  const expected = [
    ['transfer_proofs', ['proof_id', 'family_id'], ['id', 'family_id'], 'CASCADE'],
    ['families', ['family_id'], ['id'], 'RESTRICT'],
    ['charges', ['charge_id', 'family_id'], ['id', 'family_id'], 'RESTRICT'],
    ['ticket_orders', ['ticket_order_id', 'family_id'], ['id', 'family_id'], 'RESTRICT'],
  ];
  for (const [parent, from, to, onDelete] of expected) {
    const ok = [...groups.values()].some(rows => rows.length === from.length && rows.every((r, i) =>
      r.parent_table === parent && r.column_name === from[i] && r.parent_column === to[i] &&
      Number(r.position) === i + 1 && ['RESTRICT', 'NO ACTION'].includes(r.update_rule) &&
      (onDelete === 'RESTRICT' ? ['RESTRICT', 'NO ACTION'].includes(r.delete_rule) : r.delete_rule === onDelete)));
    if (!ok) throw new Error(`Falta una clave foránea segura de ${linkTable} a ${parent}.`);
  }
  let checks;
  if (isMaria) {
    [checks] = await connection.query(`SELECT CHECK_CLAUSE AS clause FROM information_schema.CHECK_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?`, [linkTable, checkName]);
  } else {
    [checks] = await connection.query(`SELECT c.CHECK_CLAUSE AS clause, t.ENFORCED AS enforced
      FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c
        ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
      WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = ? AND t.CONSTRAINT_NAME = ? AND t.CONSTRAINT_TYPE = 'CHECK'`, [linkTable, checkName]);
  }
  if (checks.length !== 1 || (!isMaria && checks[0].enforced !== 'YES') || !isExactlyOneCheck(checks[0].clause)) {
    throw new Error(`El CHECK ${checkName} falta, no está activo o no expresa exactamente un destino; revisar manualmente.`);
  }
  // Comprobar también filas insertadas cuando las restricciones pudieron estar desactivadas.
  const [invalid] = await connection.query(`SELECT 1 FROM transfer_proof_payment_links l
    LEFT JOIN transfer_proofs p ON p.id = l.proof_id AND p.family_id = l.family_id
    LEFT JOIN families f ON f.id = l.family_id
    LEFT JOIN charges c ON c.id = l.charge_id AND c.family_id = l.family_id
    LEFT JOIN ticket_orders o ON o.id = l.ticket_order_id AND o.family_id = l.family_id
    WHERE (l.charge_id IS NULL) = (l.ticket_order_id IS NULL) OR p.id IS NULL OR f.id IS NULL
      OR (l.charge_id IS NOT NULL AND c.id IS NULL) OR (l.ticket_order_id IS NOT NULL AND o.id IS NULL) LIMIT 1`);
  if (invalid.length) throw new Error(`Hay filas inválidas o referencias huérfanas en ${linkTable}; reconciliar antes de migrar.`);
}

// STATISTICS contiene una fila por componente, también para índices funcionales
// (COLUMN_NAME NULL) y prefijos. Ni uno ni otro es un UNIQUE de columna completa.
async function indexesOf(connection, table) {
  const [rows] = await connection.query(`SELECT INDEX_NAME AS name, COLUMN_NAME AS column_name,
    SEQ_IN_INDEX AS seq, NON_UNIQUE AS non_unique, SUB_PART AS sub_part,
    INDEX_TYPE AS index_type, COLLATION AS direction, NULLABLE AS nullable,
    \`COMMENT\` AS index_status, INDEX_COMMENT AS index_comment
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [table]);
  const groups = new Map();
  for (const row of rows) groups.set(row.name, [...(groups.get(row.name) || []), row]);
  return groups;
}

function isFullUniqueColumn(rows, column) {
  return rows?.length === 1 && rows[0].column_name === column && Number(rows[0].seq) === 1 &&
    Number(rows[0].non_unique) === 0 && rows[0].sub_part == null;
}

// COLUMN_DEFAULT de MariaDB es una expresión SQL (NULL o literal entre
// comillas); MySQL devuelve el valor literal. Rechazar expresiones y escapes
// ambiguos en vez de interpretar SQL procedente de metadatos. Los literales se
// emiten en hexadecimal para no depender de NO_BACKSLASH_ESCAPES ni de la sesión.
function defaultLiteral(c, isMaria, label) {
  let value = c.default_value;
  if (isMaria) {
    if (value == null || value === 'NULL') return 'NULL';
    if (typeof value !== 'string' || !/^'(?:[^'\\]|'')*'$/su.test(value)) {
      throw new Error(`${label} tiene un DEFAULT no literal o ambiguo; revisar manualmente antes del DDL.`);
    }
    value = value.slice(1, -1).replace(/''/g, "'");
  } else if (value == null) return 'NULL';
  if (typeof value !== 'string') throw new Error(`${label} tiene un DEFAULT incompatible; revisar antes del DDL.`);
  const hex = Buffer.from(value, 'utf8').toString('hex');
  return hex ? `0x${hex}` : "''";
}

async function stripeColumnPreflight(connection, spec, isMaria, requireBinary = false, requireIndex = false) {
  const { table, column, index } = spec;
  const label = `${table}.${column}`;
  const [columns] = await connection.query(`SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
    CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, EXTRA AS extra,
    COLUMN_DEFAULT AS default_value, COLUMN_COMMENT AS comment, GENERATION_EXPRESSION AS generation_expression
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column]);
  const c = columns[0];
  if (columns.length !== 1 || !/^varchar\(255\)$/i.test(c?.type || '') || c.nullable !== 'YES' ||
      c.charset !== 'utf8mb4' || !(requireBinary ? ['utf8mb4_bin'] : ['utf8mb4_bin', 'utf8mb4_unicode_ci']).includes(c.collation) ||
      (c.extra || '') !== '' || (c.comment || '') !== '' || (c.generation_expression || '') !== '') {
    throw new Error(`${label} debe ser VARCHAR(255) NULL utf8mb4_bin o histórico utf8mb4_unicode_ci, sin propiedades adicionales; revisar antes del DDL.`);
  }
  const defaultSql = defaultLiteral(c, isMaria, label);
  // Una FK en cualquiera de los extremos podría impedir el ALTER o cambiar
  // semántica de referencias. Nunca se reconstruye automáticamente.
  const [fks] = await connection.query(`SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
    WHERE (TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL)
       OR (REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = ? AND REFERENCED_COLUMN_NAME = ?) LIMIT 1`,
  [table, column, table, column]);
  if (fks.length) throw new Error(`${label} participa en una clave foránea; revisar antes del DDL.`);
  if (c.collation === 'utf8mb4_unicode_ci') {
    // No interpretar expresiones arbitrarias ni presumir que son independientes
    // de la collation: una columna generada o CHECK podría cambiar de valor o
    // comportamiento aunque el VARCHAR original conserve sus bytes.
    const [generated] = await connection.query(`SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND (EXTRA LIKE '%VIRTUAL GENERATED%'
        OR EXTRA LIKE '%STORED GENERATED%' OR GENERATION_EXPRESSION <> '') LIMIT 1`, [table]);
    const [checks] = await connection.query(`SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_TYPE = 'CHECK' LIMIT 1`, [table]);
    if (generated.length || checks.length) throw new Error(`${label} tiene dependencias CHECK o columnas generadas en su tabla; revisar antes del DDL.`);
  }
  const indexes = await indexesOf(connection, table);
  // Los nombres de índices son insensibles a mayúsculas en MySQL/MariaDB. Un
  // homónimo incompatible es error incluso si hay otro índice equivalente.
  const named = [...indexes].find(([name]) => name.toLowerCase() === index);
  if (named && !isFullUniqueColumn(named[1], column)) {
    throw new Error(`El índice ${index} de ${table} es incompatible; debe ser UNIQUE de ${column} completo y de una sola columna.`);
  }
  if (spec.requiredIndex && c.collation === 'utf8mb4_unicode_ci') {
    // No se conocen las dependencias de índices funcionales ni el significado
    // de índices alternativos sobre esta columna. No adivinar al cambiarla.
    for (const [name, rows] of indexes) {
      if (rows.some(r => r.column_name == null) ||
          (rows.some(r => r.column_name === column) && !isFullUniqueColumn(rows, column))) {
        throw new Error(`Índice ${name} no previsto para la conversión de ${label}; revisar antes del DDL.`);
      }
    }
  }
  // Usar la collation DESTINO, incluyendo su tratamiento de espacios, no la
  // histórica. NULL se excluye como en UNIQUE; no mostrar IDs en el error.
  const [duplicates] = await connection.query(`SELECT 1 FROM \`${table}\` WHERE \`${column}\` IS NOT NULL
    GROUP BY \`${column}\` COLLATE utf8mb4_bin HAVING COUNT(*) > 1 LIMIT 1`);
  if (duplicates.length) throw new Error(`Hay valores duplicados no NULL en ${label}; revisar manualmente antes del DDL.`);
  const present = [...indexes.values()].some(rows => isFullUniqueColumn(rows, column));
  if (requireIndex && !present) throw new Error(`Falta el índice UNIQUE completo de ${label}.`);
  return { column: c, defaultSql, indexes, present };
}

async function migrateStripeColumns(connection, isMaria) {
  for (const spec of stripeColumns) {
    const { table, column, index } = spec;
    let before = await stripeColumnPreflight(connection, spec, isMaria, false, !!spec.requiredIndex);
    if (before.column.collation === 'utf8mb4_unicode_ci') {
      // La lista de nombres es fija; DEFAULT se construye sin interpolar SQL de
      // la BD. No se cambia ni posición, ni contenido, ni índices existentes.
      await connection.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL DEFAULT ${before.defaultSql}`);
      const after = await stripeColumnPreflight(connection, spec, isMaria, true, !!spec.requiredIndex);
      if (before.column.default_value !== after.column.default_value ||
          JSON.stringify([...before.indexes]) !== JSON.stringify([...after.indexes])) {
        throw new Error(`No se han conservado DEFAULT e índices de ${table}.${column}; inspeccionar antes de reintentar.`);
      }
      before = after;
    }
    // Releer antes de ADD: no duplicar un índice equivalente y detectar de
    // nuevo duplicados o un homónimo incompatible. Exige ventana sin escritores.
    before = await stripeColumnPreflight(connection, spec, isMaria, true, !!spec.requiredIndex);
    if (!before.present && !spec.requiredIndex) await connection.query(`ALTER TABLE \`${table}\` ADD UNIQUE KEY \`${index}\` (\`${column}\`)`);
  }
}

async function checkManualTable(connection, existing) {
  for (const parent of ['families', 'users', 'charges']) {
    if (!existing.has(parent)) throw new Error(`Falta ${parent}, referenciada por ${manualTable}.`);
  }
  const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type,
    IS_NULLABLE AS nullable, CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation,
    EXTRA AS extra, COLUMN_DEFAULT AS default_value
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [manualTable]);
  const byName = new Map(columns.map(c => [c.name, c]));
  const bigint = /^bigint(?:\(\d+\))? unsigned$/i;
  const expected = [
    ['id', bigint, 'NO'], ['reference', /^char\(43\)$/i, 'NO', 'ascii', 'ascii_bin'],
    ['family_id', bigint, 'NO'], ['user_id', bigint, 'NO'], ['charge_id', bigint, 'NO'],
    ['mode', /^enum\('payment','subscription'\)$/i, 'NO', 'utf8mb4', 'utf8mb4_unicode_ci'],
    ['state', /^enum\('open','reconciled','needs_review','cancelled'\)$/i, 'NO', 'utf8mb4', 'utf8mb4_unicode_ci'],
    ['consent_version', /^varchar\(64\)$/i, 'YES', 'utf8mb4', 'utf8mb4_unicode_ci'],
    ['consent_text', /^varchar\(1024\)$/i, 'YES', 'utf8mb4', 'utf8mb4_unicode_ci'],
    ['consented_at_utc', /^datetime$/i, 'YES'],
    ['stripe_payment_intent_id', /^varchar\(255\)$/i, 'YES', 'utf8mb4', 'utf8mb4_bin'],
    ['stripe_subscription_id', /^varchar\(255\)$/i, 'YES', 'utf8mb4', 'utf8mb4_bin'],
    ['created_at_utc', /^datetime$/i, 'NO'], ['reconciled_at_utc', /^datetime$/i, 'YES'],
  ];
  if (columns.length !== expected.length) throw new Error(`Las columnas de ${manualTable} no coinciden con el diseño esperado.`);
  for (const [name, type, nullable, charset, collation] of expected) {
    const c = byName.get(name);
    if (!c || !type.test(c.type || '') || c.nullable !== nullable || /generated/i.test(c.extra || '') ||
        (charset && (c.charset !== charset || c.collation !== collation)) ||
        (name === 'id' && !/auto_increment/i.test(c.extra || ''))) {
      throw new Error(`La columna ${manualTable}.${name} no coincide con la definición segura esperada.`);
    }
  }
  // MariaDB devuelve los literales DEFAULT entre comillas; MySQL, sin ellas.
  if (String(byName.get('state').default_value).replace(/^'(.*)'$/, '$1') !== 'open') {
    throw new Error(`El valor predeterminado de ${manualTable}.state no coincide con el diseño.`);
  }
  const indexes = await indexesOf(connection, manualTable);
  if (!isFullUniqueColumn(indexes.get('PRIMARY'), 'id')) throw new Error(`La clave primaria de ${manualTable} debe ser exactamente id.`);
  for (const column of ['reference', 'charge_id', 'stripe_payment_intent_id', 'stripe_subscription_id']) {
    if (![...indexes.values()].some(rows => isFullUniqueColumn(rows, column))) {
      throw new Error(`Falta UNIQUE completo de ${manualTable}.${column}.`);
    }
  }
  if (![...indexes.values()].some(rows => rows[0]?.column_name === 'family_id' && Number(rows[0].seq) === 1 && rows[0].sub_part == null)) {
    throw new Error(`Falta un índice completo por familia en ${manualTable}.`);
  }
  const [fks] = await connection.query(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS column_name,
    k.REFERENCED_TABLE_NAME AS parent_table, k.REFERENCED_COLUMN_NAME AS parent_column,
    k.REFERENCED_TABLE_SCHEMA AS parent_schema, DATABASE() AS current_schema,
    k.ORDINAL_POSITION AS position, r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
    ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [manualTable]);
  const groups = new Map();
  for (const row of fks) groups.set(row.name, [...(groups.get(row.name) || []), row]);
  if (groups.size !== 3) throw new Error(`Las claves foráneas de ${manualTable} no coinciden con el diseño seguro.`);
  for (const [column, parent] of [['family_id', 'families'], ['user_id', 'users'], ['charge_id', 'charges']]) {
    if (![...groups.values()].some(rows => rows.length === 1 && rows[0].column_name === column &&
        rows[0].parent_schema === rows[0].current_schema && rows[0].parent_table === parent &&
        rows[0].parent_column === 'id' && Number(rows[0].position) === 1 &&
        ['RESTRICT', 'NO ACTION'].includes(rows[0].update_rule) && ['RESTRICT', 'NO ACTION'].includes(rows[0].delete_rule))) {
      throw new Error(`Falta una clave foránea segura de ${manualTable}.${column} a ${parent}.`);
    }
  }
  const [invalid] = await connection.query(`SELECT 1 FROM stripe_manual_intents m
    LEFT JOIN families f ON f.id = m.family_id LEFT JOIN users u ON u.id = m.user_id
    LEFT JOIN charges c ON c.id = m.charge_id AND c.family_id = m.family_id
    WHERE f.id IS NULL OR u.id IS NULL OR c.id IS NULL OR m.mode NOT IN ('payment','subscription')
      OR m.state NOT IN ('open','reconciled','needs_review','cancelled') LIMIT 1`);
  if (invalid.length) throw new Error(`Hay filas inválidas o referencias huérfanas en ${manualTable}; revisar manualmente.`);
}

// IF NOT EXISTS tampoco repara las tablas compartidas con la conciliación Stripe.
// v1.2.0 creó IDs binarios en instalaciones nuevas, pero conservó siete
// columnas unicode_ci del esquema original. Solo se convierten las dos sesiones
// compartidas que necesita eventos; las otras cinco se dejan intactas.
const sharedCol = (type, nullable = false, collation = null, defaultValue = nullable ? 'null' : 'none') =>
  ({ type, nullable, collation, defaultValue });
const sharedBigint = 'bigint unsigned', sharedInt = 'int unsigned', sharedText = 'utf8mb4_unicode_ci', sharedId = 'utf8mb4_bin';
const sharedHistoricalId = 'historical-id';
const sharedStripeTables = {
  families: {
    columns: {
      id: sharedCol(sharedBigint), address: sharedCol('varchar(255)', false, sharedText),
      phone: sharedCol('varchar(40)', false, sharedText, ''),
      status: sharedCol("enum('pending','active','inactive')", false, sharedText, 'pending'),
      payment_method: sharedCol("enum('manual','card')", false, sharedText, 'manual'),
      stripe_customer_id: sharedCol('varchar(255)', true, sharedHistoricalId),
      stripe_subscription_id: sharedCol('varchar(255)', true, 'migrating'),
      created_at: sharedCol('datetime', false, null, 'now'), updated_at: sharedCol('datetime', false, null, 'now-update'),
    },
    pk: 'id', unique: [], migratingUnique: 'stripe_subscription_id', fks: [],
  },
  ticket_orders: {
    columns: {
      id: sharedCol(sharedBigint), event_id: sharedCol(sharedBigint), family_id: sharedCol(sharedBigint),
      member_qty: sharedCol(sharedInt), guest_qty: sharedCol(sharedInt), amount_cents: sharedCol(sharedInt),
      status: sharedCol("enum('pending','paid','expired','cancelled','refunded','needs_review')", false, sharedText, 'pending'),
      stripe_session_id: sharedCol('varchar(255)', true, 'migrating'), expires_at: sharedCol('datetime', true),
      created_at: sharedCol('datetime', false, null, 'now'),
    },
    pk: 'id', unique: [['stripe_session_id']], allowedUnique: [['id', 'family_id']],
    fks: [['event_id', 'events'], ['family_id', 'families']],
  },
  payments: {
    columns: {
      id: sharedCol(sharedBigint), family_id: sharedCol(sharedBigint), charge_id: sharedCol(sharedBigint, true),
      ticket_order_id: sharedCol(sharedBigint, true), amount_cents: sharedCol(sharedInt),
      provider: sharedCol("enum('manual','stripe')", false, sharedText),
      status: sharedCol("enum('pending','paid','failed','refunded','needs_review')", false, sharedText, 'pending'),
      stripe_session_id: sharedCol('varchar(255)', true, 'migrating'),
      stripe_payment_intent_id: sharedCol('varchar(255)', true, 'migrating'),
      stripe_invoice_id: sharedCol('varchar(255)', true, sharedHistoricalId), reference: sharedCol('varchar(255)', true, sharedText),
      paid_at: sharedCol('datetime', true), created_at: sharedCol('datetime', false, null, 'now'),
    },
    pk: 'id', unique: [['stripe_session_id'], ['stripe_invoice_id']], migratingUnique: 'stripe_payment_intent_id',
    fks: [['family_id', 'families'], ['charge_id', 'charges'], ['ticket_order_id', 'ticket_orders']],
  },
  subscription_attempts: {
    columns: {
      id: sharedCol(sharedBigint), family_id: sharedCol(sharedBigint), user_id: sharedCol(sharedBigint),
      consent_version: sharedCol('varchar(64)', false, sharedText), consent_text: sharedCol('text', false, sharedText),
      consented_at_utc: sharedCol('datetime'), trial_end: sharedCol(sharedBigint), session_expires_at: sharedCol(sharedBigint),
      state: sharedCol("enum('created','open','completed','expired','cancelled','needs_review')", false, sharedText, 'created'),
      stripe_session_id: sharedCol('varchar(255)', true, sharedHistoricalId), stripe_customer_id: sharedCol('varchar(255)', true, sharedHistoricalId),
      stripe_subscription_id: sharedCol('varchar(255)', true, 'migrating'),
      created_at_utc: sharedCol('datetime'), updated_at_utc: sharedCol('datetime'),
    },
    pk: 'id', unique: [['family_id'], ['stripe_session_id'], ['stripe_customer_id']], migratingUnique: 'stripe_subscription_id',
    fks: [['family_id', 'families'], ['user_id', 'users']],
  },
  stripe_events: {
    columns: { event_id: sharedCol('varchar(255)', false, sharedHistoricalId), event_type: sharedCol('varchar(120)', false, sharedText),
      processed_at: sharedCol('datetime', false, null, 'now') },
    pk: 'event_id', unique: [], fks: [],
  },
};

function sharedDefaultMatches(value, expected, isMaria) {
  if (expected === 'null' || expected === 'none') return value == null || (isMaria && value === 'NULL');
  if (expected === 'now' || expected === 'now-update') return typeof value === 'string' && noticeCurrentTimestamp.test(value.trim());
  return isMaria ? value === `'${expected}'` : value === expected;
}

// TRIGGERS puede devolver cero filas cuando la cuenta no tiene visibilidad.
// Exigir concesión directa global, de esquema o de tabla; no inferir privilegios
// de roles activables ni interpretar SHOW GRANTS. Se falla cerrado si no se puede
// demostrar, también para tablas aún ausentes antes de ejecutar cualquier DDL.
async function requireSharedTriggerVisibility(connection, table, isMaria) {
  const [[identity]] = await connection.query('SELECT CURRENT_USER() AS identity');
  const account = identity?.identity || '';
  const at = account.lastIndexOf('@');
  if (at < 1 || /['\\]/.test(account)) throw new Error(`No se puede comprobar visibilidad de triggers en ${table}; revisar privilegios.`);
  const grantee = `'${account.slice(0, at)}'@'${account.slice(at + 1)}'`;
  // MySQL permite revocaciones parciales de privilegios globales por esquema.
  // Sin interpretar SQL de concesiones, cualquier REVOKE impide demostrar el
  // alcance efectivo de TRIGGER; fail closed, incluso si USER_PRIVILEGES lo lista.
  if (!isMaria) {
    const [showGrants] = await connection.query('SHOW GRANTS FOR CURRENT_USER');
    if (!showGrants.length || showGrants.some(row => Object.values(row).some(value => typeof value === 'string' && /^\s*REVOKE\b/i.test(value)))) {
      throw new Error(`No se puede comprobar visibilidad de triggers en ${table} por revocaciones parciales; revisar privilegios.`);
    }
  }
  const [grants] = await connection.query(`SELECT 1 FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=? AND PRIVILEGE_TYPE='TRIGGER'
    UNION ALL SELECT 1 FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE=? AND PRIVILEGE_TYPE='TRIGGER' AND TABLE_SCHEMA=DATABASE()
    UNION ALL SELECT 1 FROM information_schema.TABLE_PRIVILEGES WHERE GRANTEE=? AND PRIVILEGE_TYPE='TRIGGER' AND TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? LIMIT 1`,
  [grantee, grantee, grantee, table]);
  if (!grants.length) throw new Error(`No se puede comprobar visibilidad de triggers en ${table}: falta concesión directa TRIGGER; revisar privilegios.`);
}

async function checkSharedStripeTable(connection, table, spec, isMaria, requireAll) {
  const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
    COLLATION_NAME AS collation, EXTRA AS extra, COLUMN_DEFAULT AS default_value FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`, [table]);
  if (columns.length !== Object.keys(spec.columns).length) throw new Error(`Las columnas de ${table} no coinciden con el contrato compartido de Stripe.`);
  for (const [name, expected] of Object.entries(spec.columns)) {
    const c = columns.find(row => row.name === name);
    const type = String(c?.type || '').toLowerCase().replace(/\b(bigint|int)\(\d+\)/g, '$1').replace(/^datetime\(0\)$/, 'datetime');
    // DEFAULT_GENERATED en MySQL indica un default de fecha, no columna generada.
    const extra = String(c?.extra || '').replace(/\bDEFAULT_GENERATED\b/gi, '').trim().toLowerCase();
    const extraOK = expected.defaultValue === 'now-update'
      ? /^on\s+update\s+current_timestamp(?:\(\s*0?\s*\))?$/.test(extra)
      : extra === (name === 'id' && table !== 'stripe_events' ? 'auto_increment' : '');
    const collationOK = expected.collation === 'migrating'
      ? (requireAll ? c?.collation === sharedId : [sharedId, sharedText].includes(c?.collation))
      : expected.collation === sharedHistoricalId ? [sharedId, sharedText].includes(c?.collation)
        : (c?.collation || null) === expected.collation;
    if (!c || type !== expected.type || c.nullable !== (expected.nullable ? 'YES' : 'NO') ||
        !collationOK || !extraOK || !sharedDefaultMatches(c.default_value, expected.defaultValue, isMaria)) {
      throw new Error(`La columna ${table}.${name} no coincide con el contrato compartido de Stripe.`);
    }
  }
  const indexes = await indexesOf(connection, table);
  if (!isFullUniqueColumn(indexes.get('PRIMARY'), spec.pk)) throw new Error(`La clave primaria de ${table} es incompatible con Stripe.`);
  const required = [...spec.unique, ...(requireAll && spec.migratingUnique ? [[spec.migratingUnique]] : [])];
  for (const cols of required) {
    if (![...indexes.values()].some(rows => rows.length === cols.length && rows.every((r, i) =>
      r.column_name === cols[i] && Number(r.seq) === i + 1 && Number(r.non_unique) === 0 && r.sub_part == null))) {
      throw new Error(`Falta UNIQUE completo de ${table}.${cols.join(',')}, necesario para Stripe.`);
    }
  }
  // Un UNIQUE adicional, incluso funcional o de prefijo, puede hacer que el
  // webhook trate otro conflicto como evento duplicado. No adivinar su intención.
  const allowed = [[spec.pk], ...spec.unique, ...(spec.allowedUnique || []), ...(spec.migratingUnique ? [[spec.migratingUnique]] : [])];
  for (const [name, rows] of indexes) {
    if (rows.some(r => Number(r.non_unique) === 0) && !allowed.some(cols => rows.length === cols.length &&
      rows.every((r, i) => r.column_name === cols[i] && Number(r.seq) === i + 1 && Number(r.non_unique) === 0 && r.sub_part == null))) {
      throw new Error(`UNIQUE inesperado o parcial ${name} en ${table}; revisar el contrato de Stripe.`);
    }
  }
  // Los índices no demuestran por sí solos que sesiones históricas con
  // unique_checks=0 no hayan dejado datos dudosos. Los identificadores fijos
  // usan su collation ya comprobada. Los campos migrables se comprueban
  // aparte con la collation destino en stripeColumnPreflight.
  for (const cols of [[spec.pk], ...spec.unique]) {
    const names = cols.map(name => `\`${name}\``);
    const [duplicates] = await connection.query(`SELECT 1 FROM \`${table}\` WHERE ${names.map(name => `${name} IS NOT NULL`).join(' AND ')}
      GROUP BY ${names.join(', ')} HAVING COUNT(*) > 1 LIMIT 1`);
    if (duplicates.length) throw new Error(`Hay valores duplicados en ${table}.${cols.join(',')}; revisar antes de usar Stripe.`);
  }
  const [foreign] = await connection.query(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS column_name,
    k.REFERENCED_TABLE_NAME AS parent_table, k.REFERENCED_COLUMN_NAME AS parent_column,
    k.REFERENCED_TABLE_SCHEMA AS parent_schema, DATABASE() AS current_schema, k.ORDINAL_POSITION AS position,
    r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA
      AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`, [table]);
  if (foreign.length !== spec.fks.length || spec.fks.some(([column, parent]) => !foreign.some(f =>
    f.column_name === column && f.parent_table === parent && f.parent_column === 'id' &&
    f.parent_schema === f.current_schema && Number(f.position) === 1 &&
    ['RESTRICT', 'NO ACTION'].includes(f.update_rule) && ['RESTRICT', 'NO ACTION'].includes(f.delete_rule)))) {
    throw new Error(`Las claves foráneas de ${table} son incompatibles con Stripe.`);
  }
  const [triggers] = await connection.query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=?', [table]);
  const [checks] = await connection.query("SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE='CHECK'", [table]);
  if (triggers.length || checks.length) throw new Error(`Hay triggers o CHECK no previstos en ${table}; revisar antes de usar Stripe.`);
  // Una FK presente no prueba que no hubiera sesiones anteriores con checks=0.
  const invalidQueries = {
    families: `SELECT 1 FROM families WHERE status NOT IN ('pending','active','inactive') OR payment_method NOT IN ('manual','card') LIMIT 1`,
    ticket_orders: `SELECT 1 FROM ticket_orders t LEFT JOIN families f ON f.id=t.family_id LEFT JOIN events e ON e.id=t.event_id
      WHERE f.id IS NULL OR e.id IS NULL OR t.status NOT IN ('pending','paid','expired','cancelled','refunded','needs_review') LIMIT 1`,
    payments: `SELECT 1 FROM payments p LEFT JOIN families f ON f.id=p.family_id
      LEFT JOIN charges c ON c.id=p.charge_id AND c.family_id=p.family_id
      LEFT JOIN ticket_orders t ON t.id=p.ticket_order_id AND t.family_id=p.family_id
      WHERE f.id IS NULL OR (p.charge_id IS NOT NULL AND c.id IS NULL) OR (p.ticket_order_id IS NOT NULL AND t.id IS NULL)
        OR (p.charge_id IS NOT NULL AND p.ticket_order_id IS NOT NULL)
        OR p.status NOT IN ('pending','paid','failed','refunded','needs_review') OR p.provider NOT IN ('manual','stripe') LIMIT 1`,
    subscription_attempts: `SELECT 1 FROM subscription_attempts a LEFT JOIN families f ON f.id=a.family_id LEFT JOIN users u ON u.id=a.user_id
      WHERE f.id IS NULL OR u.id IS NULL OR a.state NOT IN ('created','open','completed','expired','cancelled','needs_review') LIMIT 1`,
  };
  if (invalidQueries[table]) {
    const [invalid] = await connection.query(invalidQueries[table]);
    if (invalid.length) throw new Error(`Hay filas inválidas, huérfanas o de otra familia en ${table}; revisar manualmente.`);
  }
}

// CREATE IF NOT EXISTS no valida tablas ya presentes. Comprobar las tres tablas
// tanto antes de cualquier DDL como después, incluyendo la clave de idempotencia.
const noticeTables = {
  event_notification_templates: {
    pk: 'event_id',
    columns: [['event_id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'], ['pending_text', /^text$/i, 'NO'],
      ['confirmed_text', /^text$/i, 'NO'], ['updated_at', /^datetime(?:\(0\))?$/i, 'NO']],
    defaults: { updated_at: ['current_timestamp', true] },
    fks: [['event_id', 'events']],
  },
  event_ticket_deliveries: {
    pk: 'order_id',
    columns: [['order_id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'], ['delivered', /^tinyint(?:\(1\))?$/i, 'NO'],
      ['delivered_at', /^datetime(?:\(0\))?$/i, 'YES'], ['delivered_by', /^bigint(?:\(\d+\))? unsigned$/i, 'YES']],
    fks: [['order_id', 'ticket_orders'], ['delivered_by', 'users']],
  },
  event_notice_outbox: {
    pk: 'id',
    columns: [['id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'], ['event_id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'],
      ['order_id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'], ['family_id', /^bigint(?:\(\d+\))? unsigned$/i, 'NO'],
      ['recipient_user_id', /^bigint(?:\(\d+\))? unsigned$/i, 'YES'], ['kind', /^enum\('pending','confirmed'\)$/i, 'NO'],
      ['recipient_role', /^enum\('member','organization'\)$/i, 'NO'], ['recipient_key', /^varchar\(80\)$/i, 'NO', 'ascii_bin'],
      ['recipient_email', /^varchar\(254\)$/i, 'YES'], ['subject', /^varchar\(100\)$/i, 'NO'], ['body', /^mediumtext$/i, 'NO'],
      ['state', /^enum\('queued','sending','accepted','rejected','unknown','needs_review','superseded'\)$/i, 'NO'],
      ['reason', /^varchar\(64\)$/i, 'YES', 'ascii_bin'], ['attempts', /^int(?:\(\d+\))? unsigned$/i, 'NO'],
      ['created_at', /^datetime(?:\(0\))?$/i, 'NO'], ['claimed_at', /^datetime(?:\(0\))?$/i, 'YES'], ['completed_at', /^datetime(?:\(0\))?$/i, 'YES']],
    // La inserción del worker omite estas columnas; las fechas de reclamación y
    // finalización solo deben existir después de las transiciones respectivas.
    defaults: { attempts: ['zero', false], created_at: ['current_timestamp', false],
      claimed_at: ['null', false], completed_at: ['null', false] },
    fks: [['event_id', 'events'], ['order_id', 'ticket_orders'], ['family_id', 'families'], ['recipient_user_id', 'users']],
  },
};
// DATETIME del diseño no tiene fracciones: CURRENT_TIMESTAMP, () y (0) son
// equivalentes, pero (1)..(6), otros valores y expresiones no lo son. No se
// ejecuta ni interpreta SQL arbitrario obtenido de information_schema.
const noticeCurrentTimestamp = /^current_timestamp(?:\(\s*0?\s*\))?$/i;
function checkNoticeDefault(table, column, c, expected, onUpdate, isMaria) {
  const value = c.default_value;
  const ok = expected === 'zero' ? (value === 0 || value === '0')
    : expected === 'null' ? (value === null || (isMaria && value === 'NULL'))
      : typeof value === 'string' && noticeCurrentTimestamp.test(value.trim());
  const extra = c.extra || '';
  const updateClauses = extra.match(/\bon\s+update\b/gi) || [];
  const updatesNow = updateClauses.length === 1 &&
    /(?:^|\s)on\s+update\s+current_timestamp(?:\(\s*0?\s*\))?(?=\s|$)/i.test(extra);
  if (!ok || (onUpdate ? !updatesNow : updateClauses.length !== 0)) {
    const description = expected === 'zero' ? '0' : expected === 'null' ? 'NULL' : 'CURRENT_TIMESTAMP';
    throw new Error(`El DEFAULT de ${table}.${column} debe ser ${description}${onUpdate ? ' con ON UPDATE CURRENT_TIMESTAMP' : ' sin ON UPDATE'}; revisar antes del DDL.`);
  }
}
async function checkNoticeTable(connection, table, spec, isMaria) {
  const [columns] = await connection.query(`SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
    COLLATION_NAME AS collation, EXTRA AS extra, COLUMN_DEFAULT AS default_value FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
  if (columns.length !== spec.columns.length) throw new Error(`Las columnas de ${table} no coinciden con el diseño de avisos.`);
  for (const [name, type, nullable, collation] of spec.columns) {
    const c = columns.find(row => row.name === name);
    // MySQL usa DEFAULT_GENERATED para CURRENT_TIMESTAMP: no es una columna
    // generada. Las columnas VIRTUAL/STORED GENERATED siguen rechazándose.
    const generated = /generated/i.test((c?.extra || '').replace(/\bDEFAULT_GENERATED\b/gi, ''));
    if (!c || !type.test(c.type || '') || c.nullable !== nullable || generated ||
        (collation && c.collation !== collation) || (name === 'id' && table === 'event_notice_outbox' && !/auto_increment/i.test(c.extra || ''))) {
      throw new Error(`La columna ${table}.${name} no coincide con el diseño de avisos.`);
    }
    if (spec.defaults?.[name]) checkNoticeDefault(table, name, c, ...spec.defaults[name], isMaria);
  }
  const indexes = await indexesOf(connection, table);
  if (!isFullUniqueColumn(indexes.get('PRIMARY'), spec.pk)) throw new Error(`La clave primaria de ${table} es incompatible.`);
  if (table === 'event_notice_outbox' && ![...indexes.values()].some(rows => rows.length === 3 &&
    rows.every((row, i) => row.column_name === ['order_id', 'kind', 'recipient_key'][i] &&
      Number(row.seq) === i + 1 && Number(row.non_unique) === 0 && row.sub_part == null))) {
    throw new Error('Falta UNIQUE completo por pedido, tipo y destinatario en event_notice_outbox.');
  }
  const [fks] = await connection.query(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS column_name,
    k.REFERENCED_TABLE_NAME AS parent_table, k.REFERENCED_COLUMN_NAME AS parent_column,
    k.REFERENCED_TABLE_SCHEMA AS parent_schema, DATABASE() AS current_schema, k.ORDINAL_POSITION AS position,
    r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule FROM information_schema.KEY_COLUMN_USAGE k
    JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA
      AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`, [table]);
  if (fks.length !== spec.fks.length || spec.fks.some(([column, parent]) => !fks.some(f => f.column_name === column &&
    f.parent_table === parent && f.parent_column === 'id' && f.parent_schema === f.current_schema && Number(f.position) === 1 &&
    ['RESTRICT', 'NO ACTION'].includes(f.update_rule) && ['RESTRICT', 'NO ACTION'].includes(f.delete_rule)))) {
    throw new Error(`Las claves foráneas de ${table} son incompatibles.`);
  }
  if (table === 'event_notice_outbox') {
    const [bad] = await connection.query(`SELECT 1 FROM event_notice_outbox n
      LEFT JOIN ticket_orders o ON o.id=n.order_id LEFT JOIN events e ON e.id=n.event_id
      LEFT JOIN families f ON f.id=n.family_id LEFT JOIN users u ON u.id=n.recipient_user_id
      WHERE o.id IS NULL OR e.id IS NULL OR f.id IS NULL OR o.event_id<>n.event_id OR o.family_id<>n.family_id
        OR (n.recipient_user_id IS NOT NULL AND u.id IS NULL) LIMIT 1`);
    if (bad.length) throw new Error('Hay avisos huérfanos o incompatibles con su pedido; revisar manualmente.');
  }
}

export async function verifySchema(connection, isMaria, tableNames, requireAll = false) {
  const existing = await checkEngines(connection, tableNames);
  if (Object.keys(sharedStripeTables).some(table => tableNames.includes(table))) {
    const [uniqueChecks] = await connection.query('SELECT @@SESSION.unique_checks AS enabled');
    if (Number(uniqueChecks[0]?.enabled) !== 1) throw new Error('unique_checks está desactivado en la sesión; revisar antes del DDL.');
  }
  if (requireAll) {
    for (const name of tableNames) if (!existing.has(name)) throw new Error(`Falta la tabla ${name} después del DDL.`);
  }
  await checkExistingParents(connection, existing);
  await checkNamedIndexes(connection, existing, requireAll);
  // Inspeccionar todas las columnas existentes ANTES de cualquier DDL, incluso
  // si una de las otras tablas aún no existe y será creada después.
  for (const spec of stripeColumns) {
    if (existing.has(spec.table)) await stripeColumnPreflight(connection, spec, isMaria, requireAll, requireAll || !!spec.requiredIndex);
  }
  for (const [table, spec] of Object.entries(sharedStripeTables)) {
    if (tableNames.includes(table) || existing.has(table)) await requireSharedTriggerVisibility(connection, table, isMaria);
    if (existing.has(table)) await checkSharedStripeTable(connection, table, spec, isMaria, requireAll);
    else if (requireAll && tableNames.includes(table)) throw new Error(`Falta la tabla compartida de Stripe ${table}.`);
  }
  if (existing.has(manualTable)) await checkManualTable(connection, existing);
  else if (requireAll) throw new Error(`Falta la tabla ${manualTable}.`);
  if (existing.has(linkTable)) await checkLinkTable(connection, isMaria);
  else if (requireAll) throw new Error(`Falta la tabla ${linkTable}.`);
  for (const [table, spec] of Object.entries(noticeTables)) {
    if (existing.has(table)) await checkNoticeTable(connection, table, spec, isMaria);
    else if (requireAll && tableNames.includes(table)) throw new Error(`Falta la tabla ${table}.`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Uso: node scripts/migrate.js [--cartero-only|--announcements-only]');
    console.log('Los modos acotados no repiten migraciones históricas ni crean eventos. Sin opción se ejecuta la instalación completa.');
    console.log('Todos requieren DATABASE_URL y CARTERO_MAINTENANCE_CONFIRMED=YES; detener y coordinar TODOS los escritores y el DDL.');
    console.log('Se exige SELECT global directo y CREATE, ALTER, REFERENCES, INSERT, UPDATE e INDEX directos en el esquema o globales, y visibilidad TRIGGER demostrable; no se asumen roles.');
    console.log('Si hay pedidos manuales sin método, conciliar individualmente cada uno y confirmar CARTERO_ASSUME_HISTORICAL_TRANSFER=YES solo cuando todos sean transferencias.');
    console.log('El DDL confirma implícitamente y puede quedar parcial; no hay reintento automático.');
    return;
  }
  if (args.length > 1 || (args.length === 1 && !['--cartero-only', '--announcements-only'].includes(args[0]))) {
    console.error('Argumento no reconocido. Uso: node scripts/migrate.js [--cartero-only|--announcements-only]. No se ha conectado a la base de datos.');
    process.exitCode = 1;
    return;
  }
  const carteroOnly = args[0] === '--cartero-only';
  const announcementsOnly = args[0] === '--announcements-only';
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL. Configúrala en el entorno de Node.js de Plesk.');
    process.exitCode = 1;
    return;
  }
  if (process.env.CARTERO_MAINTENANCE_CONFIRMED !== 'YES') {
    console.error('Confirma la ventana sin TODOS los escritores ni DDL con CARTERO_MAINTENANCE_CONFIRMED=YES. Esto no detiene procesos automáticamente.');
    process.exitCode = 1;
    return;
  }
  // Cargar el pool dentro del try para no imprimir errores con URL o credenciales.
  let db, connection, ddlStarted = false, advisoryLock = false;
  try {
    ({ default: db } = await import('../server/lib/db.js'));
    const creates = await loadCarteroStatements(root);
    const migrations = [];
    const tableNames = new Set();
    for (const filename of carteroOnly ? [] : announcementsOnly ? ['announcements.sql'] : files) {
      const original = await fs.readFile(path.join(root, 'database', filename), 'utf8');
      if (createHash('sha256').update(original).digest('hex') !== migrationHashes[files.indexOf(filename)]) {
        throw new CarteroSafetyError(`El SQL ${filename} cambió desde la revisión; revisar las instrucciones y permisos antes del DDL.`);
      }
      const sql = original.replace(/^\s*--.*$/gm, '');
      const statements = sql.split(/;\s*(?:\n|$)/).map(x => x.trim()).filter(Boolean);
      for (const statement of statements) {
        const match = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+`?([a-z_]+)`?/i.exec(statement);
        if (match) tableNames.add(match[1]);
      }
      migrations.push(...statements);
    }
    connection = await db.getConnection();
    await enableStrictSession(connection);
    let server;
    try { server = await inspectServer(connection); } catch {
      throw new CarteroSafetyError('No se pueden verificar la versión del servidor o los controles de FK y CHECK; revisar compatibilidad y privilegios antes del DDL.');
    }
    const { isMaria } = server;
    const [[lock]] = await connection.query("SELECT GET_LOCK(CONCAT('vega_cartero_',LEFT(SHA2(DATABASE(),256),40)),0) AS acquired");
    if (Number(lock?.acquired) !== 1) throw new CarteroSafetyError('Otra migración cooperante mantiene el bloqueo; no se ejecutará esta migración.');
    advisoryLock = true;
    await requireMigrationPrivileges(connection);
    const triggerVisibility = async (conn, table, maria) => {
      try { await requireSharedTriggerVisibility(conn, table, maria); } catch {
        throw new CarteroSafetyError(`No se puede demostrar la visibilidad completa de triggers para ${table}; revisar concesiones y revocaciones antes del DDL.`);
      }
    };
    const opts = { isMaria, triggerVisibility,
      assumeHistoricalTransfer: process.env.CARTERO_ASSUME_HISTORICAL_TRANSFER === 'YES' };
    if (announcementsOnly) {
      const [filename, expected] = validatorHashes.find(([name]) => name === 'scripts/announcement-schema.js');
      const source = await fs.readFile(path.join(root, filename), 'utf8');
      if (createHash('sha256').update(source).digest('hex') !== expected) throw new CarteroSafetyError('El validador de comunicados cambió; revisarlo antes del DDL.');
      const { assertAnnouncementSchema } = await import('./announcement-schema.js');
      const verifyOptions = { triggerVisibility: (conn, table) => triggerVisibility(conn, table, isMaria) };
      await assertAnnouncementSchema(connection, { ...verifyOptions, allowMissing: true });
      console.warn('Aviso: el DDL puede quedar parcialmente aplicado. Detén todos los escritores y no reintentes automáticamente si falla.');
      ddlStarted = true;
      for (const statement of migrations) await connection.query(statement);
      await assertAnnouncementSchema(connection, verifyOptions);
      console.log('Migración de noticias y comunicados completada; no se modificaron las tablas anteriores.');
      return;
    }
    if (!carteroOnly) for (const table of inspectedTriggers) await triggerVisibility(connection, table, isMaria);
    await preflightCartero(connection, { ...opts, allowMissingParents: !carteroOnly });
    if (carteroOnly) {
      console.warn('Aviso: DDL con commit implícito; puede bloquear tablas y quedar parcialmente aplicado. No hay reintento automático.');
      console.warn('La aplicación y TODOS los escritores, procesos de aforo, referencias y DDL deben permanecer detenidos y coordinados; el bloqueo solo coordina este migrador.');
      console.warn('Las referencias históricas y el supuesto de transferencia sin destino conocido requieren revisión humana. No se crearán eventos.');
      ddlStarted = true;
      await runCartero(connection, creates, opts);
      console.log('Migración acotada de Cartero completada con postflight y backfill solo de ausentes; no se crearon eventos.');
      return;
    }
    for (const [filename, expected] of validatorHashes) {
      const source = await fs.readFile(path.join(root, filename), 'utf8');
      if (createHash('sha256').update(source).digest('hex') !== expected) {
        throw new CarteroSafetyError(`El validador ${filename} cambió; revisar su contrato y los privilegios TRIGGER antes del DDL.`);
      }
    }
    const { inspectFamilyCsvImportSchema } = await import('../server/lib/family-csv-import.js');
    const { assertEventCardOwnSchema } = await import('../server/lib/event-card-schema.js');
    const { assertAnnouncementSchema } = await import('./announcement-schema.js');
    await verifySchema(connection, isMaria, [...tableNames]);
    // IF NOT EXISTS no corrige tablas incompatibles; validar todos los bloques
    // presentes antes incluso de ejecutar el primer CREATE, ALTER o INSERT.
    await assertEventCardOwnSchema(connection, { allowMissing: true });
    await inspectFamilyCsvImportSchema(connection, { requireAll: false });
    await assertAnnouncementSchema(connection, { allowMissing: true, triggerVisibility: (conn, table) => triggerVisibility(conn, table, isMaria) });
    console.warn('Aviso: el DDL confirma implícitamente y puede bloquear tablas; una ejecución puede quedar parcial. No hay reintento automático.');
    console.warn('La aplicación y TODOS los escritores, procesos de aforo, referencias y DDL deben permanecer detenidos y coordinados; el bloqueo solo coordina este migrador.');
    console.warn('CHECK, UNIQUE y claves foráneas deben estar activos en todas las sesiones escritoras al reanudar. No se crean eventos.');
    // PREPARE y variables de sesión requieren la misma conexión dedicada.
    ddlStarted = true;
    for (const statement of migrations) await connection.query(statement);
    // El UNIQUE también rechaza duplicados que aparezcan entre lectura y DDL.
    // Sigue siendo imprescindible una ventana sin escrituras ni cambios DDL.
    await migrateStripeColumns(connection, isMaria);
    // Revalidar la sesión, restricciones y esquema real tras CREATE IF NOT EXISTS.
    await inspectServer(connection);
    await verifySchema(connection, isMaria, [...tableNames], true);
    await assertEventCardOwnSchema(connection);
    await inspectFamilyCsvImportSchema(connection, { requireAll: true });
    await assertAnnouncementSchema(connection, { triggerVisibility: (conn, table) => triggerVisibility(conn, table, isMaria) });
    await runCartero(connection, creates, opts);
    console.log(`Instalación completa comprobada: ${migrations.length} instrucciones históricas y bloque de Cartero; no se crearon eventos.`);
  } catch (error) {
    // Los errores del driver pueden incluir URL, valores y datos personales.
    // Solo se muestran mensajes explícitamente construidos con identificadores fijos.
    console.error('No se pudo preparar el esquema:', error instanceof CarteroSafetyError ? error.message : 'falló una comprobación u operación; revisar de forma privada y manual.');
    if (ddlStarted) console.error('El DDL ya ejecutado puede haber confirmado cambios y quedar parcial. No se reintenta automáticamente; inspeccionar antes de decidir cómo proceder.');
    process.exitCode = 1;
  } finally {
    if (connection && advisoryLock) {
      try { await connection.query("SELECT RELEASE_LOCK(CONCAT('vega_cartero_',LEFT(SHA2(DATABASE(),256),40)))"); } catch { console.error('No se pudo confirmar la liberación del bloqueo del migrador.'); process.exitCode = 1; }
    }
    if (connection) { try { connection.release(); } catch { console.error('No se pudo liberar la conexión del migrador.'); process.exitCode = 1; } }
    if (db) { try { await db.end(); } catch { console.error('No se pudo cerrar el pool del migrador.'); process.exitCode = 1; } }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
