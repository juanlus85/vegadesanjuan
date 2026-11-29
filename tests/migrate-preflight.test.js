import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { inspectServer, isExactlyOneCheck, verifySchema } from '../scripts/migrate.js';

const correct = '((`charge_id` is not null and `ticket_order_id` is null) or (`charge_id` is null and `ticket_order_id` is not null))';
test('CHECK: solo se acepta una expresión entendida con tabla de verdad exactamente-uno', () => {
  assert.equal(isExactlyOneCheck(correct), true);
  assert.equal(isExactlyOneCheck('charge_id IS NULL AND ticket_order_id IS NOT NULL OR charge_id IS NOT NULL AND ticket_order_id IS NULL'), true);
  assert.equal(isExactlyOneCheck('(charge_id IS NULL OR ticket_order_id IS NULL)'), false);
  assert.equal(isExactlyOneCheck('charge_id IS NULL AND ticket_order_id IS NOT NULL OR charge_id IS NOT NULL AND ticket_order_id IS NULL OR charge_id IS NULL'), false);
  assert.equal(isExactlyOneCheck('charge_id IS NULL /* falso */ OR ticket_order_id IS NULL'), false);
  assert.equal(isExactlyOneCheck(correct + ' OR 1=1'), false);
  assert.equal(isExactlyOneCheck(null), false);
});

test('preflight: MySQL usa ENFORCED; MariaDB requiere CHECK y FK activas y metadatos disponibles', async () => {
  const fake = ({ version = '8.0.36', comment = 'MySQL Community Server - GPL', fk = 1, check = 1, missingMetadata = false } = {}) => ({
    calls: [],
    async query(sql) {
      this.calls.push(sql);
      if (sql.includes('VERSION()')) return [[{ version, version_comment: comment, database_name: 'synthetic' }]];
      if (sql.includes('foreign_key_checks')) return [[{ enabled: fk }]];
      if (sql.includes('check_constraint_checks')) return [[{ enabled: check }]];
      if (missingMetadata && sql.includes('CHECK_CONSTRAINTS')) throw new Error('tabla de metadatos no disponible');
      return [[]];
    }
  });
  const mysqlServer = fake();
  assert.deepEqual(await inspectServer(mysqlServer), { isMaria: false });
  assert.equal(mysqlServer.calls.some(s => s.includes('check_constraint_checks')), false);
  await assert.rejects(inspectServer(fake({ version: '10.11.14-MariaDB', check: 0 })), /check_constraint_checks.*desactivado/);
  await assert.rejects(inspectServer(fake({ version: '10.2.1-MariaDB', missingMetadata: true })), /antes del DDL.*metadatos/);
  await assert.rejects(inspectServer(fake({ fk: 0 })), /foreign_key_checks.*desactivado/);
  await assert.rejects(inspectServer(fake({ version: '8.0.15' })), /8\.0\.16/);
  await assert.rejects(inspectServer(fake({ comment: 'motor compatible desconocido' })), /no se puede verificar CHECK/);
});

// Metadatos MySQL simulados: una restricción NOT ENFORCED no debe pasar.
test('MySQL simulado: rechaza CHECK desactivado, ausente o de significado incorrecto', async () => {
  function db({ enforced = 'YES', clause = correct, missing = false } = {}) {
    return { async query(sql) {
      if (sql.includes('information_schema.TABLES')) return [[{ name: 'transfer_proof_payment_links', type: 'BASE TABLE', engine: 'InnoDB' }]];
      if (sql.includes('information_schema.COLUMNS')) return [[
        { name: 'proof_id', type: 'char(36)', nullable: 'NO', charset: 'ascii', collation: 'ascii_bin' },
        { name: 'family_id', type: 'bigint unsigned', nullable: 'NO' },
        { name: 'charge_id', type: 'bigint unsigned', nullable: 'YES' },
        { name: 'ticket_order_id', type: 'bigint unsigned', nullable: 'YES' },
      ]];
      if (sql.includes('information_schema.STATISTICS')) return [[{ name: 'proof_id', seq: 1, sub_part: null }]];
      if (sql.includes('information_schema.KEY_COLUMN_USAGE')) {
        const row = (name, column_name, parent_table, parent_column, position, del = 'RESTRICT') => ({ name, column_name, parent_table, parent_column, position, update_rule: 'RESTRICT', delete_rule: del });
        return [[row('p', 'proof_id', 'transfer_proofs', 'id', 1, 'CASCADE'), row('p', 'family_id', 'transfer_proofs', 'family_id', 2, 'CASCADE'),
          row('f', 'family_id', 'families', 'id', 1), row('c', 'charge_id', 'charges', 'id', 1), row('c', 'family_id', 'charges', 'family_id', 2),
          row('o', 'ticket_order_id', 'ticket_orders', 'id', 1), row('o', 'family_id', 'ticket_orders', 'family_id', 2)]];
      }
      if (sql.includes('information_schema.TABLE_CONSTRAINTS')) return [missing ? [] : [{ clause, enforced }]];
      if (sql.includes('LEFT JOIN transfer_proofs')) return [[]];
      throw new Error(`consulta inesperada: ${sql}`);
    } };
  }
  const tables = ['transfer_proof_payment_links'];
  await verifySchema(db(), false, tables);
  for (const options of [{ enforced: 'NO' }, { missing: true }, { clause: 'charge_id IS NULL OR ticket_order_id IS NULL' }]) {
    await assert.rejects(verifySchema(db(options), false, tables), /CHECK.*falta, no está activo/);
  }
});

// El servidor de la prueba es recién creado, usa un socket privado, no lee
// DATABASE_URL y se destruye al terminar. Nunca se conecta a un servidor existente.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const portOf = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
});

