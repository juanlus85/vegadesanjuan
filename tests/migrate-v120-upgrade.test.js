import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { accessSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';

// Ejecutar con: node --test tests/migrate-v120-upgrade.test.js
// Solo usa un servidor recién inicializado, sin red, sin configuración externa y
// con socket privado. Nunca lee DATABASE_URL ni otras credenciales del entorno.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const revision = 'a49ffe12c8de6453dfdeef008690f8c681b4f2a0';
const originalRevision = '75fcf7b470c29e36de6e6cbeee2fc754a9fb2763';
const historicalIds = [
  ['families', 'stripe_customer_id'], ['ticket_orders', 'stripe_session_id'],
  ['payments', 'stripe_session_id'], ['payments', 'stripe_invoice_id'],
  ['subscription_attempts', 'stripe_session_id'], ['subscription_attempts', 'stripe_customer_id'],
  ['stripe_events', 'event_id'],
];
const convertedIds = [
  ['families', 'stripe_subscription_id'], ['payments', 'stripe_payment_intent_id'],
  ['subscription_attempts', 'stripe_subscription_id'],
];
const sessionIds = [['ticket_orders', 'stripe_session_id'], ['payments', 'stripe_session_id']];
const retainedIds = historicalIds.filter(([table, column]) => !sessionIds.some(([t, c]) => t === table && c === column));
const mysqlPromise = createRequire(import.meta.url).resolve('mysql2/promise');
const binaries = ['/usr/sbin/mariadbd', '/usr/bin/mariadb-install-db'];
const installed = binaries.every(file => { try { accessSync(file); return true; } catch { return false; } });
const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms));
const quote = identifier => `\`${identifier.replace(/`/g, '``')}\``;

