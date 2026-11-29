import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import db from '../server/lib/db.js';
import { checkOrigin } from '../server/lib/auth.js';
import coreRouter from '../server/routes/core.js';
import eventsRouter from '../server/routes/events.js';
import stripeRouter from '../server/routes/stripe.js';
import { createTransferProofRouter, validateUploadsDirectory, MAX_PROOF_BYTES, MAX_CONCURRENT_PROOF_UPLOADS,
  MAX_FAMILY_PROOFS, MAX_FAMILY_PROOF_BYTES } from '../server/routes/transfer-proofs.js';

const pdf = Buffer.from('%PDF-1.7\nprueba local');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const users = {
  11: { id: 11, family_id: 21, role: 'member', active: 1 },
  12: { id: 12, family_id: null, role: 'admin', active: 1 },
  13: { id: 13, family_id: null, role: 'member', active: 1 },
  14: { id: 14, family_id: 21, role: 'member', active: 0 },
  15: { id: 15, family_id: 21, role: 'admin', active: 1 },
  16: { id: 16, family_id: 22, role: 'member', active: 1 },
  17: { id: 17, family_id: 21, role: 'member', active: 1 },
};
const origin = 'https://example.org';
const restore = (name, value) => value === undefined ? delete process.env[name] : process.env[name] = value;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
let fixtureNumber = 0;

async function fixture(fn, mode = 'filesystem', cookieSessions = false) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'vega-proof-test-'));
  const uploads = path.join(temporary, 'uploads');
  await fs.mkdir(uploads, { mode: 0o700 });
  const oldUploads = process.env.UPLOADS_DIR, oldOrigin = process.env.APP_ORIGIN, oldMode = process.env.PROOF_STORAGE, oldExecute = db.execute, oldGetConnection = db.getConnection;
  process.env.UPLOADS_DIR = uploads;
  process.env.APP_ORIGIN = origin;
  process.env.PROOF_STORAGE = mode;
  // Una familia distinta por fixture evita mezclar la cuarentena en memoria entre pruebas.
  const familyId = 2100 + ++fixtureNumber;
  const fixtureUsers = Object.fromEntries(Object.entries(users).map(([key, user]) => [key, {
    ...user, family_id: user.family_id === 21 ? familyId : user.family_id === 22 ? familyId + 100000 : user.family_id,
  }]));
  const state = { familyId, familyStatus: 'pending', users: fixtureUsers, proofs: [], data: [], sql: [], failInsert: false, failInsertAfterWrite: false,
    accountChanged: false, commitBehavior: 'normal', failReconcile: false, connectionRequests: 0 };
  const locks = new Map();
  db.getConnection = async () => {
    state.connectionRequests++;
    const connectionNumber = state.connectionRequests;
    if (state.getConnectionGate) {
      if (state.connectionRequests === MAX_CONCURRENT_PROOF_UPLOADS) state.connectionsWaiting?.resolve();
      await state.getConnectionGate.promise;
    }
    let pending = [];
    let pendingData = [];
    let unlock;
    let commitPending = false;
    let snapshot;
    const releaseLock = () => { if (unlock) { unlock(); unlock = undefined; } };
    return {
      async beginTransaction() {
        // Modelo sintético: BEGIN captura el snapshot; no emula TiDB.
        snapshot = state.proofs.map(proof => ({ ...proof }));
        (state.snapshots ||= [])[connectionNumber] = snapshot;
      },
      async execute(sql, args = []) {
        const query = sql.replace(/\s+/g, ' ').trim();
        state.sql.push(query);
        if (query.startsWith('SELECT id FROM families') || query.startsWith('SELECT id, status FROM families')) {
          const family = args[0];
          const previous = locks.get(family) || Promise.resolve();
          const gate = deferred();
          locks.set(family, gate.promise);
          await previous;
          unlock = () => { gate.resolve(); if (locks.get(family) === gate.promise) locks.delete(family); };
          if (state.beforeFamilyRead) { const hook = state.beforeFamilyRead; state.beforeFamilyRead = null; await hook(state); }
          return [[{ id: Object.hasOwn(state, 'returnedFamilyId') ? state.returnedFamilyId : family, status: state.familyStatus }]];
        }
        if (query.startsWith('SELECT id FROM users WHERE id = ? AND family_id = ?')) {
          if (state.beforeAccountLock) { const hook = state.beforeAccountLock; state.beforeAccountLock = null; await hook(state); }
          const user = fixtureUsers[args[0]];
          return [user && user.family_id === args[1] && user.role === 'member' && user.active ?
            [{ id: Object.hasOwn(state, 'returnedAccountId') ? state.returnedAccountId : user.id }] : []];
        }
        if (query.startsWith('SELECT COUNT(*) AS proof_count')) {
          const rows = snapshot.filter(proof => proof.family_id === args[0]);
          return [[{ proof_count: rows.length, total_bytes: rows.reduce((sum, proof) => sum + Number(proof.size_bytes), 0) }]];
        }
        if (query.startsWith('SELECT size_bytes FROM transfer_proofs WHERE family_id = ?')) {
          if (Object.hasOwn(state, 'quotaRowsOverride')) return [state.quotaRowsOverride];
          const source = query.endsWith('FOR UPDATE') ? state.proofs : snapshot;
          return [source.filter(proof => proof.family_id === args[0]).slice(0, 51).map(proof => ({ size_bytes: proof.size_bytes }))];
        }
        if (query.startsWith('INSERT INTO transfer_proofs')) {
          if (state.failInsert) throw new Error('simulated database failure');
          if (state.accountChanged) return [{ affectedRows: 0 }];
          const [id, original_name, stored_name, mime_type, size_bytes, user_id, family_id] = args;
          const user = fixtureUsers[user_id];
          if (!user || user.family_id !== family_id || user.role !== 'member' || !user.active) return [{ affectedRows: 0 }];
          pending.push({ id, original_name, stored_name, mime_type, size_bytes, user_id, family_id,
            created_at: '2026-11-24 12:00:00', address: 'Calle ficticia', name: 'Persona ficticia' });
          if (state.failInsertAfterWrite) throw new Error('INSERT accepted, response lost');
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('INSERT INTO transfer_proof_data')) {
          pendingData.push({ proof_id: args[0], content: Buffer.from(args[1]), sha256: args[2] });
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('SELECT id, family_id, user_id, original_name, mime_type, size_bytes FROM transfer_proofs')) {
          state.reconcileReached?.resolve();
          if (state.failReconcile) throw new Error('simulated unavailable reconciliation');
          return [state.proofs.filter(proof => proof.stored_name === args[0])];
        }
        throw new Error(`Consulta transaccional inesperada en prueba: ${query}`);
      },
      async commit() {
        if (state.holdFirstCommit && connectionNumber === 1) {
          state.commitReached.resolve();
          await state.commitGate.promise;
        }
        const behavior = state.commitBehavior;
        state.commitBehavior = 'normal';
        if (behavior === 'pending') {
          commitPending = true;
          const rows = pending;
          pending = [];
          state.commitGate.promise.then(() => { state.proofs.push(...rows); releaseLock(); });
          state.commitReached.resolve();
          throw new Error('COMMIT response lost while server is still working');
        }
        if (behavior !== 'rejected') { state.proofs.push(...pending); state.data.push(...pendingData); state.afterCommit?.(state); }
        pending = [];
        pendingData = [];
        releaseLock();
        if (behavior !== 'normal') throw new Error('COMMIT response lost');
      },
      async rollback() { pending = []; pendingData = []; releaseLock(); },
      release() {},
      destroy() { if (!commitPending) { pending = []; releaseLock(); } },
    };
  };
  db.execute = async (sql, args = []) => {
    const query = sql.replace(/\s+/g, ' ').trim();
    state.sql.push(query);
    if (query.startsWith('SELECT id, family_id, role, active FROM users')) return [[fixtureUsers[args[0]]].filter(Boolean)];
    if (query.startsWith('SELECT p.id, p.family_id')) {
      return [state.proofs.map(({ id, family_id, original_name, created_at, address, name }) => ({ id, family_id, original_name, created_at, address, name }))];
    }
    if (query.startsWith('SELECT stored_name, original_name, mime_type, size_bytes')) return [state.proofs.filter(p => p.id === args[0])];
    throw new Error(`Consulta inesperada en prueba: ${query}`);
  };
  const app = express();
  app.use(express.json({ limit: '128kb' }));
  if (cookieSessions) {
    app.use(session({ secret: 'solo-prueba-sintetica-no-operativa-123456', resave: false, saveUninitialized: false }));
    app.post('/_test/session/:id', (req, res) => {
      req.session.regenerate(error => {
        if (error) return res.sendStatus(500);
        req.session.userId = Number(req.params.id);
        return req.session.save(err => err ? res.sendStatus(500) : res.json({ ok: true }));
      });
    });
  } else {
    // Solo el entorno de prueba simula sesiones; producción usa express-session y MySQL.
    app.use('/api', (req, _res, next) => {
      const userId = Number(req.get('X-Test-User'));
      req.session = { userId, role: 'admin', familyId: 999, destroy: cb => cb() };
      next();
    });
  }
  app.use('/api', checkOrigin, coreRouter, eventsRouter, stripeRouter, createTransferProofRouter());
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return;
    const status = error.status || 500;
    res.status(status).json({ ok: false, error: status >= 500 && error.code !== 'TRANSFER_PROOF_STORAGE' ? 'Error interno.' : error.message });
  });
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (url, options = {}) => fetch(`${base}${url}`, options);
  const post = (body = pdf, extraHeaders = {}, user = '11', url = '/api/member/transfer-proof') => request(url, {
    method: 'POST', body, headers: { Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent('comprobante.pdf'), 'X-Test-User': user, ...extraHeaders },
  });
  try { await fn({ temporary, uploads, state, request, post, base }); }
  finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = oldExecute;
    db.getConnection = oldGetConnection;
    restore('UPLOADS_DIR', oldUploads); restore('APP_ORIGIN', oldOrigin); restore('PROOF_STORAGE', oldMode);
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

