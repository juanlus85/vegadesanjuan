import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Este módulo solo se usa desde migrate.js con una conexión dedicada. No intenta
// detener otros procesos: la ventana sin TODOS los escritores y DDL es externa.
export class CarteroSafetyError extends Error {}
const fail = message => { throw new CarteroSafetyError(message); };
const b = 'bigint unsigned', i = 'int unsigned', flag = 'tinyint';
const text = 'utf8mb4_unicode_ci', ascii = 'ascii_bin';
const col = (type, nullable = false, collation = null, def = null, extra = '') => ({ type, nullable, collation, def, extra });
const specs = {
  event_payment_config: {
    columns: { event_id: col(b), transfer_allowed: col(flag,false,null,'1'), bizum_allowed: col(flag,false,null,'0'),
      bizum_destination: col('varchar(100)',false,text,''), public_cartero: col(flag,false,null,'0'),
      public_cartero_unique: col(flag,true,null,null,'generated') },
    pk: ['event_id'], uniques: { uq_event_public_cartero: ['public_cartero_unique'] }, indexes: {}, fks: [['event_id','events','id']],
  },
  event_manual_payment_details: {
    columns: { order_id: col(b), method: col("enum('transfer','bizum')",false,text), destination: col('varchar(255)',false,text) },
    pk: ['order_id'], uniques: {}, indexes: {}, fks: [['order_id','ticket_orders','id']],
  },
  public_event_orders: {
    columns: { id: col(b,false,null,null,'auto_increment'), event_id: col(b), request_key: col('char(36)',false,ascii),
      token_hash: col('binary(32)'), request_hash: col('binary(32)'),
      status: col("enum('pending','paid','needs_review','cancelled')",false,text,'pending'), declared_member: col(flag),
      adult_qty: col(i), child_qty: col(i), guest_qty: col(i), member_price_cents: col(i), guest_price_cents: col(i), amount_cents: col(i),
      full_name: col('varchar(160)',false,text), email: col('varchar(254)',false,text), phone: col('varchar(40)',false,text),
      urbanization: col('varchar(160)',false,text), street: col('varchar(160)',false,text), street_number: col('varchar(40)',false,text),
      block: col('varchar(40)',false,text,''), floor: col('varchar(40)',false,text,''), letter: col('varchar(40)',false,text,''),
      comments: col('text',false,text), payment_method: col("enum('transfer','bizum')",false,text),
      bizum_destination: col('varchar(255)',false,text,''), bank_reference: col('varchar(255)',true,text),
      paid_at: col('datetime',true), paid_by: col(b,true), delivered: col(flag,false,null,'0'),
      delivered_at: col('datetime',true), delivered_by: col(b,true), created_at: col('datetime',false,null,'now') },
    pk: ['id'], uniques: { uq_public_order_request: ['request_key'] }, indexes: { idx_public_order_event_status: ['event_id','status'] },
    fks: [['event_id','events','id'],['paid_by','users','id'],['delivered_by','users','id']],
  },
  public_event_proofs: {
    columns: { order_id: col(b), stored_name: col('char(64)',false,ascii),
      mime_type: col("enum('application/pdf','image/jpeg','image/png')",false,text), size_bytes: col(i), created_at: col('datetime',false,null,'now') },
    pk: ['order_id'], uniques: { uq_public_proof_stored_name: ['stored_name'] }, indexes: {}, fks: [['order_id','public_event_orders','id']],
  },
  public_event_limits: {
    columns: { bucket_key: col('binary(32)'), window_start: col('datetime'), attempts: col(i) },
    pk: ['bucket_key'], uniques: {}, indexes: {}, fks: [],
  },
  public_event_notice_outbox: {
    columns: { id: col(b,false,null,null,'auto_increment'), event_id: col(b), order_id: col(b),
      kind: col("enum('pending','confirmed')",false,text), recipient_role: col("enum('applicant','organization')",false,text),
      recipient_key: col('varchar(80)',false,ascii), recipient_email: col('varchar(254)',true,text), subject: col('varchar(100)',false,text),
      body: col('mediumtext',false,text), state: col("enum('queued','sending','accepted','rejected','unknown','needs_review')",false,text),
      reason: col('varchar(64)',true,ascii), created_at: col('datetime',false,null,'now'), claimed_at: col('datetime',true), completed_at: col('datetime',true) },
    pk: ['id'], uniques: { uq_public_notice_recipient: ['order_id','kind','recipient_key'] },
    indexes: { idx_public_notice_queue: ['state','id'], idx_public_notice_claim: ['state','claimed_at'] },
    fks: [['order_id','public_event_orders','id'],['event_id','events','id']],
  },
};
const manualOrderSpec = {
  columns: { order_id: col(b), family_id: col(b), request_key: col('char(36)',false,ascii), adult_qty: col(i), child_qty: col(i),
    member_price_cents: col(i), guest_price_cents: col(i), amount_cents: col(i) },
  pk: ['order_id'], uniques: { uq_event_manual_request: ['family_id','request_key'] }, indexes: {},
  fks: [['order_id','ticket_orders','id'],['family_id','families','id']],
};
const tableNames = Object.keys(specs);
const dependencies = ['events','users','families','ticket_orders','charges','event_manual_orders','payments','event_card_attempts',
  'event_card_webhook_events','event_ticket_order_details','event_ticket_deliveries','manual_bank_references'];
