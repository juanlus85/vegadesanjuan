import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import express from 'express';

// Ninguna conexión TCP, MySQL ni Stripe: solo HTTP sobre sockets Unix privados
// del propio test y todos los métodos de pool usados se sustituyen.
const allowedSockets = new Set();
const originalNet = {};
for (const method of ['connect', 'createConnection']) {
  originalNet[method] = net[method];
  net[method] = function (...args) {
    const target = typeof args[0] === 'string' ? args[0] : args[0]?.path;
    if (!allowedSockets.has(target)) throw new Error('Conexión externa prohibida en el test');
    return originalNet[method].apply(this, args);
  };
}
test.after(() => { for (const method of Object.keys(originalNet)) net[method] = originalNet[method]; });
process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/stripe_manual_synthetic';
process.env.APP_ORIGIN = 'http://localhost:3333';
const { default: db } = await import('../server/lib/db.js');
const { checkOrigin } = await import('../server/lib/auth.js');
const { createManualStripeIntentRouter, MANUAL_SUBSCRIPTION_CONSENT_VERSION, MANUAL_SUBSCRIPTION_CONSENT_TEXT } = await import('../server/routes/manual-stripe-intents.js');
const path = '/member/stripe-manual/intents/v2';
const defaultBody = { chargeId: 101, mode: 'payment', consent: false };
const secretText = 'PAYLOAD PRIVADO NO REGISTRAR';
const err = code => Object.assign(new Error(secretText), { code });

function fakeDb() {
  let state = {
    families: [{ id: 1, status: 'active', stripe_subscription_id: null }, { id: 2, status: 'active', stripe_subscription_id: null }],
    users: [{ id: 11, family_id: 1, role: 'member', active: 1 }, { id: 12, family_id: 1, role: 'member', active: 1 }, { id: 22, family_id: 2, role: 'member', active: 1 }],
    charges: [{ id: 101, family_id: 1, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000, due_date_iso: '2027-01-01' },
      { id: 102, family_id: 1, kind: 'annual', year: 2029, status: 'pending', amount_cents: 2000, due_date_iso: '2029-01-01' },
      { id: 202, family_id: 2, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000, due_date_iso: '2027-01-01' }],
    oldSubscriptions: [], manualIntents: [], payments: [], audits: [],
  };
  // Es un simulador: mutex por familia para reproducir el protocolo cooperativo,
  // no pretende probar el motor InnoDB ni el comportamiento real de sus índices.
  const tails = new Map();
  let nextConn = 0;
  const fake = {
    calls: [], events: [], sessions: [], now: '2027-01-01T00:00:00Z', randomCalls: 0,
    commitBehavior: 'ok', rollbackFails: false, beginFails: false,
    commitBehaviors: {}, connectionFailsAt: [], versionFailsAt: [], isolationFailsAt: [], beginFailsAt: [], rollbackFailsAt: [],
    commits: [], afterCommit: null, failScope: null, promotionAffectedRows: null,
    subscriptionIndexes: [{ name: 'uq_family_subscription', unique: true, columns: [{ name: 'stripe_subscription_id', prefix: null }] }],
    serverVersion: '8.0.46-0ubuntu0.24.04.5', serverComment: '(Ubuntu)', versionRows: undefined,
    versionFails: false, isolationFails: false, connectionFails: false,
    missingAudit: false, brokenAudit: false, failOn: null, failCode: 'SYNTHETIC_FAILURE', forceDuplicate: false, beforeBegin: null,
    onLock: null, get state() { return state; },
    nowFn() { return new Date(fake.now); },
    randomBytes(n) { fake.randomCalls++; assert.equal(n, 32); return Buffer.alloc(n, fake.randomCalls); },
    async execute(sql, args = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      fake.calls.push({ scope: 'auth', sql: normalized, args: [...args] });
      assert.match(normalized, /^SELECT id, family_id, role, active FROM users WHERE id = \? LIMIT 1$/);
      const u = state.users.find(row => row.id === Number(args[0]));
      return [u ? [{ ...u }] : []];
    },
    async getConnection() {
      const id = ++nextConn;
      if (fake.connectionFails || fake.connectionFailsAt.includes(id)) throw err('PROTOCOL_CONNECTION_LOST');
      let unlock = null, snapshot = null, txActive = false, unknown = false, isolationSet = false;
      return {
        async beginTransaction() {
          fake.events.push([id, 'begin']);
          assert.equal(isolationSet, true, 'aislamiento transaccional antes de BEGIN');
          if (fake.beginFails || fake.beginFailsAt.includes(id)) throw err('PROTOCOL_CONNECTION_LOST');
          if (fake.beforeBegin) { const hook = fake.beforeBegin; fake.beforeBegin = null; hook(state); }
          txActive = true;
        },
        async execute(sql, args = []) {
          const s = sql.replace(/\s+/g, ' ').trim();
          fake.calls.push({ scope: id, sql: s, args: [...args] });
          if (s === 'SELECT VERSION() AS server_version, @@version_comment AS server_comment') {
            fake.events.push([id, 'version']);
            if (fake.versionFails || fake.versionFailsAt.includes(id)) throw err('PROTOCOL_CONNECTION_LOST');
            return [fake.versionRows ?? [{ server_version: fake.serverVersion, server_comment: fake.serverComment }]];
          }
          if (s === 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED') {
            fake.events.push([id, 'isolation']);
            assert.equal(txActive, false); assert.equal(isolationSet, false);
            if (fake.isolationFails || fake.isolationFailsAt.includes(id)) throw err('PROTOCOL_CONNECTION_LOST');
            isolationSet = true; return [{}];
          }
          if (s.startsWith('SELECT id, status, stripe_subscription_id FROM families')) {
            const familyId = Number(args[0]);
            const prev = tails.get(familyId) || Promise.resolve();
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            tails.set(familyId, prev.then(() => gate));
            await prev;
            unlock = release;
            snapshot = structuredClone(state);
            fake.events.push([id, 'family-lock']);
            if (fake.onLock) await fake.onLock(state, id);
            const row = state.families.find(f => Number(f.id) === familyId);
            return [row ? [{ ...row }] : []];
          }
          if (fake.failOn && (!fake.failScope || fake.failScope === id) && s.includes(fake.failOn)) throw err(fake.failCode);
          if (s.startsWith('SELECT id, family_id, role, active FROM users')) {
            const row = state.users.find(u => Number(u.id) === Number(args[0])); return [row ? [{ ...row }] : []];
          }
          if (s.startsWith('SELECT id, family_id, kind, year, status, amount_cents')) {
            const row = state.charges.find(c => Number(c.id) === Number(args[0])); return [row ? [{ ...row }] : []];
          }
          if (s.startsWith('SELECT id FROM subscription_attempts')) {
            return [state.oldSubscriptions.filter(a => a.family_id === Number(args[0])).map(a => ({ ...a }))];
          }
          if (s.startsWith('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents')) {
            return [state.manualIntents.filter(a => a.family_id === Number(args[0]) || a.charge_id === Number(args[1])).map(a => ({ ...a }))];
          }
          if (s.startsWith('SELECT id FROM payments')) {
            assert.equal(s, "SELECT id FROM payments WHERE (family_id = ? AND status IN ('pending','needs_review')) OR charge_id = ? FOR UPDATE");
            return [state.payments.filter(p => (p.family_id === Number(args[0]) && ['pending', 'needs_review'].includes(p.status)) || p.charge_id === Number(args[1])).map(p => ({ ...p }))];
          }
          if (s.includes('FROM information_schema.STATISTICS')) {
            assert.equal(s, "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'families' GROUP BY INDEX_NAME HAVING COUNT(*) = 1 AND MIN(NON_UNIQUE) = 0 AND MIN(COLUMN_NAME) = 'stripe_subscription_id' AND MAX(COLUMN_NAME) = 'stripe_subscription_id' AND MAX(SUB_PART) IS NULL LIMIT 1");
            const index = fake.subscriptionIndexes.find(i => i.unique && i.columns.length === 1 &&
              i.columns[0].name === 'stripe_subscription_id' && i.columns[0].prefix === null);
            return [index ? [{ INDEX_NAME: index.name }] : []];
          }
          if (s.startsWith('INSERT INTO stripe_manual_intents')) {
            assert.match(s, /VALUES \(\?, \?, \?, \?, \?, 'needs_review', \?, \?, \?, \?\)$/);
            const [reference, family_id, user_id, charge_id, mode, consent_version, consent_text, consented_at_utc, created_at_utc] = args;
            if (fake.forceDuplicate) throw err('ER_DUP_ENTRY');
            if (state.manualIntents.some(a => a.charge_id === charge_id || a.reference === reference)) throw err('ER_DUP_ENTRY');
            const inserted = { id: state.manualIntents.reduce((max, a) => Math.max(max, a.id), 0) + 1,
              reference, family_id, user_id, charge_id, mode, state: 'needs_review', consent_version, consent_text, consented_at_utc, created_at_utc, stripe_subscription_id: null };
            state.manualIntents.push(inserted); return [{ insertId: inserted.id }];
          }
          if (s.startsWith("UPDATE stripe_manual_intents SET state = 'open'")) {
            assert.equal(s, "UPDATE stripe_manual_intents SET state = 'open' WHERE id = ? AND family_id = ? AND charge_id = ? AND state = 'needs_review'");
            if (fake.promotionAffectedRows !== null) return [{ affectedRows: fake.promotionAffectedRows }];
            const row = state.manualIntents.find(i => i.id === args[0] && i.family_id === args[1] && i.charge_id === args[2] && i.state === 'needs_review');
            if (!row) return [{ affectedRows: 0 }]; row.state = 'open'; return [{ affectedRows: 1 }];
          }
          if (s.startsWith('INSERT INTO audit_log')) {
            if (fake.missingAudit || fake.brokenAudit) throw err('ER_NO_SUCH_TABLE');
            state.audits.push({ user_id: null, action: args[0], entity_type: args[1], entity_id: args[2], details: args[3] });
            return [{ insertId: state.audits.length }];
          }
          if (s === 'SELECT 1 FROM audit_log LIMIT 0') {
            if (fake.missingAudit) throw err('ER_NO_SUCH_TABLE');
            return [[]];
          }
          throw new Error(`SQL no previsto: ${s}`);
        },
        async commit() {
          fake.events.push([id, 'commit']);
          const behavior = fake.commitBehaviors[id] || fake.commitBehavior;
          if (behavior !== 'ok') {
            unknown = true;
            if (behavior === 'lost-not-applied') state = snapshot;
            throw err('PROTOCOL_CONNECTION_LOST');
          }
          fake.commits.push({ id, state: structuredClone(state) });
          txActive = false; snapshot = null;
          if (unlock) { unlock(); unlock = null; }
          if (fake.afterCommit) await fake.afterCommit(state, id);
        },
        async rollback() {
          fake.events.push([id, 'rollback']);
          if (fake.rollbackFails || fake.rollbackFailsAt.includes(id)) throw err('PROTOCOL_CONNECTION_LOST');
          if (snapshot) state = snapshot;
          snapshot = null; txActive = false;
          if (unlock) { unlock(); unlock = null; }
        },
        release() { fake.events.push([id, 'release']); assert.equal(txActive, false); },
        destroy() {
          fake.events.push([id, 'destroy']);
          if (txActive && !unknown && snapshot) state = snapshot;
          txActive = false; if (unlock) { unlock(); unlock = null; }
        },
      };
    },
  };
  return fake;
}