const admin = { 'X-Test-User': '12' };
const member = { 'X-Test-User': '11' };

test('la aplicación no arranca sin UPLOADS_DIR y explica qué falta', () => {
  const env = { ...process.env, APP_ORIGIN: origin, SESSION_SECRET: 'prueba-local-no-real-'.repeat(2),
    DATABASE_URL: 'mysql://fake:fake@127.0.0.1:1/no_real' };
  delete env.UPLOADS_DIR;
  const child = spawnSync(process.execPath, ['server/index.js'], { cwd: path.resolve('.'), env, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /UPLOADS_DIR es obligatorio/);
  assert.doesNotMatch(child.stdout, /Aplicación lista/);
});

test('el directorio debe existir, ser absoluto y privado, sin symlinks y fuera del proyecto', async () => {
  await fixture(async ({ temporary, uploads }) => {
    await validateUploadsDirectory();
    for (const bad of [undefined, 'relativo', path.join(temporary, 'inexistente'), path.resolve('.')]) {
      restore('UPLOADS_DIR', bad);
      await assert.rejects(validateUploadsDirectory(), error => error.code === 'TRANSFER_PROOF_STORAGE' && /UPLOADS_DIR/.test(error.message));
    }
    process.env.UPLOADS_DIR = uploads;
    await fs.chmod(uploads, 0o755);
    await assert.rejects(validateUploadsDirectory(), /0700/);
    await fs.chmod(uploads, 0o700);
    const link = path.join(temporary, 'link');
    await fs.symlink(uploads, link);
    process.env.UPLOADS_DIR = link;
    await assert.rejects(validateUploadsDirectory(), /enlaces simbólicos/);
    process.env.UPLOADS_DIR = uploads;
    await validateUploadsDirectory();
  });
});

test('subidas PDF, JPEG y PNG usan firma, nombres aleatorios y se descargan solo por admin', async () => {
  await fixture(async ({ uploads, state, post, request }) => {
    for (const [bytes, name, mime, extension] of [
      [pdf, '../../factura\r\n.pdf', 'application/pdf', '.pdf'],
      [jpeg, '..\\carpeta\\foto.exe', 'image/jpeg', '.jpg'],
      [png, 'recibo-ñ.png', 'image/png', '.png'],
    ]) {
      const upload = await post(bytes, { 'X-File-Name': encodeURIComponent(name) });
      assert.equal(upload.status, 201);
      const { id } = await upload.json();
      assert.match(id, /^[0-9a-f-]{36}$/);
      const row = state.proofs.find(p => p.id === id);
      assert.equal(row.mime_type, mime);
      assert.equal(row.family_id, state.familyId);
      assert.equal(row.user_id, 11);
      assert.equal(row.size_bytes, bytes.length);
      assert.match(row.stored_name, /^[a-f0-9]{64}$/);
      assert.doesNotMatch(row.original_name, /[/\\\r\n]/);
      assert.deepEqual(await fs.readFile(path.join(uploads, row.stored_name)), bytes);
      assert.equal((await fs.stat(path.join(uploads, row.stored_name))).mode & 0o777, 0o600);
      assert.equal((await request(`/api/admin/transfer-proofs/${id}/download`, { headers: member })).status, 403);
      const result = await request(`/api/admin/transfer-proofs/${id}/download`, { headers: admin });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('content-type'), mime);
      assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
      assert.match(result.headers.get('content-disposition'), /^attachment;/);
      assert.ok(result.headers.get('content-disposition').includes(extension));
      assert.doesNotMatch(result.headers.get('content-disposition'), /\.exe/);
      assert.equal(result.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
    }
    assert.equal(new Set(state.proofs.map(p => p.id)).size, 3);
    assert.equal(new Set(state.proofs.map(p => p.stored_name)).size, 3);
    assert.equal((await request('/api/admin/transfer-proofs')).status, 401);
    assert.equal((await request('/api/admin/transfer-proofs', { headers: member })).status, 403);
    const listing = await request('/api/admin/transfer-proofs', { headers: admin });
    const { ok, proofs } = await listing.json();
    assert.equal(ok, true);
    assert.equal(proofs.length, 3);
    assert.deepEqual(Object.keys(proofs[0]).sort(), ['address', 'created_at', 'family_id', 'id', 'name', 'original_name']);
    assert.ok(state.sql.every(q => !/\b(?:charges|payments)\b/i.test(q)));
  });
});

test('se rechazan firmas falsas, nombres mal codificados, compresión y contenido incorrecto', async () => {
  await fixture(async ({ uploads, state, post }) => {
    assert.equal((await post(Buffer.from('no es un PDF'), { 'X-File-Name': 'prueba.pdf' })).status, 415);
    assert.equal((await post(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).status, 415);
    assert.equal((await post(Buffer.alloc(0))).status, 415);
    assert.equal((await post(pdf, { 'X-File-Name': '%XX' })).status, 400);
    assert.equal((await post(pdf, { 'X-File-Name': '' })).status, 400);
    assert.equal((await post(pdf, { 'Content-Encoding': 'gzip' })).status, 415);
    assert.equal((await post('{}', { 'Content-Type': 'application/json' })).status, 415);
    assert.equal(state.proofs.length, 0);
    assert.deepEqual(await fs.readdir(uploads), []);
  });
});

test('la excepción CSRF es exclusiva, exige Origin exacto y XMLHttpRequest', async () => {
  await fixture(async ({ post, request, state }) => {
    assert.equal((await post(pdf, { Origin: '' })).status, 403);
    assert.equal((await post(pdf, { Origin: 'https://attacker.example' })).status, 403);
    assert.equal((await post(pdf, { 'X-Requested-With': '' })).status, 403);
    assert.equal((await post(pdf, { 'X-Requested-With': 'xmlhttprequest' })).status, 403);
    process.env.APP_ORIGIN = `${origin}/`;
    assert.equal((await post()).status, 201);
    assert.equal((await post(pdf, { Origin: 'https://attacker.example' })).status, 403);
    assert.equal((await post(pdf, { 'X-Requested-With': '' })).status, 403);
    process.env.APP_ORIGIN = origin;
    assert.equal((await post(pdf, {}, '11', '/api/member/transfer-proof/')).status, 415);
    assert.equal((await post(pdf, {}, '11', '/api/otro')).status, 415);
    assert.equal((await request('/api/member/transfer-proof', { method: 'PUT', body: pdf, headers: {
      Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream', 'X-Test-User': '11',
    } })).status, 415);
    assert.equal((await request('/api/otro', { method: 'POST', body: '{}', headers: {
      Origin: 'https://attacker.example', 'Content-Type': 'application/json',
    } })).status, 403);
    assert.equal(state.proofs.length, 1);
  });
});

test('es necesario usuario activo con rol member y familia; no se confía en el rol de la sesión', async () => {
  await fixture(async ({ post, state }) => {
    assert.equal((await post(pdf, {}, '')).status, 401);
    assert.equal((await post(pdf, {}, '12')).status, 403);
    assert.equal((await post(pdf, {}, '13')).status, 403);
    assert.equal((await post(pdf, {}, '14')).status, 401);
    assert.equal((await post(pdf, {}, '15')).status, 403);
    assert.equal(state.proofs.length, 0);
  });
});

test('el límite real es 8 MiB inclusive y el exceso responde 413', async () => {
  await fixture(async ({ post, state }) => {
    const exact = Buffer.alloc(MAX_PROOF_BYTES, 0x41); pdf.copy(exact);
    assert.equal((await post(exact)).status, 201);
    assert.equal(state.proofs[0].size_bytes, MAX_PROOF_BYTES);
    const oversized = Buffer.alloc(MAX_PROOF_BYTES + 1, 0x41); pdf.copy(oversized);
    assert.equal((await post(oversized)).status, 413);
    assert.equal(state.proofs.length, 1);
  });
});

test('fallos de INSERT y cambios de familia eliminan el archivo solo tras descartar su índice', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.failInsert = true;
    assert.equal((await post()).status, 500);
    assert.deepEqual(await fs.readdir(uploads), []);
    assert.ok(!state.sql.some(q => q.includes('WHERE stored_name = ?')), 'falló el INSERT antes de crear el archivo');
    state.failInsert = false; state.failInsertAfterWrite = true;
    assert.equal((await post()).status, 500);
    assert.deepEqual(await fs.readdir(uploads), []);
    assert.equal(state.proofs.length, 0); // el ROLLBACK revierte incluso el INSERT aceptado
    state.failInsertAfterWrite = false; state.accountChanged = true;
    assert.equal((await post()).status, 409);
    assert.deepEqual(await fs.readdir(uploads), []);
    assert.equal(state.proofs.length, 0);
  });
});

