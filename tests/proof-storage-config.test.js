import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import db from '../server/lib/db.js';
import { proofStorageMode, validateProofStorage } from '../server/routes/transfer-proofs.js';

const original = { mode: process.env.PROOF_STORAGE, url: process.env.DATABASE_URL,
  uploads: process.env.UPLOADS_DIR, query: db.query, execute: db.execute };
const restore = (key, value) => value === undefined ? delete process.env[key] : process.env[key] = value;

async function fixture(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vega-config-'));
  await fs.chmod(dir, 0o700);
  process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/no_real';
  process.env.UPLOADS_DIR = dir;
  db.query = async () => [[{ max_allowed_packet: 64 * 1024 * 1024 }]];
  db.execute = async () => [[]];
  try { await fn(); }
  finally {
    restore('PROOF_STORAGE', original.mode);
    restore('DATABASE_URL', original.url);
    restore('UPLOADS_DIR', original.uploads);
    db.query = original.query;
    db.execute = original.execute;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('el almacén solo puede ser filesystem o mysql, sin fallback silencioso', async () => {
  await fixture(async () => {
    delete process.env.PROOF_STORAGE;
    assert.equal(proofStorageMode(), 'filesystem');
    process.env.PROOF_STORAGE = 'mysql';
    assert.equal(proofStorageMode(), 'mysql');
    process.env.PROOF_STORAGE = 'desconocido';
    assert.throws(proofStorageMode, /PROOF_STORAGE/);
    await assert.rejects(validateProofStorage(), /PROOF_STORAGE/);
  });
});

test('mysql requiere la base, el esquema y un límite de paquete suficiente', async () => {
  await fixture(async () => {
    process.env.PROOF_STORAGE = 'mysql';
    delete process.env.DATABASE_URL;
    await assert.rejects(validateProofStorage(), /DATABASE_URL/);
    process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/no_real';
    await validateProofStorage();
    db.query = async () => [[{ max_allowed_packet: 8 * 1024 * 1024 }]];
    await assert.rejects(validateProofStorage(), /max_allowed_packet/);
    db.query = async () => [[{}]];
    await assert.rejects(validateProofStorage(), /max_allowed_packet/);
    db.query = async () => [[{ max_allowed_packet: 64 * 1024 * 1024 }]];
    db.execute = async () => { throw new Error('missing table'); };
    await assert.rejects(validateProofStorage(), /migraciones/);
  });
});

test('mysql rechaza el cambio si existen justificantes de disco sin migrar', async () => {
  await fixture(async () => {
    process.env.PROOF_STORAGE = 'mysql';
    db.execute = async () => [[{ id: 'legacy' }]];
    await assert.rejects(validateProofStorage(), /pendientes de migrar/);
  });
});

test('filesystem rechaza el cambio si existen justificantes de MySQL sin migrar', async () => {
  await fixture(async () => {
    process.env.PROOF_STORAGE = 'filesystem';
    await validateProofStorage();
    db.execute = async () => [[{ proof_id: 'blob' }]];
    await assert.rejects(validateProofStorage(), /pendientes de migrar/);
  });
});

test.after(async () => { await db.end(); });