async function withApp(fn, factoryOptions = {}) {
  const fake = fakeDb();
  const original = { execute: db.execute, getConnection: db.getConnection };
  db.execute = fake.execute; db.getConnection = fake.getConnection;
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    const match = /(?:^|;\s*)sid=(\d+)/.exec(req.get('Cookie') || '');
    req.session = { userId: match ? Number(match[1]) : undefined, destroy(cb) { cb(); } };
    fake.sessions.push(req.session);
    next();
  });
  const options = { enabled: true, now: () => fake.nowFn(), randomBytes: n => fake.randomBytes(n), ...factoryOptions };
  app.use('/api', checkOrigin, createManualStripeIntentRouter(options));
  // Una instancia distinta representa otro worker o el estado tras reiniciar.
  app.use('/restarted', checkOrigin, createManualStripeIntentRouter(options));
  app.use((error, _req, res, _next) => res.status(error.status === 400 ? 400 : 500).json({ ok: false, error: 'Error general sintético' }));
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'stripe-manual-unit-'));
  const socketPath = join(dir, 'http.sock');
  allowedSockets.add(socketPath);
  const server = await new Promise((resolve, reject) => { const s = app.listen(socketPath, () => resolve(s)); s.on('error', reject); });
  async function request(options = {}) {
    const { body = defaultBody, user = 11, expectedUser = 11, expectedFamily = 1, origin = process.env.APP_ORIGIN, method = 'POST', url = path, base = '/api' } = options;
    const headers = { 'Content-Type': 'application/json' };
    if (origin !== null) headers.Origin = origin;
    if (user != null) headers.Cookie = `sid=${user}`;
    if (expectedUser != null) headers['X-Expected-User-Id'] = String(expectedUser);
    if (expectedFamily != null) headers['X-Expected-Family-Id'] = String(expectedFamily);
    return await new Promise((resolve, reject) => {
      const client = http.request({ socketPath, path: `${base}${url}`, method, headers }, response => {
        let text = ''; response.setEncoding('utf8'); response.on('data', chunk => { text += chunk; });
        response.on('end', () => { try { resolve({ status: response.statusCode, headers: new Headers(response.headers), body: JSON.parse(text) }); } catch (error) { reject(error); } });
      });
      client.on('error', reject); if (method !== 'GET') client.write(JSON.stringify(body)); client.end();
    });
  }
  try { await fn(fake, request); }
  finally {
    await new Promise(resolve => server.close(resolve)); allowedSockets.delete(socketPath);
    await fs.rm(dir, { recursive: true, force: true });
    db.execute = original.execute; db.getConnection = original.getConnection;
  }
}
function noWrites(fake) { assert.equal(fake.state.manualIntents.length, 0); assert.equal(fake.state.audits.length, 0); }
function locks(fake) { return fake.calls.filter(c => c.scope !== 'auth' && c.sql.includes('FOR UPDATE')).map(c => c.sql); }
function mustConsult(result) { assert.equal(result.status, 409); assert.match(result.body.error, /administración/); }

