// Preflight/postflight explícito de las cuatro tablas de event_card_checkout.sql.
// Ejecutar en una ventana sin otros escritores ni DDL, con permisos suficientes
// para ver information_schema y TRIGGER. CREATE TABLE IF NOT EXISTS no repara.
// allowMissing sirve SOLO antes de crear; después usar false. Esto no verifica
// tablas base ni la cooperación de escritores antiguos: el migrador debe hacerlo.
const i='int unsigned', b='bigint unsigned', a='ascii_bin', u='utf8mb4_unicode_ci';
const col=(type, nullable=false, collation=null, defaultValue=null)=>({type,nullable,collation,defaultValue});
const specs={
  event_ticket_order_details:{columns:{order_id:col(b),adult_qty:col(i),child_qty:col(i),guest_qty:col(i)},
    unique:[['order_id']],indexes:[],foreign:[['order_id','ticket_orders','id']]},
  event_card_attempts:{columns:{
    order_id:col(b),event_id:col(b),family_id:col(b),user_id:col(b),request_key:col('char(36)',false,a),reference:col('char(43)',false,a),
    environment:col("enum('test','live')",false,u),adult_qty:col(i),child_qty:col(i),guest_qty:col(i),member_price_cents:col(i),guest_price_cents:col(i),amount_cents:col(i),
    state:col("enum('created','open','paid','expired','failed','needs_review')",false,u,'created'),
    stripe_session_id:col('varchar(255)',true,a),stripe_payment_intent_id:col('varchar(255)',true,a),checkout_url:col('text',true,u),
    review_reason:col('varchar(64)',true,a),created_at_utc:col('datetime'),updated_at_utc:col('datetime')},
    unique:[['order_id'],['family_id','request_key'],['reference'],['stripe_session_id'],['stripe_payment_intent_id']],
    indexes:[['event_id','family_id']],foreign:[['order_id','ticket_orders','id'],['event_id','events','id'],['family_id','families','id'],['user_id','users','id']]},
  event_card_pi_locks:{columns:{payment_intent_id:col('varchar(255)',false,a)},unique:[['payment_intent_id']],indexes:[],foreign:[]},
  event_card_webhook_events:{columns:{event_id:col('varchar(255)',false,a),event_type:col('varchar(120)',false,a),payload_sha256:col('binary(32)'),livemode:col('tinyint(1)'),
    object_id:col('varchar(255)',true,a),payment_intent_id:col('varchar(255)',true,a),reference:col('char(43)',true,a),amount_cents:col(i,true),currency:col('varchar(10)',true,a),
    order_id:col(b,true),result:col("enum('handled','ignored','needs_review')",false,u),reason:col('varchar(64)',true,a),created_at_utc:col('datetime')},
    unique:[['event_id']],indexes:[['payment_intent_id'],['result','created_at_utc']],foreign:[['order_id','ticket_orders','id']]},
};
const tables=Object.keys(specs);
const invalid=(table, reason)=>{const error=new Error(`Esquema de entradas incompatible: ${table} (${reason}).`);error.code='EVENT_CARD_SCHEMA_INVALID';return error;};
const typeOf = type => String(type).toLowerCase().replace(/\b(bigint|int)\(\d+\)/g,'$1');
const defaultOf = value => value == null || value === 'NULL' ? null : String(value).replace(/^'(.*)'$/s,'$1');
const listKey = value => JSON.stringify(value);
export async function assertEventCardOwnSchema(conn,{allowMissing=false}={}) {
  const [db] = await conn.execute('SELECT DATABASE() AS db');
  const schema=db[0]?.db;
  if (!schema) throw invalid('DATABASE','sin base seleccionada');
  const [found]=await conn.execute(`SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${tables.map(()=>'?').join(',')})`,tables);
  const missing=tables.filter(name=>!found.some(t=>t.TABLE_NAME===name));
  if (missing.length && !allowMissing) throw invalid(missing[0],'tabla ausente');
  for (const table of tables.filter(t=>!missing.includes(t))) {
    const match=found.filter(t=>t.TABLE_NAME===table);
    if (match.length!==1 || match[0].TABLE_TYPE!=='BASE TABLE' || String(match[0].ENGINE).toLowerCase()!=='innodb') throw invalid(table,'motor o tipo');
    // Mantiene MDL hasta finalizar la transacción del llamante.
    await conn.execute(`SELECT * FROM ${table} LIMIT 0`);
    const [columns]=await conn.execute(`SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,COLLATION_NAME,EXTRA FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`,[table]);
    const expected=specs[table].columns;
    if (columns.length!==Object.keys(expected).length) throw invalid(table,'número de columnas');
    for (const c of columns) {
      const spec=expected[c.COLUMN_NAME];
      if (!spec || typeOf(c.COLUMN_TYPE)!==spec.type || (c.IS_NULLABLE==='YES')!==spec.nullable ||
          (c.COLLATION_NAME || null)!==spec.collation || defaultOf(c.COLUMN_DEFAULT)!==spec.defaultValue || String(c.EXTRA)!=='') throw invalid(table,`columna ${c.COLUMN_NAME}`);
    }
    const [indexRows]=await conn.execute(`SELECT INDEX_NAME,NON_UNIQUE,SEQ_IN_INDEX,COLUMN_NAME,SUB_PART FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY INDEX_NAME,SEQ_IN_INDEX`,[table]);
    const indexes=new Map();
    for (const r of indexRows) {
      if (!indexes.has(r.INDEX_NAME)) indexes.set(r.INDEX_NAME,[]);
      indexes.get(r.INDEX_NAME).push(r);
    }
    const groups=[...indexes.values()].filter(rows=>rows.every((r,index)=>Number(r.SEQ_IN_INDEX)===index+1 && r.SUB_PART==null && r.COLUMN_NAME));
    const unique=groups.filter(rows=>rows.every(r=>Number(r.NON_UNIQUE)===0)).map(rows=>listKey(rows.map(r=>r.COLUMN_NAME))).sort();
    if (listKey(unique)!==listKey(specs[table].unique.map(listKey).sort())) throw invalid(table,'índices únicos');
    const primary=indexes.get('PRIMARY');
    if (!primary || listKey(primary.map(r=>r.COLUMN_NAME))!==listKey(specs[table].unique[0]) || primary.some(r=>Number(r.NON_UNIQUE)!==0 || r.SUB_PART!=null)) throw invalid(table,'clave primaria');
    for (const need of specs[table].indexes) if (!groups.some(rows=>listKey(rows.map(r=>r.COLUMN_NAME))===listKey(need))) throw invalid(table,'índice de búsqueda');
    const [foreign]=await conn.execute(`SELECT k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,
      r.UPDATE_RULE,r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
      WHERE k.TABLE_SCHEMA=DATABASE() AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL`,[table]);
    if (foreign.some(f=>f.REFERENCED_TABLE_SCHEMA!==schema || !['RESTRICT','NO ACTION'].includes(f.UPDATE_RULE) || !['RESTRICT','NO ACTION'].includes(f.DELETE_RULE)) ||
      listKey(foreign.map(f=>listKey([f.COLUMN_NAME,f.REFERENCED_TABLE_NAME,f.REFERENCED_COLUMN_NAME])).sort())!==listKey(specs[table].foreign.map(listKey).sort())) throw invalid(table,'claves foráneas');
    const [triggers]=await conn.execute('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=?',[table]);
    if (triggers.length) throw invalid(table,'triggers inesperados');
    const [checks]=await conn.execute("SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_TYPE='CHECK'",[table]);
    if (checks.length) throw invalid(table,'CHECK inesperado');
  }
  return {missing};
}