const hashes = {
  'event_payment_methods.sql': '3849bd9ef97123bcc5600674df613b4c20292ea99ec0638ab228c0e4c3800fde',
  'public_event_orders.sql': '7c26b16d2f3e36a0639edcd836162907491adff1cd5cf86591b9e09cfb3e0bec',
  'manual_bank_references.sql': 'b0f9cb71f25a144ca5dbb39408762331f712fa5102881bee66b40085de4a4fca',
};
const qid = name => '`' + name.replace(/`/g,'``') + '`'; // Solo identificadores de las listas estáticas.
const normType = type => {
  const raw = String(type || '').trim();
  // Los literales del enum son datos semánticos, no palabras SQL: no cambiar
  // su caja, ni aceptar una lista diferente o reordenada.
  if (/^enum\(/i.test(raw)) return 'enum' + raw.slice(4);
  return raw.toLowerCase().replace(/\b(bigint|int|tinyint)\(\d+\)/g,'$1').replace(/^datetime\(0\)$/,'datetime');
};
const normExpr = value => String(value || '').toLowerCase().replace(/[`\s()]/g,'');
const key = cols => JSON.stringify(cols);

export async function loadCarteroStatements(root) {
  const creates = new Map();
  for (const [filename, hash] of Object.entries(hashes)) {
    const original = await fs.readFile(path.join(root,'database',filename),'utf8');
    if (createHash('sha256').update(original).digest('hex') !== hash) fail(`El archivo ${filename} ha cambiado desde la revisión; revisar el migrador antes de usarlo.`);
    const sql = original.replace(/^\s*--.*$/gm,'');
    const statements = sql.split(/;\s*(?:\n|$)/).map(x => x.trim()).filter(Boolean);
    for (const statement of statements) {
      const m = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-z_]+)/i.exec(statement);
      if (m) {
        if (creates.has(m[1])) fail('Los SQL de Cartero contienen una tabla repetida.');
        creates.set(m[1],statement);
      } else if (filename !== 'event_payment_methods.sql' || !/^INSERT\s+INTO\s+event_(?:payment_config|manual_payment_details)\b/i.test(statement)) {
        fail(`Instrucción no reconocida en ${filename}; revisar antes del DDL.`);
      }
    }
  }
  const wanted = [...tableNames,'manual_bank_references'];
  if (creates.size !== wanted.length || wanted.some(name => !creates.has(name))) fail('Las tablas de los SQL revisados no coinciden con el migrador.');
  return creates;
}

async function sessionChecks(connection, isMaria) {
  const [rows] = await connection.query('SELECT @@SESSION.foreign_key_checks AS fk, @@SESSION.unique_checks AS uq, @@SESSION.sql_mode AS mode');
  const r = rows[0] || {};
  if (Number(r.fk) !== 1 || Number(r.uq) !== 1) fail('foreign_key_checks y unique_checks deben estar activos en esta sesión.');
  if (!String(r.mode || '').split(',').some(x => ['STRICT_TRANS_TABLES','STRICT_ALL_TABLES'].includes(x.trim().toUpperCase()))) fail('Se requiere SQL_MODE estricto para evitar conversiones silenciosas.');
  if (isMaria) {
    const [check] = await connection.query('SELECT @@SESSION.check_constraint_checks AS enabled');
    if (Number(check[0]?.enabled) !== 1) fail('check_constraint_checks debe estar activo en esta sesión.');
  } else {
    // MySQL no tiene un flag de sesión CHECK: cada restricción tiene ENFORCED.
    const [disabled] = await connection.query(`SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) AND CONSTRAINT_TYPE='CHECK' AND ENFORCED<>'YES' LIMIT 1`,[[...dependencies,...tableNames]]);
    if (disabled.length) fail('Hay un CHECK no aplicado en una tabla necesaria.');
  }
}

// Information_schema puede ocultar tanto tablas locales como FKs entrantes
// desde otros esquemas. Solo una concesión global directa SELECT permite
// inspeccionar razonablemente ambos casos; no inferir privilegios de roles.
async function requireSchemaVisibility(connection) {
  const [[who]] = await connection.query('SELECT CURRENT_USER() AS identity');
  const account = who?.identity || '';
  const at = account.lastIndexOf('@');
  if (at < 1 || /['\\]/.test(account)) fail('No se puede demostrar la visibilidad completa del esquema.');
  const grantee = `'${account.slice(0,at)}'@'${account.slice(at+1)}'`;
  const [grants] = await connection.query("SELECT 1 FROM information_schema.USER_PRIVILEGES WHERE GRANTEE=? AND PRIVILEGE_TYPE='SELECT' LIMIT 1",[grantee]);
  if (!grants.length) fail('Se requiere SELECT global concedido directamente para verificar también FKs entrantes de otros esquemas; no se asumen roles.');
}

async function getTables(connection) {
  const names = [...dependencies,...tableNames];
  const [rows] = await connection.query(`SELECT TABLE_NAME AS name,TABLE_TYPE AS type,ENGINE AS engine,TABLE_COLLATION AS collation
    FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)`,[names]);
  const result = new Map();
  for (const r of rows) {
    if (!names.includes(r.name) || result.has(r.name) || r.type !== 'BASE TABLE' || String(r.engine).toLowerCase() !== 'innodb') fail('Una tabla necesaria no es una tabla InnoDB compatible.');
    result.set(r.name,r);
  }
  const [partitions] = await connection.query(`SELECT 1 FROM information_schema.PARTITIONS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?) AND PARTITION_NAME IS NOT NULL LIMIT 1`,[names]);
  if (partitions.length) fail('Una tabla necesaria está particionada; configuración no verificada por este migrador.');
  return result;
}
async function columnsOf(connection, table) {
  const [rows] = await connection.query(`SELECT COLUMN_NAME AS name,COLUMN_TYPE AS type,IS_NULLABLE AS nullable,
    CHARACTER_SET_NAME AS charset,COLLATION_NAME AS collation,COLUMN_DEFAULT AS default_value,EXTRA AS extra,
    GENERATION_EXPRESSION AS generation_expression,COLUMN_COMMENT AS comment,ORDINAL_POSITION AS position
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,[table]);
  return rows;
}
async function indexesOf(connection, table) {
  const [rows] = await connection.query(`SELECT INDEX_NAME AS name,NON_UNIQUE AS non_unique,SEQ_IN_INDEX AS seq,COLUMN_NAME AS column_name,
    SUB_PART AS sub_part, INDEX_TYPE AS index_type, \`COMMENT\` AS status FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX`,[table]);
  const groups = new Map();
  for (const r of rows) groups.set(r.name,[...(groups.get(r.name) || []),r]);
  return groups;
}
function validIndex(rows, columns, unique) {
  return !!rows && rows.length === columns.length && rows.every((r,n) => r.column_name === columns[n] && Number(r.seq) === n+1 &&
    Number(r.non_unique) === (unique ? 0 : 1) && r.sub_part == null && String(r.index_type).toUpperCase() === 'BTREE' && !String(r.status || '').toLowerCase().includes('disabled'));
}
function validateIndexes(table, indexes, spec) {
  if (!validIndex(indexes.get('PRIMARY'),spec.pk,true)) fail(`La PK de ${table} no es completa y exacta.`);
  for (const [name,cols] of Object.entries(spec.uniques)) if (!validIndex(indexes.get(name),cols,true)) fail(`Falta o es incompatible UNIQUE ${table}.${name}.`);
  for (const [name,cols] of Object.entries(spec.indexes)) if (!validIndex(indexes.get(name),cols,false)) fail(`Falta o es incompatible el índice ${table}.${name}.`);
  const allowed = [spec.pk,...Object.values(spec.uniques)].map(key);
  for (const [name,rows] of indexes) {
    if (rows.some(r => Number(r.non_unique) === 0) && (!allowed.includes(key(rows.map(r => r.column_name))) || !validIndex(rows,rows.map(r => r.column_name),true))) {
      fail(`Hay un UNIQUE adicional o incompleto en ${table}; revisión manual necesaria.`);
    }
    if (rows.some(r => !r.column_name || String(r.status || '').toLowerCase().includes('disabled'))) fail(`Hay un índice funcional o desactivado en ${table}; revisión manual necesaria.`);
  }
}
async function checkForeignKeys(connection, table, expected, exact = true) {
  const [rows] = await connection.query(`SELECT k.CONSTRAINT_NAME AS name,k.COLUMN_NAME AS child,k.REFERENCED_TABLE_SCHEMA AS parent_schema,
    k.REFERENCED_TABLE_NAME AS parent,k.REFERENCED_COLUMN_NAME AS parent_column,k.ORDINAL_POSITION AS pos,
    r.UPDATE_RULE AS update_rule,r.DELETE_RULE AS delete_rule,DATABASE() AS current_schema
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
    ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`,[table]);
  if ((exact && rows.length !== expected.length) || expected.some(([child,parent,parentColumn]) => !rows.some(r =>
    r.child === child && r.parent === parent && r.parent_column === parentColumn && r.parent_schema === r.current_schema && Number(r.pos) === 1 &&
    ['RESTRICT','NO ACTION'].includes(r.update_rule) && ['RESTRICT','NO ACTION'].includes(r.delete_rule)))) fail(`Las claves foráneas de ${table} son incompatibles.`);
  // Una FK compuesta no equivale a una FK de una sola columna.
  const counts = new Map();
  for (const row of rows) counts.set(row.name,(counts.get(row.name)||0)+1);
  for (const [child,parent,parentColumn] of expected) if (!rows.some(r => r.child === child && r.parent === parent && r.parent_column === parentColumn && counts.get(r.name) === 1)) fail(`La FK de ${table}.${child} no es completa.`);
}
function defaultMatches(value, expected, isMaria) {
  if (expected === null) return value == null || (isMaria && value === 'NULL');
  if (expected === 'now') return typeof value === 'string' && /^current_timestamp(?:\(\s*0?\s*\))?$/i.test(value.trim());
  if (isMaria && typeof value === 'string' && /^'(?:[^'\\]|'')*'$/s.test(value)) value = value.slice(1,-1).replace(/''/g,"'");
  return String(value) === expected;
}
function validateColumn(table, name, c, spec, isMaria) {
  let extra = String(c?.extra || '').trim().toLowerCase();
  if (spec.def === 'now') extra = extra.replace(/\bdefault_generated\b/g,'').trim();
  const extraOK = spec.extra === 'generated' ? /^stored generated$/.test(extra) : extra === spec.extra;
  const exprOK = spec.extra === 'generated' ? normExpr(c?.generation_expression) === 'casewhenpublic_cartero=1then1elsenullend' : !c?.generation_expression;
  const charset = spec.collation?.startsWith('ascii_') ? 'ascii' : spec.collation ? 'utf8mb4' : null;
  if (!c || normType(c.type) !== spec.type || c.nullable !== (spec.nullable ? 'YES' : 'NO') ||
      (c.collation || null) !== spec.collation || (c.charset || null) !== charset || !defaultMatches(c.default_value,spec.def,isMaria) ||
      !extraOK || !exprOK || (c.comment || '') !== '') fail(`La definición de ${table}.${name} no coincide con el diseño revisado.`);
}
async function noTriggersOrChecks(connection, table) {
  const [triggers] = await connection.query('SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=? LIMIT 1',[table]);
  const [checks] = await connection.query("SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE='CHECK' LIMIT 1",[table]);
  if (triggers.length || checks.length) fail(`Hay triggers o CHECK no previstos en ${table}; revisión manual necesaria.`);
}
async function checkTable(connection, table, spec, isMaria, tables) {
  if (table !== 'public_event_limits' && tables.get(table).collation !== text) fail(`La collation de la tabla ${table} es incompatible.`);
  const columns = await columnsOf(connection,table);
  if (columns.length !== Object.keys(spec.columns).length) fail(`El conjunto de columnas de ${table} es incompatible.`);
  for (const [name,expected] of Object.entries(spec.columns)) validateColumn(table,name,columns.find(c => c.name === name),expected,isMaria);
  validateIndexes(table,await indexesOf(connection,table),spec);
  await checkForeignKeys(connection,table,spec.fks);
  await noTriggersOrChecks(connection,table);
  // Se buscan duplicados incluso si antes se escribía con unique_checks=0.
  for (const cols of [spec.pk,...Object.values(spec.uniques)]) {
    const ids = cols.map(qid);
    const [dups] = await connection.query(`SELECT 1 FROM ${qid(table)} WHERE ${ids.map(c => `${c} IS NOT NULL`).join(' AND ')} GROUP BY ${ids.join(',')} HAVING COUNT(*)>1 LIMIT 1`);
    if (dups.length) fail(`Hay valores duplicados en una clave de ${table}; revisión manual necesaria.`);
  }
}
async function parentColumn(connection, table, name, type, nullable = false) {
  const c = (await columnsOf(connection,table)).find(row => row.name === name);
  if (!c || normType(c.type) !== type || c.nullable !== (nullable ? 'YES' : 'NO') || /generated/i.test(String(c.extra || '').replace(/default_generated/ig,'')) || c.generation_expression) fail(`La columna necesaria ${table}.${name} es incompatible.`);
}
async function parentPK(connection, table, colName) {
  if (!validIndex((await indexesOf(connection,table)).get('PRIMARY'),[colName],true)) fail(`La PK de ${table} no es completa y exacta.`);
}
async function invalidIf(connection, sql, label) {
  const [rows] = await connection.query(sql);
  if (rows.length) fail(`Datos inválidos, huérfanos o incompatibles en ${label}; reconciliar manualmente sin imprimir datos.`);
}