test('una respuesta de COMMIT perdida se reconcilia por clave y no deja índices sin archivo', async () => {
  await fixture(async ({ uploads, state, post, request }) => {
    state.commitBehavior = 'accepted';
    const response = await post();
    assert.equal(response.status, 201);
    const { id } = await response.json();
    const row = state.proofs.find(proof => proof.id === id);
    assert.ok(row);
    assert.deepEqual(await fs.readFile(path.join(uploads, row.stored_name)), pdf);
    assert.equal((await request(`/api/admin/transfer-proofs/${id}/download`, { headers: admin })).status, 200);
    assert.ok(state.sql.some(q => q.includes('WHERE stored_name = ?') && q.endsWith('FOR UPDATE')));
    state.commitBehavior = 'rejected';
    assert.equal((await post()).status, 500);
    assert.deepEqual(await fs.readdir(uploads), [row.stored_name]);
    assert.equal(state.proofs.length, 1);
  });
});

test('la reconciliación espera al COMMIT todavía en curso antes de decidir si falta el índice', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.commitBehavior = 'pending';
    state.commitGate = deferred();
    state.commitReached = deferred();
    const responsePromise = post();
    try {
      await Promise.race([state.commitReached.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('COMMIT no alcanzado')), 3000))]);
      const deadline = Date.now() + 3000;
      while (state.sql.filter(q => /SELECT id(?:, status)? FROM families/.test(q)).length < 2 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(state.sql.filter(q => /SELECT id(?:, status)? FROM families/.test(q)).length, 2);
      assert.equal(state.sql.some(q => q.includes('WHERE stored_name = ?')), false);
      assert.equal((await fs.readdir(uploads)).length, 1);
    } finally { state.commitGate.resolve(); }
    const response = await responsePromise;
    assert.equal(response.status, 201);
    const row = state.proofs[0];
    assert.deepEqual(await fs.readFile(path.join(uploads, row.stored_name)), pdf);
  });
});

