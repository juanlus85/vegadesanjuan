import test from 'node:test';
import assert from 'node:assert/strict';
import db from '../server/lib/db.js';
import { checkOrigin, requireAdmin } from '../server/lib/auth.js';

function response() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('un fallo de MySQL se propaga y no autoriza por el rol guardado en sesión', async () => {
  const original = db.execute;
  const failure = new Error('Base de datos no disponible');
  db.execute = async () => { throw failure; };
  try {
    const req = { session: { userId: 42, role: 'admin' } };
    const res = response();
    const calls = [];
    await requireAdmin(req, res, error => calls.push(error));
    assert.deepEqual(calls, [failure]);
  } finally { db.execute = original; }
});

test('una revocación de administrador surte efecto en la siguiente solicitud', async () => {
  const original = db.execute;
  db.execute = async () => [[{ id: 42, family_id: 7, role: 'member', active: 1 }]];
  try {
    const req = { session: { userId: 42, role: 'admin' } };
    const res = response();
    let called = false;
    await requireAdmin(req, res, () => { called = true; });
    assert.equal(called, false);
    assert.equal(res.statusCode, 403);
    assert.equal(req.session.role, 'member');
  } finally { db.execute = original; }
});

test('la excepción binaria solo amplía POST a la ruta v2 exacta con los controles CSRF de v1', () => {
  const previous = process.env.APP_ORIGIN;
  const origin = 'https://example.org';
  process.env.APP_ORIGIN = origin;
  const evaluate = (path, method = 'POST', overrides = {}) => {
    const headers = { origin, 'x-requested-with': 'XMLHttpRequest', 'content-type': 'application/octet-stream', ...overrides };
    const req = { path, method, get: name => headers[name.toLowerCase()] };
    const res = response(); let passed = false;
    checkOrigin(req, res, () => { passed = true; });
    return passed ? 'next' : res.statusCode;
  };
  try {
    for (const path of ['/member/transfer-proof', '/member/transfer-proof/v2']) {
      assert.equal(evaluate(path), 'next');
      assert.equal(evaluate(path, 'POST', { 'content-type': 'Application/Octet-Stream; charset=binary' }), 'next');
      for (const headers of [
        { origin: undefined }, { origin: '' }, { origin: 'null' },
        { origin: 'https://evil.example' }, { origin: `${origin}/` },
        { 'x-requested-with': undefined }, { 'x-requested-with': 'xmlhttprequest' },
      ]) assert.equal(evaluate(path, 'POST', headers), 403);
    }
    for (const path of ['/member/transfer-proof/v2/', '/member/transfer-proof/v2/extra',
      '/member/transfer-proof/v20', '/member/transfer-proof//v2', '/MEMBER/transfer-proof/v2',
      '/member/transfer-proof/%76%32', '/other']) assert.equal(evaluate(path), 415, path);
    for (const method of ['PUT', 'PATCH']) assert.equal(evaluate('/member/transfer-proof/v2', method), 415);
    // DELETE y las rutas JSON mantienen el comportamiento global preexistente.
    assert.equal(evaluate('/other', 'DELETE'), 'next');
    assert.equal(evaluate('/other', 'POST', { 'content-type': 'application/json' }), 'next');
    assert.equal(evaluate('/member/transfer-proof/v2', 'POST', { origin: undefined, 'sec-fetch-site': 'cross-site' }), 403);
    process.env.APP_ORIGIN = 'https://example.org/path';
    assert.equal(evaluate('/member/transfer-proof/v2'), 503);
  } finally {
    if (previous === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = previous;
  }
});

test.after(async () => { await db.end(); });