// Una tabla ausente no demuestra ausencia de señales históricas. Si hay filas,
// exigir todas las fuentes necesarias antes de cualquier DDL, también en modo
// completo; una tabla vacía sí puede esperar a la instalación histórica.
async function requireEvidence(connection, tables, child, parents) {
  if (!tables.has(child) || parents.every(parent => tables.has(parent))) return;
  const [rows] = await connection.query(`SELECT 1 FROM ${qid(child)} LIMIT 1`);
  if (rows.length) fail(`Falta evidencia para verificar los históricos de ${child}; revisar las tablas necesarias antes del DDL.`);
}

const invalidText = value => typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);

async function checkBank(connection, isMaria, tables) {
  const table = 'manual_bank_references';
  const columns = await columnsOf(connection,table);
  if (columns.length !== 4) fail('manual_bank_references tiene columnas adicionales o faltantes.');
  const m = new Map(columns.map(c => [c.name,c]));
  validateColumn(table,'reference_hash',m.get('reference_hash'),col('binary(32)'),isMaria);
  validateColumn(table,'target_id',m.get('target_id'),col(b),isMaria);
  validateColumn(table,'created_at',m.get('created_at'),col('datetime',false,null,'now'),isMaria);
  const c = m.get('target_type');
  const historical = "enum('ticket_order','charge')", expanded = "enum('ticket_order','charge','public_event_order')";
  if (!c || ![historical,expanded].includes(normType(c.type)) || c.nullable !== 'NO' ||
      !/^[a-z0-9_]+$/i.test(c.charset || '') || !/^[a-z0-9_]+$/i.test(c.collation || '') ||
      !defaultMatches(c.default_value,null,isMaria) || c.extra || c.generation_expression || c.comment) fail('manual_bank_references.target_type no es el enum histórico o ampliado exacto y sin propiedades adicionales.');
  const indexes = await indexesOf(connection,table);
  validateIndexes(table,indexes,{pk:['reference_hash'],uniques:{},indexes:{}});
  await checkForeignKeys(connection,table,[]);
  await noTriggersOrChecks(connection,table);
  // No interpretar expresiones de dependencias ni metadatos SQL arbitrarios.
  if ([...indexes.values()].some(rows => rows.some(r => r.column_name === 'target_type' || !r.column_name))) fail('target_type participa en un índice no previsto.');
  const [incoming] = await connection.query(`SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE()
    AND REFERENCED_TABLE_NAME='manual_bank_references' AND REFERENCED_COLUMN_NAME='target_type' LIMIT 1`);
  if (incoming.length) fail('target_type participa en una FK entrante.');
  // SHOW CREATE detecta propiedades de columna que COLUMNS podría omitir.
  const [create] = await connection.query('SHOW CREATE TABLE manual_bank_references');
  const ddl = create[0]?.['Create Table'];
  // MariaDB puede imprimir identificadores entre backticks, comillas dobles
  // o sin comillas según sql_quote_show_create y el modo de la sesión.
  const lines = typeof ddl === 'string' ? ddl.split('\n').filter(s => /^\s*(?:`target_type`|"target_type"|target_type)\s/i.test(s)) : [];
  const lineRE = /^\s*(?:`target_type`|"target_type"|target_type)\s+enum\('ticket_order','charge'(?:,'public_event_order')?\)(?:\s+character set\s+[a-z0-9_]+)?(?:\s+collate\s+[a-z0-9_]+)?\s+not null\s*,?\s*$/i;
  if (lines.length !== 1 || !lineRE.test(lines[0])) fail('No se pueden descartar propiedades imprevistas de target_type en SHOW CREATE TABLE.');
  await invalidIf(connection,`SELECT 1 FROM manual_bank_references WHERE target_id=0 OR target_id IS NULL OR target_type IS NULL OR BINARY target_type NOT IN (BINARY 'ticket_order',BINARY 'charge'${normType(c.type) === expanded ? ",BINARY 'public_event_order'" : ''}) LIMIT 1`,table);
  for (const [type,parent] of [['ticket_order','ticket_orders'],['charge','charges'],['public_event_order','public_event_orders']]) {
    if (!tables.has(parent)) {
      await invalidIf(connection,`SELECT 1 FROM manual_bank_references WHERE BINARY target_type=BINARY '${type}' LIMIT 1`,table);
    } else {
      await invalidIf(connection,`SELECT 1 FROM manual_bank_references r LEFT JOIN ${qid(parent)} p ON p.id=r.target_id WHERE BINARY r.target_type=BINARY '${type}' AND p.id IS NULL LIMIT 1`,table);
    }
  }
  await invalidIf(connection,'SELECT 1 FROM manual_bank_references GROUP BY reference_hash HAVING COUNT(*)>1 LIMIT 1',table);
  return { type: normType(c.type), expanded, column: c, indexes: [...indexes], tableCollation: tables.get(table).collation };
}