test('si no se puede reconciliar se conserva en cuarentena y se cuenta localmente en la cuota', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.proofs.push(...Array.from({ length: MAX_FAMILY_PROOFS - 1 }, (_, i) => ({
      id: `existente-${i}`, family_id: state.familyId, size_bytes: 1,
    })));
    state.commitBehavior = 'rejected';
    state.failReconcile = true;
    assert.equal((await post()).status, 500);
    const files = await fs.readdir(uploads);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9]{64}$/);
    assert.deepEqual(await fs.readFile(path.join(uploads, files[0])), pdf);
    assert.equal((await fs.stat(path.join(uploads, files[0]))).mode & 0o777, 0o600);
    state.failReconcile = false;
    assert.equal((await post()).status, 409);
    assert.deepEqual(await fs.readdir(uploads), files);
  });
});

test('si se pierde COMMIT y también falla la consulta, conserva el archivo incluso si ya hay índice', async () => {
  await fixture(async ({ uploads, state, post, request }) => {
    state.commitBehavior = 'accepted';
    state.failReconcile = true;
    assert.equal((await post()).status, 500);
    const row = state.proofs[0];
    assert.ok(row);
    assert.deepEqual(await fs.readFile(path.join(uploads, row.stored_name)), pdf);
    const download = await request(`/api/admin/transfer-proofs/${row.id}/download`, { headers: admin });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdf);
  });
});

test('un fallo de borrado deja el archivo privado identificado y lo cuenta en la cuota local', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.proofs.push(...Array.from({ length: MAX_FAMILY_PROOFS - 1 }, (_, i) => ({
      id: `existente-${i}`, family_id: state.familyId, size_bytes: 1,
    })));
    const unlink = fs.unlink;
    fs.unlink = async filename => {
      if (String(filename).startsWith('/proc/self/fd/')) throw new Error('simulated filesystem failure');
      return unlink(filename);
    };
    try {
      state.commitBehavior = 'rejected';
      assert.equal((await post()).status, 500);
    } finally { fs.unlink = unlink; }
    const files = await fs.readdir(uploads);
    assert.equal(files.length, 1);
    assert.deepEqual(await fs.readFile(path.join(uploads, files[0])), pdf);
    assert.equal((await post()).status, 409);
  });
});

test('la cuota por familia se verifica bajo bloqueo entre subidas simultáneas y no afecta a otra familia', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.proofs.push(...Array.from({ length: MAX_FAMILY_PROOFS - 1 }, (_, i) => ({
      id: `existente-${i}`, family_id: state.familyId, size_bytes: 1,
    })));
    const responses = await Promise.all([post(), post()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
    assert.equal(state.proofs.filter(proof => proof.family_id === state.familyId).length, MAX_FAMILY_PROOFS);
    assert.equal((await fs.readdir(uploads)).length, 1);
    assert.equal((await post(pdf, {}, '16')).status, 201);
    assert.equal((await fs.readdir(uploads)).length, 2);
    assert.ok(state.sql.some(q => q === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE'));
  });
});

test('la cuota por bytes permite el límite exacto y rechaza la siguiente subida antes de escribir', async () => {
  await fixture(async ({ uploads, state, post }) => {
    state.proofs.push({ id: 'existente', family_id: state.familyId, size_bytes: MAX_FAMILY_PROOF_BYTES - pdf.length });
    assert.equal((await post()).status, 201);
    assert.equal((await fs.readdir(uploads)).length, 1);
    assert.equal((await post()).status, 409);
    assert.equal((await fs.readdir(uploads)).length, 1);
  });
});

test('el límite por proceso no encola subidas y libera los huecos al terminar', async () => {
  await fixture(async ({ state, post }) => {
    state.getConnectionGate = deferred();
    state.connectionsWaiting = deferred();
    const uploads = Array.from({ length: MAX_CONCURRENT_PROOF_UPLOADS }, () => post());
    try {
      await Promise.race([state.connectionsWaiting.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('subidas no alcanzaron la base')), 3000))]);
      const refused = await post();
      assert.equal(refused.status, 503);
      assert.equal(refused.headers.get('retry-after'), '30');
    } finally { state.getConnectionGate.resolve(); }
    assert.deepEqual((await Promise.all(uploads)).map(response => response.status), Array(MAX_CONCURRENT_PROOF_UPLOADS).fill(201));
    assert.equal((await post()).status, 201);
  });
});