const sql = await fs.readFile(new URL('../database/stripe_manual_intents.sql', import.meta.url), 'utf8');
test('DDL aditivo especificado y advertencia de esquema existente', () => {
  for (const pattern of [/CREATE TABLE IF NOT EXISTS stripe_manual_intents/i, /CREATE TABLE IF NOT EXISTS NO comprueba/i,
    /id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY/i, /reference CHAR\(43\) CHARACTER SET ascii COLLATE ascii_bin NOT NULL/i,
    /family_id BIGINT UNSIGNED NOT NULL/i, /user_id BIGINT UNSIGNED NOT NULL/i, /charge_id BIGINT UNSIGNED NOT NULL/i,
    /mode ENUM\('payment','subscription'\) NOT NULL/i, /state ENUM\('open','reconciled','needs_review','cancelled'\) NOT NULL DEFAULT 'open'/i,
    /consent_version VARCHAR\(64\) NULL/i, /consent_text VARCHAR\(1024\) NULL/i, /consented_at_utc DATETIME NULL/i,
    /stripe_payment_intent_id VARCHAR\(255\) COLLATE utf8mb4_bin NULL/i, /stripe_subscription_id VARCHAR\(255\) COLLATE utf8mb4_bin NULL/i,
    /created_at_utc DATETIME NOT NULL/i, /reconciled_at_utc DATETIME NULL/i,
    /UNIQUE KEY \w+ \(reference\)/i, /UNIQUE KEY \w+ \(charge_id\)/i, /UNIQUE KEY \w+ \(stripe_payment_intent_id\)/i,
    /UNIQUE KEY \w+ \(stripe_subscription_id\)/i, /KEY \w+ \(family_id\)/i,
    /FOREIGN KEY \(family_id\) REFERENCES families\(id\)/i, /FOREIGN KEY \(user_id\) REFERENCES users\(id\)/i,
    /FOREIGN KEY \(charge_id\) REFERENCES charges\(id\)/i, /ENGINE=InnoDB/i]) assert.match(sql, pattern);
});

test('factory, firma de ruta y gate cerrado antes de autenticación o BD', async () => {
  const router = createManualStripeIntentRouter();
  assert.equal(router.stack.length, 1);
  assert.equal(router.stack[0].route.path, path);
  assert.deepEqual(Object.keys(router.stack[0].route.methods), ['post']);
  for (const enabled of [false, undefined, null, 'true', 1]) await withApp(async (fake, request) => {
    const result = await request({ user: null });
    assert.equal(result.status, 503); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(fake.calls.length, 0); assert.equal(fake.events.length, 0); assert.equal(fake.randomCalls, 0);
  }, { enabled });
});

test('motores no admitidos o identificados de forma contradictoria fallan cerrados antes de SET y BEGIN', async () => {
  const rejected = [
    ['5.7.25-TiDB-v8.5.0', 'TiDB Server (Apache License 2.0)'],
    ['8.0.11-TiDB-v8.5.0', 'MySQL Community Server - GPL'],
    ['8.0.46', 'TiDB Server (Apache License 2.0)'],
    ['10.11.2-MariaDB', 'MySQL Community Server - GPL'],
    ['10.11.14-MariaDB-0ubuntu0.24.04.1', '(Ubuntu)'],
    ['10.2.1-MariaDB', 'MariaDB Server'], ['10.6.20-MariaDB', 'Debian 12'],
    ['10.10.2-MariaDB', 'Ubuntu 24.04'], ['10.12.2-MariaDB', 'Ubuntu 24.04'], ['11.4.2-MariaDB', 'MariaDB Server'],
    ['10.11.2-MariaDB-TiDB', 'Ubuntu 24.04'], ['10.11.2-MariaDB-Percona', 'Ubuntu 24.04'],
    ['10.11.14-MariaDB-ProxySQL', 'MariaDB Server'], ['10.11.14-MariaDB', 'TiDB Server (Apache License 2.0)'],
    ['10.11.14-UnknownDB', 'Debian 12'], ['10.11.14', 'MariaDB Server'],
    ['10.11.14-MariaDB', 'motor no identificado'], ['10.11.14-MariaDB', 'Source distribution'],
    ['10.11.14-MariaDB', 'Debian 12 TiDB'], ['10.11.14-MariaDB', 'mariadb.org binary distribution Percona'],
    ['10.11.14-MariaDB', 'Debian 12\n'], ['10.11.14-MariaDB\n', 'Debian 12'],
    ['10.11.14-MariaDB', ''], ['10.11.14-MariaDB', null], ['10.11.14-MariaDB', 123],
    ['8.0.46-Percona', 'MySQL Community Server - GPL'],
    ['8.0.46\n', 'MySQL Community Server - GPL'], ['8.0.46-0ubuntu0.24.04.5\r', '(Ubuntu)'],
    ['8.0.46', '(Ubuntu)'], ['8.0.46-TiDB-v8.5.0', '(Ubuntu)'],
    ['8.4.0', 'MySQL Community Server - GPL'],
    ['8.0.46', 'motor no identificado'],
    ['', 'MySQL Community Server - GPL'], [null, 'MySQL Community Server - GPL'],
  ];
  for (const [version, comment] of rejected) await withApp(async (fake, request) => {
    fake.serverVersion = version; fake.serverComment = comment;
    const result = await request(); assert.equal(result.status, 503, `${version}: ${comment}`);
    assert.deepEqual(fake.events.map(e => e[1]), ['version', 'destroy']);
    assert.ok(!JSON.stringify(result.body).includes(secretText));
    noWrites(fake); assert.equal(fake.randomCalls, 0);
  });
});

test('MySQL 8.0 y MariaDB 10.11: identidades empaquetadas reconocidas se admiten en ambas fases', async () => {
  // Datos sintéticos: estos casos prueban el filtro, no una instalación Plesk real.
  for (const [version, comment] of [
    ['8.0.46', 'MySQL Community Server - GPL'], ['8.0.46-0ubuntu0.24.04.5', '(Ubuntu)'],
    ['10.11.2-MariaDB', 'Ubuntu 24.04'], ['10.11.14-MariaDB-0ubuntu0.24.04.1', 'Ubuntu 24.04'],
    ['10.11.14-MariaDB-0+deb12u2-log', 'Debian 12'], ['10.11.14-MariaDB-0+deb12u2', 'Debian'],
    ['10.11.7-MariaDB-1:10.11.7+maria~ubu2204', 'mariadb.org binary distribution'],
    ['10.11.8-MariaDB-1:10.11.8+maria~deb12', 'mariadb.org binary distribution'],
    ['10.11.14-MariaDB-ubu2404', 'mariadb.org binary distribution'],
    ['10.11.10-MariaDB', 'MariaDB Server'], ['10.11.10-MariaDB', 'AlmaLinux'],
    ['10.11.10-MariaDB-1.el9', 'AlmaLinux 9'], ['10.11.10-MariaDB', 'AlmaLinux 9.5'],
    ['10.11.10-MariaDB', 'Rocky Linux 9'], ['10.11.10-MariaDB', 'CentOS'],
    ['10.11.10-MariaDB', 'Red Hat Enterprise Linux 9'], ['10.11.7-MariaDB', 'Ubuntu 22.04'],
  ]) await withApp(async (fake, request) => {
    fake.serverVersion = version; fake.serverComment = comment;
    assert.equal((await request()).status, 201, `${version}: ${comment}`);
    for (const id of [1, 2]) assert.deepEqual(fake.events.filter(e => e[0] === id).map(e => e[1]),
      ['version', 'isolation', 'begin', 'family-lock', 'commit', 'release']);
  });
});

test('la identidad requiere exactamente una fila y se rechaza antes de SET o BEGIN', async () => {
  const valid = { server_version: '10.11.14-MariaDB-0+deb12u2', server_comment: 'Debian 12' };
  for (const rows of [[], [valid, valid], [{}], [null]]) await withApp(async (fake, request) => {
    fake.versionRows = rows;
    assert.equal((await request()).status, 503);
    assert.deepEqual(fake.events.map(e => e[1]), ['version', 'destroy']);
    noWrites(fake); assert.equal(fake.randomCalls, 0);
  });
});