async function checkParents(connection, tables, isMaria, allowMissingParents, triggerVisibility) {
  for (const table of dependencies.filter(t => t !== 'manual_bank_references')) {
    if (!tables.has(table)) {
      if (!allowMissingParents) fail(`Falta la tabla previa ${table}; ejecutar la instalación completa revisada antes del modo acotado.`);
      continue;
    }
    if (['events','users','families','ticket_orders','charges'].includes(table)) {
      await parentColumn(connection,table,'id',b);
      await parentPK(connection,table,'id');
    }
  }
  if (tables.has('events')) {
    for (const name of ['published','tickets_enabled','price_confirmed']) await parentColumn(connection,'events',name,flag);
    for (const name of ['member_price_cents','guest_price_cents']) await parentColumn(connection,'events',name,i);
    await parentColumn(connection,'events','capacity',i,true);
  }
  if (tables.has('ticket_orders')) {
    for (const name of ['event_id','family_id']) await parentColumn(connection,'ticket_orders',name,b);
    for (const name of ['member_qty','guest_qty','amount_cents']) await parentColumn(connection,'ticket_orders',name,i);
    await parentColumn(connection,'ticket_orders','status',"enum('pending','paid','expired','cancelled','refunded','needs_review')");
    await parentColumn(connection,'ticket_orders','expires_at','datetime',true);
    const stripe = (await columnsOf(connection,'ticket_orders')).find(c => c.name === 'stripe_session_id');
    if (!stripe || normType(stripe.type) !== 'varchar(255)' || stripe.nullable !== 'YES' || /generated/i.test(stripe.extra || '')) fail('ticket_orders.stripe_session_id es incompatible.');
    await checkForeignKeys(connection,'ticket_orders',[['event_id','events','id'],['family_id','families','id']],false);
    if (tables.has('events') && tables.has('families')) await invalidIf(connection,`SELECT 1 FROM ticket_orders t LEFT JOIN events e ON e.id=t.event_id LEFT JOIN families f ON f.id=t.family_id WHERE e.id IS NULL OR f.id IS NULL LIMIT 1`,'ticket_orders');
  }
  if (tables.has('event_manual_orders')) {
    await triggerVisibility(connection,'event_manual_orders',isMaria);
    await checkTable(connection,'event_manual_orders',manualOrderSpec,isMaria,tables);
    if (tables.has('ticket_orders') && tables.has('families')) await invalidIf(connection,`SELECT 1 FROM event_manual_orders m LEFT JOIN ticket_orders t ON t.id=m.order_id LEFT JOIN families f ON f.id=m.family_id WHERE t.id IS NULL OR f.id IS NULL OR t.family_id<>m.family_id LIMIT 1`,'event_manual_orders');
  }
  if (tables.has('payments')) {
    await parentColumn(connection,'payments','ticket_order_id',b,true);
    await parentColumn(connection,'payments','charge_id',b,true);
    await parentColumn(connection,'payments','family_id',b);
    await parentColumn(connection,'payments','amount_cents',i);
    await parentColumn(connection,'payments','status',"enum('pending','paid','failed','refunded','needs_review')");
    await parentColumn(connection,'payments','paid_at','datetime',true);
    for (const name of ['stripe_session_id','stripe_payment_intent_id','stripe_invoice_id','reference']) await parentColumn(connection,'payments',name,'varchar(255)',true);
    const provider = (await columnsOf(connection,'payments')).find(c => c.name === 'provider');
    if (!provider || normType(provider.type) !== "enum('manual','stripe')" || provider.nullable !== 'NO' || /generated/i.test(provider.extra || '')) fail('payments.provider es incompatible.');
  }
  if (tables.has('event_card_attempts')) {
    await parentColumn(connection,'event_card_attempts','order_id',b);
    for (const name of ['event_id','family_id','user_id']) await parentColumn(connection,'event_card_attempts',name,b);
    for (const name of ['adult_qty','child_qty','guest_qty','member_price_cents','guest_price_cents','amount_cents']) await parentColumn(connection,'event_card_attempts',name,i);
    await parentColumn(connection,'event_card_attempts','state',"enum('created','open','paid','expired','failed','needs_review')");
    await parentPK(connection,'event_card_attempts','order_id');
    await checkForeignKeys(connection,'event_card_attempts',[['order_id','ticket_orders','id']],false);
    if (tables.has('ticket_orders')) await invalidIf(connection,`SELECT 1 FROM event_card_attempts a LEFT JOIN ticket_orders t ON t.id=a.order_id WHERE t.id IS NULL LIMIT 1`,'event_card_attempts');
  }
  if (tables.has('event_ticket_deliveries')) {
    await parentColumn(connection,'event_ticket_deliveries','order_id',b);
    await parentColumn(connection,'event_ticket_deliveries','delivered',flag);
    await parentColumn(connection,'event_ticket_deliveries','delivered_at','datetime',true);
    await parentColumn(connection,'event_ticket_deliveries','delivered_by',b,true);
    await parentPK(connection,'event_ticket_deliveries','order_id');
  }
  if (tables.has('event_card_webhook_events')) {
    await parentColumn(connection,'event_card_webhook_events','event_id','varchar(255)');
    await parentColumn(connection,'event_card_webhook_events','order_id',b,true);
    await parentPK(connection,'event_card_webhook_events','event_id');
    if (tables.has('ticket_orders')) await invalidIf(connection,`SELECT 1 FROM event_card_webhook_events w
      LEFT JOIN ticket_orders t ON t.id=w.order_id WHERE w.order_id IS NOT NULL AND t.id IS NULL LIMIT 1`,'webhooks de tarjeta');
  }
}