// Lista positiva: ni DATABASE_URL, STRIPE_*, SMTP_*, NODE_OPTIONS, variables
// de proxy/cloud ni secretos arbitrarios se heredan en ningún subproceso.
function safeEnv(home, extra = {}) {
  return { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: home, TMPDIR: home,
    LANG: 'C', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', ...extra };
}
function run(command, args, options) {
  const result = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 60000,
    maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}
function successful(result, description) {
  assert.equal(result.status, 0, `${description}: código ${result.status}\n${result.stderr}\n${result.stdout}`);
}
async function snapshot(connection, tables, columnsByTable) {
  const result = {};
  for (const table of tables) {
    const columns = columnsByTable?.[table];
    const select = columns ? columns.map(quote).join(', ') : '*';
    const [rows] = await connection.query({ sql: `SELECT ${select} FROM ${quote(table)}`, rowsAsArray: true });
    // No presupone claves primarias, orden físico ni ausencia de filas duplicadas.
    result[table] = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return result;
}
async function tableNames(connection) {
  const [rows] = await connection.query(`SELECT TABLE_NAME AS name FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME`);
  return rows.map(row => row.name);
}
async function columnNames(connection, tables) {
  const result = {};
  for (const table of tables) {
    const [rows] = await connection.query(`SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`, [table]);
    result[table] = rows.map(row => row.name);
  }
  return result;
}
async function definitions(connection, tables) {
  const result = {};
  for (const table of tables) {
    const [rows] = await connection.query(`SHOW CREATE TABLE ${quote(table)}`);
    result[table] = rows[0]['Create Table'];
  }
  return result;
}

// La única diferencia aceptada en SHOW CREATE es la collation de la columna
// explícitamente migrada; se comprueban todas las otras líneas e índices.
function normalizeSessionCollation(ddl) {
  return ddl.split('\n').map(line => /^\s*`stripe_session_id`\s/i.test(line)
    ? line.replace(/ CHARACTER SET utf8mb4/gi, '').replace(/ COLLATE utf8mb4_(?:unicode_ci|bin)/gi, '') : line).join('\n');
}

// Todo es ficticio: direcciones .invalid, números, identificadores, documentos y
// bytes inventados. Cubre ambos destinos de justificante y filas históricas v2.
const fixtures = `
  INSERT INTO families (id,address,phone,status,payment_method,stripe_subscription_id) VALUES
    (101,'Familia sintética A','000000000','active','manual','sub_SYNTHETIC_A'),
    (102,'Familia sintética B','000000001','pending','card',NULL);
  INSERT INTO users (id,family_id,name,email,password_hash,role) VALUES
    (101,101,'Persona sintética','sintetica@example.invalid','hash-sintetico','member'),
    (102,NULL,'Admin sintético','admin-sintetico@example.invalid','hash-sintetico','admin'),
    (103,102,'Otra persona sintética','otra-sintetica@example.invalid','hash-sintetico','member');
  INSERT INTO family_members (id,family_id,name,relationship) VALUES (101,101,'Miembro sintético','Titular');
  INSERT INTO member_birth_dates (member_id,birth_date) VALUES (101,'1980-02-29');
  INSERT INTO family_registration_details (family_id,second_associate_enabled,comments) VALUES (101,0,'Solo prueba sintética');
  INSERT INTO admin_family_contacts (family_id,contact_email) VALUES (101,'contacto@example.invalid');
  INSERT INTO family_payment_preferences (family_id,payment_preference) VALUES (101,'manual');
  INSERT INTO historical_standing (id,family_id,year,status,source,recorded_by) VALUES (101,101,2020,'current','fuente sintética',102);
  INSERT INTO events (id,title,description,starts_at,location,published,tickets_enabled,price_confirmed)
    VALUES (101,'Evento sintético','Descripción sintética','2099-05-10 12:00:00','Lugar sintético',1,1,1);
  INSERT INTO event_rsvps (id,event_id,family_id,attending) VALUES (101,101,101,1);
  INSERT INTO event_rsvp_details (rsvp_id,adult_qty,child_qty,guest_qty) VALUES (101,1,1,1);
  INSERT INTO charges (id,family_id,kind,year,description,amount_cents,due_date,status,paid_reference)
    VALUES (101,101,'annual',2099,'Cuota sintética',2500,'2099-01-01','paid','referencia sintética');
  INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status)
    VALUES (101,101,101,2,1,900,'paid'), (102,101,102,1,0,250,'pending');
  INSERT INTO event_manual_orders (order_id,family_id,request_key,adult_qty,child_qty,member_price_cents,guest_price_cents,amount_cents)
    VALUES (101,101,'00000000-0000-4000-8000-000000000101',1,1,250,400,900);
  INSERT INTO payments (id,family_id,charge_id,ticket_order_id,amount_cents,provider,status,reference,stripe_payment_intent_id)
    VALUES (101,101,101,NULL,2500,'manual','paid','pago sintético cuota',NULL),
      (102,101,NULL,101,900,'manual','paid','pago sintético entradas',NULL),
      (103,102,NULL,102,250,'stripe','pending','pago sintético tarjeta','pi_SYNTHETIC_103');
  INSERT INTO subscription_attempts (id,family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,state,stripe_subscription_id,created_at_utc,updated_at_utc)
    VALUES (101,102,103,'v-sintética','Consentimiento sintético','2099-01-01',1,2,'completed','sub_SYNTHETIC_ATTEMPT','2099-01-01','2099-01-01');
  UPDATE ticket_orders SET stripe_session_id='cs_SYNTHETIC_102' WHERE id=102;
  UPDATE families SET stripe_customer_id='cus_SYNTHETIC_FAMILY' WHERE id=102;
  UPDATE payments SET stripe_session_id='cs_SYNTHETIC_102', stripe_invoice_id='in_SYNTHETIC_103' WHERE id=103;
  UPDATE subscription_attempts SET stripe_session_id='cs_SYNTHETIC_SUB', stripe_customer_id='cus_SYNTHETIC' WHERE id=101;
  INSERT INTO stripe_events (event_id,event_type) VALUES ('evt_SYNTHETIC_LEGACY','synthetic.only');
  INSERT INTO stripe_manual_intents (id,reference,family_id,user_id,charge_id,mode,state,created_at_utc)
    VALUES (101,REPEAT('Z',43),101,101,101,'payment','needs_review','2099-01-01');
  INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES
    ('00000000-0000-4000-8000-000000000101',101,101,'cuota-sintetica.pdf',REPEAT('a',64),'application/pdf',6),
    ('00000000-0000-4000-8000-000000000102',101,101,'evento-sintetico.pdf',REPEAT('b',64),'application/pdf',6),
    ('00000000-0000-4000-8000-000000000103',101,101,'sin-enlace-sintetico.pdf',REPEAT('c',64),'application/pdf',1);
  INSERT INTO transfer_proof_data (proof_id,content,sha256) VALUES
    ('00000000-0000-4000-8000-000000000101',UNHEX('000102FDFF41'),SHA2(UNHEX('000102FDFF41'),256)),
    ('00000000-0000-4000-8000-000000000102',UNHEX('504446000102'),SHA2(UNHEX('504446000102'),256));
  INSERT INTO transfer_proof_payment_links (proof_id,family_id,charge_id,ticket_order_id) VALUES
    ('00000000-0000-4000-8000-000000000101',101,101,NULL),
    ('00000000-0000-4000-8000-000000000102',101,NULL,101);
`;

const expectedNewTables = {
  'event_communications.sql': ['event_notification_templates', 'event_ticket_deliveries', 'event_notice_outbox'],
  'event_card_checkout.sql': ['event_ticket_order_details', 'event_card_attempts', 'event_card_pi_locks', 'event_card_webhook_events'],
  'family_csv_import.sql': ['family_csv_import_guard', 'family_csv_import_batches', 'family_csv_import_items'],
};

test('actualización v1.2.0 real en MariaDB efímera: datos, idempotencia y DDL parcial',
  { skip: !installed && 'Se necesitan mariadbd y mariadb-install-db', timeout: 180000 }, async t => {
    const dir = await mkdtemp('/tmp/vegavecina-v120-synthetic-');
    const oldRoot = join(dir, 'v120');
    const datadir = join(dir, 'db');
    const socket = join(dir, 'private.sock');
    const env = safeEnv(dir);
    let server, sql;
    t.after(async () => {
      if (sql) await sql.end().catch(() => {});
      if (server && server.exitCode === null && server.signalCode === null) {
        server.kill('SIGTERM');
        await Promise.race([new Promise(done => server.once('exit', done)), sleep(5000)]);
        if (server.exitCode === null && server.signalCode === null) {
          server.kill('SIGKILL');
          await Promise.race([new Promise(done => server.once('exit', done)), sleep(5000)]);
        }
      }
      await rm(dir, { recursive: true, force: true });
    });
    await mkdir(datadir);
    await mkdir(oldRoot);

    // Materializar TODOS los SQL y scripts rastreados mediante git show del
    // commit exacto. El migrador histórico determina cuáles aplicar, no el test.
    const listed = run('/usr/bin/git', ['ls-tree', '-r', '--name-only', revision, '--', 'database', 'scripts'], { cwd: root, env });
    successful(listed, 'listar commit histórico');
    const historicalFiles = listed.stdout.trim().split('\n').filter(name => name.endsWith('.sql') || name.startsWith('scripts/'));
    assert.ok(historicalFiles.includes('scripts/migrate.js'));
    assert.ok(historicalFiles.includes('database/schema.sql'));
    for (const file of [...historicalFiles, 'server/lib/db.js', 'package.json', 'package-lock.json']) {
      const shown = run('/usr/bin/git', ['show', `${revision}:${file}`], { cwd: root, env });
      successful(shown, `git show ${file}`);
      await mkdir(dirname(join(oldRoot, file)), { recursive: true });
      await writeFile(join(oldRoot, file), shown.stdout);
    }
    assert.equal(JSON.parse(await readFile(join(oldRoot, 'package.json'), 'utf8')).version, '1.2.0');
    const originalSql = [];
    for (const file of ['database/schema.sql', 'database/subscriptions.sql']) {
      const shown = run('/usr/bin/git', ['show', `${originalRevision}:${file}`], { cwd: root, env });
      successful(shown, `git show SQL original ${file}`);
      originalSql.push(shown.stdout);
    }
    // Solo se reutilizan las dependencias instaladas; los SQL y el código del
    // migrador/base histórica proceden exclusivamente de ese commit.
    await symlink(join(root, 'node_modules'), join(oldRoot, 'node_modules'), 'dir');

    const init = run(binaries[1], ['--no-defaults', `--datadir=${datadir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { env });
    successful(init, 'inicialización de MariaDB privada');
    server = spawn(binaries[0], ['--no-defaults', `--datadir=${datadir}`, `--socket=${socket}`,
      `--pid-file=${join(dir, 'db.pid')}`, `--log-error=${join(dir, 'db.log')}`,
      '--skip-networking', '--skip-log-bin', '--innodb-buffer-pool-size=32M', '--max-connections=25'],
    { env, stdio: 'ignore' });
    let last;
    for (let i = 0; i < 200; i++) {
      if (server.exitCode !== null || server.signalCode !== null) break;
      try { sql = await mysql.createConnection({ socketPath: socket, user: 'root', dateStrings: true, multipleStatements: true }); break; }
      catch (error) { last = error; await sleep(50); }
    }
    assert.ok(sql, `No arrancó MariaDB privada: ${last?.message || await readFile(join(dir, 'db.log'), 'utf8').catch(() => '')}`);
    const [[identity]] = await sql.query('SELECT @@datadir AS datadir, @@socket AS socket, @@skip_networking AS skip_networking, VERSION() AS version');
    assert.equal(resolve(identity.datadir), resolve(datadir));
    assert.equal(identity.socket, socket);
    assert.equal(Number(identity.skip_networking), 1);
    assert.match(identity.version, /mariadb/i);
    t.diagnostic(`MariaDB ${identity.version}; commit ${revision}; ${historicalFiles.length} SQL/scripts históricos mediante git show; socket privado sin red.`);

    const migrate = (cwd, database, preload, user = 'root') => {
      const url = `mysql://${user}@localhost/${database}?socketPath=${encodeURIComponent(socket)}`;
      const args = [...(preload ? ['--require', preload] : []), 'scripts/migrate.js'];
      return run(process.execPath, args, { cwd, env: safeEnv(dir, { DATABASE_URL: url }) });
    };
    async function assertIdCollations(pairs, expected) {
      for (const [table, column] of pairs) {
        // No reutilizar un statement preparado después de USE de otra BD.
        const [[row]] = await sql.query(`SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, column]);
        assert.equal(row?.collation, expected, `${table}.${column}`);
      }
    }
    async function makeLegacy(database, original = true) {
      await sql.query(`CREATE DATABASE ${quote(database)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await sql.query(`USE ${quote(database)}`);
      assert.deepEqual(await tableNames(sql), [], 'la base histórica empieza vacía');
      if (original) {
        for (const statement of originalSql) await sql.query(statement);
        await assertIdCollations([...historicalIds, ...convertedIds], 'utf8mb4_unicode_ci');
      }
      successful(migrate(oldRoot, database), 'migrador exacto v1.2.0');
      await assertIdCollations(historicalIds, original ? 'utf8mb4_unicode_ci' : 'utf8mb4_bin');
      await assertIdCollations(convertedIds, 'utf8mb4_bin');
      await sql.query(fixtures);
      return { tables: await tableNames(sql), columns: await columnNames(sql, await tableNames(sql)) };
    }

    const database = 'synthetic_v120_upgrade';
    const legacy = await makeLegacy(database);
    const before = await snapshot(sql, legacy.tables, legacy.columns);
    const definitionsBefore = await definitions(sql, legacy.tables);
    assert.ok(legacy.tables.includes('transfer_proof_data'));
    assert.ok(legacy.tables.includes('event_manual_orders'));
    assert.equal(before.transfer_proof_payment_links.length, 2);
    assert.equal(before.transfer_proof_data.length, 2);
    assert.ok(!legacy.tables.includes('event_notification_templates'));
    t.diagnostic(`v1.2.0 creó ${legacy.tables.length} tablas; se capturaron todas las filas y columnas históricas.`);

    await t.test('el migrador actual preserva íntegramente las filas históricas', async () => {
      for (const table of ['ticket_orders', 'payments']) {
        const [[comparison]] = await sql.query(`SELECT stripe_session_id = 'cs_synthetic_102' AS equal_id FROM ${quote(table)} WHERE id=${table === 'ticket_orders' ? 102 : 103}`);
        assert.equal(Number(comparison.equal_id), 1, 'antes de migrar la comparación histórica ignora mayúsculas');
      }
      const first = migrate(root, database);
      successful(first, 'primera actualización actual');
      const afterNames = await tableNames(sql);
      for (const name of legacy.tables) assert.ok(afterNames.includes(name), `falta tabla histórica ${name}`);
      assert.deepEqual(await snapshot(sql, legacy.tables, legacy.columns), before);
      const afterDefinitions = await definitions(sql, legacy.tables);
      for (const table of legacy.tables) {
        const beforeDdl = definitionsBefore[table], afterDdl = afterDefinitions[table];
        assert.equal(sessionIds.some(([t]) => t === table) ? normalizeSessionCollation(afterDdl) : afterDdl,
          sessionIds.some(([t]) => t === table) ? normalizeSessionCollation(beforeDdl) : beforeDdl,
          `${table}: ningún otro cambio de DDL o índice`);
      }
      await assertIdCollations(retainedIds, 'utf8mb4_unicode_ci');
      await assertIdCollations(sessionIds, 'utf8mb4_bin');
      await assertIdCollations(convertedIds, 'utf8mb4_bin');
      for (const table of ['ticket_orders', 'payments']) {
        const [[comparison]] = await sql.query(`SELECT stripe_session_id = 'cs_synthetic_102' AS equal_id FROM ${quote(table)} WHERE id=${table === 'ticket_orders' ? 102 : 103}`);
        assert.equal(Number(comparison.equal_id), 0, 'después de migrar la comparación distingue mayúsculas');
      }
      const [[linked]] = await sql.query(`SELECT COUNT(*) AS n FROM transfer_proof_payment_links l
        JOIN transfer_proofs p ON p.id=l.proof_id AND p.family_id=l.family_id
        JOIN transfer_proof_data d ON d.proof_id=p.id
        LEFT JOIN charges c ON c.id=l.charge_id AND c.family_id=l.family_id
        LEFT JOIN ticket_orders o ON o.id=l.ticket_order_id AND o.family_id=l.family_id
        WHERE (c.id IS NOT NULL AND o.id IS NULL) OR (c.id IS NULL AND o.id IS NOT NULL)`);
      assert.equal(Number(linked.n), 2, 'ambos justificantes conservan sus bytes y destino');
      await assert.rejects(sql.query(`INSERT INTO transfer_proof_payment_links (proof_id,family_id,charge_id,ticket_order_id)
        VALUES ('00000000-0000-4000-8000-000000000103',101,NULL,NULL)`),
      error => error.errno === 4025, 'el CHECK de exactamente un destino sigue activo');
    });

    await t.test('el migrador integra las tablas de los tres SQL nuevos', async () => {
      const [rows] = await sql.query(`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'`);
      const actual = new Map(rows.map(row => [row.name, row.engine]));
      const missing = [];
      for (const [file, tables] of Object.entries(expectedNewTables)) {
        for (const table of tables) {
          if (!actual.has(table)) missing.push(`${file}: ${table}`);
          else assert.equal(actual.get(table).toLowerCase(), 'innodb', `${table} debe ser InnoDB`);
        }
      }
      assert.deepEqual(missing, [], `Tablas previstas no integradas: ${missing.join(', ')}`);
      const [[guard]] = await sql.query('SELECT COUNT(*) AS n FROM family_csv_import_guard WHERE id=1');
      assert.equal(Number(guard.n), 1, 'la fila de serialización de importación debe existir');
    });

    await t.test('repetir la migración es idempotente para datos y DDL', async () => {
      const names = await tableNames(sql);
      const have = file => expectedNewTables[file].every(table => names.includes(table));
      // Poblar cada bloque ya integrado sin enviar correo ni contactar Stripe.
      // Si un bloque aún falta, el test anterior lo indica explícitamente; no
      // se aplican sus SQL manualmente ni se oculta la integración incompleta.
      if (have('event_communications.sql')) await sql.query(`
        INSERT INTO event_notification_templates (event_id,pending_text,confirmed_text)
          VALUES (101,'Pendiente sintético','Confirmado sintético');
        INSERT INTO event_ticket_deliveries (order_id,delivered,delivered_at,delivered_by)
          VALUES (101,1,'2099-01-01',102);
        INSERT INTO event_notice_outbox (id,event_id,order_id,family_id,recipient_user_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state)
          VALUES (101,101,101,101,101,'pending','member','member','sintetica@example.invalid','Aviso sintético','Mensaje sintético','queued')`);
      if (have('event_card_checkout.sql')) await sql.query(`
        INSERT INTO event_ticket_order_details (order_id,adult_qty,child_qty,guest_qty) VALUES (102,1,0,0);
        INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,
          adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,created_at_utc,updated_at_utc)
          VALUES (102,101,102,103,'00000000-0000-4000-8000-000000000102',REPEAT('R',43),'test',1,0,0,250,400,250,'needs_review','2099-01-01','2099-01-01');
        INSERT INTO event_card_pi_locks (payment_intent_id) VALUES ('pi_SYNTHETIC_LOCK');
        INSERT INTO event_card_webhook_events (event_id,event_type,payload_sha256,livemode,result,created_at_utc)
          VALUES ('evt_SYNTHETIC','synthetic.only',UNHEX(SHA2('sintético',256)),0,'ignored','2099-01-01')`);
      if (have('family_csv_import.sql')) await sql.query(`
        INSERT INTO family_csv_import_batches (request_id,admin_id,payload_hash,response_status,receipt_json)
          VALUES ('00000000-0000-4000-8000-000000000103',102,SHA2('lote sintético',256),200,'{}');
        INSERT INTO family_csv_import_items (request_id,csv_row,family_id,source_hash,source_key_hash)
          VALUES ('00000000-0000-4000-8000-000000000103',2,102,SHA2('fuente sintética',256),SHA2('clave sintética',256))`);
      const data = await snapshot(sql, names);
      const ddl = await definitions(sql, names);
      const second = migrate(root, database);
      successful(second, 'segunda actualización actual');
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await snapshot(sql, names), data);
      assert.deepEqual(await definitions(sql, names), ddl);
      assert.deepEqual(await snapshot(sql, legacy.tables, legacy.columns), before);
    });

    await t.test('instalación nueva vacía supera el mismo postflight y admite reintento', async () => {
      const name = 'synthetic_shared_stripe_fresh';
      await sql.query(`CREATE DATABASE ${quote(name)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await sql.query(`USE ${quote(name)}`);
      successful(migrate(root, name), 'instalación sintética nueva');
      const names = await tableNames(sql), ddl = await definitions(sql, names), rows = await snapshot(sql, names);
      successful(migrate(root, name), 'repetición de instalación sintética nueva');
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await definitions(sql, names), ddl);
      assert.deepEqual(await snapshot(sql, names), rows);
    });

    await t.test('v1.2.0 creada desde cero conserva identificadores binarios', async () => {
      const name = 'synthetic_v120_fresh';
      const old = await makeLegacy(name, false);
      const data = await snapshot(sql, old.tables), ddl = await definitions(sql, old.tables);
      successful(migrate(root, name), 'actualización de v1.2.0 desde cero');
      await assertIdCollations([...historicalIds, ...convertedIds], 'utf8mb4_bin');
      assert.deepEqual(await snapshot(sql, old.tables), data);
      assert.deepEqual(await definitions(sql, old.tables), ddl);
    });

    await t.test('trayectoria 75fcf7b → v1.2.0 → v1.3.0 exacta y guarda estricta', async () => {
      const v130Root = join(dir, 'v130');
      await mkdir(v130Root);
      const archive = spawnSync('/usr/bin/git', ['archive', '4a91e2c', 'database', 'scripts', 'server', 'package.json', 'package-lock.json'],
        { cwd: root, env, timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
      assert.equal(archive.status, 0, archive.stderr?.toString());
      const extracted = spawnSync('/usr/bin/tar', ['-x', '-C', v130Root],
        { input: archive.stdout, env, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
      successful(extracted, 'extraer código v1.3.0 exacto');
      assert.equal(JSON.parse(await readFile(join(v130Root, 'package.json'), 'utf8')).version, '1.3.0');
      await symlink(join(root, 'node_modules'), join(v130Root, 'node_modules'), 'dir');
      const name = 'synthetic_v130_exact_path';
      await makeLegacy(name);
      successful(migrate(v130Root, name), 'migrador v1.3.0 exacto 4a91e2c');
      await assertIdCollations(sessionIds, 'utf8mb4_unicode_ci');
      const names = await tableNames(sql), data = await snapshot(sql, names), ddl = await definitions(sql, names);
      const { eventCardTransaction, assertEventCardSchema } = await import('../server/lib/event-card-config.js');
      const pool = mysql.createPool({ socketPath: socket, user: 'root', database: name, connectionLimit: 1 });
      try {
        await assert.rejects(eventCardTransaction(pool, assertEventCardSchema), error => error.status === 503 && /esquema/.test(error.message));
        successful(migrate(root, name), 'migración actual desde v1.3.0');
        await eventCardTransaction(pool, assertEventCardSchema);
      } finally { await pool.end(); }
      await assertIdCollations(sessionIds, 'utf8mb4_bin');
      await assertIdCollations(retainedIds, 'utf8mb4_unicode_ci');
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await snapshot(sql, names), data);
      const after = await definitions(sql, names);
      for (const table of names) assert.equal(sessionIds.some(([t]) => t === table) ? normalizeSessionCollation(after[table]) : after[table],
        sessionIds.some(([t]) => t === table) ? normalizeSessionCollation(ddl[table]) : ddl[table], table);
      successful(migrate(root, name), 'reintento desde v1.3.0');
      assert.deepEqual(await definitions(sql, names), after);
      assert.deepEqual(await snapshot(sql, names), data);
    });

    await t.test('UNIQUE conserva NULL y distingue mayúsculas, no espacios finales PAD SPACE', async () => {
      await sql.query(`USE ${quote(database)}`);
      await sql.beginTransaction();
      try {
        await sql.query(`INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,stripe_session_id) VALUES
          (201,101,101,1,0,250,'cs_SyntheticCase'),(202,101,101,1,0,250,'cs_syntheticcase'),(203,101,101,1,0,250,NULL)`);
        await sql.query(`INSERT INTO payments (id,family_id,amount_cents,provider,stripe_session_id) VALUES
          (201,101,250,'stripe','cs_SyntheticCase'),(202,101,250,'stripe','cs_syntheticcase'),(203,101,250,'stripe',NULL)`);
        for (const table of ['ticket_orders', 'payments']) {
          const [[count]] = await sql.query(`SELECT COUNT(*) AS n FROM ${quote(table)} WHERE stripe_session_id='cs_SyntheticCase'`);
          assert.equal(Number(count.n), 1);
          const [[pad]] = await sql.query(`SELECT stripe_session_id='cs_SyntheticCase ' AS same_id FROM ${quote(table)} WHERE id=201`);
          assert.equal(Number(pad.same_id), 1, 'utf8mb4_bin tiene semántica PAD SPACE en este servidor');
        }
        await assert.rejects(sql.query(`INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,stripe_session_id)
          VALUES (204,101,101,1,0,250,'cs_SyntheticCase ')`), error => error.code === 'ER_DUP_ENTRY');
        await assert.rejects(sql.query(`INSERT INTO payments (id,family_id,amount_cents,provider,stripe_session_id)
          VALUES (204,101,250,'stripe','cs_SyntheticCase ')`), error => error.code === 'ER_DUP_ENTRY');
      } finally { await sql.rollback(); }
    });

    await t.test('pagos de eventos mantienen controles estrictos de esquema y transacción', async () => {
      const { eventCardTransaction, assertEventCardSchema } = await import('../server/lib/event-card-config.js');
      const { default: applicationPool } = await import('../server/lib/db.js');
      t.after(() => applicationPool.end()); // Nunca se usa el pool genérico ni se abre red.
      const poolFor = name => mysql.createPool({ socketPath: socket, user: 'root', database: name, connectionLimit: 1 });
      const historicalPool = poolFor(database);
      const freshPool = poolFor('synthetic_v120_fresh');
      try {
        // Tras la conversión pasa la misma guarda que una instalación nueva;
        // no se crea sesión ni se contacta Stripe.
        await eventCardTransaction(historicalPool, assertEventCardSchema);
        await eventCardTransaction(freshPool, assertEventCardSchema);
        for (const [table, column] of sessionIds) {
          await sql.query(`USE ${quote(database)}`);
          await sql.query(`ALTER TABLE ${quote(table)} MODIFY ${quote(column)} VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL`);
          try {
            await assert.rejects(eventCardTransaction(historicalPool, assertEventCardSchema),
              error => error.status === 503 && /esquema/.test(error.message), `${table}: guarda estricta`);
          } finally {
            await sql.query(`ALTER TABLE ${quote(table)} MODIFY ${quote(column)} VARCHAR(255) COLLATE utf8mb4_bin NULL DEFAULT NULL`);
          }
        }
      } finally {
        await historicalPool.end();
        await freshPool.end();
      }
      for (const [label, command] of [
        ['sin modo estricto', "SET SESSION sql_mode=''"],
        ['sin claves foráneas', 'SET SESSION foreign_key_checks=0'],
        ['sin unicidad', 'SET SESSION unique_checks=0'],
        ['sin CHECK', 'SET SESSION check_constraint_checks=0'],
      ]) {
        const pool = poolFor('synthetic_v120_fresh');
        try {
          const connection = await pool.getConnection();
          await connection.query(command);
          let called = false;
          await assert.rejects(eventCardTransaction({ getConnection: async () => connection }, async () => { called = true; }),
            error => error.status === 503 && /transacción/.test(error.message), label);
          assert.equal(called, false, `${label}: no se inició el trabajo de pago`);
        } finally { await pool.end(); }
      }
    });

    await t.test('collations históricas autorizadas se convierten preservando datos y UNIQUE', async () => {
      const name = 'synthetic_stripe_legacy_collations';
      const old = await makeLegacy(name);
      for (const [table, column] of [['families','stripe_subscription_id'], ['payments','stripe_payment_intent_id'],
        ['subscription_attempts','stripe_subscription_id']]) {
        await sql.query(`ALTER TABLE ${quote(table)} MODIFY ${quote(column)} VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL`);
      }
      const rows = await snapshot(sql, old.tables, old.columns);
      successful(migrate(root, name), 'conversión histórica de collations');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), rows);
      for (const [table, column] of [['families','stripe_subscription_id'], ['payments','stripe_payment_intent_id'],
        ['subscription_attempts','stripe_subscription_id']]) {
        const [[c]] = await sql.query(`SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, column]);
        assert.equal(c.collation, 'utf8mb4_bin', `${table}.${column}`);
      }
      successful(migrate(root, name), 'repetición tras conversión histórica');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), rows);
    });

    await t.test('Stripe compartido: incompatibilidades preexistentes se rechazan antes de todo DDL', async t => {
      const name = 'synthetic_shared_stripe_preflight';
      const old = await makeLegacy(name);
      const originalData = await snapshot(sql, old.tables);
      const cases = [
        ...historicalIds.map(([table, column]) => {
          const nullable = table === 'stripe_events' ? 'NOT NULL' : 'NULL';
          return [`${table}.${column} con collation no publicada`,
            `ALTER TABLE ${quote(table)} MODIFY ${quote(column)} VARCHAR(255) COLLATE utf8mb4_general_ci ${nullable}`,
            `ALTER TABLE ${quote(table)} MODIFY ${quote(column)} VARCHAR(255) COLLATE utf8mb4_unicode_ci ${nullable}`,
            new RegExp(`${table}\\.${column}`)];
        }),
        ['orden incompatible de método de pago de familia', "ALTER TABLE families MODIFY payment_method ENUM('card','manual') NOT NULL DEFAULT 'manual'",
          "ALTER TABLE families MODIFY payment_method ENUM('manual','card') NOT NULL DEFAULT 'manual'", /families\.payment_method/],
        ['enum de pedido incompleto', "ALTER TABLE ticket_orders MODIFY status ENUM('pending','paid') NOT NULL DEFAULT 'pending'",
          "ALTER TABLE ticket_orders MODIFY status ENUM('pending','paid','expired','cancelled','refunded','needs_review') NOT NULL DEFAULT 'pending'", /ticket_orders\.status/],
        ['importe de pedido con signo', 'ALTER TABLE ticket_orders MODIFY amount_cents INT NOT NULL',
          'ALTER TABLE ticket_orders MODIFY amount_cents INT UNSIGNED NOT NULL', /ticket_orders\.amount_cents/],
        ['sesión de pedido de longitud desconocida', 'ALTER TABLE ticket_orders MODIFY stripe_session_id VARCHAR(254) COLLATE utf8mb4_unicode_ci NULL',
          'ALTER TABLE ticket_orders MODIFY stripe_session_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL', /ticket_orders\.stripe_session_id/],
        ['sesión de pago con comentario desconocido', "ALTER TABLE payments MODIFY stripe_session_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL COMMENT 'sintetico'",
          'ALTER TABLE payments MODIFY stripe_session_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL', /payments\.stripe_session_id/],
        ['sesión de pedido con DEFAULT no nulo', "ALTER TABLE ticket_orders MODIFY stripe_session_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT 'cs_SINTETICO'",
          'ALTER TABLE ticket_orders MODIFY stripe_session_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT NULL', /ticket_orders\.stripe_session_id/],
        ['índice alternativo de sesión desconocido', 'ALTER TABLE ticket_orders ADD KEY ix_synthetic_session (stripe_session_id,event_id)',
          'ALTER TABLE ticket_orders DROP INDEX ix_synthetic_session', /Índice ix_synthetic_session.*ticket_orders\.stripe_session_id/],
        ['dependencia generada en pedido', 'ALTER TABLE ticket_orders ADD COLUMN synthetic_generated VARCHAR(255) AS (stripe_session_id) VIRTUAL',
          'ALTER TABLE ticket_orders DROP COLUMN synthetic_generated', /ticket_orders\.stripe_session_id.*columnas generadas/],
        ['FK externa hacia sesión de pedido', `CREATE TABLE synthetic_session_fk (stripe_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci,
          CONSTRAINT fk_synthetic_session FOREIGN KEY (stripe_id) REFERENCES ticket_orders(stripe_session_id)) ENGINE=InnoDB`,
          'DROP TABLE synthetic_session_fk', /ticket_orders\.stripe_session_id.*clave foránea/],
        ['sin UNIQUE de sesión de pago', 'ALTER TABLE payments DROP INDEX uq_payment_session',
          'ALTER TABLE payments ADD UNIQUE KEY uq_payment_session (stripe_session_id)', /UNIQUE completo.*payments\.stripe_session_id/],
        ['UNIQUE de prefijo no sirve para sesión', 'ALTER TABLE payments DROP INDEX uq_payment_session, ADD UNIQUE KEY uq_payment_session (stripe_session_id(20))',
          'ALTER TABLE payments DROP INDEX uq_payment_session, ADD UNIQUE KEY uq_payment_session (stripe_session_id)', /uq_payment_session.*incompatible/],
        ['sin UNIQUE de factura', 'ALTER TABLE payments DROP INDEX uq_payment_invoice',
          'ALTER TABLE payments ADD UNIQUE KEY uq_payment_invoice (stripe_invoice_id)', /UNIQUE completo.*payments\.stripe_invoice_id/],
        ['DEFAULT no nulo inventaría identificadores de pago', "ALTER TABLE payments MODIFY stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_bin NULL DEFAULT 'pi_SYNTHETIC_DEFAULT'",
          'ALTER TABLE payments MODIFY stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_bin NULL DEFAULT NULL', /payments\.stripe_payment_intent_id/],
        ['FK de pago a pedido ausente', 'ALTER TABLE payments DROP FOREIGN KEY fk_payment_order',
          'ALTER TABLE payments ADD CONSTRAINT fk_payment_order FOREIGN KEY (ticket_order_id) REFERENCES ticket_orders(id)', /claves foráneas de payments/],
        ['pago de familia distinta al cargo', `SET SESSION foreign_key_checks=0;
          INSERT INTO payments (id,family_id,charge_id,amount_cents,provider) VALUES (999,102,101,1,'manual');
          SET SESSION foreign_key_checks=1`, 'DELETE FROM payments WHERE id=999', /filas inválidas.*payments/],
        ['ENUM inválido insertado sin modo estricto', `SET @synthetic_previous_sql_mode=@@SESSION.sql_mode;
          SET SESSION sql_mode=''; UPDATE payments SET status='valor-invalido' WHERE id=103;
          SET SESSION sql_mode=@synthetic_previous_sql_mode`, "UPDATE payments SET status='pending' WHERE id=103", /filas inválidas.*payments/],
        ['trigger de pago imprevisto', 'CREATE TRIGGER synthetic_payment_trigger BEFORE INSERT ON payments FOR EACH ROW SET NEW.amount_cents=0',
          'DROP TRIGGER synthetic_payment_trigger', /triggers o CHECK.*payments/],
        ['CHECK de pago imprevisto', 'ALTER TABLE payments ADD CONSTRAINT chk_synthetic_payment CHECK (amount_cents >= 0)',
          'ALTER TABLE payments DROP CONSTRAINT chk_synthetic_payment', /payments\.stripe_session_id.*dependencias CHECK/],
        ['clave de deduplicación de webhook incorrecta', 'ALTER TABLE stripe_events DROP PRIMARY KEY, ADD PRIMARY KEY (event_type)',
          'ALTER TABLE stripe_events DROP PRIMARY KEY, ADD PRIMARY KEY (event_id)', /clave primaria de stripe_events/],
        ['UNIQUE extra podría descartar un webhook distinto', 'ALTER TABLE stripe_events ADD UNIQUE KEY uq_synthetic_event_type (event_type)',
          'ALTER TABLE stripe_events DROP INDEX uq_synthetic_event_type', /UNIQUE inesperado.*stripe_events/],
        ['estado de suscripción incompleto', "ALTER TABLE subscription_attempts MODIFY state ENUM('created','completed') NOT NULL DEFAULT 'created'",
          "ALTER TABLE subscription_attempts MODIFY state ENUM('created','open','completed','expired','cancelled','needs_review') NOT NULL DEFAULT 'created'", /subscription_attempts\.state/],
        ['sin UNIQUE de familia en suscripción', 'ALTER TABLE subscription_attempts ADD KEY ix_synthetic_family (family_id), DROP INDEX uq_subscription_attempt_family',
          'ALTER TABLE subscription_attempts ADD UNIQUE KEY uq_subscription_attempt_family (family_id), DROP INDEX ix_synthetic_family', /UNIQUE completo.*subscription_attempts\.family_id/],
      ];
      for (const [label, corrupt, restore, message] of cases) {
        await t.test(label, async () => {
          await sql.query(corrupt);
          const names = await tableNames(sql), rows = await snapshot(sql, names), ddl = await definitions(sql, names);
          const [triggersBefore] = await sql.query('SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME');
          const result = migrate(root, name);
          assert.notEqual(result.status, 0, result.stdout);
          assert.match(result.stderr, message);
          assert.doesNotMatch(result.stderr, /DDL confirma implícitamente/);
          assert.deepEqual(await tableNames(sql), names);
          assert.deepEqual(await snapshot(sql, names), rows);
          assert.deepEqual(await definitions(sql, names), ddl);
          const [triggersAfter] = await sql.query('SELECT TRIGGER_NAME,EVENT_OBJECT_TABLE,ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() ORDER BY TRIGGER_NAME');
          assert.deepEqual(triggersAfter, triggersBefore);
          await sql.query(restore);
          assert.deepEqual(await snapshot(sql, old.tables), originalData, 'solo el test retira su alteración sintética');
          // Algunos servidores reordenan los índices al restaurarlos: el
          // preflight ya comparó el DDL exactamente antes y después del rechazo.
        });
      }
      assert.deepEqual(await tableNames(sql), old.tables);
      successful(migrate(root, name), 'actualización v1.2.0 tras restaurar alteraciones sintéticas');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), originalData);
    });

    await t.test('sin visibilidad demostrable de triggers se detiene antes de DDL', async () => {
      const name = 'synthetic_shared_stripe_no_trigger_privilege';
      const old = await makeLegacy(name);
      await sql.query(`CREATE TRIGGER synthetic_hidden BEFORE INSERT ON families FOR EACH ROW SET NEW.phone='000'`);
      await sql.query("CREATE USER 'synthetic_no_trigger'@'localhost' IDENTIFIED BY ''");
      await sql.query(`GRANT SELECT, CREATE ON ${quote(name)}.* TO 'synthetic_no_trigger'@'localhost'`);
      const limited = await mysql.createConnection({ socketPath: socket, user: 'synthetic_no_trigger', database: name });
      try {
        const [visible] = await limited.query('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()');
        assert.deepEqual(visible, [], 'la cuenta limitada no ve el trigger sintético existente');
      } finally { await limited.end(); }
      const names = await tableNames(sql), rows = await snapshot(sql, names), ddl = await definitions(sql, names);
      const result = migrate(root, name, undefined, 'synthetic_no_trigger');
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /visibilidad de triggers.*families.*TRIGGER/);
      assert.doesNotMatch(result.stderr, /DDL confirma implícitamente/);
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await snapshot(sql, names), rows);
      assert.deepEqual(await definitions(sql, names), ddl);
      assert.deepEqual(names, old.tables);
      const fresh = 'synthetic_shared_stripe_no_trigger_fresh';
      await sql.query(`CREATE DATABASE ${quote(fresh)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await sql.query(`GRANT SELECT, CREATE ON ${quote(fresh)}.* TO 'synthetic_no_trigger'@'localhost'`);
      const absent = migrate(root, fresh, undefined, 'synthetic_no_trigger');
      assert.notEqual(absent.status, 0, absent.stdout);
      assert.match(absent.stderr, /visibilidad de triggers.*families.*TRIGGER/);
      assert.doesNotMatch(absent.stderr, /DDL confirma implícitamente/);
      await sql.query(`USE ${quote(fresh)}`);
      assert.deepEqual(await tableNames(sql), [], 'tampoco se ejecutó CREATE cuando aún no existían las tablas');
    });

    await t.test('unique_checks desactivado rechaza incluso una base vacía', async () => {
      const name = 'synthetic_shared_stripe_unique_checks';
      await sql.query(`CREATE DATABASE ${quote(name)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await sql.query(`USE ${quote(name)}`);
      const [[initial]] = await sql.query('SELECT @@GLOBAL.unique_checks AS enabled');
      try {
        await sql.query('SET GLOBAL unique_checks=0');
        const result = migrate(root, name);
        assert.notEqual(result.status, 0, result.stdout);
        assert.match(result.stderr, /unique_checks.*desactivado/);
        assert.doesNotMatch(result.stderr, /DDL confirma implícitamente/);
        assert.deepEqual(await tableNames(sql), []);
      } finally {
        await sql.query(`SET GLOBAL unique_checks=${Number(initial.enabled) === 1 ? 1 : 0}`);
      }
    });

    await t.test('interrupción entre ALTER de sesiones conserva datos y permite reintento', async () => {
      const name = 'synthetic_session_partial';
      const old = await makeLegacy(name);
      const data = await snapshot(sql, old.tables, old.columns);
      const preload = join(dir, 'inject-session-alter-failure.cjs');
      await writeFile(preload, `
const mysql = require(${JSON.stringify(mysqlPromise)});
const createPool = mysql.createPool;
mysql.createPool = function (...args) {
  const pool = createPool.apply(this, args);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async function (...args) {
    const connection = await getConnection(...args);
    const query = connection.query.bind(connection);
    connection.query = async function (sql, ...args) {
      if (typeof sql === 'string' && sql.startsWith('ALTER TABLE ') && sql.includes('payments') && sql.includes('MODIFY COLUMN') && sql.includes('stripe_session_id')) throw new Error('FALLO_ENTRE_SESIONES_SINTETICO');
      return query(sql, ...args);
    };
    return connection;
  };
  return pool;
};
`);
      const interrupted = migrate(root, name, preload);
      assert.notEqual(interrupted.status, 0, interrupted.stdout);
      assert.match(interrupted.stderr, /FALLO_ENTRE_SESIONES_SINTETICO/);
      assert.match(interrupted.stderr, /DDL ya ejecutado puede haber confirmado cambios/);
      await assertIdCollations([sessionIds[0]], 'utf8mb4_bin');
      await assertIdCollations([sessionIds[1]], 'utf8mb4_unicode_ci');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), data);
      successful(migrate(root, name), 'reintento tras primer ALTER');
      await assertIdCollations(sessionIds, 'utf8mb4_bin');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), data);
      const ddl = await definitions(sql, await tableNames(sql));
      successful(migrate(root, name), 'segundo reintento tras primer ALTER');
      assert.deepEqual(await definitions(sql, await tableNames(sql)), ddl);
    });

    await t.test('postflight detecta cambio Stripe tras DDL; el reintento no modifica el estado parcial', async () => {
      const name = 'synthetic_shared_stripe_postflight';
      const old = await makeLegacy(name);
      const rowsBefore = await snapshot(sql, old.tables, old.columns);
      const preload = join(dir, 'inject-shared-stripe-drift.cjs');
      await writeFile(preload, `
const mysql = require(${JSON.stringify(mysqlPromise)});
const createPool = mysql.createPool;
mysql.createPool = function (...args) {
  const pool = createPool.apply(this, args);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async function (...args) {
    const connection = await getConnection(...args);
    const query = connection.query.bind(connection);
    let injected = false;
    connection.query = async function (sql, ...args) {
      if (!injected && typeof sql === 'string' && /^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+\x60?event_card_webhook_events\x60?\\b/i.test(sql)) {
        injected = true;
        const result = await query(sql, ...args);
        await query("ALTER TABLE payments MODIFY status ENUM('pending','paid') NOT NULL DEFAULT 'pending'");
        return result;
      }
      return query(sql, ...args);
    };
    return connection;
  };
  return pool;
};
`);
      const result = migrate(root, name, preload);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /payments\.status/);
      assert.match(result.stderr, /DDL ya ejecutado puede haber confirmado cambios/);
      const names = await tableNames(sql), ddl = await definitions(sql, names), rows = await snapshot(sql, names);
      assert.ok(names.includes('event_card_webhook_events'), 'el DDL anterior quedó confirmado');
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), rowsBefore);
      const retry = migrate(root, name);
      assert.notEqual(retry.status, 0, retry.stdout);
      assert.match(retry.stderr, /payments\.status/);
      assert.doesNotMatch(retry.stderr, /DDL confirma implícitamente/);
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await definitions(sql, names), ddl);
      assert.deepEqual(await snapshot(sql, names), rows);
    });

    await t.test('postflight rechaza collation no publicada y el reintento falla antes de más DDL', async () => {
      const name = 'synthetic_shared_stripe_collation_postflight';
      const old = await makeLegacy(name);
      const rowsBefore = await snapshot(sql, old.tables, old.columns);
      const preload = join(dir, 'inject-shared-stripe-collation.cjs');
      await writeFile(preload, `
const mysql = require(${JSON.stringify(mysqlPromise)});
const createPool = mysql.createPool;
mysql.createPool = function (...args) {
  const pool = createPool.apply(this, args);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async function (...args) {
    const connection = await getConnection(...args);
    const query = connection.query.bind(connection);
    let injected = false;
    connection.query = async function (sql, ...args) {
      if (!injected && typeof sql === 'string' && /^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+\x60?event_card_webhook_events\x60?\\b/i.test(sql)) {
        injected = true;
        const result = await query(sql, ...args);
        await query('ALTER TABLE payments MODIFY stripe_invoice_id VARCHAR(255) COLLATE utf8mb4_general_ci NULL');
        return result;
      }
      return query(sql, ...args);
    };
    return connection;
  };
  return pool;
};
`);
      const result = migrate(root, name, preload);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, /payments\.stripe_invoice_id/);
      assert.match(result.stderr, /DDL ya ejecutado puede haber confirmado cambios/);
      const names = await tableNames(sql), ddl = await definitions(sql, names), rows = await snapshot(sql, names);
      assert.ok(names.includes('event_card_webhook_events'));
      assert.deepEqual(await snapshot(sql, old.tables, old.columns), rowsBefore);
      const retry = migrate(root, name);
      assert.notEqual(retry.status, 0, retry.stdout);
      assert.match(retry.stderr, /payments\.stripe_invoice_id/);
      assert.doesNotMatch(retry.stderr, /DDL confirma implícitamente/);
      assert.deepEqual(await tableNames(sql), names);
      assert.deepEqual(await definitions(sql, names), ddl);
      assert.deepEqual(await snapshot(sql, names), rows);
    });

    await t.test('fallo DDL parcial simulado: reintento rechaza incompatibilidad sin borrar datos ni cambiar DDL', async () => {
      const partialDatabase = 'synthetic_v120_partial';
      const partialLegacy = await makeLegacy(partialDatabase);
      const oldData = await snapshot(sql, partialLegacy.tables, partialLegacy.columns);
      // El migrador es exactamente el actual, sin editarlo. El preload, creado
      // solo en /tmp y solo para este hijo, intercepta una sentencia DDL real:
      // deja una tabla deliberadamente incompatible con una fila sintética y
      // simula una caída. El DDL previo ya se ha confirmado en MariaDB.
      const preload = join(dir, 'inject-ddl-failure.cjs');
      await writeFile(preload, `
const mysql = require(${JSON.stringify(mysqlPromise)});
const createPool = mysql.createPool;
mysql.createPool = function (...args) {
  const pool = createPool.apply(this, args);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async function (...args) {
    const connection = await getConnection(...args);
    const query = connection.query.bind(connection);
    let injected = false;
    connection.query = async function (sql, ...args) {
      if (!injected && typeof sql === 'string' && /^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+\x60?event_ticket_deliveries\x60?\\b/i.test(sql)) {
        injected = true;
        await query("CREATE TABLE event_ticket_deliveries (order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY, delivered VARCHAR(40) NOT NULL) ENGINE=InnoDB");
        await query("INSERT INTO event_ticket_deliveries (order_id, delivered) VALUES (101, 'sintetico-no-borrar')");
        try {
          // Provocar un error DDL real después de la tabla y la fila confirmadas.
          await query('ALTER TABLE event_ticket_deliveries ADD COLUMN delivered VARCHAR(40)');
        } catch (error) { throw new Error('FALLO_DDL_PARCIAL_SIMULADO: ' + error.message); }
        throw new Error('La inyección no provocó el fallo DDL esperado');
      }
      return query(sql, ...args);
    };
    return connection;
  };
  return pool;
};
`);
      const interrupted = migrate(root, partialDatabase, preload);
      assert.notEqual(interrupted.status, 0, interrupted.stdout);
      assert.match(interrupted.stderr, /FALLO_DDL_PARCIAL_SIMULADO/);
      const partialNames = await tableNames(sql);
      assert.ok(partialNames.includes('event_notification_templates'), 'un DDL anterior quedó aplicado');
      assert.ok(partialNames.includes('event_ticket_deliveries'), 'quedó una tabla incompatible');
      assert.deepEqual(await snapshot(sql, partialLegacy.tables, partialLegacy.columns), oldData);
      const allRows = await snapshot(sql, partialNames);
      const allDdl = await definitions(sql, partialNames);
      const [[marker]] = await sql.query('SELECT delivered FROM event_ticket_deliveries WHERE order_id=101');
      assert.equal(marker.delivered, 'sintetico-no-borrar');
      const retry = migrate(root, partialDatabase);
      assert.notEqual(retry.status, 0, `el reintento aceptó una tabla incompatible: ${retry.stdout}`);
      assert.match(retry.stderr, /event_ticket_deliveries/i, 'debe señalar la tabla incompatible');
      assert.deepEqual(await tableNames(sql), partialNames, 'el reintento no debe crear ni borrar tablas');
      assert.deepEqual(await definitions(sql, partialNames), allDdl, 'el reintento no debe alterar el DDL');
      assert.deepEqual(await snapshot(sql, partialNames), allRows, 'el reintento no debe borrar ni modificar filas');
      assert.deepEqual(await snapshot(sql, partialLegacy.tables, partialLegacy.columns), oldData);
    });
  });