test('si la identidad cambia tras la reserva, la segunda fase falla cerrada y deja needs_review', async () => {
  for (const [version, comment] of [
    ['10.11.14-MariaDB-TiDB', 'Debian 12'], ['10.11.14-MariaDB', 'motor desconocido'],
  ]) await withApp(async (fake, request) => {
    fake.serverVersion = '10.11.14-MariaDB-0+deb12u2'; fake.serverComment = 'Debian 12';
    fake.afterCommit = async (_state, id) => { if (id === 1) { fake.serverVersion = version; fake.serverComment = comment; } };
    const result = await request();
    assert.equal(result.status, 503); assert.match(result.body.error, /incierto/);
    assert.ok(!Object.hasOwn(result.body, 'intent'));
    assert.equal(fake.state.manualIntents.length, 1); assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    assert.equal(fake.state.audits.length, 1); assert.equal(fake.randomCalls, 1);
    assert.deepEqual(fake.events.filter(e => e[0] === 1).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'commit', 'release']);
    assert.deepEqual(fake.events.filter(e => e[0] === 2).map(e => e[1]), ['version', 'destroy']);
  });
});

test('errores de adquisición, versión y SET destruyen la conexión si existe sin comenzar ni reintentar', async () => {
  for (const [failure, expected] of [
    ['connectionFails', []], ['versionFails', ['version', 'destroy']],
    ['isolationFails', ['version', 'isolation', 'destroy']],
  ]) await withApp(async (fake, request) => {
    fake[failure] = true;
    const result = await request(); assert.equal(result.status, 503);
    assert.deepEqual(fake.events.map(e => e[1]), expected);
    assert.ok(!fake.events.some(e => ['begin', 'rollback', 'release', 'commit'].includes(e[1])));
    assert.ok(!JSON.stringify(result.body).includes(secretText));
    noWrites(fake); assert.equal(fake.randomCalls, 0);
  });
});

