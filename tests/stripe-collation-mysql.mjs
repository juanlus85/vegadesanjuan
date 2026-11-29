// Solo invocar mediante stripe-collation-mysql.sh: MySQL efímero y namespace privado.
// No lee credenciales, URLs ni datos de la instalación. Nunca abre una conexión TCP.
import assert from 'node:assert/strict';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import mysql from 'mysql2/promise';

const root = process.env.VV_TEST_ROOT || '';
const socket = process.argv[2];
assert.match(root, /^\/tmp\/vegavecina-collation\.[A-Za-z0-9]+$/);
assert.equal(await realpath(root), root);
assert.equal((await stat(root)).mode & 0o777, 0o700);
assert.equal((await stat(root)).uid, process.getuid());
assert.equal(socket, `${root}/mysql.sock`);
assert.ok((await lstat(socket)).isSocket());
assert.ok(process.env.VV_HOST_NET);
assert.notEqual(await readlink('/proc/self/ns/net'), process.env.VV_HOST_NET);
assert.equal(process.env.DATABASE_URL, undefined);

const db = await mysql.createConnection({ socketPath: socket, user: 'root', database: 'vv_synthetic' });
const columns = [
  ['families', 'stripe_customer_id', null, 'cus_SyntheticA123', 'cus_Synthetica123'],
  ['families', 'stripe_subscription_id', null, 'sub_SyntheticA123', 'sub_Synthetica123'],
  ['ticket_orders', 'stripe_session_id', 'uq_ticket_stripe_session', 'cs_SyntheticA123', 'cs_Synthetica123'],
  ['payments', 'stripe_session_id', 'uq_payment_session', 'cs_SyntheticA123', 'cs_Synthetica123'],
  ['payments', 'stripe_payment_intent_id', 'uq_payment_intent', 'pi_SyntheticA123', 'pi_Synthetica123'],
  ['payments', 'stripe_invoice_id', 'uq_payment_invoice', 'in_SyntheticA123', 'in_Synthetica123'],
  ['stripe_events', 'event_id', 'PRIMARY', 'evt_SyntheticA123', 'evt_Synthetica123'],
  ['subscription_attempts', 'stripe_session_id', 'uq_subscription_attempt_session', 'cs_SyntheticA123', 'cs_Synthetica123'],
  ['subscription_attempts', 'stripe_customer_id', 'uq_subscription_attempt_customer', 'cus_SyntheticA123', 'cus_Synthetica123'],
  ['subscription_attempts', 'stripe_subscription_id', 'uq_subscription_attempt_subscription', 'sub_SyntheticA123', 'sub_Synthetica123'],
  ['stripe_manual_intents', 'stripe_payment_intent_id', 'uq_manual_intent_payment_intent', 'pi_SyntheticA123', 'pi_Synthetica123'],
  ['stripe_manual_intents', 'stripe_subscription_id', 'uq_manual_intent_subscription', 'sub_SyntheticA123', 'sub_Synthetica123'],
];
const time = '2027-01-01 00:00:00';
const query = async (sql, params = []) => (await db.execute(sql, params))[0];
try {
  const [environment] = await query('SELECT VERSION() AS version, @@version_comment AS comment, @@GLOBAL.skip_networking AS skipnet, @@GLOBAL.socket AS socket, @@GLOBAL.datadir AS datadir');
  assert.match(environment.version, /^8\.0\./, 'Solo se prueba MySQL 8.0, no MariaDB ni TiDB');
  assert.doesNotMatch(`${environment.version} ${environment.comment}`, /tidb|mariadb/i);
  assert.equal(environment.skipnet, 1);
  assert.equal(environment.socket, socket);
  assert.equal(environment.datadir, `${root}/data/`);
  console.log(`Motor sintético: MySQL ${environment.version} (${environment.comment})`);
  const [collation] = await query("SELECT PAD_ATTRIBUTE FROM information_schema.COLLATIONS WHERE COLLATION_NAME = 'utf8mb4_bin'");
  assert.equal(collation.PAD_ATTRIBUTE, 'PAD SPACE');

  for (const [table, column, index] of columns) {
    const rows = await query(`SELECT COLUMN_TYPE, IS_NULLABLE, CHARACTER_SET_NAME, COLLATION_NAME
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`, ['vv_synthetic', table, column]);
    assert.equal(rows.length, 1, `${table}.${column}`);
    assert.deepEqual({ ...rows[0] }, { COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: index === 'PRIMARY' ? 'NO' : 'YES', CHARACTER_SET_NAME: 'utf8mb4', COLLATION_NAME: 'utf8mb4_bin' }, `${table}.${column}`);
    const old = await query(`SELECT COLLATION_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`, ['vv_existing', table, column]);
    assert.equal(old.length, 1);
    assert.equal(old[0].COLLATION_NAME, 'utf8mb4_unicode_ci', `CREATE IF NOT EXISTS no convierte ${table}.${column}`);
    const stats = await query(`SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      AND INDEX_NAME IN (SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?)
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`, ['vv_synthetic', table, 'vv_synthetic', table, column]);
    if (index) {
      const unique = stats.filter(row => row.INDEX_NAME === index);
      assert.equal(unique.length, 1, `${table}.${column} índice completo`);
      assert.equal(unique[0].NON_UNIQUE, 0);
      assert.equal(unique[0].COLUMN_NAME, column);
      assert.equal(unique[0].SUB_PART, null);
    } else {
      assert.equal(stats.length, 0, `No añadir índice a ${table}.${column}`);
    }
  }
  for (const [table, column] of [['users', 'email'], ['payments', 'reference'], ['stripe_events', 'event_type'], ['subscription_attempts', 'consent_text'], ['stripe_manual_intents', 'consent_text']]) {
    const rows = await query('SELECT CHARACTER_SET_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', ['vv_synthetic', table, column]);
    assert.deepEqual({ ...rows[0] }, { CHARACTER_SET_NAME: 'utf8mb4', COLLATION_NAME: 'utf8mb4_unicode_ci' }, `${table}.${column}`);
  }
  const [reference] = await query('SELECT CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?', ['vv_synthetic', 'stripe_manual_intents', 'reference']);
  assert.deepEqual({ ...reference }, { CHARACTER_SET_NAME: 'ascii', COLLATION_NAME: 'ascii_bin', COLUMN_TYPE: 'char(43)', IS_NULLABLE: 'NO' });
  console.log('OK: metadatos de 12 IDs, índices y texto; CREATE IF NOT EXISTS no convierte las 12 columnas antiguas');

  await query(`INSERT INTO families (id,address,stripe_customer_id,stripe_subscription_id) VALUES
    (1,'Familia sintética A','cus_SyntheticA123','sub_SyntheticA123'),
    (2,'Familia sintética B','cus_Synthetica123','sub_Synthetica123')`);
  await query(`INSERT INTO users (id,family_id,name,email,password_hash) VALUES (1,1,'Prueba','fake@example.invalid','no-password')`);
  await query(`INSERT INTO charges (id,family_id,kind,year,description,amount_cents,due_date) VALUES
    (1,1,'annual',2027,'Prueba',100,'2027-01-01'), (2,2,'annual',2027,'Prueba',100,'2027-01-01'),
    (3,1,'annual',2028,'Prueba',100,'2028-01-01'), (4,1,'annual',2029,'Prueba',100,'2029-01-01'),
    (5,1,'annual',2030,'Prueba',100,'2030-01-01')`);
  await query(`INSERT INTO events (id,title,description,starts_at) VALUES (1,'Evento sintético','Prueba','2027-01-01')`);
  await query(`INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,stripe_session_id) VALUES
    (1,1,1,1,0,100,'cs_SyntheticA123'), (2,1,2,1,0,100,'cs_Synthetica123')`);
  await query(`INSERT INTO payments (id,family_id,charge_id,amount_cents,provider,stripe_session_id,stripe_payment_intent_id,stripe_invoice_id) VALUES
    (1,1,1,100,'stripe','cs_SyntheticA123','pi_SyntheticA123','in_SyntheticA123'),
    (2,2,2,100,'stripe','cs_Synthetica123','pi_Synthetica123','in_Synthetica123'),
    (3,1,NULL,100,'stripe',NULL,NULL,NULL), (4,1,NULL,100,'stripe',NULL,NULL,NULL)`);
  await query(`INSERT INTO stripe_events (event_id,event_type) VALUES ('evt_SyntheticA123','synthetic'), ('evt_Synthetica123','synthetic')`);
  await query(`INSERT INTO subscription_attempts (id,family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,stripe_session_id,stripe_customer_id,stripe_subscription_id,created_at_utc,updated_at_utc) VALUES
    (1,1,1,'v','Prueba',?,1,1,'cs_SyntheticA123','cus_SyntheticA123','sub_SyntheticA123',?,?),
    (2,2,1,'v','Prueba',?,1,1,'cs_Synthetica123','cus_Synthetica123','sub_Synthetica123',?,?)`, Array(6).fill(time));
  await query(`INSERT INTO stripe_manual_intents (id,reference,family_id,user_id,charge_id,mode,stripe_payment_intent_id,stripe_subscription_id,created_at_utc) VALUES
    (1,?,1,1,1,'payment','pi_SyntheticA123','sub_SyntheticA123',?),
    (2,?,2,1,2,'payment','pi_Synthetica123','sub_Synthetica123',?),
    (3,?,1,1,3,'payment',NULL,NULL,?), (4,?,1,1,4,'payment',NULL,NULL,?)`, ['A'.repeat(43), time, 'B'.repeat(43), time, 'C'.repeat(43), time, 'D'.repeat(43), time]);

  // Las consultas son igualdades normales, sin BINARY ni COLLATE forzados.
  for (const [table, column, index, first, second] of columns) {
    for (const [value, id] of [[first, 1], [second, 2]]) {
      const key = table === 'stripe_events' ? 'event_id' : 'id';
      const rows = await query(`SELECT ${key} AS row_id, ${column} AS ident FROM ${table} WHERE ${column} = ?`, [value]);
      assert.equal(rows.length, 1, `${table}.${column}: búsqueda de ${value}`);
      assert.equal(rows[0].row_id, table === 'stripe_events' ? value : id);
      assert.equal(rows[0].ident, value);
    }
    if (index) {
      const predicate = table === 'stripe_events' ? 'event_id = ?' : 'id = ?';
      await assert.rejects(query(`UPDATE ${table} SET ${column} = ? WHERE ${predicate}`, [first, table === 'stripe_events' ? second : 2]),
        error => error.code === 'ER_DUP_ENTRY' && error.message.includes(index), `${table}.${column}: duplicado exacto`);
      const preserved = await query(`SELECT ${column} AS ident FROM ${table} WHERE ${column} = ?`, [second]);
      assert.equal(preserved.length, 1);
      assert.equal(preserved[0].ident, second);
    }
  }
  // Duplicado exacto por INSERT, no una colisión ajena de PK o de cargo.
  await assert.rejects(query(`INSERT INTO payments (id,family_id,amount_cents,provider,stripe_payment_intent_id) VALUES (5,1,100,'stripe',?)`, ['pi_SyntheticA123']),
    error => error.code === 'ER_DUP_ENTRY' && error.message.includes('uq_payment_intent'));
  // PAD SPACE no es igualdad byte a byte para cadenas con espacios finales.
  await assert.rejects(query(`INSERT INTO payments (id,family_id,amount_cents,provider,stripe_payment_intent_id) VALUES (5,1,100,'stripe',?)`, ['pi_SyntheticA123 ']),
    error => error.code === 'ER_DUP_ENTRY' && error.message.includes('uq_payment_intent'));
  await assert.rejects(query(`INSERT INTO stripe_manual_intents (id,reference,family_id,user_id,charge_id,mode,stripe_payment_intent_id,created_at_utc) VALUES (5,?,1,1,5,'payment',?,?)`, ['E'.repeat(43), 'pi_SyntheticA123', time]),
    error => error.code === 'ER_DUP_ENTRY' && error.message.includes('uq_manual_intent_payment_intent'));
  assert.equal((await query('SELECT COUNT(*) AS n FROM payments WHERE stripe_payment_intent_id IS NULL'))[0].n, 2);
  assert.equal((await query('SELECT COUNT(*) AS n FROM stripe_manual_intents WHERE stripe_payment_intent_id IS NULL'))[0].n, 2);
  console.log('OK: igualdad distingue mayúsculas en las 12 columnas; UNIQUE/PRIMARY rechazan duplicados exactos');
  console.log('OK: dos PaymentIntent distintos en DOS filas de pagos y DOS de intenciones; NULL múltiple y duplicado exacto comprobados');
  console.log('Límite: utf8mb4_bin es PAD SPACE en MySQL 8; esta prueba cubre IDs sintéticos sin espacios finales. No prueba TiDB.');
} finally {
  await db.end();
}
