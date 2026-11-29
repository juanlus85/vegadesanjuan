import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

// Se fija una URL imposible antes de importar el pool y se simulan todas las
// consultas; no se usan producción, correos ni servicios externos.
process.env.DATABASE_URL = 'mysql://unit:unit@127.0.0.1:1/no_database';
const { default: db } = await import('../server/lib/db.js');
const { createTransferProofRouter, MAX_PROOF_BYTES } = await import('../server/routes/transfer-proofs.js');

const samples = [
  { mime: 'application/pdf', bytes: Buffer.from('%PDF-1.7\ncontenido sintetico') },
  { mime: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) },
  { mime: 'image/png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]) },
];
const users = {
  1: { id: 1, family_id: null, role: 'admin', active: 1 },
  2: { id: 2, family_id: 21, role: 'member', active: 1 },
  3: { id: 3, family_id: 22, role: 'member', active: 1 },
  4: { id: 4, family_id: null, role: 'admin', active: 0 },
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const restore = (key, value) => value === undefined ? delete process.env[key] : process.env[key] = value;

async function fixture(mode, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vega-proof-view-'));
  const uploads = path.join(root, 'uploads');
  await fs.mkdir(uploads, { mode: 0o700 });
  const previous = { uploads: process.env.UPLOADS_DIR, mode: process.env.PROOF_STORAGE,
    execute: db.execute, getConnection: db.getConnection };
  process.env.UPLOADS_DIR = uploads;
  process.env.PROOF_STORAGE = mode;
  const state = { proofs: new Map(), users: structuredClone(users), proofReads: 0, failRead: false };
  db.getConnection = async () => { throw new Error('Conexión externa prohibida en prueba'); };
  db.execute = async (sql, args = []) => {
    const query = sql.replace(/\s+/g, ' ').trim();
    if (query.startsWith('SELECT id, family_id, role, active FROM users')) {
      const user = state.users[args[0]];
      return [user ? [user] : []];
    }
    if (query.startsWith('SELECT stored_name, original_name, mime_type, size_bytes FROM transfer_proofs') ||
        query.includes('LEFT JOIN transfer_proof_data')) {
      assert.match(query, /transfer_proof_purges/);
      assert.match(query, /pending/);
      state.proofReads++;
      if (state.failRead) throw new Error('DETALLE_PRIVADO_DE_BD');
      const row = state.proofs.get(args[0]);
      return [row && !row.pending ? [row] : []];
    }
    throw new Error('Consulta no simulada');
  };
  const app = express();
  // Sesión sintética deliberadamente con rol admin obsoleto: requireAdmin debe
  // consultar el rol y el estado reales en la base simulada en cada petición.
  app.use((req, _res, next) => {
    req.session = { userId: Number(req.get('X-Test-User')), role: 'admin', familyId: 21, destroy: cb => cb() };
    next();
  });
  app.use('/api', createTransferProofRouter());
  app.use((error, _req, res, _next) => {
    if (res.headersSent) return res.end();
    const status = error.status || 500;
    return res.status(status).json({ ok: false, error: status >= 500 && error.code !== 'TRANSFER_PROOF_STORAGE' ? 'Error interno.' : error.message });
  });
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (id, action = 'view', user = 1, options = {}) => fetch(`${base}/api/admin/transfer-proofs/${id}/${action}`, {
    ...options, headers: { ...(user ? { 'X-Test-User': String(user) } : {}), ...options.headers },
  });
  const add = async (sample = samples[0], family = 21) => {
    const id = randomUUID(), storedName = randomBytes(32).toString('hex');
    const row = { id, proof_id: id, family_id: family, user_id: 2, original_name: 'nombre-privado.pdf',
      stored_name: storedName, mime_type: sample.mime, size_bytes: sample.bytes.length,
      content: Buffer.from(sample.bytes), sha256: hash(sample.bytes) };
    state.proofs.set(id, row);
    await fs.writeFile(path.join(uploads, storedName), sample.bytes, { mode: 0o600 });
    return row;
  };
  try { await fn({ state, uploads, root, request, add }); }
  finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = previous.execute; db.getConnection = previous.getConnection;
    restore('UPLOADS_DIR', previous.uploads); restore('PROOF_STORAGE', previous.mode);
    await fs.rm(root, { recursive: true, force: true });
  }
}

function viewHeaders(response, mime) {
  assert.equal(response.headers.get('content-type'), mime);
  assert.equal(response.headers.get('content-disposition'), 'inline');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.doesNotMatch([...response.headers].map(([k, v]) => `${k}: ${v}`).join('\n'), /nombre-privado|DETALLE_PRIVADO/);
}