test('SET afecta solo a la siguiente transacción y se establece en cada conexión', async () => {
  await withApp(async (fake, request) => {
    assert.equal((await request()).status, 201);
    mustConsult(await request());
    for (const id of [1, 2]) {
      assert.deepEqual(fake.events.filter(e => e[0] === id).slice(0, 4).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock']);
      assert.deepEqual(fake.calls.filter(c => c.scope === id && c.sql.startsWith('SET ')).map(c => c.sql), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED']);
    }
    assert.equal(fake.state.manualIntents.length, 1);
  });
});

test('éxito: pago con referencia de 32 bytes, bloqueos ordenados, auditoría sin datos y respuesta mínima', async () => {
  await withApp(async (fake, request) => {
    const result = await request();
    assert.equal(result.status, 201); assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(result.body, { ok: true, identity: { userId: 11, familyId: 1 },
      intent: { id: 1, reference: Buffer.alloc(32, 1).toString('base64url'), mode: 'payment', chargeId: 101 } });
    assert.match(result.body.intent.reference, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(result.body.intent.reference, 'base64url').length, 32);
    const row = fake.state.manualIntents[0];
    assert.equal(row.reference, result.body.intent.reference); assert.equal(row.created_at_utc, '2027-01-01 00:00:00');
    assert.equal(row.consent_version, null); assert.equal(row.consent_text, null); assert.equal(row.consented_at_utc, null);
    assert.deepEqual(fake.commits.map(c => [c.id, c.state.manualIntents[0].state]), [[1, 'needs_review'], [2, 'open']]);
    assert.equal(fake.commits[0].state.audits.length, 1);
    assert.equal(fake.commits[1].state.audits.length, 1);
    assert.deepEqual(fake.calls.filter(c => /^(INSERT INTO stripe_manual_intents|UPDATE stripe_manual_intents)/.test(c.sql)).map(c => c.scope), [1, 2]);
    assert.deepEqual(fake.state.audits, [{ user_id: null, action: 'stripe_manual_intent_create', entity_type: 'stripe_manual_intent', entity_id: '1', details: '{"mode":"payment"}' }]);
    const order = ['families', 'users', 'charges', 'subscription_attempts', 'stripe_manual_intents', 'payments'];
    assert.deepEqual(locks(fake).map(s => /FROM (\w+)/.exec(s)[1]), [...order, ...order]);
    assert.deepEqual(fake.events.slice(0, 4).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock']);
    assert.deepEqual(fake.calls.filter(c => c.sql.startsWith('SET ')).map(c => c.sql), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED']);
    assert.equal(fake.events.filter(e => e[1] === 'commit').length, 2);
    assert.equal(fake.events.filter(e => e[1] === 'release').length, 2);
    assert.equal(fake.randomCalls, 1);
  });
});

test('suscripción exige consentimiento separado; persiste exactamente texto, versión y UTC, no devuelve consentimiento', async () => {
  await withApp(async (fake, request) => {
    const result = await request({ body: { chargeId: 101, mode: 'subscription', consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION } });
    assert.equal(result.status, 201); assert.deepEqual(Object.keys(result.body.intent).sort(), ['chargeId', 'id', 'mode', 'reference']);
    const row = fake.state.manualIntents[0];
    assert.equal(row.consent_version, MANUAL_SUBSCRIPTION_CONSENT_VERSION);
    assert.equal(row.consent_text, MANUAL_SUBSCRIPTION_CONSENT_TEXT);
    assert.equal(row.consented_at_utc, '2027-01-01 00:00:00');
    for (const term of ['20,45 €', 'desde 2027', 'cada 12 meses', 'Stripe', 'al confirmar el pago en la pasarela']) assert.ok(row.consent_text.includes(term));
    assert.ok(!JSON.stringify(result.body).includes('consent'));
    assert.ok(!JSON.stringify(fake.state.audits).includes(row.consent_text));
  });
});

test('usa crypto por defecto y falla cerrado si la fuente inyectada no devuelve 32 bytes', async () => {
  await withApp(async (fake, request) => {
    const result = await request(); assert.equal(result.status, 201);
    assert.match(result.body.intent.reference, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(result.body.intent.reference, 'base64url').length, 32);
    assert.equal(fake.randomCalls, 0);
  }, { randomBytes: undefined });
  await withApp(async (fake, request) => {
    assert.equal((await request()).status, 503); noWrites(fake);
    assert.ok(fake.events.some(e => e[1] === 'rollback'));
  }, { randomBytes: () => Buffer.alloc(31) });
});

test('auth, precondiciones y CSRF global: cabeceras nunca autorizan', async () => {
  await withApp(async (fake, request) => {
    for (const [opts, status] of [[{ user: null }, 401], [{ expectedUser: null }, 400], [{ expectedFamily: '01' }, 400],
      [{ expectedUser: '9007199254740992' }, 400], [{ expectedFamily: '1e0' }, 400],
      [{ user: 12 }, 409], [{ user: 22 }, 409], [{ expectedFamily: 2 }, 409], [{ origin: 'https://evil.invalid' }, 403]]) {
      const n = fake.events.length; const result = await request(opts); assert.equal(result.status, status, JSON.stringify(opts));
      assert.equal(fake.events.length, n);
    }
    fake.state.users[0].role = 'admin'; assert.equal((await request()).status, 403);
    noWrites(fake); assert.equal(fake.randomCalls, 0);
  });
});

test('valida cuerpo exclusivo, IDs seguros y consentimiento distinto para cada modalidad', async () => {
  await withApp(async (fake, request) => {
    const invalid = [null, [], {}, { ...defaultBody, familyId: 1 }, { ...defaultBody, amount: 2000 },
      { chargeId: 101, mode: 'payment' }, { ...defaultBody, chargeId: '01' }, { ...defaultBody, chargeId: 0 },
      { ...defaultBody, chargeId: 9007199254740992 }, { ...defaultBody, chargeId: true }, { ...defaultBody, mode: 'PAYMENT' },
      { ...defaultBody, mode: 'subscription', consent: true },
      ...[null, '', 'stripe-manual-subscription-v0', `${MANUAL_SUBSCRIPTION_CONSENT_VERSION} `, 1, true, {}, []].map(consentVersion => ({ chargeId: 101, mode: 'subscription', consent: true, consentVersion })),
      { ...defaultBody, mode: 'subscription', consent: false, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION },
      { ...defaultBody, mode: 'subscription', consent: 'true', consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION },
      { ...defaultBody, mode: 'payment', consent: true }, { ...defaultBody, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION },
      { chargeId: 101, mode: 'subscription', consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION, consentText: MANUAL_SUBSCRIPTION_CONSENT_TEXT }];
    for (const body of invalid) assert.equal((await request({ body })).status, 400, JSON.stringify(body));
    noWrites(fake); assert.equal(fake.events.length, 0); assert.equal(fake.randomCalls, 0);
  });
});

test('frontera real Madrid 2026→2027, año corriente y vencimiento', async () => {
  await withApp(async (fake, request) => {
    fake.now = '2026-12-31T22:59:59Z'; mustConsult(await request()); noWrites(fake);
    fake.now = '2026-12-31T23:00:00Z';
    const result = await request(); assert.equal(result.status, 201);
    assert.equal(fake.state.manualIntents[0].created_at_utc, '2026-12-31 23:00:00');
  });
  await withApp(async (fake, request) => {
    fake.now = '2028-01-01T00:00:00Z'; mustConsult(await request()); noWrites(fake);
    fake.state.charges[0].year = 2028; fake.state.charges[0].due_date_iso = '2028-01-02'; mustConsult(await request()); noWrites(fake);
    fake.now = '2028-01-01T23:00:00Z'; assert.equal((await request()).status, 201);
  });
});

test('DATE se lee como ISO en Madrid y rechaza fechas SQL imposibles o tipos incompatibles', async () => {
  for (const invalid of [null, '', '0000-00-00', '2027-02-29', '2027-04-31', '2027-1-01', '2027-01-01 00:00:00', new Date('2027-01-01T00:00:00Z')]) {
    await withApp(async (fake, request) => {
      fake.state.charges[0].due_date_iso = invalid;
      mustConsult(await request()); noWrites(fake); assert.equal(fake.randomCalls, 0);
      assert.match(locks(fake).find(s => s.includes('FROM charges')), /DATE_FORMAT\(due_date, '%Y-%m-%d'\) AS due_date_iso/);
    });
  }
  await withApp(async (fake, request) => {
    fake.now = '2027-01-01T22:59:59Z'; fake.state.charges[0].due_date_iso = '2027-01-02';
    mustConsult(await request()); noWrites(fake);
    fake.now = '2027-01-01T23:00:00Z'; assert.equal((await request()).status, 201);
  });
  await withApp(async (fake, request) => {
    fake.now = '2027-03-27T23:00:00Z'; fake.state.charges[0].due_date_iso = '2027-03-28';
    assert.equal((await request()).status, 201);
  });
  await withApp(async (fake, request) => {
    fake.now = 'invalid-clock'; assert.equal((await request()).status, 503); noWrites(fake);
    assert.ok(fake.events.some(e => e[1] === 'rollback')); assert.equal(fake.randomCalls, 0);
  });
});

test('familia, cuenta y cargo revalidados bajo locks ante cambios concurrentes', async () => {
  const changes = [
    state => { state.families[0].status = 'pending'; }, state => { state.families[0].status = 'inactive'; },
    state => { state.users[0].active = 0; }, state => { state.users[0].family_id = 2; },
    state => { state.users[0].role = 'admin'; }, state => { state.users.shift(); },
    state => { state.charges[0].family_id = 2; }, state => { state.charges[0].kind = 'extra'; },
    state => { state.charges[0].status = 'paid'; }, state => { state.charges[0].amount_cents = 2045; },
    state => { state.charges[0].year = 2026; }, state => { state.charges[0].due_date_iso = '2027-01-02'; },
    state => { state.charges[0].due_date_iso = '2027-02-30'; }, state => { state.charges.shift(); },
    state => { state.families.shift(); }, state => { state.users[0].id = 13; },
    state => { state.charges[0].id = 103; },
  ];
  for (const change of changes) await withApp(async (fake, request) => {
    fake.beforeBegin = change;
    const result = await request(); assert.ok([404, 409].includes(result.status), `${change}: ${result.status}`);
    noWrites(fake); assert.equal(fake.randomCalls, 0); assert.ok(fake.events.some(e => e[1] === 'rollback'));
  });
});

test('si la sesión cambia mientras se espera el lock tampoco crea intentos', async () => {
  for (const [field, value] of [['userId', 12], ['familyId', 2], ['role', 'admin']]) await withApp(async (fake, request) => {
    fake.onLock = async () => { fake.sessions[0][field] = value; };
    const response = await request(); assert.equal(response.status, 409);
    noWrites(fake); assert.equal(fake.randomCalls, 0);
  });
});

test('IDs SQL en cadenas decimales válidas se cotejan con la identidad de sesión y cargo', async () => {
  await withApp(async (fake, request) => {
    fake.beforeBegin = state => {
      state.families[0].id = '1'; state.users[0].id = '11'; state.users[0].family_id = '1';
      state.charges[0].id = '101'; state.charges[0].family_id = '1';
    };
    // El mock emula el driver SQL al resolver los parámetros numéricos.
    // El almacenamiento de referencia no altera los IDs de identidad validados.
    const result = await request({ body: { ...defaultBody, chargeId: '101' } });
    assert.equal(result.status, 201); assert.deepEqual(result.body.identity, { userId: 11, familyId: 1 });
  });
});

test('bloquea suscripciones antiguas, intentos y pagos contradictorios, incluidos de la familia', async () => {
  const cases = [
    state => { state.families[0].stripe_subscription_id = 'sub_test'; },
    state => { state.oldSubscriptions.push({ id: 8, family_id: 1, state: 'cancelled' }); },
    ...['open', 'needs_review'].map(status => state => state.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, state: status, mode: 'payment', stripe_subscription_id: null })),
    state => state.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, state: 'reconciled', mode: 'subscription', stripe_subscription_id: null }),
    state => state.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, state: 'cancelled', mode: 'subscription', stripe_subscription_id: 'sub_test' }),
    ...['cancelled', 'reconciled', 'open', 'needs_review'].map(status => state => state.manualIntents.push({ id: 8, family_id: 1, charge_id: 101, state: status, mode: 'payment', stripe_subscription_id: null })),
    ...['pending', 'needs_review'].map(status => state => state.payments.push({ id: 7, family_id: 1, charge_id: 102, provider: 'stripe', status })),
  ];
  for (const change of cases) await withApp(async (fake, request) => {
    change(fake.state); const before = structuredClone(fake.state); mustConsult(await request());
    assert.deepEqual(fake.state, before); assert.equal(fake.randomCalls, 0);
  });
  await withApp(async (fake, request) => {
    fake.state.payments.push({ id: 1, family_id: 1, charge_id: 102, provider: 'stripe', status: 'failed' });
    fake.state.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, state: 'cancelled', mode: 'payment', stripe_subscription_id: null });
    assert.equal((await request()).status, 201);
  });
});