test('MariaDB sintético aislado: migración dos veces y rechazos antes del DDL', { skip: !available && 'MariaDB no está instalado', timeout: 150000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'migrate-preflight-'));
  const socket = join(dir, 'mysql.sock');
  let proc, sql, app;
  t.after(async () => {
    if (app && app.exitCode === null) {
      app.kill('SIGTERM');
      await Promise.race([new Promise(resolve => app.once('exit', resolve)), sleep(5000)]);
      if (app.exitCode === null) app.kill('SIGKILL');
    }
    if (sql) await sql.end().catch(() => {});
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    await rm(dir, { recursive: true, force: true });
  });
  const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`, '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  proc = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${socket}`, `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, '--skip-networking', '--skip-log-bin'], { stdio: 'ignore' });
  let last;
  for (let i = 0; i < 150; i++) {
    if (proc.exitCode !== null || proc.signalCode !== null) break;
    try { sql = await mysql.createConnection({ socketPath: socket, user: 'root', multipleStatements: true }); break; }
    catch (error) { last = error; await sleep(100); }
  }
  assert.ok(sql, `No arrancó MariaDB temporal: ${last?.message}`);
  const [[identity]] = await sql.query('SELECT @@datadir AS datadir, @@socket AS socket');
  assert.equal(identity.datadir.replace(/\/$/, ''), dir);
  assert.equal(identity.socket, socket);
  const databaseUrl = database => `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socket)}`;
  const migrate = database => spawnSync(process.execPath, ['scripts/migrate.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, DATABASE_URL: databaseUrl(database) },
    encoding: 'utf8', timeout: 30000,
  });
  await sql.query('CREATE DATABASE synthetic_migration');
  const first = migrate('synthetic_migration');
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.match(first.stderr, /DDL confirma implícitamente/);
  const second = migrate('synthetic_migration');
  assert.equal(second.status, 0, second.stderr || second.stdout);
  await sql.query('USE synthetic_migration');
  const [[counts]] = await sql.query("SELECT (SELECT COUNT(*) FROM events WHERE title='Cartero Real') AS events, (SELECT COUNT(*) FROM app_migrations WHERE migration_key='2026-cartero-real-draft') AS marks, (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='manual_bank_references' AND ENGINE='InnoDB') AS bank, (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='stripe_manual_intents' AND ENGINE='InnoDB') AS manual_intents");
  assert.deepEqual([Number(counts.events), Number(counts.marks), Number(counts.bank), Number(counts.manual_intents)], [1, 1, 1, 1]);
  const [freshIndex] = await sql.query(`SELECT INDEX_NAME FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='families' GROUP BY INDEX_NAME
    HAVING COUNT(*)=1 AND MIN(NON_UNIQUE)=0 AND MIN(COLUMN_NAME)='stripe_subscription_id' AND MAX(SUB_PART) IS NULL`);
  assert.deepEqual(freshIndex.map(row => row.INDEX_NAME), ['uq_family_stripe_subscription']);

  // Partir de los SQL publicados, no de cambios del árbol de trabajo. La
  // instancia y todos los datos son efímeros; jamás usar DATABASE_URL externo.
  await sql.query('CREATE DATABASE synthetic_published; USE synthetic_published');
  for (const file of ['schema.sql', 'history.sql', 'subscriptions.sql', 'birth_dates.sql', 'payment_preferences.sql', 'transfer_proofs.sql']) {
    const original = spawnSync('git', ['show', `HEAD:database/${file}`], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    assert.equal(original.status, 0, original.stderr);
    await sql.query(original.stdout);
  }
  // HEAD ya define estas columnas como binarias. Construir explícitamente el
  // esquema histórico unicode_ci para seguir probando su conversión real.
  for (const [table, column] of [['families', 'stripe_subscription_id'], ['payments', 'stripe_payment_intent_id'], ['subscription_attempts', 'stripe_subscription_id']]) {
    const [[published]] = await sql.execute('SELECT COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?', [table, column]);
    assert.equal(published?.COLLATION_NAME, 'utf8mb4_bin', `${table}.${column} publicado`);
    await sql.query(`ALTER TABLE \`${table}\` MODIFY \`${column}\` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL`);
  }
  const passwordHash = await bcrypt.hash('clave-sintetica-123', 4);
  await sql.query(`INSERT INTO families (id,address,stripe_subscription_id) VALUES
    (1,'Ficticia A','sub_HistóricaA'),(2,'Ficticia B','sub_históricaa'),(3,'Ficticia C',NULL);
    INSERT INTO users (id,family_id,name,email,password_hash,role) VALUES
    (1,1,'Socia ficticia','socia@example.invalid','x','member');
    INSERT INTO payments (id,family_id,amount_cents,provider,stripe_payment_intent_id) VALUES
    (1,1,100,'stripe','pi_HistóricoA'),(2,2,200,'stripe','pi_historicoB'),(3,3,300,'manual',NULL);
    INSERT INTO subscription_attempts
      (id,family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,state,stripe_subscription_id,created_at_utc,updated_at_utc)
    VALUES (1,1,1,'test','ficticio','2025-01-01',1,2,'completed','sub_IntentoA','2025-01-01','2025-01-01'),
      (2,2,1,'test','ficticio','2025-01-01',1,2,'completed','sub_intentoB','2025-01-01','2025-01-01'),
      (3,3,1,'test','ficticio','2025-01-01',1,2,'created',NULL,'2025-01-01','2025-01-01')`);
  await sql.execute("INSERT INTO users (id,family_id,name,email,password_hash,role) VALUES (90,NULL,'Admin ficticio','admin@example.invalid',?,'admin')", [passwordHash]);
  const columns = async schema => (await sql.query(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,CHARACTER_SET_NAME,COLLATION_NAME,COLUMN_DEFAULT,EXTRA,COLUMN_COMMENT,GENERATION_EXPRESSION
    FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND ((TABLE_NAME='families' AND COLUMN_NAME='stripe_subscription_id')
    OR (TABLE_NAME='payments' AND COLUMN_NAME='stripe_payment_intent_id') OR (TABLE_NAME='subscription_attempts' AND COLUMN_NAME='stripe_subscription_id'))
    ORDER BY TABLE_NAME`, [schema]))[0];
  const indexes = async schema => (await sql.query(`SELECT TABLE_NAME,INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE,SUB_PART,INDEX_TYPE,COLLATION
    FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME IN ('families','payments','subscription_attempts')
    ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX`, [schema]))[0];
  const rows = async schema => {
    const result = {};
    for (const table of ['families', 'payments', 'subscription_attempts']) {
      result[table] = (await sql.query(`SELECT * FROM \`${schema}\`.\`${table}\` ORDER BY id`))[0];
    }
    return result;
  };
  const idBytes = async schema => {
    const result = {};
    for (const [table, column] of [['families','stripe_subscription_id'], ['payments','stripe_payment_intent_id'], ['subscription_attempts','stripe_subscription_id']]) {
      result[table] = (await sql.query(`SELECT id, HEX(\`${column}\`) AS bytes FROM \`${schema}\`.\`${table}\` ORDER BY id`))[0];
    }
    return result;
  };
  const originalRows = await rows('synthetic_published');
  const originalBytes = await idBytes('synthetic_published');
  const originalColumns = await columns('synthetic_published');
  const originalIndexes = await indexes('synthetic_published');
  assert.equal(originalColumns.length, 3);
  assert.ok(originalColumns.every(c => c.COLLATION_NAME === 'utf8mb4_unicode_ci'));
  for (let i = 0; i < 2; i++) {
    const result = migrate('synthetic_published');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stderr, /DDL confirma implícitamente.*bloquear tablas/);
    assert.deepEqual(await rows('synthetic_published'), originalRows);
    assert.deepEqual(await idBytes('synthetic_published'), originalBytes);
    assert.deepEqual(await columns('synthetic_published'), originalColumns.map(c => ({ ...c, COLLATION_NAME: 'utf8mb4_bin' })));
    const after = await indexes('synthetic_published');
    assert.deepEqual(after.filter(r => !(r.TABLE_NAME === 'families' && r.INDEX_NAME === 'uq_family_stripe_subscription')), originalIndexes);
    assert.equal(after.filter(r => r.TABLE_NAME === 'families' && r.INDEX_NAME === 'uq_family_stripe_subscription' && r.COLUMN_NAME === 'stripe_subscription_id' && r.NON_UNIQUE === 0 && r.SUB_PART === null).length, 1);
  }
  // Tras la conversión la diferencia de mayúsculas es significativa y los
  // duplicados exactos siguen rechazados por los UNIQUE originales.
  await sql.query("INSERT INTO synthetic_published.families (id,address,stripe_subscription_id) VALUES (4,'Ficticia D','sub_históricaA')");
  await sql.query("INSERT INTO synthetic_published.payments (id,family_id,amount_cents,provider,stripe_payment_intent_id) VALUES (4,4,400,'stripe','pi_históricoa')");
  await sql.query("INSERT INTO synthetic_published.subscription_attempts (id,family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,state,stripe_subscription_id,created_at_utc,updated_at_utc) VALUES (4,4,1,'test','ficticio','2025-01-01',1,2,'completed','sub_intentoa','2025-01-01','2025-01-01')");
  await assert.rejects(sql.query("INSERT INTO synthetic_published.payments (family_id,amount_cents,provider,stripe_payment_intent_id) VALUES (1,1,'stripe','pi_HistóricoA')"), e => e.errno === 1062);
  await assert.rejects(sql.query("INSERT INTO synthetic_published.subscription_attempts (family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,state,stripe_subscription_id,created_at_utc,updated_at_utc) VALUES (1,1,'t','x','2025-01-01',1,2,'completed','sub_IntentoA','2025-01-01','2025-01-01')"), e => e.errno === 1062);

  // Arrancar server/index.js sin mocks contra esta misma base, iniciar sesión y
  // atravesar el gate real de Stripe con una consulta administrativa inocua.
  const appPort = await portOf();
  const uploads = join(dir, 'proofs');
  await mkdir(uploads, { mode: 0o700 });
  let appOutput = '';
  app = spawn(process.execPath, ['server/index.js'], { cwd: new URL('..', import.meta.url), env: {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', PORT: String(appPort),
    DATABASE_URL: databaseUrl('synthetic_published'), APP_ORIGIN: `http://127.0.0.1:${appPort}`,
    SESSION_SECRET: 'secreto-puramente-sintetico-con-32-bytes', UPLOADS_DIR: uploads, PROOF_STORAGE: 'filesystem',
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.on('data', chunk => { appOutput += chunk; });
  app.stderr.on('data', chunk => { appOutput += chunk; });
  const base = `http://127.0.0.1:${appPort}`;
  let health;
  for (let i = 0; i < 100; i++) {
    if (app.exitCode !== null) break;
    try { health = await fetch(`${base}/api/health`); if (health.ok) break; } catch {}
    await sleep(100);
  }
  assert.equal(health?.status, 200, appOutput);
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ email: 'admin@example.invalid', password: 'clave-sintetica-123' }) });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const review = await fetch(`${base}/api/admin/stripe-manual/intents`, { headers: { cookie } });
  assert.equal(review.status, 200, await review.clone().text());
  assert.deepEqual((await review.json()).intents, []);
  app.kill('SIGTERM');
  await new Promise(resolve => app.once('exit', resolve));

  // Clonar solo tablas vacías del esquema publicado, sin FKs (LIKE), para
  // comprobar que un fallo en cualquiera impide también ALTER sobre las otras.
  const cloneThree = async name => sql.query(`CREATE DATABASE \`${name}\`;
    CREATE TABLE \`${name}\`.families LIKE synthetic_published.families;
    CREATE TABLE \`${name}\`.payments LIKE synthetic_published.payments;
    CREATE TABLE \`${name}\`.subscription_attempts LIKE synthetic_published.subscription_attempts`);
  const preflightNoDDL = async (name, pattern, tables = 3) => {
    const beforeColumns = await columns(name), beforeIndexes = await indexes(name);
    const result = migrate(name);
    assert.notEqual(result.status, 0, result.stdout);
    assert.doesNotMatch(result.stderr, /DDL confirma implícitamente/);
    assert.match(result.stderr, pattern);
    assert.deepEqual(await columns(name), beforeColumns);
    assert.deepEqual(await indexes(name), beforeIndexes);
    const [[count]] = await sql.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [name]);
    assert.equal(Number(count.n), tables);
  };
  for (const [name, table, col, definition] of [
    ['synthetic_wrong_family_type', 'families', 'stripe_subscription_id', 'VARCHAR(254) NULL'],
    ['synthetic_wrong_payment_null', 'payments', 'stripe_payment_intent_id', 'VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL'],
    ['synthetic_wrong_attempt_collation', 'subscription_attempts', 'stripe_subscription_id', 'VARCHAR(255) COLLATE utf8mb4_general_ci NULL'],
    ['synthetic_wrong_payment_charset', 'payments', 'stripe_payment_intent_id', 'VARCHAR(255) CHARACTER SET ascii NULL'],
    ['synthetic_wrong_attempt_comment', 'subscription_attempts', 'stripe_subscription_id', "VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL COMMENT 'unexpected'"],
    ['synthetic_wrong_family_generated', 'families', 'stripe_subscription_id', "VARCHAR(255) GENERATED ALWAYS AS ('unexpected') VIRTUAL"],
  ]) {
    await cloneThree(name);
    // MariaDB no permite convertir con MODIFY una columna ordinaria en
    // generada; la tabla aquí es una copia sintética vacía.
    if (name === 'synthetic_wrong_family_generated') {
      await sql.query(`ALTER TABLE \`${name}\`.\`${table}\` DROP COLUMN \`${col}\`, ADD COLUMN \`${col}\` ${definition}`);
    } else await sql.query(`ALTER TABLE \`${name}\`.\`${table}\` MODIFY \`${col}\` ${definition}`);
    await preflightNoDDL(name, new RegExp(`${table}\\.${col}.*antes del DDL`));
  }
  // DEFAULT literal no vacío, Unicode y comillas: conservar su valor y la
  // nulabilidad exactamente, en las tres columnas y tras dos ejecuciones.
  await cloneThree('synthetic_defaults');
  for (const [table, col] of [['families','stripe_subscription_id'], ['payments','stripe_payment_intent_id'], ['subscription_attempts','stripe_subscription_id']]) {
    await sql.query(`ALTER TABLE synthetic_defaults.\`${table}\` MODIFY \`${col}\` VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT 'id_O''Reilly_é'`);
  }
  const defaultsBefore = await columns('synthetic_defaults');
  for (let i = 0; i < 2; i++) {
    const result = migrate('synthetic_defaults');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(await columns('synthetic_defaults'), defaultsBefore.map(c => ({ ...c, COLLATION_NAME: 'utf8mb4_bin' })));
  }
  await cloneThree('synthetic_ambiguous_default');
  await sql.query('ALTER TABLE synthetic_ambiguous_default.payments MODIFY stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT 0x615c62');
  await preflightNoDDL('synthetic_ambiguous_default', /DEFAULT no literal o ambiguo/);
  await cloneThree('synthetic_default_expression');
  await sql.query("ALTER TABLE synthetic_default_expression.payments MODIFY stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL DEFAULT (CONCAT('a','b'))");
  await preflightNoDDL('synthetic_default_expression', /DEFAULT no literal o ambiguo/);
  await cloneThree('synthetic_table_check');
  await sql.query('ALTER TABLE synthetic_table_check.payments MODIFY stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL, ADD CONSTRAINT chk_synthetic CHECK (amount_cents > 0)');
  await preflightNoDDL('synthetic_table_check', /dependencias CHECK.*antes del DDL/);
  await cloneThree('synthetic_dependent_generated');
  await sql.query("ALTER TABLE synthetic_dependent_generated.families MODIFY stripe_subscription_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL, ADD COLUMN derived_id VARCHAR(255) AS (stripe_subscription_id) VIRTUAL");
  await preflightNoDDL('synthetic_dependent_generated', /columnas generadas.*antes del DDL/);
  await cloneThree('synthetic_foreign_key');
  await sql.query('CREATE TABLE synthetic_foreign_key.refers_to_family (ref VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL, FOREIGN KEY (ref) REFERENCES synthetic_foreign_key.families(stripe_subscription_id)) ENGINE=InnoDB');
  await preflightNoDDL('synthetic_foreign_key', /clave foránea.*antes del DDL/, 4);
  for (const [name, table, index, col] of [
    ['synthetic_payment_name', 'payments', 'uq_payment_intent', 'stripe_payment_intent_id'],
    ['synthetic_attempt_name', 'subscription_attempts', 'uq_subscription_attempt_subscription', 'stripe_subscription_id'],
  ]) {
    await cloneThree(name);
    await sql.query(`ALTER TABLE \`${name}\`.\`${table}\` DROP INDEX \`${index}\`, ADD KEY \`${index}\` (\`${col}\`)`);
    await preflightNoDDL(name, /índice .*incompatible/);
  }
  // Si falta UNIQUE en pagos o intentos, solo se crea tras verificar la
  // ausencia de duplicados y de un índice homónimo incompatible.
  await cloneThree('synthetic_missing_unique');
  await sql.query('ALTER TABLE synthetic_missing_unique.payments DROP INDEX uq_payment_intent; ALTER TABLE synthetic_missing_unique.subscription_attempts DROP INDEX uq_subscription_attempt_subscription');
  const restored = migrate('synthetic_missing_unique');
  assert.equal(restored.status, 0, restored.stderr || restored.stdout);
  const restoredIndexes = await indexes('synthetic_missing_unique');
  for (const [table, name, col] of [['payments','uq_payment_intent','stripe_payment_intent_id'], ['subscription_attempts','uq_subscription_attempt_subscription','stripe_subscription_id']]) {
    assert.equal(restoredIndexes.filter(r => r.TABLE_NAME === table && r.INDEX_NAME === name && r.COLUMN_NAME === col && r.NON_UNIQUE === 0 && r.SUB_PART === null).length, 1);
  }
  for (const [name, table, index, insert] of [
    ['synthetic_dup_payment', 'payments', 'uq_payment_intent', "(id,family_id,amount_cents,provider,stripe_payment_intent_id) VALUES (1,1,100,'stripe','pi_DUP'),(2,2,100,'stripe','pi_DUP ')"] ,
    ['synthetic_dup_attempt', 'subscription_attempts', 'uq_subscription_attempt_subscription', "(id,family_id,user_id,consent_version,consent_text,consented_at_utc,trial_end,session_expires_at,state,stripe_subscription_id,created_at_utc,updated_at_utc) VALUES (1,1,1,'t','x','2025-01-01',1,2,'created','sub_DUP','2025-01-01','2025-01-01'),(2,2,1,'t','x','2025-01-01',1,2,'created','sub_DUP ','2025-01-01','2025-01-01')"],
  ]) {
    await cloneThree(name);
    await sql.query(`ALTER TABLE \`${name}\`.\`${table}\` DROP INDEX \`${index}\`; INSERT INTO \`${name}\`.\`${table}\` ${insert}`);
    await preflightNoDDL(name, /valores duplicados/);
    const [[count]] = await sql.query(`SELECT COUNT(*) AS n FROM \`${name}\`.\`${table}\``);
    assert.equal(Number(count.n), 2);
  }
  await sql.query('USE synthetic_migration');

  // La familia antigua conserva exactamente sus valores y se migra dos veces;
  // se permiten NULL múltiples y los IDs que solo difieren por mayúsculas.
  const legacy = async name => {
    await sql.query(`CREATE DATABASE ${name}; CREATE TABLE ${name}.families LIKE synthetic_migration.families;
      ALTER TABLE ${name}.families DROP INDEX uq_family_stripe_subscription`);
  };
  const snapshot = async name => (await sql.query(`SELECT id,address,stripe_subscription_id FROM ${name}.families ORDER BY id`))[0];
  const preflightFailed = result => {
    assert.notEqual(result.status, 0, result.stdout);
    assert.doesNotMatch(result.stderr, /DDL confirma implícitamente/);
  };
  await legacy('synthetic_legacy');
  await sql.query(`INSERT INTO synthetic_legacy.families (id,address,stripe_subscription_id) VALUES
    (1,'A','sub_Sintetica'),(2,'B','sub_sintetica'),(3,'C',NULL),(4,'D',NULL)`);
  const before = await snapshot('synthetic_legacy');
  const legacyFirst = migrate('synthetic_legacy');
  assert.equal(legacyFirst.status, 0, legacyFirst.stderr || legacyFirst.stdout);
  const legacySecond = migrate('synthetic_legacy');
  assert.equal(legacySecond.status, 0, legacySecond.stderr || legacySecond.stdout);
  assert.deepEqual(await snapshot('synthetic_legacy'), before);
  await assert.rejects(sql.query("INSERT INTO synthetic_legacy.families (id,address,stripe_subscription_id) VALUES (5,'E','sub_Sintetica')"), error => error.errno === 1062);
  await sql.query("INSERT INTO synthetic_legacy.families (id,address,stripe_subscription_id) VALUES (6,'F',NULL)");

  await legacy('synthetic_duplicates');
  // utf8mb4_bin en MariaDB es PAD SPACE: estos dos valores colisionan también
  // al crear el UNIQUE, aunque sus bytes no sean idénticos.
  await sql.query(`INSERT INTO synthetic_duplicates.families (id,address,stripe_subscription_id) VALUES
    (1,'A','sub_duplicado'),(2,'B','sub_duplicado '),(3,'C',NULL),(4,'D',NULL)`);
  const duplicatesBefore = await snapshot('synthetic_duplicates');
  const duplicates = migrate('synthetic_duplicates');
  preflightFailed(duplicates);
  assert.match(duplicates.stderr, /valores duplicados.*stripe_subscription_id/);
  assert.doesNotMatch(duplicates.stderr, /sub_duplicado/);
  assert.deepEqual(await snapshot('synthetic_duplicates'), duplicatesBefore);
  const [[duplicatesTables]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_duplicates'");
  assert.equal(Number(duplicatesTables.n), 1);
  const [[duplicatesIndexes]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='synthetic_duplicates' AND TABLE_NAME='families' AND INDEX_NAME='uq_family_stripe_subscription'");
  assert.equal(Number(duplicatesIndexes.n), 0);

  await legacy('synthetic_equivalent');
  await sql.query('ALTER TABLE synthetic_equivalent.families ADD UNIQUE KEY uq_existing_subscription (stripe_subscription_id)');
  for (let i = 0; i < 2; i++) {
    const result = migrate('synthetic_equivalent');
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  const [equivalent] = await sql.query("SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='synthetic_equivalent' AND TABLE_NAME='families' AND COLUMN_NAME='stripe_subscription_id'");
  assert.deepEqual(equivalent.map(row => row.INDEX_NAME), ['uq_existing_subscription']);

  // Ningún homónimo incompatible se ignora, aunque exista otro UNIQUE válido.
  for (const [name, definition] of [
    ['synthetic_named_nonunique', 'KEY uq_family_stripe_subscription (stripe_subscription_id)'],
    ['synthetic_named_prefix', 'UNIQUE KEY uq_family_stripe_subscription (stripe_subscription_id(16))'],
    ['synthetic_named_composite', 'UNIQUE KEY uq_family_stripe_subscription (stripe_subscription_id,id)'],
  ]) {
    await legacy(name);
    await sql.query(`ALTER TABLE ${name}.families ADD UNIQUE KEY uq_other_sub (stripe_subscription_id), ADD ${definition}`);
    const result = migrate(name);
    preflightFailed(result);
    assert.match(result.stderr, /índice uq_family_stripe_subscription.*incompatible/);
    const [[only]] = await sql.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=?', [name]);
    assert.equal(Number(only.n), 1);
  }
  // Un prefijo o un índice compuesto con otro nombre no sustituye al UNIQUE completo.
  await legacy('synthetic_partial');
  await sql.query('ALTER TABLE synthetic_partial.families ADD UNIQUE KEY uq_prefix (stripe_subscription_id(16)), ADD UNIQUE KEY uq_composite (stripe_subscription_id,id)');
  const partial = migrate('synthetic_partial');
  assert.equal(partial.status, 0, partial.stderr || partial.stdout);
  const [[createdIndex]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA='synthetic_partial' AND TABLE_NAME='families' AND INDEX_NAME='uq_family_stripe_subscription' AND COLUMN_NAME='stripe_subscription_id' AND NON_UNIQUE=0 AND SUB_PART IS NULL");
  assert.equal(Number(createdIndex.n), 1);

  await legacy('synthetic_bad_sub_column');
  await sql.query('ALTER TABLE synthetic_bad_sub_column.families MODIFY stripe_subscription_id VARCHAR(255) COLLATE utf8mb4_general_ci NULL');
  const badSubscriptionColumn = migrate('synthetic_bad_sub_column');
  preflightFailed(badSubscriptionColumn);
  assert.match(badSubscriptionColumn.stderr, /families\.stripe_subscription_id.*utf8mb4_bin/);
  const [[unchangedCollation]] = await sql.query("SELECT COLLATION_NAME AS collation FROM information_schema.COLUMNS WHERE TABLE_SCHEMA='synthetic_bad_sub_column' AND TABLE_NAME='families' AND COLUMN_NAME='stripe_subscription_id'");
  assert.equal(unchangedCollation.collation, 'utf8mb4_general_ci');
  await sql.query(`INSERT INTO families (id,address) VALUES (1,'Ficticia');
    INSERT INTO users (id,family_id,name,email,password_hash) VALUES (1,1,'Ficticio','synthetic@example.invalid','x');
    INSERT INTO events (id,title,description,starts_at) VALUES (20,'Ficticio','','2099-01-01');
    INSERT INTO charges (id,family_id,kind,description,amount_cents,due_date) VALUES (1,1,'extra','Ficticio',100,'2099-01-01');
    INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents) VALUES (1,20,1,1,0,100);
    INSERT INTO transfer_proofs (id,family_id,user_id,original_name,stored_name,mime_type,size_bytes) VALUES
    ('00000000-0000-4000-8000-000000000001',1,1,'f',REPEAT('a',64),'application/pdf',1),
    ('00000000-0000-4000-8000-000000000002',1,1,'f',REPEAT('b',64),'application/pdf',1),
    ('00000000-0000-4000-8000-000000000003',1,1,'f',REPEAT('c',64),'application/pdf',1);`);
  await sql.execute(`INSERT INTO stripe_manual_intents
    (reference,family_id,user_id,charge_id,mode,state,created_at_utc) VALUES (?,1,1,1,'payment','needs_review','2099-01-01')`, ['B'.repeat(43)]);
  const [manualBefore] = await sql.query('SELECT * FROM stripe_manual_intents');
  for (let i = 0; i < 2; i++) {
    const result = migrate('synthetic_migration');
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  const [manualAfter] = await sql.query('SELECT * FROM stripe_manual_intents');
  assert.deepEqual(manualAfter, manualBefore);
  await sql.query('DELETE FROM stripe_manual_intents WHERE family_id=1');
  // IF NOT EXISTS no debe aceptar silenciosamente una tabla manual antigua sin
  // las garantías de unicidad, columnas y referencias del diseño.
  await sql.query('ALTER TABLE stripe_manual_intents DROP INDEX uq_manual_intent_payment_intent');
  const missingManualUnique = migrate('synthetic_migration');
  preflightFailed(missingManualUnique);
  assert.match(missingManualUnique.stderr, /UNIQUE completo.*stripe_manual_intents\.stripe_payment_intent_id/);
  await sql.query('ALTER TABLE stripe_manual_intents ADD UNIQUE KEY uq_manual_intent_payment_intent (stripe_payment_intent_id)');
  await sql.query('ALTER TABLE stripe_manual_intents MODIFY stripe_subscription_id VARCHAR(255) COLLATE utf8mb4_general_ci NULL');
  const badManualColumn = migrate('synthetic_migration');
  preflightFailed(badManualColumn);
  assert.match(badManualColumn.stderr, /columna stripe_manual_intents\.stripe_subscription_id/);
  await sql.query('ALTER TABLE stripe_manual_intents MODIFY stripe_subscription_id VARCHAR(255) COLLATE utf8mb4_bin NULL');
  await sql.query('ALTER TABLE stripe_manual_intents DROP FOREIGN KEY fk_manual_intent_user');
  const missingManualFK = migrate('synthetic_migration');
  preflightFailed(missingManualFK);
  assert.match(missingManualFK.stderr, /claves foráneas.*stripe_manual_intents/);
  await sql.query('ALTER TABLE stripe_manual_intents ADD CONSTRAINT fk_manual_intent_user FOREIGN KEY (user_id) REFERENCES users(id)');
  await sql.query("INSERT INTO families (id,address) VALUES (2,'Otra ficticia')");
  await sql.execute(`INSERT INTO stripe_manual_intents
    (reference,family_id,user_id,charge_id,mode,state,created_at_utc) VALUES (?,2,1,1,'payment','needs_review','2099-01-01')`, ['A'.repeat(43)]);
  const wrongFamily = migrate('synthetic_migration');
  preflightFailed(wrongFamily);
  assert.match(wrongFamily.stderr, /filas inválidas.*stripe_manual_intents/);
  const [[preservedIntent]] = await sql.query('SELECT COUNT(*) AS n FROM stripe_manual_intents WHERE family_id=2 AND charge_id=1');
  assert.equal(Number(preservedIntent.n), 1);
  await sql.query('DELETE FROM stripe_manual_intents WHERE family_id=2');
  await sql.query('SET SESSION foreign_key_checks=0');
  await sql.execute(`INSERT INTO stripe_manual_intents
    (reference,family_id,user_id,charge_id,mode,state,created_at_utc) VALUES (?,1,999,1,'payment','needs_review','2099-01-01')`, ['C'.repeat(43)]);
  await sql.query('SET SESSION foreign_key_checks=1');
  const orphanManual = migrate('synthetic_migration');
  preflightFailed(orphanManual);
  assert.match(orphanManual.stderr, /referencias huérfanas.*stripe_manual_intents/);
  const [[preservedOrphan]] = await sql.query('SELECT COUNT(*) AS n FROM stripe_manual_intents WHERE user_id=999');
  assert.equal(Number(preservedOrphan.n), 1);
  await sql.query('DELETE FROM stripe_manual_intents WHERE user_id=999');

  const insert = (proof, charge, order) => sql.execute('INSERT INTO transfer_proof_payment_links (proof_id,family_id,charge_id,ticket_order_id) VALUES (?,1,?,?)', [proof, charge, order]);
  const ids = [1, 2, 3].map(n => `00000000-0000-4000-8000-00000000000${n}`);
  await assert.rejects(insert(ids[0], null, null), error => error.errno === 4025);
  await assert.rejects(insert(ids[0], 1, 1), error => error.errno === 4025);
  await insert(ids[0], 1, null);
  await insert(ids[1], null, 1);
  await sql.query('CREATE DATABASE synthetic_disabled; SET GLOBAL check_constraint_checks=0');
  try {
    const disabled = migrate('synthetic_disabled');
    assert.notEqual(disabled.status, 0);
    assert.match(disabled.stderr, /check_constraint_checks.*desactivado/);
    const [[r]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_disabled'");
    assert.equal(Number(r.n), 0, 'el preflight no ejecuta DDL con CHECK desactivado');
  } finally { await sql.query('SET GLOBAL check_constraint_checks=1'); }
  await sql.query('CREATE DATABASE synthetic_fk_disabled; SET GLOBAL foreign_key_checks=0');
  try {
    const disabledFK = migrate('synthetic_fk_disabled');
    assert.notEqual(disabledFK.status, 0);
    assert.match(disabledFK.stderr, /foreign_key_checks.*desactivado/);
    const [[r]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_fk_disabled'");
    assert.equal(Number(r.n), 0);
  } finally { await sql.query('SET GLOBAL foreign_key_checks=1'); }
  await sql.query('CREATE DATABASE synthetic_bad_engine; CREATE TABLE synthetic_bad_engine.manual_bank_references (id INT) ENGINE=MyISAM');
  const badEngine = migrate('synthetic_bad_engine');
  assert.notEqual(badEngine.status, 0);
  assert.match(badEngine.stderr, /manual_bank_references.*InnoDB/);
  const [[r]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_bad_engine'");
  assert.equal(Number(r.n), 1);
  await sql.query('CREATE DATABASE synthetic_bad_manual_engine; CREATE TABLE synthetic_bad_manual_engine.stripe_manual_intents (id INT) ENGINE=MyISAM');
  const badManualEngine = migrate('synthetic_bad_manual_engine');
  preflightFailed(badManualEngine);
  assert.match(badManualEngine.stderr, /stripe_manual_intents.*InnoDB/);
  const [[manualEngineTables]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_bad_manual_engine'");
  assert.equal(Number(manualEngineTables.n), 1);
  await sql.query('CREATE DATABASE synthetic_bad_parent; CREATE TABLE synthetic_bad_parent.families (id BIGINT NOT NULL PRIMARY KEY) ENGINE=InnoDB');
  const badParent = migrate('synthetic_bad_parent');
  assert.notEqual(badParent.status, 0);
  assert.match(badParent.stderr, /columna referenciada families.id/);
  const [[parentTables]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_bad_parent'");
  assert.equal(Number(parentTables.n), 1);
  await sql.query('CREATE DATABASE synthetic_bad_bank; CREATE TABLE synthetic_bad_bank.manual_bank_references (reference_hash VARBINARY(32) NOT NULL PRIMARY KEY) ENGINE=InnoDB');
  const badBank = migrate('synthetic_bad_bank');
  assert.notEqual(badBank.status, 0);
  assert.match(badBank.stderr, /reference_hash BINARY\(32\)/);
  const [[bankTables]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA='synthetic_bad_bank'");
  assert.equal(Number(bankTables.n), 1);
  await sql.query('ALTER TABLE transfer_proof_payment_links DROP CONSTRAINT chk_proof_link_exactly_one, ADD CONSTRAINT chk_proof_link_exactly_one CHECK (charge_id IS NULL OR ticket_order_id IS NULL)');
  const badCheck = migrate('synthetic_migration');
  assert.notEqual(badCheck.status, 0);
  assert.match(badCheck.stderr, /CHECK.*no expresa exactamente un destino/);
  assert.doesNotMatch(badCheck.stderr, /DDL confirma/);
  await sql.query(`ALTER TABLE transfer_proof_payment_links DROP CONSTRAINT chk_proof_link_exactly_one, ADD CONSTRAINT chk_proof_link_exactly_one CHECK ${correct}`);
  await sql.query('SET SESSION check_constraint_checks=0');
  await insert(ids[2], null, null);
  await sql.query('SET SESSION check_constraint_checks=1');
  const invalid = migrate('synthetic_migration');
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /filas inválidas/);
  await sql.execute('DELETE FROM transfer_proof_payment_links WHERE proof_id=?', [ids[2]]);
  await sql.query('SET SESSION foreign_key_checks=0');
  await insert(ids[2], 999, null);
  await sql.query('SET SESSION foreign_key_checks=1');
  const orphan = migrate('synthetic_migration');
  assert.notEqual(orphan.status, 0);
  assert.match(orphan.stderr, /referencias huérfanas/);
  await sql.execute('DELETE FROM transfer_proof_payment_links WHERE proof_id=?', [ids[2]]);
  await sql.query(`CREATE DATABASE synthetic_other;
    CREATE TABLE synthetic_other.charges (id BIGINT UNSIGNED NOT NULL, family_id BIGINT UNSIGNED NOT NULL, PRIMARY KEY(id, family_id)) ENGINE=InnoDB;
    INSERT INTO synthetic_other.charges VALUES (1,1);
    ALTER TABLE transfer_proof_payment_links DROP FOREIGN KEY fk_proof_link_charge;
    ALTER TABLE transfer_proof_payment_links ADD CONSTRAINT fk_proof_link_charge FOREIGN KEY (charge_id, family_id) REFERENCES synthetic_other.charges(id, family_id)`);
  const otherSchema = migrate('synthetic_migration');
  assert.notEqual(otherSchema.status, 0);
  assert.match(otherSchema.stderr, /clave foránea segura.*charges/);
  await sql.query('ALTER TABLE transfer_proof_payment_links DROP FOREIGN KEY fk_proof_link_charge');
  const missingFK = migrate('synthetic_migration');
  assert.notEqual(missingFK.status, 0);
  assert.match(missingFK.stderr, /clave foránea segura.*charges/);
});

// Prueba aislada de los dos bloques añadidos al migrador. La instrumentación
// prohíbe DDL en los rechazos: comparar solo las tablas no detectaría un CREATE
// IF NOT EXISTS inocuo que ya se hubiera enviado al servidor.
test('CSV y checkout: preflight sin DDL, recuperación parcial y postflight estricto',
  { skip: !available && 'MariaDB no está instalado', timeout: 150000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'migrate-new-blocks-'));
    const socket = join(dir, 'mysql.sock');
    const env = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: dir, TMPDIR: dir, LANG: 'C', TZ: 'UTC', NODE_ENV: 'test' };
    let server, sql;
    t.after(async () => {
      if (sql) await sql.end().catch(() => {});
      if (server && server.exitCode === null && server.signalCode === null) {
        server.kill('SIGTERM');
        await Promise.race([new Promise(resolve => server.once('exit', resolve)), sleep(5000)]);
        if (server.exitCode === null && server.signalCode === null) {
          server.kill('SIGKILL');
          await new Promise(resolve => server.once('exit', resolve));
        }
      }
      await rm(dir, { recursive: true, force: true });
    });
    const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`,
      '--auth-root-authentication-method=normal', '--skip-test-db'], { env, encoding: 'utf8', timeout: 40000 });
    assert.equal(init.status, 0, init.stderr || init.stdout);
    server = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${socket}`,
      `--pid-file=${join(dir, 'mysql.pid')}`, `--log-error=${join(dir, 'mysql.log')}`,
      '--skip-networking', '--skip-log-bin', '--innodb-buffer-pool-size=32M'], { env, stdio: 'ignore' });
    let last;
    for (let i = 0; i < 200; i++) {
      if (server.exitCode !== null || server.signalCode !== null) break;
      try { sql = await mysql.createConnection({ socketPath: socket, user: 'root', dateStrings: true }); break; }
      catch (error) { last = error; await sleep(50); }
    }
    assert.ok(sql, `No arrancó MariaDB privada: ${last?.message}`);
    const [[identity]] = await sql.query('SELECT @@datadir AS datadir, @@socket AS socket');
    assert.equal(identity.datadir.replace(/\/$/, ''), dir);
    assert.equal(identity.socket, socket);
    const migrate = (database, preload) => spawnSync(process.execPath,
      [...(preload ? ['--require', preload] : []), 'scripts/migrate.js'], {
        cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30000,
        env: { ...env, DATABASE_URL: `mysql://root@localhost/${database}?socketPath=${encodeURIComponent(socket)}` },
      });
    const mysqlPath = createRequire(import.meta.url).resolve('mysql2/promise');
    const preload = async (name, code) => {
      const file = join(dir, `${name}.cjs`);
      await writeFile(file, `
const mysql = require(${JSON.stringify(mysqlPath)});
const createPool = mysql.createPool;
mysql.createPool = function (...args) {
  const pool = createPool.apply(this, args);
  const getConnection = pool.getConnection.bind(pool);
  pool.getConnection = async function (...args) {
    const connection = await getConnection(...args);
    const query = connection.query.bind(connection);
    const execute = connection.execute.bind(connection);
    ${code}
    return connection;
  };
  return pool;
};
`);
      return file;
    };
    const prohibitDdl = await preload('prohibit-ddl', `
for (const [method, original] of [['query', query], ['execute', execute]]) {
  connection[method] = async function (sql, ...args) {
    if (typeof sql === 'string' && /^\\s*(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\\b/i.test(sql))
      throw new Error('DDL_PROHIBIDO_EN_PREFLIGHT');
    return original(sql, ...args);
  };
}`);
    const snapshot = async () => {
      const [names] = await sql.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME');
      const ddl = {};
      for (const { name } of names) {
        const [rows] = await sql.query(`SHOW CREATE TABLE \`${name}\``);
        ddl[name] = rows[0]['Create Table'];
      }
      const rows = {};
      for (const name of ['family_csv_import_guard', 'family_csv_import_batches', 'event_card_pi_locks', 'families', 'users', 'events', 'app_migrations']) {
        rows[name] = (await sql.query(`SELECT * FROM \`${name}\``))[0];
      }
      return { ddl, rows };
    };
    const rejectsBeforeDdl = async pattern => {
      const before = await snapshot();
      const result = migrate('new_blocks_partial', prohibitDdl);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, pattern);
      assert.doesNotMatch(result.stderr, /DDL_PROHIBIDO_EN_PREFLIGHT|DDL confirma implícitamente|DDL ya ejecutado/);
      assert.deepEqual(await snapshot(), before, 'no debe cambiar ni definiciones ni filas');
    };

    await sql.query('CREATE DATABASE new_blocks_partial');
    await sql.query('USE new_blocks_partial');
    const { assertEventCardOwnSchema } = await import('../server/lib/event-card-schema.js');
    const { inspectFamilyCsvImportSchema } = await import('../server/lib/family-csv-import.js');
    assert.equal((await assertEventCardOwnSchema(sql, { allowMissing: true })).missing.length, 4);
    assert.deepEqual(await inspectFamilyCsvImportSchema(sql, { requireAll: false }), { present: [] });
    await assert.rejects(assertEventCardOwnSchema(sql), /tabla ausente/);
    await assert.rejects(inspectFamilyCsvImportSchema(sql, { requireAll: true }), /faltan tablas/);
    const first = migrate('new_blocks_partial');
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.deepEqual((await sql.query('SELECT id FROM family_csv_import_guard'))[0], [{ id: 1 }]);
    await sql.query("INSERT INTO families (id,address) VALUES (71,'Familia sintética')");
    await sql.query("INSERT INTO users (id,family_id,name,email,password_hash,role) VALUES (71,71,'Admin sintético','admin71@example.invalid','x','admin')");
    await sql.query("INSERT INTO family_csv_import_batches (request_id,admin_id,payload_hash) VALUES ('00000000-0000-4000-8000-000000000071',71,REPEAT('a',64))");
    await sql.query("INSERT INTO event_card_pi_locks (payment_intent_id) VALUES ('pi_SINTETICO')");
    await sql.query('DROP TABLE family_csv_import_items');
    await sql.query('DROP TABLE event_card_webhook_events');
    await sql.query('DELETE FROM family_csv_import_guard');
    assert.deepEqual((await assertEventCardOwnSchema(sql, { allowMissing: true })).missing, ['event_card_webhook_events']);
    assert.deepEqual((await inspectFamilyCsvImportSchema(sql, { requireAll: false })).present,
      ['family_csv_import_batches', 'family_csv_import_guard']);
    await assert.rejects(assertEventCardOwnSchema(sql), /tabla ausente/);
    await assert.rejects(inspectFamilyCsvImportSchema(sql, { requireAll: true }), /faltan tablas/);

    // Aun con tablas faltantes, validar todas las ya existentes antes del DDL.
    await sql.query('ALTER TABLE event_card_pi_locks MODIFY payment_intent_id VARCHAR(254) CHARACTER SET ascii COLLATE ascii_bin NOT NULL');
    await rejectsBeforeDdl(/Esquema de entradas incompatible: event_card_pi_locks/);
    await sql.query('ALTER TABLE event_card_pi_locks MODIFY payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL');
    await sql.query('ALTER TABLE family_csv_import_batches ADD COLUMN unexpected INT NULL');
    await rejectsBeforeDdl(/Esquema de importación CSV incompatible: family_csv_import_batches/);
    await sql.query('ALTER TABLE family_csv_import_batches DROP COLUMN unexpected');
    await sql.query('INSERT INTO family_csv_import_guard (id) VALUES (2)');
    await rejectsBeforeDdl(/Esquema de importación CSV incompatible: control/);
    await sql.query('INSERT INTO family_csv_import_guard (id) VALUES (1)');
    await rejectsBeforeDdl(/Esquema de importación CSV incompatible: control/);
    await sql.query('DELETE FROM family_csv_import_guard');

    const fixed = migrate('new_blocks_partial');
    assert.equal(fixed.status, 0, fixed.stderr || fixed.stdout);
    assert.deepEqual((await sql.query('SELECT id FROM family_csv_import_guard'))[0], [{ id: 1 }]);
    assert.deepEqual(await assertEventCardOwnSchema(sql), { missing: [] });
    assert.equal((await inspectFamilyCsvImportSchema(sql, { requireAll: true })).present.length, 3);
    const recovered = await snapshot();
    assert.deepEqual(recovered.rows.event_card_pi_locks, [{ payment_intent_id: 'pi_SINTETICO' }]);
    assert.equal(recovered.rows.family_csv_import_batches.length, 1);
    const repeat = migrate('new_blocks_partial');
    assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout);
    assert.deepEqual(await snapshot(), recovered, 'repetir conserva tablas y datos');

    // Simular una alteración de solo lectura de metadatos o la pérdida de la
    // fila guard después de los CREATE: ambos postflights deben detener el seed.
    const invalidCardPostflight = await preload('postflight-card', `
let created = false;
connection.query = async function (sql, ...args) {
  const result = await query(sql, ...args);
  if (typeof sql === 'string' && /^CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+event_card_webhook_events\\b/i.test(sql)) created = true;
  return result;
};
connection.execute = async function (sql, ...args) {
  const result = await execute(sql, ...args);
  if (created && typeof sql === 'string' && sql.includes('information_schema.COLUMNS') && args[0]?.[0] === 'event_card_pi_locks')
    result[0][0].COLUMN_TYPE = 'varchar(254)';
  return result;
};`);
    const invalidGuardPostflight = await preload('postflight-guard', `
connection.query = async function (sql, ...args) {
  const result = await query(sql, ...args);
  if (typeof sql === 'string' && /^INSERT\\s+INTO\\s+family_csv_import_guard\\b/i.test(sql))
    await query('DELETE FROM family_csv_import_guard');
  return result;
};`);
    for (const [name, hook, pattern] of [
      ['new_blocks_bad_card_post', invalidCardPostflight, /Esquema de entradas incompatible: event_card_pi_locks/],
      ['new_blocks_bad_guard_post', invalidGuardPostflight, /Esquema de importación CSV incompatible: control/],
    ]) {
      await sql.query(`CREATE DATABASE \`${name}\``);
      const result = migrate(name, hook);
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, pattern);
      assert.match(result.stderr, /DDL ya ejecutado/);
      const [[mark]] = await sql.query(`SELECT COUNT(*) AS n FROM \`${name}\`.app_migrations`);
      assert.equal(Number(mark.n), 0, 'el seed no debe ejecutarse tras fallar postflight');
      const [[event]] = await sql.query(`SELECT COUNT(*) AS n FROM \`${name}\`.events`);
      assert.equal(Number(event.n), 0);
    }
  });