async function checkPublicBankClaims(connection, tables) {
  if (!tables.has('manual_bank_references')) {
    await invalidIf(connection,"SELECT 1 FROM public_event_orders WHERE BINARY status=BINARY 'paid' LIMIT 1",'referencias públicas ausentes');
    return;
  }
  await invalidIf(connection,`SELECT 1 FROM manual_bank_references WHERE BINARY target_type=BINARY 'public_event_order'
    GROUP BY target_id HAVING COUNT(*)<>1 LIMIT 1`,'reservas duplicadas de referencia pública');
  // LEFT JOIN también detecta reservas para pedidos no pagados; checkBank ya
  // rechaza reservas huérfanas. No se insertan ni reparan datos históricos.
  const [rows] = await connection.query(`SELECT o.status,o.bank_reference,r.reference_hash
    FROM public_event_orders o LEFT JOIN manual_bank_references r
      ON BINARY r.target_type=BINARY 'public_event_order' AND r.target_id=o.id`);
  for (const row of rows) {
    if (row.status !== 'paid') {
      if (row.reference_hash != null) fail('Una referencia pública apunta a un pedido no pagado; reconciliar manualmente.');
      continue;
    }
    const reference = row.bank_reference;
    if (invalidText(reference) || !reference.trim() || reference !== reference.trim() || reference.length>255) {
      fail('Referencia bancaria pública inválida; reconciliar manualmente.');
    }
    // Idéntico a bankReferenceKey/claimManualBankReference de routes/events.js.
    const normalized = reference.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu,'');
    const expected = createHash('sha256').update(normalized,'utf8').digest();
    if (!normalized || !Buffer.isBuffer(row.reference_hash) || !expected.equals(row.reference_hash)) {
      fail('Referencia bancaria pública sin reserva coincidente o con hash incorrecto; reconciliar manualmente.');
    }
  }
}