for (const mode of ['filesystem', 'mysql']) {
  test(`${mode}: vista inline de las tres firmas y descarga previa permanece attachment`, async () => {
    await fixture(mode, async ({ request, add }) => {
      for (const sample of samples) {
        const row = await add(sample);
        if (mode === 'filesystem') row.original_name = '../../"nombre-privado\r\nX-Inyectado: si.svg';
        const view = await request(row.id);
        assert.equal(view.status, 200);
        viewHeaders(view, sample.mime);
        assert.deepEqual(Buffer.from(await view.arrayBuffer()), sample.bytes);
        assert.equal(view.headers.get('x-inyectado'), null);
        const download = await request(row.id, 'download');
        assert.equal(download.status, 200);
        assert.match(download.headers.get('content-disposition'), /^attachment;/);
        assert.equal(download.headers.get('content-type'), sample.mime);
        assert.equal(download.headers.get('cache-control'), 'private, no-store');
        assert.equal(download.headers.get('content-security-policy'), "default-src 'none'; sandbox");
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), sample.bytes);
      }
      const row = await add();
      const range = await request(row.id, 'view', 1, { headers: { Range: 'bytes=0-3' } });
      assert.equal(range.status, 200); // No se implementan rangos parciales.
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), samples[0].bytes);
    });
  });

  test(`${mode}: requiere administrador activo real antes de mirar justificantes de cualquier familia`, async () => {
    await fixture(mode, async ({ request, add, state }) => {
      const a = await add(samples[0], 21), b = await add(samples[1], 22);
      for (const id of [a.id, b.id]) {
        for (const [user, expected] of [[null, 401], [2, 403], [3, 403], [4, 401], [99, 401]]) {
          const response = await request(id, 'view', user);
          assert.equal(response.status, expected);
          assert.equal(response.headers.get('cache-control'), 'private, no-store');
          const text = await response.text();
          assert.doesNotMatch(text, /contenido sintetico|nombre-privado/);
        }
      }
      assert.equal(state.proofReads, 0);
      assert.equal((await request('1')).status, 404);
      assert.equal((await request('FFFFFFFF-FFFF-4FFF-8FFF-FFFFFFFFFFFF')).status, 404);
      assert.equal(state.proofReads, 0);
      assert.equal((await request(randomUUID())).status, 404);
      assert.equal(state.proofReads, 1);
      state.users[1].role = 'member';
      assert.equal((await request(a.id)).status, 403);
      assert.equal(state.proofReads, 1);
      state.users[1].role = 'admin';
      assert.equal((await request(b.id)).status, 200);
    });
  });

  test(`${mode}: rechaza MIME, firmas y metadatos incompatibles, purga pendiente y errores privados`, async () => {
    await fixture(mode, async ({ request, add, state, uploads }) => {
      const row = await add(), valid = { ...row }, file = path.join(uploads, row.stored_name);
      const refused = async (statuses = [404, 503]) => {
        const response = await request(row.id);
        assert.ok(statuses.includes(response.status), `estado inesperado: ${response.status}`);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.doesNotMatch(await response.text(), /contenido sintetico|nombre-privado|DETALLE_PRIVADO/);
      };
      for (const mime of ['image/svg+xml', 'text/html', 'application/octet-stream', 'image/png']) {
        row.mime_type = mime;
        await refused();
        Object.assign(row, valid);
      }
      for (const size of [0, -1, MAX_PROOF_BYTES + 1, valid.size_bytes + 1]) {
        row.size_bytes = size;
        await refused();
        Object.assign(row, valid);
      }
      row.pending = true;
      await refused([404]);
      delete row.pending;
      if (mode === 'filesystem') {
        const html = Buffer.alloc(valid.size_bytes, 0x20);
        html.write('<svg onload=alert(1)>');
        await fs.writeFile(file, html);
        await refused([404]);
        await fs.writeFile(file, valid.content);
      } else {
        row.sha256 = '0'.repeat(64);
        await refused([503]);
        Object.assign(row, valid);
        row.content = Buffer.from('<html>datos falsos</html>');
        row.size_bytes = row.content.length;
        row.sha256 = hash(row.content);
        await refused([503]);
        Object.assign(row, valid);
        row.proof_id = null;
        await refused([503]);
        Object.assign(row, valid);
        row.original_name = 'mal\r\nX-Privado: valor';
        await refused([503]);
        Object.assign(row, valid);
      }
      state.failRead = true;
      await refused([mode === 'mysql' ? 503 : 500]);
    });
  });
}

test('filesystem: se verifican ruta, symlinks, hardlinks, propiedad/modos, tamaño y directorio privado', async () => {
  await fixture('filesystem', async ({ request, add, state, uploads, root }) => {
    const row = await add(), original = row.stored_name;
    const file = path.join(uploads, original);
    const get = async () => (await request(row.id)).status;
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    if (typeof process.getuid === 'function') assert.equal((await fs.stat(file)).uid, process.getuid());
    row.stored_name = '../fuera';
    assert.equal(await get(), 404);
    row.stored_name = original;
    await fs.chmod(file, 0o644);
    assert.equal(await get(), 404);
    await fs.chmod(file, 0o600);
    const other = path.join(root, 'otro');
    await fs.writeFile(other, samples[0].bytes, { mode: 0o600 });
    const link = 'a'.repeat(64), linkPath = path.join(uploads, link);
    await fs.symlink(other, linkPath);
    row.stored_name = link;
    assert.equal(await get(), 404);
    await fs.unlink(linkPath);
    await fs.link(other, linkPath);
    assert.equal(await get(), 404);
    await fs.unlink(linkPath);
    row.stored_name = original;
    await fs.chmod(uploads, 0o755);
    assert.equal(await get(), 503);
    await fs.chmod(uploads, 0o700);
    await fs.unlink(file);
    assert.equal(await get(), 404);
    assert.deepEqual(await fs.readFile(other), samples[0].bytes);
    assert.equal(state.proofs.size, 1);
  });
});

test('descarga y vista comparten exactamente el limitador por IP', async () => {
  await fixture('filesystem', async ({ request, state }) => {
    for (let i = 0; i < 120; i++) {
      const response = await request('identificador-invalido', i % 2 ? 'view' : 'download');
      assert.equal(response.status, 404);
      await response.arrayBuffer();
    }
    const limited = await request('identificador-invalido', 'view');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('cache-control'), 'private, no-store');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal(state.proofReads, 0);
  });
});