test('un cliente desconectado no libera el hueco si su operación de base sigue en curso', async () => {
  await fixture(async ({ state, post, request }) => {
    state.getConnectionGate = deferred();
    state.connectionsWaiting = deferred();
    const controller = new AbortController();
    const disconnected = request('/api/member/transfer-proof', {
      method: 'POST', body: pdf, signal: controller.signal, headers: {
        Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
        'X-File-Name': 'prueba.pdf', 'X-Test-User': '11',
      },
    }).catch(error => error);
    const rest = Array.from({ length: MAX_CONCURRENT_PROOF_UPLOADS - 1 }, () => post());
    try {
      await Promise.race([state.connectionsWaiting.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('subidas no alcanzaron la base')), 3000))]);
      controller.abort();
      assert.equal((await disconnected).name, 'AbortError');
      assert.equal((await post()).status, 503);
    } finally { state.getConnectionGate.resolve(); }
    assert.deepEqual((await Promise.all(rest)).map(response => response.status), Array(MAX_CONCURRENT_PROOF_UPLOADS - 1).fill(201));
    assert.equal((await post()).status, 201);
  });
});

test('los cuerpos interrumpidos liberan los huecos de subida', async () => {
  await fixture(async ({ base, post }) => {
    const partial = Array.from({ length: MAX_CONCURRENT_PROOF_UPLOADS }, () => {
      const req = http.request(`${base}/api/member/transfer-proof`, { method: 'POST', headers: {
        Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
        'X-File-Name': 'prueba.pdf', 'X-Test-User': '11', 'Content-Length': String(MAX_PROOF_BYTES),
      } });
      req.on('error', () => {});
      req.write(pdf);
      return req;
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal((await post()).status, 503);
    } finally { partial.forEach(req => req.destroy()); }
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await post()).status, 201);
  });
});

test('la descarga rechaza rutas manipuladas, enlaces, archivos alterados e id inválido', async () => {
  await fixture(async ({ temporary, uploads, state, request, post }) => {
    const response = await post();
    const { id } = await response.json();
    const row = state.proofs[0], realName = row.stored_name;
    const get = proofId => request(`/api/admin/transfer-proofs/${proofId}/download`, { headers: admin });
    assert.equal((await get('1')).status, 404);
    row.stored_name = '../fuera';
    assert.equal((await get(id)).status, 404);
    const outside = path.join(temporary, 'fuera');
    await fs.writeFile(outside, pdf, { mode: 0o600 });
    const linkName = 'a'.repeat(64);
    await fs.symlink(outside, path.join(uploads, linkName));
    row.stored_name = linkName;
    assert.equal((await get(id)).status, 404);
    await fs.unlink(path.join(uploads, linkName));
    await fs.link(outside, path.join(uploads, linkName));
    assert.equal((await get(id)).status, 404);
    await fs.unlink(path.join(uploads, linkName));
    row.stored_name = realName;
    await fs.writeFile(path.join(uploads, realName), Buffer.alloc(pdf.length, 0x61));
    assert.equal((await get(id)).status, 404);
    assert.deepEqual(await fs.readFile(outside), pdf);
  });
});

test('la frecuencia de subida está limitada por IP', async () => {
  await fixture(async ({ post }) => {
    for (let i = 0; i < 12; i++) assert.equal((await post(Buffer.from('incorrecto'))).status, 415);
    assert.equal((await post()).status, 429);
  });
});

function v2(request, state, body = pdf, options = {}) {
  return request('/api/member/transfer-proof/v2', { method: 'POST', body, headers: {
    Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
    'X-File-Name': 'sintetico.pdf', 'X-Test-User': options.user ?? '11',
    'X-Expected-User-Id': '11', 'X-Expected-Family-Id': String(state.familyId), ...options.headers,
  } });
}