async function checkData(connection, tables, requireBackfill, assumeHistoricalTransfer) {
  if (tables.has('events')) {
    await invalidIf(connection,`SELECT 1 FROM events WHERE published NOT IN (0,1) OR tickets_enabled NOT IN (0,1)
      OR price_confirmed NOT IN (0,1) OR member_price_cents>99999999 OR guest_price_cents>99999999
      OR capacity=0 LIMIT 1`,'events');
  }
  if (tables.has('ticket_orders')) {
    await invalidIf(connection,`SELECT 1 FROM ticket_orders WHERE amount_cents=0
      OR CAST(member_qty AS DECIMAL(65,0))+CAST(guest_qty AS DECIMAL(65,0)) NOT BETWEEN 1 AND 4294967295
      OR BINARY status NOT IN (BINARY 'pending',BINARY 'paid',BINARY 'expired',BINARY 'cancelled',BINARY 'refunded',BINARY 'needs_review') LIMIT 1`,'cantidades de pedidos');
  }
  if (tables.has('event_payment_config')) {
    if (!tables.has('events')) fail('Falta events para verificar event_payment_config.');
    await invalidIf(connection,`SELECT 1 FROM event_payment_config c LEFT JOIN events e ON e.id=c.event_id WHERE e.id IS NULL OR c.transfer_allowed NOT IN (0,1) OR c.bizum_allowed NOT IN (0,1) OR c.public_cartero NOT IN (0,1) OR NOT (c.public_cartero_unique <=> CASE WHEN c.public_cartero=1 THEN 1 ELSE NULL END) LIMIT 1`,'event_payment_config');
    const [configs] = await connection.query('SELECT c.bizum_allowed,c.bizum_destination,e.tickets_enabled,c.transfer_allowed FROM event_payment_config c JOIN events e ON e.id=c.event_id');
    if (configs.some(c => invalidText(c.bizum_destination) || c.bizum_destination.length>100 ||
        (Number(c.bizum_allowed) === 1 && !c.bizum_destination.trim()) ||
        (Number(c.tickets_enabled) === 1 && Number(c.transfer_allowed) !== 1 && Number(c.bizum_allowed) !== 1))) {
      fail('Configuración de métodos o destino de evento inválida; revisar manualmente.');
    }
    if (requireBackfill) await invalidIf(connection,`SELECT 1 FROM events e LEFT JOIN event_payment_config c ON c.event_id=e.id WHERE c.event_id IS NULL LIMIT 1`,'event_payment_config');
  }
  if (tables.has('event_manual_payment_details')) {
    if (!tables.has('ticket_orders') || !tables.has('event_manual_orders')) fail('Faltan tablas para comprobar los métodos de pedidos manuales.');
    await invalidIf(connection,`SELECT 1 FROM event_manual_payment_details d LEFT JOIN ticket_orders t ON t.id=d.order_id LEFT JOIN event_manual_orders m ON m.order_id=d.order_id WHERE t.id IS NULL OR m.order_id IS NULL OR BINARY d.method NOT IN (BINARY 'transfer',BINARY 'bizum') LIMIT 1`,'event_manual_payment_details');
    const [details] = await connection.query('SELECT method,destination FROM event_manual_payment_details');
    if (details.some(d => invalidText(d.destination) || d.destination.length>255 ||
        (d.method === 'bizum' && !d.destination.trim()) ||
        (d.method === 'transfer' && !['','ES22 0081 0265 9800 0147 6850'].includes(d.destination)))) {
      fail('Destino o método de pedido manual incompatible; revisar manualmente.');
    }
    if (requireBackfill) await invalidIf(connection,`SELECT 1 FROM event_manual_orders m LEFT JOIN event_manual_payment_details d ON d.order_id=m.order_id WHERE d.order_id IS NULL LIMIT 1`,'event_manual_payment_details');
  }
  if (tables.has('event_manual_orders') && tables.has('ticket_orders') && tables.has('payments') && tables.has('event_card_attempts')) {
    // Se evalúan TODOS los manuales, incluidos los que ya tienen detalle. DECIMAL
    // evita desbordamiento de la multiplicación de cantidades/precios unsigned.
    await invalidIf(connection,`SELECT 1 FROM event_manual_orders m JOIN ticket_orders t ON t.id=m.order_id
      WHERE t.family_id<>m.family_id OR t.expires_at IS NOT NULL OR t.stripe_session_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM event_card_attempts a WHERE a.order_id=m.order_id)
      ${tables.has('event_card_webhook_events') ? 'OR EXISTS (SELECT 1 FROM event_card_webhook_events w WHERE w.order_id=m.order_id)' : ''}
      OR EXISTS (SELECT 1 FROM payments p WHERE p.ticket_order_id=m.order_id AND
        (p.provider IS NULL OR BINARY p.provider<>BINARY 'manual' OR p.stripe_session_id IS NOT NULL
         OR p.stripe_payment_intent_id IS NOT NULL OR p.stripe_invoice_id IS NOT NULL))
      OR CAST(m.adult_qty AS DECIMAL(65,0))+CAST(m.child_qty AS DECIMAL(65,0))<>t.member_qty
      OR CAST(t.member_qty AS DECIMAL(65,0))+CAST(t.guest_qty AS DECIMAL(65,0)) NOT BETWEEN 1 AND 4294967295
      OR t.amount_cents=0 OR t.amount_cents<>m.amount_cents
      OR (CAST(m.adult_qty AS DECIMAL(65,0))+CAST(m.child_qty AS DECIMAL(65,0)))*CAST(m.member_price_cents AS DECIMAL(65,0))
         + CAST(t.guest_qty AS DECIMAL(65,0))*CAST(m.guest_price_cents AS DECIMAL(65,0))<>t.amount_cents
      OR BINARY t.status NOT IN (BINARY 'pending',BINARY 'paid',BINARY 'cancelled',BINARY 'needs_review')
      OR (BINARY t.status=BINARY 'paid' AND ((SELECT COUNT(*) FROM payments p WHERE p.ticket_order_id=m.order_id)<>1
          OR EXISTS (SELECT 1 FROM payments p WHERE p.ticket_order_id=m.order_id AND
            (p.family_id<>m.family_id OR p.charge_id IS NOT NULL OR p.amount_cents<>t.amount_cents OR BINARY p.status<>BINARY 'paid'
              OR p.reference IS NULL OR TRIM(p.reference)='' OR p.paid_at IS NULL OR YEAR(p.paid_at)=0 OR MONTH(p.paid_at)=0 OR DAYOFMONTH(p.paid_at)=0))))
      OR (BINARY t.status<>BINARY 'paid' AND EXISTS (SELECT 1 FROM payments p WHERE p.ticket_order_id=m.order_id)) LIMIT 1`,'pedidos manuales y pagos');
  }
  if (tables.has('event_manual_orders') && !assumeHistoricalTransfer) {
    // La ausencia de una instantánea no demuestra por sí sola que no hubo
    // Bizum. Exigir conciliación humana antes de escribir el supuesto histórico.
    const missingSql = tables.has('event_manual_payment_details')
      ? 'SELECT 1 FROM event_manual_orders m LEFT JOIN event_manual_payment_details d ON d.order_id=m.order_id WHERE d.order_id IS NULL LIMIT 1'
      : 'SELECT 1 FROM event_manual_orders LIMIT 1';
    const [missing] = await connection.query(missingSql);
    if (missing.length) fail('Hay pedidos sin método registrado: reconciliar individualmente su origen y, solo si todos son transferencias históricas, confirmar CARTERO_ASSUME_HISTORICAL_TRANSFER=YES antes de cualquier DDL.');
  }
  if (tables.has('event_ticket_order_details') && tables.has('ticket_orders')) {
    for (const name of ['adult_qty','child_qty','guest_qty']) await parentColumn(connection,'event_ticket_order_details',name,i);
    await parentColumn(connection,'event_ticket_order_details','order_id',b);
    await parentPK(connection,'event_ticket_order_details','order_id');
    await invalidIf(connection,`SELECT 1 FROM event_ticket_order_details d LEFT JOIN ticket_orders t ON t.id=d.order_id
      WHERE t.id IS NULL OR CAST(d.adult_qty AS DECIMAL(65,0))+CAST(d.child_qty AS DECIMAL(65,0))<>t.member_qty
      OR d.guest_qty<>t.guest_qty LIMIT 1`,'desgloses de entradas');
    if (tables.has('event_manual_orders')) await invalidIf(connection,`SELECT 1 FROM event_manual_orders m
      JOIN event_ticket_order_details d ON d.order_id=m.order_id JOIN ticket_orders t ON t.id=m.order_id
      WHERE d.adult_qty<>m.adult_qty OR d.child_qty<>m.child_qty OR d.guest_qty<>t.guest_qty LIMIT 1`,'instantáneas manuales');
  }
  if (tables.has('event_card_attempts') && tables.has('ticket_orders') && tables.has('users')) {
    await invalidIf(connection,`SELECT 1 FROM event_card_attempts a JOIN ticket_orders t ON t.id=a.order_id LEFT JOIN users u ON u.id=a.user_id
      WHERE a.event_id<>t.event_id OR a.family_id<>t.family_id OR u.id IS NULL
      OR BINARY a.state NOT IN (BINARY 'created',BINARY 'open',BINARY 'paid',BINARY 'expired',BINARY 'failed',BINARY 'needs_review')
      OR CAST(a.adult_qty AS DECIMAL(65,0))+CAST(a.child_qty AS DECIMAL(65,0))<>t.member_qty
      OR a.guest_qty<>t.guest_qty OR a.amount_cents<>t.amount_cents OR a.amount_cents NOT BETWEEN 50 AND 99999999
      OR CAST(t.member_qty AS DECIMAL(65,0))+CAST(t.guest_qty AS DECIMAL(65,0)) NOT BETWEEN 1 AND 4294967295
      OR (CAST(a.adult_qty AS DECIMAL(65,0))+CAST(a.child_qty AS DECIMAL(65,0)))*CAST(a.member_price_cents AS DECIMAL(65,0))
         +CAST(a.guest_qty AS DECIMAL(65,0))*CAST(a.guest_price_cents AS DECIMAL(65,0))<>a.amount_cents LIMIT 1`,'instantáneas de tarjeta');
    if (tables.has('event_ticket_order_details')) await invalidIf(connection,`SELECT 1 FROM event_card_attempts a
      LEFT JOIN event_ticket_order_details d ON d.order_id=a.order_id WHERE d.order_id IS NULL OR d.adult_qty<>a.adult_qty OR d.child_qty<>a.child_qty OR d.guest_qty<>a.guest_qty LIMIT 1`,'desgloses de tarjeta');
  }
  if (tables.has('event_ticket_deliveries') && tables.has('ticket_orders') && tables.has('users')) {
    await invalidIf(connection,`SELECT 1 FROM event_ticket_deliveries d LEFT JOIN ticket_orders t ON t.id=d.order_id
      LEFT JOIN users u ON u.id=d.delivered_by WHERE t.id IS NULL OR d.delivered IS NULL OR d.delivered NOT IN (0,1)
      OR (d.delivered=1 AND (d.delivered_at IS NULL OR YEAR(d.delivered_at)=0 OR MONTH(d.delivered_at)=0 OR DAYOFMONTH(d.delivered_at)=0
        OR d.delivered_by IS NULL OR d.delivered_by=0 OR u.id IS NULL OR BINARY t.status<>BINARY 'paid'))
      OR (d.delivered=0 AND (d.delivered_at IS NOT NULL OR d.delivered_by IS NOT NULL)) LIMIT 1`,'entregas de entradas');
  }
  if (tables.has('public_event_orders')) {
    if (!tables.has('events') || !tables.has('users')) fail('Faltan tablas para comprobar pedidos públicos.');
    await invalidIf(connection,`SELECT 1 FROM public_event_orders o LEFT JOIN events e ON e.id=o.event_id LEFT JOIN users p ON p.id=o.paid_by LEFT JOIN users d ON d.id=o.delivered_by
      WHERE e.id IS NULL OR (o.paid_by IS NOT NULL AND p.id IS NULL) OR (o.delivered_by IS NOT NULL AND d.id IS NULL)
      OR o.declared_member NOT IN (0,1) OR o.delivered NOT IN (0,1)
      OR BINARY o.status NOT IN (BINARY 'pending',BINARY 'paid',BINARY 'needs_review',BINARY 'cancelled')
      OR BINARY o.payment_method NOT IN (BINARY 'transfer',BINARY 'bizum')
      OR CAST(o.adult_qty AS DECIMAL(65,0))+CAST(o.child_qty AS DECIMAL(65,0))+CAST(o.guest_qty AS DECIMAL(65,0)) NOT BETWEEN 1 AND 20
      OR o.member_price_cents<>250 OR o.guest_price_cents<>400 OR o.amount_cents<1
      OR o.amount_cents<>(CAST(o.adult_qty AS DECIMAL(65,0))+CAST(o.child_qty AS DECIMAL(65,0)))*CASE WHEN o.declared_member=1 THEN 250 ELSE 400 END+CAST(o.guest_qty AS DECIMAL(65,0))*400
      OR (BINARY o.status=BINARY 'paid' AND (o.bank_reference IS NULL OR o.paid_at IS NULL OR YEAR(o.paid_at)=0
        OR MONTH(o.paid_at)=0 OR DAYOFMONTH(o.paid_at)=0 OR o.paid_by IS NULL OR o.paid_by=0))
      OR (BINARY o.status<>BINARY 'paid' AND (o.bank_reference IS NOT NULL OR o.paid_at IS NOT NULL OR o.paid_by IS NOT NULL))
      OR (o.delivered=1 AND (BINARY o.status<>BINARY 'paid' OR o.delivered_at IS NULL OR YEAR(o.delivered_at)=0
        OR MONTH(o.delivered_at)=0 OR DAYOFMONTH(o.delivered_at)=0 OR o.delivered_by IS NULL OR o.delivered_by=0))
      OR (o.delivered=0 AND (o.delivered_at IS NOT NULL OR o.delivered_by IS NOT NULL)) LIMIT 1`,'public_event_orders');
    const [destinations] = await connection.query('SELECT payment_method,bizum_destination FROM public_event_orders');
    if (destinations.some(o => invalidText(o.bizum_destination) ||
        (o.payment_method === 'transfer' && o.bizum_destination !== '') ||
        (o.payment_method === 'bizum' && (!o.bizum_destination.trim() || o.bizum_destination !== o.bizum_destination.trim())))) {
      fail('Destino de pedido público incompatible; revisar manualmente.');
    }
    await checkPublicBankClaims(connection,tables);
  }
  if (tables.has('public_event_proofs')) {
    if (!tables.has('public_event_orders')) fail('Falta public_event_orders para verificar justificantes.');
    await invalidIf(connection,`SELECT 1 FROM public_event_proofs p LEFT JOIN public_event_orders o ON o.id=p.order_id WHERE o.id IS NULL OR BINARY p.mime_type NOT IN (BINARY 'application/pdf',BINARY 'image/jpeg',BINARY 'image/png') LIMIT 1`,'public_event_proofs');
  }
  if (tables.has('public_event_notice_outbox')) {
    if (!tables.has('public_event_orders') || !tables.has('events')) fail('Faltan tablas para comprobar avisos públicos.');
    await invalidIf(connection,`SELECT 1 FROM public_event_notice_outbox n LEFT JOIN public_event_orders o ON o.id=n.order_id LEFT JOIN events e ON e.id=n.event_id WHERE o.id IS NULL OR e.id IS NULL OR o.event_id<>n.event_id OR BINARY n.kind NOT IN (BINARY 'pending',BINARY 'confirmed') OR BINARY n.recipient_role NOT IN (BINARY 'applicant',BINARY 'organization') OR BINARY n.state NOT IN (BINARY 'queued',BINARY 'sending',BINARY 'accepted',BINARY 'rejected',BINARY 'unknown',BINARY 'needs_review') LIMIT 1`,'public_event_notice_outbox');
  }
}

