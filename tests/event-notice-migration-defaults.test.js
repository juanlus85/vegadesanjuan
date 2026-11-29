import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import mysql from 'mysql2/promise';
import { verifySchema } from '../scripts/migrate.js';

// Información de esquema simulada para cubrir también el formato de MySQL 8,
// independientemente de que en la máquina de pruebas solo haya MariaDB.
function noticeMetadata(table, changes = {}) {
  const column = (name, type, nullable = 'NO', extra = '', default_value = null, collation = null) =>
    ({ name, type, nullable, extra, default_value, collation });
  const bigint = 'bigint unsigned';
  const definition = {
    event_notification_templates: {
      columns: [column('event_id', bigint), column('pending_text', 'text'), column('confirmed_text', 'text'),
        column('updated_at', 'datetime', 'NO', 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP')],
      pk: 'event_id', fks: [['event_id', 'events']],
    },
    event_ticket_deliveries: {
      // La aplicación pasa delivered explícitamente: no se impone su DEFAULT.
      columns: [column('order_id', bigint), column('delivered', 'tinyint(1)', 'NO', '', '1'),
        column('delivered_at', 'datetime', 'YES'), column('delivered_by', bigint, 'YES')],
      pk: 'order_id', fks: [['order_id', 'ticket_orders'], ['delivered_by', 'users']],
    },
    event_notice_outbox: {
      columns: [column('id', bigint, 'NO', 'auto_increment'), column('event_id', bigint),
        column('order_id', bigint), column('family_id', bigint), column('recipient_user_id', bigint, 'YES'),
        column('kind', "enum('pending','confirmed')"), column('recipient_role', "enum('member','organization')"),
        column('recipient_key', 'varchar(80)', 'NO', '', null, 'ascii_bin'), column('recipient_email', 'varchar(254)', 'YES'),
        column('subject', 'varchar(100)'), column('body', 'mediumtext'),
        column('state', "enum('queued','sending','accepted','rejected','unknown','needs_review','superseded')"),
        column('reason', 'varchar(64)', 'YES', '', null, 'ascii_bin'), column('attempts', 'int unsigned', 'NO', '', '0'),
        column('created_at', 'datetime', 'NO', 'DEFAULT_GENERATED', 'CURRENT_TIMESTAMP'),
        column('claimed_at', 'datetime', 'YES'), column('completed_at', 'datetime', 'YES')],
      pk: 'id', fks: [['event_id', 'events'], ['order_id', 'ticket_orders'], ['family_id', 'families'], ['recipient_user_id', 'users']],
    },
  }[table];
  assert.ok(definition);
  for (const [name, change] of Object.entries(changes)) {
    const c = definition.columns.find(item => item.name === name);
    assert.ok(c, name);
    Object.assign(c, change);
  }
  const index = (name, columns) => columns.map((column_name, i) =>
    ({ name, column_name, seq: i + 1, non_unique: 0, sub_part: null }));
  return {
    async query(sql) {
      if (sql.includes('information_schema.TABLES')) return [[{ name: table, type: 'BASE TABLE', engine: 'InnoDB' }]];
      if (sql.includes('information_schema.COLUMNS')) return [definition.columns];
      if (sql.includes('information_schema.STATISTICS')) return [[...index('PRIMARY', [definition.pk]),
        ...(table === 'event_notice_outbox' ? index('recipient_unique', ['order_id', 'kind', 'recipient_key']) : [])]];
      if (sql.includes('information_schema.KEY_COLUMN_USAGE')) return [definition.fks.map(([column_name, parent_table]) => ({
        column_name, parent_table, parent_column: 'id', parent_schema: 'synthetic', current_schema: 'synthetic',
        position: 1, update_rule: 'RESTRICT', delete_rule: 'RESTRICT',
      }))];
      if (sql.includes('FROM event_notice_outbox n')) return [[]];
      throw new Error(`Consulta inesperada: ${sql}`);
    },
  };
}

const outbox = 'event_notice_outbox';
const templates = 'event_notification_templates';
const inspect = (table, changes = {}, isMaria = false) => verifySchema(noticeMetadata(table, changes), isMaria, [table]);

test('metadatos MySQL/MariaDB: timestamp de precisión cero, NULL y DEFAULT_GENERATED', async () => {
  for (const value of ['CURRENT_TIMESTAMP', 'current_timestamp()', 'CURRENT_TIMESTAMP(0)', 'current_timestamp( 0 )']) {
    await inspect(templates, { updated_at: { default_value: value, extra: 'DEFAULT_GENERATED ON UPDATE CURRENT_TIMESTAMP(0)' } });
    await inspect(outbox, { created_at: { default_value: value, extra: 'DEFAULT_GENERATED' } });
  }
  await inspect(templates, { updated_at: { default_value: 'current_timestamp()', extra: 'on update current_timestamp()' } }, true);
  await inspect(outbox, { attempts: { default_value: 0 }, claimed_at: { default_value: 'NULL' }, completed_at: { default_value: 'NULL' } }, true);
  await inspect(templates, { updated_at: { type: 'datetime(0)' } });
  await inspect(outbox, { created_at: { type: 'datetime(0)' }, claimed_at: { type: 'datetime(0)' }, completed_at: { type: 'datetime(0)' } });
  await inspect('event_ticket_deliveries');
});

test('rechaza DEFAULT ausente, distinto o con precisión incompatible y ON UPDATE incorrecto', async () => {
  for (const value of [null, undefined, '1', '-0', "'0'", '(0)']) {
    await assert.rejects(inspect(outbox, { attempts: { default_value: value } }), /DEFAULT de event_notice_outbox\.attempts/);
  }
  for (const value of [null, undefined, 'NULL', '2020-01-01 00:00:00', 'NOW()', 'CURRENT_TIMESTAMP(1)', 'CURRENT_TIMESTAMP(6)', 'CURRENT_TIMESTAMP + INTERVAL 1 DAY', "'current_timestamp()'"]) {
    await assert.rejects(inspect(outbox, { created_at: { default_value: value } }), /DEFAULT de event_notice_outbox\.created_at/);
    await assert.rejects(inspect(templates, { updated_at: { default_value: value } }), /DEFAULT de event_notification_templates\.updated_at/);
  }
  for (const extra of ['', 'DEFAULT_GENERATED', 'on update NOW()', 'on update current_timestamp(3)']) {
    await assert.rejects(inspect(templates, { updated_at: { extra } }), /ON UPDATE CURRENT_TIMESTAMP/);
  }
  await assert.rejects(inspect(outbox, { created_at: { extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP' } }), /sin ON UPDATE/);
  for (const name of ['claimed_at', 'completed_at']) {
    for (const default_value of [undefined, 'NULL', '2020-01-01 00:00:00', 'CURRENT_TIMESTAMP']) {
      await assert.rejects(inspect(outbox, { [name]: { default_value } }), new RegExp(`DEFAULT de event_notice_outbox\\.${name}`));
    }
    await assert.rejects(inspect(outbox, { [name]: { extra: 'on update current_timestamp()' } }), /sin ON UPDATE/);
  }
  await assert.rejects(inspect(outbox, { created_at: { type: 'datetime(6)' } }), /columna event_notice_outbox\.created_at/);
  await assert.rejects(inspect(templates, { updated_at: { type: 'datetime(1)' } }), /columna event_notification_templates\.updated_at/);
  await assert.rejects(inspect(outbox, { created_at: { extra: 'VIRTUAL GENERATED' } }), /columna event_notice_outbox\.created_at/);
});

// La prueba crea su propio servidor y directorio, solo en loopback. No consulta
// DATABASE_URL existente, no arranca la aplicación ni usa SMTP, Stripe o pagos.
const available = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db'], { stdio: 'ignore' }).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const portOf = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});

test('MariaDB efímera: repetición, defaults efectivos y rechazo antes de cualquier DDL',
  { skip: !available && 'MariaDB no está instalado', timeout: 120000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'event-notice-defaults-'));
    const port = await portOf();
    let proc, sql;
    t.after(async () => {
      if (sql) await sql.end().catch(() => {});
      if (proc && proc.exitCode === null) {
        proc.kill('SIGTERM');
        await Promise.race([new Promise(resolve => proc.once('exit', resolve)), sleep(5000)]);
        if (proc.exitCode === null) {
          proc.kill('SIGKILL');
          await new Promise(resolve => proc.once('exit', resolve));
        }
      }
      await rm(dir, { recursive: true, force: true });
    });
    const init = spawnSync('mariadb-install-db', ['--no-defaults', `--datadir=${dir}`,
      '--auth-root-authentication-method=normal', '--skip-test-db'], { encoding: 'utf8', timeout: 40000 });
    assert.equal(init.status, 0, init.stderr || init.stdout);
    proc = spawn('mariadbd', ['--no-defaults', `--datadir=${dir}`, `--socket=${dir}/mysql.sock`,
      `--pid-file=${dir}/mysql.pid`, `--log-error=${dir}/mysql.log`, `--port=${port}`,
      '--bind-address=127.0.0.1', '--skip-grant-tables', '--skip-log-bin'], { stdio: 'ignore' });
    let lastError;
    for (let i = 0; i < 150; i++) {
      if (proc.exitCode !== null) break;
      try {
        sql = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', dateStrings: true });
        break;
      } catch (error) { lastError = error; await sleep(100); }
    }
    assert.ok(sql, `No arrancó MariaDB efímera: ${lastError?.message}`);
    await sql.query('CREATE DATABASE notice_defaults');
    await sql.query('USE notice_defaults');
    const migrate = () => spawnSync(process.execPath, ['scripts/migrate.js'], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test',
        DATABASE_URL: `mysql://root@127.0.0.1:${port}/notice_defaults` },
    });
    for (let i = 0; i < 2; i++) {
      const result = migrate();
      assert.equal(result.status, 0, result.stderr || result.stdout || result.error?.message);
    }
    const [names] = await sql.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()');
    const tableNames = names.map(row => row.name);
    await verifySchema(sql, true, tableNames, true);
    // También se verifica el camino post-DDL: alterar solo los metadatos de
    // lectura no cambia la BD, pero debe hacer fallar requireAll=true.
    for (const [table, column, change] of [
      [outbox, 'attempts', { default_value: null }], [outbox, 'created_at', { default_value: null }],
      [outbox, 'claimed_at', { default_value: 'current_timestamp()' }], [outbox, 'completed_at', { default_value: 'current_timestamp()' }],
      [templates, 'updated_at', { default_value: null }], [templates, 'updated_at', { extra: '' }],
    ]) {
      const alteredMetadata = { async query(statement, params) {
        const [rows, fields] = await sql.query(statement, params);
        if (statement.includes('COLUMN_DEFAULT AS default_value') && params?.[0] === table) {
          Object.assign(rows.find(row => row.name === column), change);
        }
        return [rows, fields];
      } };
      await assert.rejects(verifySchema(alteredMetadata, true, tableNames, true), new RegExp(`DEFAULT de ${table}\\.${column}`));
    }

    // Solo filas ficticias; la hora se fija en esta sesión para comprobar la
    // semántica real, sin depender del reloj o zona horaria de la máquina.
    await sql.query("SET SESSION time_zone = '+00:00'");
    const instant = 1893456000;
    await sql.query('SET timestamp = ?', [instant]);
    const [[clock]] = await sql.query("SELECT DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS at", [instant]);
    const [[event]] = await sql.query("SELECT id FROM events WHERE title='Cartero Real'");
    assert.ok(event);
    await sql.query("INSERT INTO families (id,address) VALUES (1,'Familia ficticia')");
    await sql.query('INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents) VALUES (1,?,1,1,0,0)', [event.id]);
    await sql.query("INSERT INTO event_notification_templates (event_id,pending_text,confirmed_text) VALUES (?,'Pendiente ficticio','Confirmado ficticio')", [event.id]);
    await sql.query(`INSERT INTO event_notice_outbox
      (event_id,order_id,family_id,recipient_user_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state,reason)
      VALUES (?,1,1,NULL,'pending','member','member',NULL,'Asunto ficticio','Mensaje ficticio','queued',NULL)`, [event.id]);
    const [[created]] = await sql.query('SELECT attempts, created_at, claimed_at, completed_at FROM event_notice_outbox');
    assert.deepEqual(created, { attempts: 0, created_at: clock.at, claimed_at: null, completed_at: null });
    const [[template]] = await sql.query('SELECT updated_at FROM event_notification_templates');
    assert.equal(template.updated_at, clock.at);
    await sql.query('SET timestamp = ?', [instant + 60]);
    const [[nextClock]] = await sql.query("SELECT DATE_FORMAT(FROM_UNIXTIME(?), '%Y-%m-%d %H:%i:%s') AS at", [instant + 60]);
    await sql.query("UPDATE event_notification_templates SET pending_text='Texto ficticio modificado' WHERE event_id=?", [event.id]);
    assert.equal((await sql.query('SELECT updated_at FROM event_notification_templates'))[0][0].updated_at, nextClock.at);
    await sql.query("UPDATE event_notice_outbox SET state='needs_review' WHERE order_id=1");
    assert.deepEqual((await sql.query('SELECT attempts, created_at, claimed_at, completed_at FROM event_notice_outbox'))[0][0], created);
    await sql.query('SET timestamp = DEFAULT');
    const repeat = migrate();
    assert.equal(repeat.status, 0, repeat.stderr || repeat.stdout || repeat.error?.message);
    assert.deepEqual((await sql.query('SELECT attempts, created_at, claimed_at, completed_at FROM event_notice_outbox'))[0][0], created);

    // Falta una tabla que el migrador intentaría crear: ante cada incompatibilidad
    // debe seguir ausente y ningún DDL puede alterar las tablas ya existentes.
    await sql.query('DROP TABLE event_ticket_deliveries');
    const snapshot = async () => {
      const [tables] = await sql.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME');
      const [columns] = await sql.query(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,EXTRA
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION`);
      const [notices] = await sql.query('SELECT * FROM event_notice_outbox ORDER BY id');
      const [settings] = await sql.query('SELECT * FROM event_notification_templates ORDER BY event_id');
      return { tables, columns, notices, settings };
    };
    const cases = [
      ['event_notice_outbox.attempts', 'ALTER TABLE event_notice_outbox ALTER COLUMN attempts DROP DEFAULT', 'ALTER TABLE event_notice_outbox ALTER COLUMN attempts SET DEFAULT 0'],
      ['event_notice_outbox.attempts', 'ALTER TABLE event_notice_outbox ALTER COLUMN attempts SET DEFAULT 1', 'ALTER TABLE event_notice_outbox ALTER COLUMN attempts SET DEFAULT 0'],
      ['event_notice_outbox.created_at', 'ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL', 'ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
      ['event_notice_outbox.created_at', "ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL DEFAULT '2000-01-01 00:00:00'", 'ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
      ['event_notice_outbox.created_at', 'ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP', 'ALTER TABLE event_notice_outbox MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP'],
      ['event_notice_outbox.claimed_at', 'ALTER TABLE event_notice_outbox MODIFY claimed_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP', 'ALTER TABLE event_notice_outbox MODIFY claimed_at DATETIME NULL'],
      ['event_notice_outbox.completed_at', "ALTER TABLE event_notice_outbox MODIFY completed_at DATETIME NULL DEFAULT '2000-01-01 00:00:00'", 'ALTER TABLE event_notice_outbox MODIFY completed_at DATETIME NULL'],
      ['event_notification_templates.updated_at', 'ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL ON UPDATE CURRENT_TIMESTAMP', 'ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ['event_notification_templates.updated_at', 'ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP', 'ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
      ['event_notification_templates.updated_at', "ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL DEFAULT '2000-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP", 'ALTER TABLE event_notification_templates MODIFY updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'],
    ];
    for (const [label, breakSchema, restoreSchema] of cases) {
      await sql.query(breakSchema);
      const before = await snapshot();
      const result = migrate();
      const [table, column] = label.split('.');
      const metadata = before.columns.find(c => c.TABLE_NAME === table && c.COLUMN_NAME === column);
      assert.notEqual(result.status, 0, `${label}: ${breakSchema}\n${JSON.stringify(metadata)}\n${result.stderr}`);
      assert.match(result.stderr, new RegExp(`DEFAULT de ${label.replace('.', '\\.')}`), label);
      assert.doesNotMatch(result.stderr, /DDL confirma implícitamente|DDL ya ejecutado/, label);
      assert.deepEqual(await snapshot(), before, label);
      assert.ok(!before.tables.some(row => row.name === 'event_ticket_deliveries'), label);
      await sql.query(restoreSchema);
    }
    const repaired = migrate();
    assert.equal(repaired.status, 0, repaired.stderr || repaired.stdout || repaired.error?.message);
    assert.deepEqual((await sql.query('SELECT attempts, created_at, claimed_at, completed_at FROM event_notice_outbox'))[0][0], created);
    const [[delivery]] = await sql.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='event_ticket_deliveries'");
    assert.equal(Number(delivery.n), 1);
  });