for (const mode of ['filesystem', 'mysql']) {
  test(`v2 ${mode}: autentica identidad exacta y CSRF antes de guardar el documento`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const [options, expected] of [
        [{ user: '' }, 401], [{ user: '16' }, 409], [{ user: '17' }, 409],
        [{ headers: { 'X-Expected-User-Id': '' } }, 400],
        [{ headers: { 'X-Expected-User-Id': '011' } }, 400],
        [{ headers: { 'X-Expected-User-Id': '9007199254740992' } }, 400],
        [{ headers: { 'X-Expected-Family-Id': '1e3' } }, 400],
        [{ headers: { 'X-Expected-Family-Id': String(state.familyId + 1) } }, 409],
        [{ headers: { Origin: '' } }, 403], [{ headers: { Origin: 'https://attacker.example' } }, 403],
        [{ headers: { 'X-Requested-With': '' } }, 403],
        [{ headers: { 'X-Requested-With': 'xmlhttprequest' } }, 403],
        [{ user: '12' }, 403], [{ user: '13' }, 403], [{ user: '14' }, 401],
      ]) assert.equal((await v2(request, state, pdf, options)).status, expected);
      assert.equal(state.connectionRequests, 0);
      assert.equal(state.proofs.length, 0); assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
      const saved = await v2(request, state);
      assert.equal(saved.status, 201); assert.equal((await saved.json()).ok, true);
      assert.equal(state.proofs.length, 1);
      assert.equal(state.proofs[0].user_id, 11); assert.equal(state.proofs[0].family_id, state.familyId);
      if (mode === 'mysql') {
        assert.equal(state.data.length, 1); assert.deepEqual(state.data[0].content, pdf);
        assert.deepEqual(await fs.readdir(uploads), []);
      } else {
        assert.deepEqual(await fs.readFile(path.join(uploads, state.proofs[0].stored_name)), pdf);
        assert.equal(state.data.length, 0);
      }
      const familyLock = state.sql.findIndex(sql => sql === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE');
      const userLock = state.sql.findIndex(sql => sql.startsWith('SELECT id FROM users WHERE id = ? AND family_id = ?') && sql.endsWith('FOR UPDATE'));
      const quotaLock = state.sql.findIndex(sql => sql === 'SELECT size_bytes FROM transfer_proofs WHERE family_id = ? LIMIT 51 FOR UPDATE');
      const insert = state.sql.findIndex(sql => sql.startsWith('INSERT INTO transfer_proofs'));
      assert.ok(familyLock !== -1 && userLock > familyLock && quotaLock > userLock && insert > quotaLock);
      assert.ok(state.sql[insert].includes('u.family_id = ?') && state.sql[insert].includes("u.role = 'member' AND u.active = TRUE"));
      assert.ok(state.sql.every(sql => !/\b(?:charges|payments)\b/i.test(sql)));
    }, mode);
  });

  test(`v2 ${mode}: cambios simultáneos de vinculación e INSERT fallan sin archivos ni filas`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      const reached = deferred(), continueChange = deferred();
      state.beforeAccountLock = async current => {
        reached.resolve(); await continueChange.promise;
        current.users[11].family_id = current.familyId + 100000;
      };
      const pending = v2(request, state);
      await Promise.race([reached.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no llegó a la carrera')), 3000))]);
      continueChange.resolve();
      assert.equal((await pending).status, 409);
      assert.equal(state.proofs.length, 0); assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
      assert.ok(!state.sql.some(sql => sql.startsWith('INSERT INTO transfer_proofs')));
      state.users[11].family_id = state.familyId;
      state.accountChanged = true;
      assert.equal((await v2(request, state)).status, 409, 'INSERT valida también la vinculación');
      assert.equal(state.proofs.length, 0); assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
    }, mode);
  });

  test(`v2 ${mode}: la cookie sustituida por otra pestaña no asocia el documento a otra familia`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      const login = async id => {
        const response = await request(`/_test/session/${id}`, { method: 'POST' });
        assert.equal(response.status, 200);
        const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
        assert.ok(cookie); return cookie;
      };
      const cookieA = await login(11), cookieB = await login(16), sameFamily = await login(17);
      assert.notEqual(cookieA, cookieB);
      assert.equal((await v2(request, state, pdf, { headers: { Cookie: cookieB } })).status, 409);
      assert.equal((await v2(request, state, pdf, { headers: { Cookie: sameFamily } })).status, 409);
      assert.equal(state.proofs.length, 0); assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
      assert.equal((await v2(request, state, pdf, { headers: { Cookie: cookieA } })).status, 201);
      assert.equal(state.proofs[0].user_id, 11); assert.equal(state.proofs[0].family_id, state.familyId);
    }, mode, true);
  });

  test(`v2 ${mode}: binario íntegro de 8 MiB, exceso, firma, nombre, compresión y tipo`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const [bytes, headers, expected] of [
        [Buffer.alloc(0), {}, 415], [Buffer.from('falso'), {}, 415],
        [pdf, { 'X-File-Name': '%XX' }, 400], [pdf, { 'X-File-Name': '' }, 400],
        [pdf, { 'Content-Encoding': 'gzip' }, 415], [pdf, { 'Content-Type': 'text/plain' }, 415],
        [Buffer.from('{"action":"start","size":20}'), { 'Content-Type': 'application/json' }, 415],
      ]) assert.equal((await v2(request, state, bytes, { headers })).status, expected);
      const bytes = Buffer.alloc(MAX_PROOF_BYTES, 0x41); pdf.copy(bytes);
      assert.equal((await v2(request, state, bytes)).status, 201);
      assert.equal(state.proofs.length, 1); assert.equal(state.proofs[0].size_bytes, MAX_PROOF_BYTES);
      if (mode === 'filesystem') assert.deepEqual(await fs.readFile(path.join(uploads, state.proofs[0].stored_name)), bytes);
      else assert.deepEqual(state.data[0].content, bytes);
      const oversized = Buffer.alloc(MAX_PROOF_BYTES + 1, 0x41); pdf.copy(oversized);
      assert.equal((await v2(request, state, oversized)).status, 413);
      assert.equal(state.proofs.length, 1);
    }, mode);
  });

  test(`v2 ${mode}: JPEG y PNG se reciben íntegros en una petición`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const [bytes, mime] of [[jpeg, 'image/jpeg'], [png, 'image/png']]) {
        assert.equal((await v2(request, state, bytes)).status, 201);
        const index = state.proofs.length - 1, proof = state.proofs[index];
        assert.equal(proof.mime_type, mime);
        if (mode === 'filesystem') assert.deepEqual(await fs.readFile(path.join(uploads, proof.stored_name)), bytes);
        else assert.deepEqual(state.data[index].content, bytes);
      }
    }, mode);
  });

  test(`v2 ${mode}: una familia desactivada al adquirir el bloqueo no recibe justificantes`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      const reached = deferred(), proceed = deferred();
      state.beforeFamilyRead = async current => {
        reached.resolve(); await proceed.promise; current.familyStatus = 'inactive';
      };
      const result = v2(request, state);
      try {
        await Promise.race([reached.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no se alcanzó el bloqueo')), 3000))]);
      } finally { proceed.resolve(); }
      assert.equal((await result).status, 409);
      assert.equal(state.proofs.length, 0); assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
      assert.ok(!state.sql.some(sql => sql.startsWith('INSERT INTO transfer_proofs')));
    }, mode);
  });

  test(`v2 ${mode}: estado familiar y reconciliación conservan los bloqueos correctos`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const status of ['pending', 'active']) {
        state.familyStatus = status;
        assert.equal((await v2(request, state)).status, 201);
      }
      for (const status of ['inactive', null, 'desconocido']) {
        state.familyStatus = status;
        const before = state.sql.length;
        assert.equal((await v2(request, state)).status, 409);
        assert.ok(!state.sql.slice(before).some(sql => sql.startsWith('INSERT INTO transfer_proofs')));
      }
      assert.equal(state.proofs.length, 2);
      assert.equal((await fs.readdir(uploads)).length, mode === 'filesystem' ? 2 : 0);
      if (mode === 'filesystem') {
        state.familyStatus = 'active'; state.commitBehavior = 'accepted';
        state.afterCommit = current => { current.familyStatus = 'inactive'; };
        assert.equal((await v2(request, state)).status, 201, 'COMMIT perdido se reconcilia aunque la familia cambie de estado');
        assert.ok(state.sql.includes('SELECT id FROM families WHERE id = ? FOR UPDATE'));
        assert.equal(state.proofs.length, 3);
      }
    }, mode);
  });

  test(`v2 ${mode}: cuota por familia serializa dos subidas simultáneas`, async () => {
    await fixture(async ({ request, state }) => {
      state.proofs.push(...Array.from({ length: MAX_FAMILY_PROOFS - 1 }, (_, i) => ({
        id: `existente-${i}`, family_id: state.familyId, size_bytes: 1,
      })));
      const responses = await Promise.all([v2(request, state), v2(request, state)]);
      assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
      assert.equal(state.proofs.length, MAX_FAMILY_PROOFS);
    }, mode);
  });

  for (const limit of ['count', 'bytes']) {
    test(`v2 ${mode}: snapshot anterior sintético no omite la subida confirmada, cuota por ${limit}`, async () => {
      await fixture(async ({ request, state, uploads }) => {
        if (limit === 'count') {
          state.proofs.push(...Array.from({ length: 49 }, (_, i) => ({ id: `existente-${i}`, family_id: state.familyId, size_bytes: 1 })));
        } else {
          state.proofs.push({ id: 'existente', family_id: state.familyId, size_bytes: MAX_FAMILY_PROOF_BYTES - pdf.length });
        }
        state.holdFirstCommit = true; state.commitReached = deferred(); state.commitGate = deferred();
        const first = v2(request, state);
        await Promise.race([state.commitReached.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('COMMIT no alcanzado')), 3000))]);
        const second = v2(request, state);
        try {
          const deadline = Date.now() + 3000;
          while (state.sql.filter(sql => sql === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE').length < 2 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          assert.equal(state.sql.filter(sql => sql === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE').length, 2);
          assert.equal(state.snapshots[2].length, limit === 'count' ? 49 : 1);
          assert.equal(state.sql.filter(sql => sql.startsWith('SELECT size_bytes FROM transfer_proofs')).length, 1);
        } finally { state.commitGate.resolve(); }
        assert.equal((await first).status, 201);
        assert.equal((await second).status, 409);
        assert.equal(state.proofs.length, limit === 'count' ? 50 : 2);
        assert.equal(state.data.length, mode === 'mysql' ? 1 : 0);
        assert.equal((await fs.readdir(uploads)).length, mode === 'filesystem' ? 1 : 0);
        assert.equal(state.sql.filter(sql => sql === 'SELECT size_bytes FROM transfer_proofs WHERE family_id = ? LIMIT 51 FOR UPDATE').length, 2);
        assert.ok(!state.sql.some(sql => sql.startsWith('SELECT COUNT(*) AS proof_count')));
      }, mode);
    });
  }

  test(`v2 ${mode}: más de 50 filas y tamaños SQL inseguros fallan antes de guardar`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const count of [50, 51, 60]) {
        state.proofs = Array.from({ length: count }, (_, i) => ({ id: `existente-${i}`, family_id: state.familyId, size_bytes: 1 }));
        assert.equal((await v2(request, state)).status, 409);
      }
      state.proofs = [];
      for (const invalid of [null, true, '', '1e2', -1, 1.5, '9007199254740992']) {
        state.quotaRowsOverride = [{ size_bytes: invalid }];
        assert.ok((await v2(request, state)).status >= 500);
      }
      state.quotaRowsOverride = [{ size_bytes: '9007199254740991' }, { size_bytes: 1 }];
      assert.ok((await v2(request, state)).status >= 500);
      assert.ok(!state.sql.some(sql => sql.startsWith('INSERT INTO transfer_proofs')));
      assert.equal(state.data.length, 0);
      assert.deepEqual(await fs.readdir(uploads), []);
    }, mode);
  });

  test(`v2 ${mode}: identificadores SQL se validan sin coerciones implícitas`, async () => {
    await fixture(async ({ request, state, uploads }) => {
      for (const invalid of [null, true, `${state.familyId}e0`, `${state.familyId}.0`]) {
        state.returnedFamilyId = invalid;
        assert.equal((await v2(request, state)).status, 409);
      }
      delete state.returnedFamilyId;
      for (const invalid of [null, true, '11e0', '11.0']) {
        state.returnedAccountId = invalid;
        assert.equal((await v2(request, state)).status, 409);
      }
      delete state.returnedAccountId;
      assert.ok(!state.sql.some(sql => sql.startsWith('INSERT INTO transfer_proofs')));
      assert.deepEqual(await fs.readdir(uploads), []);
      state.returnedFamilyId = String(state.familyId);
      state.returnedAccountId = '11';
      assert.equal((await v2(request, state)).status, 201);
    }, mode);
  });
}

