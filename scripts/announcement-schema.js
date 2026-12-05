// CREATE IF NOT EXISTS no repara tablas previamente existentes. No ejecuta DDL.
const specs = {
  announcements: {
    columns: {
      id: ['bigint unsigned', null, 'auto_increment'], title: ['varchar(200)', 'utf8mb4_unicode_ci', ''],
      body: ['mediumtext', 'utf8mb4_unicode_ci', ''], published: ['tinyint unsigned', null, ''], deleted: ['tinyint unsigned', null, ''],
      created_at: ['datetime', null, ''], updated_at: ['datetime', null, 'on update current_timestamp'],
    },
    uniques: [['id']], fk: false,
  },
  announcement_attachments: {
    columns: {
      id: ['bigint unsigned', null, 'auto_increment'], announcement_id: ['bigint unsigned', null, ''],
      original_name: ['varchar(200)', 'utf8mb4_unicode_ci', ''], stored_name: ['char(64)', 'ascii_bin', ''],
      mime_type: ['varchar(120)', 'ascii_bin', ''], size_bytes: ['int unsigned', null, ''],
      state: ["enum('pending','ready','deleting')", 'utf8mb4_unicode_ci', ''], created_at: ['datetime', null, ''],
    },
    uniques: [['id'], ['stored_name']], fk: true,
  },
};
const normalType = s => String(s || '').toLowerCase().replace(/\b(bigint|int|tinyint)\(\d+\)/g, '$1').replace(/^datetime\(0\)$/, 'datetime');
const normalExtra = s => String(s || '').toLowerCase().replace(/\bdefault_generated\b/g, '').replace(/current_timestamp\(0?\)/g, 'current_timestamp').trim();
export async function assertAnnouncementSchema(conn, { allowMissing = false, triggerVisibility } = {}) {
  for (const [table, spec] of Object.entries(specs)) {
    await triggerVisibility(conn, table);
    const [tables] = await conn.query('SELECT TABLE_TYPE AS type, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
    if (!tables.length && allowMissing) continue;
    if (tables.length !== 1 || tables[0].type !== 'BASE TABLE' || String(tables[0].engine).toLowerCase() !== 'innodb') throw new Error(`Tabla ${table} ausente o incompatible.`);
    const [cols] = await conn.query('SELECT COLUMN_NAME AS name,COLUMN_TYPE AS type,IS_NULLABLE AS nullable,COLLATION_NAME AS collation,EXTRA AS extra,COLUMN_DEFAULT AS default_value FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table]);
    if (cols.length !== Object.keys(spec.columns).length) throw new Error(`Columnas inesperadas en ${table}.`);
    for (const [name, [type, collation, extra]] of Object.entries(spec.columns)) {
      const c = cols.find(x => x.name === name);
      if (!c || c.nullable !== 'NO' || normalType(c.type) !== type || (c.collation || null) !== collation || normalExtra(c.extra) !== extra) throw new Error(`Columna incompatible en ${table}.${name}.`);
      if (['published', 'deleted'].includes(name) && !/^'?0'?$/.test(String(c.default_value))) throw new Error(`Predeterminado incompatible en ${table}.${name}.`);
      if (['created_at', 'updated_at'].includes(name) && !/^current_timestamp(?:\(0?\))?$/i.test(String(c.default_value))) throw new Error(`Fecha predeterminada incompatible en ${table}.${name}.`);
    }
    const [idx] = await conn.query('SELECT INDEX_NAME AS name,COLUMN_NAME AS col,SEQ_IN_INDEX AS seq,NON_UNIQUE AS non_unique,SUB_PART AS sub_part FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX', [table]);
    const groups = new Map();
    for (const r of idx) groups.set(r.name, [...(groups.get(r.name) || []), r]);
    const isUnique = (rows, cols) => rows?.length === cols.length && rows.every((r, i) => r.col === cols[i] && Number(r.seq) === i + 1 && Number(r.non_unique) === 0 && r.sub_part == null);
    if (!isUnique(groups.get('PRIMARY'), ['id']) || spec.uniques.some(cols => ![...groups.values()].some(rows => isUnique(rows, cols))) || [...groups.values()].some(rows => Number(rows[0].non_unique) === 0 && !spec.uniques.some(cols => isUnique(rows, cols)))) throw new Error(`Índices únicos incompatibles en ${table}.`);
    const [fks] = await conn.query(`SELECT k.COLUMN_NAME AS col,k.REFERENCED_TABLE_NAME AS parent,k.REFERENCED_COLUMN_NAME AS parent_col,k.REFERENCED_TABLE_SCHEMA AS parent_schema,DATABASE() AS current_schema,k.ORDINAL_POSITION AS pos,r.UPDATE_RULE AS upd,r.DELETE_RULE AS del FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`, [table]);
    if (fks.length !== (spec.fk ? 1 : 0) || (spec.fk && !(fks[0].col === 'announcement_id' && fks[0].parent === 'announcements' && fks[0].parent_col === 'id' && fks[0].parent_schema === fks[0].current_schema && Number(fks[0].pos) === 1 && ['RESTRICT','NO ACTION'].includes(fks[0].upd) && ['RESTRICT','NO ACTION'].includes(fks[0].del)))) throw new Error(`Clave foránea incompatible en ${table}.`);
    const [triggers] = await conn.query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=?', [table]);
    const [checks] = await conn.query("SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE='CHECK'", [table]);
    if (triggers.length || checks.length) throw new Error(`Triggers o CHECK inesperados en ${table}.`);
  }
  const [tables] = await conn.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('announcements','announcement_attachments')");
  if (tables.length === 2) {
    const [invalid] = await conn.query(`SELECT 1 FROM announcement_attachments a LEFT JOIN announcements n ON n.id=a.announcement_id WHERE n.id IS NULL OR a.state NOT IN ('pending','ready','deleting') OR a.size_bytes=0 OR a.size_bytes>8388608 OR a.stored_name NOT REGEXP '^[0-9a-f]{64}$' LIMIT 1`);
    const [badParent] = await conn.query('SELECT 1 FROM announcements WHERE published NOT IN (0,1) OR deleted NOT IN (0,1) LIMIT 1');
    if (invalid.length || badParent.length) throw new Error('Datos de comunicados incompatibles; revisión manual necesaria.');
  }
}