test('matriz completa: cualquier pago del cargo, pendientes y revisión de la familia, no pagos históricos de otro cargo', async () => {
  for (const provider of ['stripe', 'manual']) for (const status of ['pending', 'paid', 'failed', 'refunded', 'needs_review']) {
    for (const relation of ['mismo-cargo', 'mismo-cargo-otra-familia', 'otra-cuota', 'otra-familia', 'entrada-familiar']) {
      await withApp(async (fake, request) => {
        const payment = { id: 7, provider, status, family_id: relation === 'mismo-cargo-otra-familia' || relation === 'otra-familia' ? 2 : 1,
          charge_id: relation.startsWith('mismo-cargo') ? 101 : relation === 'entrada-familiar' ? null : relation === 'otra-familia' ? 202 : 102 };
        fake.state.payments.push(payment);
        const result = await request();
        const blocked = relation.startsWith('mismo-cargo') ||
          (relation !== 'otra-familia' && ['pending', 'needs_review'].includes(status));
        if (blocked) {
          assert.equal(result.status, 409, JSON.stringify({ payment, relation }));
          assert.equal(fake.state.manualIntents.length, 0); assert.equal(fake.state.audits.length, 0); assert.equal(fake.randomCalls, 0);
        } else {
          assert.equal(result.status, 201, JSON.stringify({ payment, relation }));
          assert.equal(fake.state.manualIntents.length, 1);
        }
        assert.deepEqual(fake.state.payments, [payment]);
      });
    }
  }
});

test('una cuota anterior pagada y su intento de pago conciliado no impiden una nueva anualidad', async () => {
  for (const mode of ['payment', 'subscription']) await withApp(async (fake, request) => {
    fake.state.charges[1].year = 2026; fake.state.charges[1].status = 'paid';
    fake.state.payments.push({ id: 7, family_id: 1, charge_id: 102, provider: 'stripe', status: 'paid' });
    fake.state.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, state: 'reconciled', mode: 'payment', stripe_subscription_id: null });
    const body = mode === 'payment' ? defaultBody : { chargeId: 101, mode, consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION };
    assert.equal((await request({ body })).status, 201);
    assert.equal(fake.state.manualIntents.length, 2); assert.equal(fake.state.audits.length, 1);
  });
});

test('cualquier intento del cargo y cualquier intento abierto o suscripción de otra cuota siguen bloqueando', async () => {
  const previous = [
    ...['open', 'needs_review', 'reconciled', 'cancelled'].map(state => ({ family_id: 2, charge_id: 101, state, mode: 'payment', stripe_subscription_id: null })),
    ...['open', 'needs_review'].flatMap(state => ['payment', 'subscription'].map(mode => ({ family_id: 1, charge_id: 102, state, mode, stripe_subscription_id: null }))),
    { family_id: 1, charge_id: 102, state: 'reconciled', mode: 'subscription', stripe_subscription_id: null },
    { family_id: 1, charge_id: 102, state: 'cancelled', mode: 'payment', stripe_subscription_id: 'sub_sintetica' },
  ];
  for (const row of previous) await withApp(async (fake, request) => {
    fake.state.manualIntents.push({ id: 8, ...row });
    const before = structuredClone(fake.state); mustConsult(await request());
    assert.deepEqual(fake.state, before); assert.equal(fake.randomCalls, 0);
  });
});

test('competencia en familia: admisión local conservadora, solo un intento y una referencia', async () => {
  await withApp(async (fake, request) => {
    let unlock; let firstEntered;
    const entered = new Promise(resolve => { firstEntered = resolve; });
    const pause = new Promise(resolve => { unlock = resolve; });
    fake.onLock = async (_state, id) => { if (id === 1) { firstEntered(); await pause; } };
    const first = request(); await entered;
    const b = await request({ body: { chargeId: 102, mode: 'subscription', consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION } });
    mustConsult(b); unlock();
    const a = await first;
    assert.equal(a.status, 201); mustConsult(b); assert.equal(fake.state.manualIntents.length, 1); assert.equal(fake.randomCalls, 1);
    assert.deepEqual(fake.events.filter(e => ['family-lock', 'commit', 'rollback'].includes(e[1])).map(e => e.join(':')),
      ['1:family-lock', '1:commit', '2:family-lock', '2:commit']);
    mustConsult(await request()); assert.equal(fake.randomCalls, 1);
  });
});

test('revalida el reloj tras esperar locks y antes de commit', async () => {
  await withApp(async (fake, request) => {
    fake.now = '2026-12-31T22:59:59Z';
    fake.onLock = async () => { fake.now = '2026-12-31T23:00:00Z'; };
    assert.equal((await request()).status, 201);
  });
  let calls = 0;
  await withApp(async (fake, request) => {
    const result = await request(); mustConsult(result); noWrites(fake);
    assert.equal(fake.randomCalls, 1); assert.ok(fake.events.some(e => e[1] === 'rollback'));
    assert.ok(!fake.events.some(e => e[1] === 'commit'));
  }, { now: () => new Date(++calls === 1 ? '2027-12-31T22:59:59Z' : '2027-12-31T23:00:00Z') });
});

test('UNIQUE por referencia: conflicto, rollback, sin generar segunda referencia', async () => {
  await withApp(async (fake, request) => {
    const reference = Buffer.alloc(32, 1).toString('base64url');
    fake.state.manualIntents.push({ id: 9, reference, family_id: 2, charge_id: 202, state: 'cancelled', mode: 'payment', stripe_subscription_id: null });
    const before = structuredClone(fake.state); mustConsult(await request());
    assert.deepEqual(fake.state, before); assert.equal(fake.randomCalls, 1);
    assert.ok(fake.events.some(e => e[1] === 'rollback')); assert.ok(!fake.events.some(e => e[1] === 'commit'));
  });
  await withApp(async (fake, request) => {
    fake.forceDuplicate = true; // Por ejemplo UNIQUE(charge_id) ante otro escritor.
    mustConsult(await request()); noWrites(fake); assert.equal(fake.randomCalls, 1);
    assert.ok(fake.events.some(e => e[1] === 'rollback'));
  });
});

test('deadlock o espera agotada: rollback y 503 sin reintentar la transacción ni generar otra referencia', async () => {
  for (const code of ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']) await withApp(async (fake, request) => {
    fake.failOn = 'INSERT INTO stripe_manual_intents'; fake.failCode = code;
    const result = await request(); assert.equal(result.status, 503);
    assert.match(result.body.error, /administración/); assert.ok(!JSON.stringify(result.body).includes(secretText));
    noWrites(fake); assert.equal(fake.randomCalls, 1);
    assert.equal(fake.calls.filter(c => c.sql.startsWith('INSERT INTO stripe_manual_intents')).length, 1);
    assert.equal(fake.events.filter(e => e[1] === 'begin').length, 1);
    assert.equal(fake.events.filter(e => e[1] === 'rollback').length, 1);
    assert.ok(!fake.events.some(e => e[1] === 'commit'));
  });
});