// No enviamos ningún byte: un rechazo rápido demuestra que CSRF, sesión e
// identidad preceden al parser raw y no reservan un hueco de subida.
function headersOnly(base, state, overrides = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(`${base}/api/member/transfer-proof/v2`, { method: 'POST', headers: {
      Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
      'X-File-Name': 'sintetico.pdf', 'X-Test-User': '11', 'Content-Length': String(MAX_PROOF_BYTES),
      'X-Expected-User-Id': '11', 'X-Expected-Family-Id': String(state.familyId), ...overrides,
    } }, res => {
      res.resume(); res.on('end', () => { settled = true; clearTimeout(timer); resolve(res.statusCode); req.destroy(); });
    });
    const timer = setTimeout(() => { settled = true; req.destroy(); reject(new Error('Se intentó leer el cuerpo antes de rechazar')); }, 2500);
    req.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    req.flushHeaders();
  });
}

test('v2 rechaza origen, sesión e identidad solo con cabeceras y antes de leer el cuerpo', async () => {
  await fixture(async ({ base, state }) => {
    for (const [headers, status] of [
      [{ Origin: '' }, 403], [{ 'X-Requested-With': '' }, 403], [{ 'X-Test-User': '' }, 401],
      [{ 'X-Test-User': '16' }, 409], [{ 'X-Test-User': '17' }, 409],
      [{ 'X-Expected-User-Id': '' }, 400], [{ 'X-Expected-Family-Id': '0' }, 400],
    ]) assert.equal(await headersOnly(base, state, headers), status);
    assert.equal(state.connectionRequests, 0); assert.equal(state.proofs.length, 0);
  });
});