// allowMissingParents se reserva para el preflight ANTERIOR a cualquier DDL de
// la instalación completa. No permite ignorar incompatibilidades existentes.
export async function preflightCartero(connection, {isMaria, allowMissingParents = false, requireAll = false, requireExpanded = false, requireBackfill = false, assumeHistoricalTransfer = false, triggerVisibility}) {
  await sessionChecks(connection,isMaria);
  await requireSchemaVisibility(connection);
  const tables = await getTables(connection);
  for (const [child,parents] of [
    ['ticket_orders',['events','families','payments','event_card_attempts','event_manual_orders','event_ticket_order_details']],
    ['payments',['ticket_orders','families','charges']],
    ['event_manual_orders',['ticket_orders','families','events','payments','event_card_attempts','event_card_webhook_events','event_ticket_order_details']],
    ['event_manual_payment_details',['event_manual_orders','ticket_orders']],
    ['event_card_attempts',['ticket_orders','events','families','users','event_ticket_order_details']],
    ['event_card_webhook_events',['ticket_orders']],
    ['event_ticket_order_details',['ticket_orders']],
    ['event_ticket_deliveries',['ticket_orders','users']],
    ['event_payment_config',['events']],
    ['public_event_orders',['events','users']],
    ['public_event_proofs',['public_event_orders']],
    ['public_event_notice_outbox',['public_event_orders','events']],
  ]) await requireEvidence(connection,tables,child,parents);
  for (const name of [...tableNames,'manual_bank_references']) await triggerVisibility(connection,name,isMaria);
  await checkParents(connection,tables,isMaria,allowMissingParents,triggerVisibility);
  for (const name of tableNames) {
    if (!tables.has(name)) {
      if (requireAll) fail(`Falta ${name} después del DDL.`);
      continue;
    }
    await checkTable(connection,name,specs[name],isMaria,tables);
  }
  let bank = null;
  if (tables.has('manual_bank_references')) bank = await checkBank(connection,isMaria,tables);
  else if (requireAll) fail('Falta manual_bank_references después del DDL.');
  if (requireExpanded && bank?.type !== bank?.expanded) fail('El enum de referencias no quedó ampliado.');
  await checkData(connection,tables,requireBackfill,assumeHistoricalTransfer);
  return {tables,bank};
}