test('COMMIT sin respuesta en ambos desenlaces: 503 incierto, destruir, nunca repetir ni revelar referencia', async () => {
  for (const behavior of ['lost-applied', 'lost-not-applied']) await withApp(async (fake, request) => {
    fake.commitBehavior = behavior;
    const result = await request();
    assert.equal(result.status, 503); assert.match(result.body.error, /incierto/); assert.match(result.body.error, /No repitas/);
    assert.equal(JSON.stringify(result.body).includes(Buffer.alloc(32, 1).toString('base64url')), false);
    assert.equal(JSON.stringify(result.body).includes(secretText), false);
    assert.equal(fake.state.manualIntents.length, behavior === 'lost-applied' ? 1 : 0);
    assert.equal(fake.state.audits.length, behavior === 'lost-applied' ? 1 : 0);
    assert.deepEqual(fake.events.filter(e => e[0] === 1).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'commit', 'destroy']);
    assert.equal(fake.randomCalls, 1);
    fake.commitBehavior = 'ok'; mustConsult(await request()); assert.equal(fake.randomCalls, 1);
  });
});

test('la petición simultánea se bloquea incluso si el COMMIT incierto no se aplicó', async () => {
  await withApp(async (fake, request) => {
    let unlock; let firstEntered;
    const entered = new Promise(resolve => { firstEntered = resolve; });
    const pause = new Promise(resolve => { unlock = resolve; });
    fake.onLock = async (_state, id) => { if (id === 1) { firstEntered(); await pause; } };
    fake.commitBehavior = 'lost-not-applied';
    const first = request(); await entered;
    const b = await request({ body: { chargeId: 102, mode: 'payment', consent: false } });
    mustConsult(b); unlock();
    const a = await first;
    assert.equal(a.status, 503); mustConsult(b); noWrites(fake); assert.equal(fake.randomCalls, 1);
  });
});

test('fallos previos a COMMIT revierten; rollback fallido destruye y declara incertidumbre', async () => {
  await withApp(async (fake, request) => {
    fake.failOn = 'FROM subscription_attempts';
    assert.equal((await request()).status, 503); noWrites(fake); assert.equal(fake.randomCalls, 0);
    assert.ok(fake.events.some(e => e[1] === 'rollback'));
  });
  await withApp(async (fake, request) => {
    fake.failOn = 'INSERT INTO audit_log'; const result = await request();
    assert.equal(result.status, 503); assert.ok(!JSON.stringify(result.body).includes(secretText));
    noWrites(fake); assert.deepEqual(fake.events.map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'release']);
  });
  await withApp(async (fake, request) => {
    fake.failOn = 'INSERT INTO audit_log'; fake.rollbackFails = true;
    const result = await request(); assert.equal(result.status, 503); assert.match(result.body.error, /incierto/);
    assert.deepEqual(fake.events.map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'destroy']);
    mustConsult(await request()); assert.equal(fake.randomCalls, 1);
  });
  await withApp(async (fake, request) => {
    fake.beginFails = true; assert.equal((await request()).status, 503);
    assert.deepEqual(fake.events.map(e => e[1]), ['version', 'isolation', 'begin', 'destroy']); noWrites(fake);
  });
});

test('auditoría: tabla ausente es opcional; fallo de trigger no se confunde con tabla ausente', async () => {
  await withApp(async (fake, request) => {
    fake.missingAudit = true; assert.equal((await request()).status, 201);
    assert.equal(fake.state.manualIntents.length, 1); assert.equal(fake.state.audits.length, 0);
    assert.ok(fake.calls.some(c => c.sql === 'SELECT 1 FROM audit_log LIMIT 0'));
  });
  await withApp(async (fake, request) => {
    fake.brokenAudit = true; assert.equal((await request()).status, 503); noWrites(fake);
    assert.ok(fake.events.some(e => e[1] === 'rollback'));
  });
});

const subscriptionBody = { chargeId: 101, mode: 'subscription', consent: true, consentVersion: MANUAL_SUBSCRIPTION_CONSENT_VERSION };
function noReference(response) {
  assert.equal(response.status, 503);
  assert.match(response.body.error, /incierto/);
  assert.match(response.body.error, /No repitas/);
  assert.ok(!JSON.stringify(response.body).includes(Buffer.alloc(32, 1).toString('base64url')));
  assert.ok(!JSON.stringify(response.body).includes(secretText));
}

test('reserva ya confirmada impide creación en otro worker antes de abrir o responder', async () => {
  await withApp(async (fake, request) => {
    let resume, notify;
    const reserved = new Promise(resolve => { notify = resolve; });
    const pause = new Promise(resolve => { resume = resolve; });
    fake.afterCommit = async (_state, id) => { if (id === 1) { notify(); await pause; } };
    let answered = false;
    const first = request().then(result => { answered = true; return result; });
    await reserved;
    try {
      assert.equal(answered, false);
      assert.equal(fake.state.manualIntents[0].state, 'needs_review');
      assert.equal(fake.state.audits.length, 1);
      mustConsult(await request({ base: '/restarted' }));
      assert.equal(fake.randomCalls, 1);
      assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    } finally { resume(); }
    const response = await first;
    assert.equal(response.status, 201);
    assert.equal(fake.state.manualIntents[0].state, 'open');
    mustConsult(await request({ base: '/restarted' }));
  });
});

test('suscripción requiere índice único de columna completa en families en cada fase', async () => {
  const column = (name, prefix = null) => ({ name, prefix });
  const invalid = [
    [],
    [{ name: 'normal', unique: false, columns: [column('stripe_subscription_id')] }],
    [{ name: 'prefijo', unique: true, columns: [column('stripe_subscription_id', 10)] }],
    [{ name: 'compuesto', unique: true, columns: [column('stripe_subscription_id'), column('id')] }],
    [{ name: 'otro', unique: true, columns: [column('stripe_customer_id')] }],
  ];
  for (const indexes of invalid) await withApp(async (fake, request) => {
    fake.subscriptionIndexes = indexes;
    const response = await request({ body: subscriptionBody });
    assert.equal(response.status, 503, JSON.stringify(indexes));
    assert.match(response.body.error, /suscripción/);
    noWrites(fake); assert.equal(fake.randomCalls, 0);
    assert.equal(fake.calls.filter(c => c.sql.includes('FROM information_schema.STATISTICS')).length, 1);
    assert.equal(fake.events.filter(e => e[1] === 'rollback').length, 1);
  });
  // No se impone esta precondición a pagos únicos.
  await withApp(async (fake, request) => {
    fake.subscriptionIndexes = [];
    assert.equal((await request()).status, 201);
    assert.equal(fake.calls.filter(c => c.sql.includes('FROM information_schema.STATISTICS')).length, 0);
  });
  await withApp(async (fake, request) => {
    const response = await request({ body: subscriptionBody });
    assert.equal(response.status, 201);
    assert.deepEqual(fake.calls.filter(c => c.sql.includes('FROM information_schema.STATISTICS')).map(c => c.scope), [1, 2]);
    assert.deepEqual(fake.commits.map(c => c.state.manualIntents[0].state), ['needs_review', 'open']);
  });
  // El índice puede desaparecer entre las dos transacciones; no se abre ni se revela la referencia.
  await withApp(async (fake, request) => {
    fake.afterCommit = async (_state, id) => { if (id === 1) fake.subscriptionIndexes = []; };
    noReference(await request({ body: subscriptionBody }));
    assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    assert.equal(fake.state.audits.length, 1);
    assert.deepEqual(fake.calls.filter(c => c.sql.includes('FROM information_schema.STATISTICS')).map(c => c.scope), [1, 2]);
    assert.ok(fake.events.some(e => e[0] === 2 && e[1] === 'rollback'));
    mustConsult(await request({ base: '/restarted', body: subscriptionBody }));
    assert.equal(fake.randomCalls, 1);
  });
});