test('limitación previa: el JSON global se lee antes de autenticar aunque v2 no admita JSON', async () => {
  await fixture(async ({ base, state }) => {
    const body = JSON.stringify({ action: 'start', size: 20 });
    let responseReceived = false;
    const outcome = new Promise((resolve, reject) => {
      const req = http.request(`${base}/api/member/transfer-proof/v2`, { method: 'POST', headers: {
        Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json',
        'X-Test-User': '16', 'X-Expected-User-Id': '11', 'X-Expected-Family-Id': String(state.familyId),
        'Content-Length': Buffer.byteLength(body),
      } }, res => { responseReceived = true; res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.write(body.slice(0, -1));
      setTimeout(() => {
        try { assert.equal(responseReceived, false); assert.equal(state.sql.length, 0); req.end(body.slice(-1)); }
        catch (error) { req.destroy(); reject(error); }
      }, 150);
    });
    assert.equal(await outcome, 415);
  });
});

test('v1 y v2 comparten el límite de simultaneidad y liberan los huecos', async () => {
  await fixture(async ({ state, post, request }) => {
    state.getConnectionGate = deferred(); state.connectionsWaiting = deferred();
    const pending = [post(), post(), v2(request, state), v2(request, state)];
    try {
      await Promise.race([state.connectionsWaiting.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('no se alcanzaron las operaciones')), 3000))]);
      const refused = await v2(request, state);
      assert.equal(refused.status, 503); assert.equal(refused.headers.get('retry-after'), '30');
    } finally { state.getConnectionGate.resolve(); }
    assert.deepEqual((await Promise.all(pending)).map(response => response.status), [201, 201, 201, 201]);
    assert.equal((await v2(request, state)).status, 201);
  });
});

test('las subidas binarias v2 interrumpidas liberan los huecos', async () => {
  await fixture(async ({ base, request, state }) => {
    const partial = Array.from({ length: MAX_CONCURRENT_PROOF_UPLOADS }, () => {
      const req = http.request(`${base}/api/member/transfer-proof/v2`, { method: 'POST', headers: {
        Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
        'X-File-Name': 'sintetico.pdf', 'X-Test-User': '11', 'Content-Length': String(MAX_PROOF_BYTES),
        'X-Expected-User-Id': '11', 'X-Expected-Family-Id': String(state.familyId),
      } });
      req.on('error', () => {}); req.write(pdf); return req;
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.equal((await v2(request, state)).status, 503);
    } finally { partial.forEach(req => req.destroy()); }
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await v2(request, state)).status, 201);
  });
});

test('v1 y v2 comparten el límite de frecuencia y el límite JSON global sigue en 128 KiB', async () => {
  await fixture(async ({ post, request, state }) => {
    for (let i = 0; i < 6; i++) assert.equal((await post(Buffer.from('falso'))).status, 415);
    for (let i = 0; i < 6; i++) assert.equal((await v2(request, state, Buffer.from('falso'))).status, 415);
    assert.equal((await v2(request, state)).status, 429);
    const json = await request('/api/otro', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: 'a'.repeat(128 * 1024) }) });
    assert.equal(json.status, 413);
  });
});

test('un backend anterior falla cerrado para el binario y nunca recurre a v1', async () => {
  const previous = process.env.APP_ORIGIN; process.env.APP_ORIGIN = origin;
  let v1Calls = 0, oldV2Calls = 0;
  const oldFilter = (req, res, next) => {
    const contentType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (req.method === 'POST' && req.path === '/member/transfer-proof' && contentType === 'application/octet-stream') {
      if (req.get('Origin') !== origin || req.get('X-Requested-With') !== 'XMLHttpRequest') return res.sendStatus(403);
      return next();
    }
    return req.method !== 'DELETE' && contentType !== 'application/json' ? res.sendStatus(415) : next();
  };
  const app = express(); app.use(express.json({ limit: '128kb' }));
  app.use('/legacy-filter/api', oldFilter);
  app.use('/new-filter/api', checkOrigin);
  for (const prefix of ['/legacy-filter/api', '/new-filter/api']) {
    app.post(`${prefix}/member/transfer-proof`, (_req, res) => { v1Calls++; res.status(201).json({ ok: true }); });
  }
  app.post('/legacy-filter/api/member/transfer-proof/v2', (_req, res) => { oldV2Calls++; res.sendStatus(200); });
  app.use((_req, res) => res.sendStatus(404));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = prefix => fetch(`${base}${prefix}/member/transfer-proof/v2`, { method: 'POST', body: pdf,
      headers: { Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/octet-stream',
        'X-Expected-User-Id': '11', 'X-Expected-Family-Id': '21' } });
    assert.equal((await send('/legacy-filter/api')).status, 415);
    assert.equal((await send('/new-filter/api')).status, 404);
    assert.equal(v1Calls, 0); assert.equal(oldV2Calls, 0);
  } finally { await new Promise(resolve => server.close(resolve)); restore('APP_ORIGIN', previous); }
});

test.after(async () => { await db.end(); });