export async function runCartero(connection, creates, options) {
  const {isMaria, triggerVisibility, assumeHistoricalTransfer} = options;
  const opts = {isMaria,triggerVisibility,assumeHistoricalTransfer};
  // Repetir TODAS las verificaciones, especialmente para la instalación completa
  // después de crear las dependencias históricas, antes de cualquier DDL nuevo.
  let before = await preflightCartero(connection,opts);
  if (!before.tables.has('manual_bank_references')) await connection.query(creates.get('manual_bank_references'));
  for (const name of tableNames) if (!before.tables.has(name)) await connection.query(creates.get(name));
  before = await preflightCartero(connection,{...opts,requireAll:true});
  if (before.bank.type !== before.bank.expanded) {
    // La definición solo admite NOT NULL sin DEFAULT/COMMENT/extra; los nombres
    // de charset y collation proceden de metadatos validados con whitelist.
    const c = before.bank.column;
    await connection.query(`ALTER TABLE manual_bank_references MODIFY COLUMN target_type ENUM('ticket_order','charge','public_event_order') CHARACTER SET ${qid(c.charset)} COLLATE ${qid(c.collation)} NOT NULL`);
    const after = await preflightCartero(connection,{...opts,requireAll:true,requireExpanded:true});
    const normalizedColumn = column => ({...column,type:undefined});
    if (JSON.stringify(normalizedColumn(c)) !== JSON.stringify(normalizedColumn(after.bank.column)) ||
        JSON.stringify(before.bank.indexes) !== JSON.stringify(after.bank.indexes) || before.bank.tableCollation !== after.bank.tableCollation) {
      fail('El ALTER no conservó las propiedades o índices de target_type; inspeccionar antes de cualquier reintento.');
    }
  } else {
    await preflightCartero(connection,{...opts,requireAll:true,requireExpanded:true});
  }
  // INSERT ... SELECT solo de ausentes: no usa ON DUPLICATE KEY UPDATE, no
  // toca métodos ya existentes ni desencadena triggers de UPDATE. El supuesto
  // histórico de transferencia sigue requiriendo revisión humana de origen.
  let transaction = false;
  try {
    await connection.beginTransaction();
    transaction = true;
    await connection.query(`INSERT INTO event_payment_config (event_id,transfer_allowed,bizum_allowed,bizum_destination,public_cartero)
      SELECT e.id,1,0,'',0 FROM events e LEFT JOIN event_payment_config c ON c.event_id=e.id WHERE c.event_id IS NULL`);
    await connection.query(`INSERT INTO event_manual_payment_details (order_id,method,destination)
      SELECT m.order_id,'transfer','' FROM event_manual_orders m LEFT JOIN event_manual_payment_details d ON d.order_id=m.order_id WHERE d.order_id IS NULL`);
    await preflightCartero(connection,{...opts,requireAll:true,requireExpanded:true,requireBackfill:true});
    await connection.commit();
    transaction = false;
  } catch (error) {
    if (transaction) { try { await connection.rollback(); } catch { /* No imprimir errores del servidor ni datos. */ } }
    throw error;
  }
}