test('la segunda fase revalida identidad, cargo, pagos, intentos y reloj: reserva permanece en revisión', async () => {
  const changes = [
    s => { s.families[0].status = 'inactive'; },
    s => { s.families[0].stripe_subscription_id = 'sub_sintetica'; },
    s => { s.users[0].active = 0; },
    s => { s.users[0].family_id = 2; },
    s => { s.charges[0].status = 'paid'; },
    s => { s.charges[0].amount_cents = 2045; },
    s => { s.oldSubscriptions.push({ id: 8, family_id: 1 }); },
    s => { s.payments.push({ id: 8, family_id: 1, charge_id: 101, status: 'paid' }); },
    s => { s.manualIntents.push({ id: 8, family_id: 1, charge_id: 102, mode: 'payment', state: 'open', stripe_subscription_id: null }); },
  ];
  for (const change of changes) await withApp(async (fake, request) => {
    fake.afterCommit = async (state, id) => { if (id === 1) change(state); };
    noReference(await request());
    assert.equal(fake.state.manualIntents[0].state, 'needs_review', String(change));
    assert.equal(fake.state.audits.length, 1);
    assert.equal(fake.events.filter(e => e[1] === 'commit').length, 1);
    assert.ok(fake.events.some(e => e[0] === 2 && e[1] === 'rollback'));
    assert.ok(!fake.calls.some(c => c.sql.startsWith('UPDATE stripe_manual_intents')));
    // Se revierte el cambio externo para aislar que bloquea la reserva, no otra precondición.
    Object.assign(fake.state.families[0], { status: 'active', stripe_subscription_id: null });
    Object.assign(fake.state.users[0], { active: 1, family_id: 1 });
    Object.assign(fake.state.charges[0], { status: 'pending', amount_cents: 2000 });
    fake.state.oldSubscriptions = []; fake.state.payments = [];
    fake.state.manualIntents = fake.state.manualIntents.filter(row => row.id === 1);
    mustConsult(await request({ base: '/restarted' }));
    assert.equal(fake.randomCalls, 1);
  });
  await withApp(async (fake, request) => {
    fake.afterCommit = async (_state, id) => { if (id === 1) fake.now = '2027-12-31T23:00:00Z'; };
    noReference(await request());
    assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    assert.ok(fake.events.some(e => e[0] === 2 && e[1] === 'rollback'));
  });
  await withApp(async (fake, request) => {
    fake.afterCommit = async (_state, id) => { if (id === 1) fake.sessions[0].role = 'admin'; };
    noReference(await request());
    assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    assert.ok(fake.events.some(e => e[0] === 2 && e[1] === 'rollback'));
  });
});

test('fallos de apertura conservan la reserva durable y cierran conexión según el estado transaccional', async () => {
  const cases = [
    { name: 'adquisición', setup: f => { f.connectionFailsAt = [2]; }, events: [] },
    { name: 'versión', setup: f => { f.versionFailsAt = [2]; }, events: ['version', 'destroy'] },
    { name: 'aislamiento', setup: f => { f.isolationFailsAt = [2]; }, events: ['version', 'isolation', 'destroy'] },
    { name: 'begin', setup: f => { f.beginFailsAt = [2]; }, events: ['version', 'isolation', 'begin', 'destroy'] },
    { name: 'lectura', setup: f => { f.failScope = 2; f.failOn = 'FROM subscription_attempts'; }, events: ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'release'] },
    { name: 'actualización', setup: f => { f.failScope = 2; f.failOn = 'UPDATE stripe_manual_intents'; }, events: ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'release'] },
    { name: 'rollback perdido', setup: f => { f.failScope = 2; f.failOn = 'UPDATE stripe_manual_intents'; f.rollbackFailsAt = [2]; }, events: ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'destroy'] },
  ];
  for (const scenario of cases) await withApp(async (fake, request) => {
    scenario.setup(fake);
    noReference(await request());
    assert.equal(fake.state.manualIntents.length, 1, scenario.name);
    assert.equal(fake.state.manualIntents[0].state, 'needs_review', scenario.name);
    assert.equal(fake.state.audits.length, 1, scenario.name);
    assert.deepEqual(fake.events.filter(e => e[0] === 2).map(e => e[1]), scenario.events, scenario.name);
    assert.deepEqual(fake.commits.map(c => c.id), [1]);
    mustConsult(await request({ base: '/restarted' }));
    assert.equal(fake.randomCalls, 1);
  });
});

test('COMMIT de apertura incierto, aplicado o no: nunca revela referencia y otro worker ve la reserva', async () => {
  for (const behavior of ['lost-applied', 'lost-not-applied']) await withApp(async (fake, request) => {
    fake.commitBehaviors[2] = behavior;
    noReference(await request());
    assert.equal(fake.state.manualIntents.length, 1);
    assert.equal(fake.state.manualIntents[0].state, behavior === 'lost-applied' ? 'open' : 'needs_review');
    assert.equal(fake.state.audits.length, 1);
    assert.deepEqual(fake.events.filter(e => e[0] === 2).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'commit', 'destroy']);
    assert.deepEqual(fake.commits.map(c => c.id), [1]);
    mustConsult(await request({ base: '/restarted' }));
    mustConsult(await request());
    assert.equal(fake.randomCalls, 1);
  });
});

test('promoción sin exactamente una fila afectada revierte y conserva needs_review', async () => {
  for (const affectedRows of [0, 2]) await withApp(async (fake, request) => {
    fake.promotionAffectedRows = affectedRows;
    noReference(await request());
    assert.equal(fake.state.manualIntents.length, 1);
    assert.equal(fake.state.manualIntents[0].state, 'needs_review');
    assert.equal(fake.state.audits.length, 1);
    assert.deepEqual(fake.events.filter(e => e[0] === 2).map(e => e[1]), ['version', 'isolation', 'begin', 'family-lock', 'rollback', 'release']);
    mustConsult(await request({ base: '/restarted' }));
    assert.equal(fake.randomCalls, 1);
  });
});

test('COMMIT incierto de reserva: cuarentena local; comprobar su alcance entre instancias', async t => {
  for (const behavior of ['lost-applied', 'lost-not-applied']) await withApp(async (fake, request) => {
    fake.commitBehaviors[1] = behavior;
    noReference(await request());
    mustConsult(await request()); // la primera instancia siempre mantiene su cuarentena en memoria
    assert.equal(fake.randomCalls, 1);
    if (behavior === 'lost-applied') {
      assert.equal(fake.state.manualIntents[0].state, 'needs_review');
      mustConsult(await request({ base: '/restarted' }));
      assert.equal(fake.randomCalls, 1);
    } else {
      // Limitación de la aplicación: si no se aplicó el primer COMMIT, no hay fila
      // durable y otra instancia no hereda la cuarentena; la primera referencia
      // nunca se entregó. La documentación pide revisión antes de repetir.
      assert.equal(fake.state.manualIntents.length, 0);
      const restarted = await request({ base: '/restarted' });
      assert.ok([201, 409].includes(restarted.status));
      if (restarted.status === 201) {
        t.diagnostic('BRECHA: otra instancia permite repetir sin revisión cuando el primer COMMIT no se aplicó');
        assert.notEqual(restarted.body.intent.reference, Buffer.alloc(32, 1).toString('base64url'));
        assert.equal(fake.randomCalls, 2);
      } else {
        assert.equal(fake.randomCalls, 1);
      }
    }
  });
});
