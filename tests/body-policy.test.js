import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { installTransferProofBodyPolicy } from '../server/lib/body-policy.js';

const proofPaths = ['/api/member/transfer-proof', '/api/member/transfer-proof/v2'];
const binary = Buffer.from('%PDF-1.7\ncontenido ficticio de prueba');
const rejection = { ok: false, error: 'Se requiere application/octet-stream.' };

function pathVariants(path) {
  return [path, path.toUpperCase(), `${path}/`, `${path.toUpperCase()}/`,
    `${path}?valor=ficticio`, `${path}/?valor=ficticio`,
    path.replace('/api/member/', '/ApI/MeMbEr/').replace('/v2', '/V2'),
    path.replace('/api/member/', '/api//member/'),
    `${path.toUpperCase().replace('/API/MEMBER/', '/API//MEMBER/')}/?valor=ficticio`];
}

async function fixture(run) {
  const app = express();
  const traces = new Map();
  let nextId = 0;

  // Instrumentar intentos de lectura sin suscribirse a datos ni consumir el stream.
  app.use((req, res, next) => {
    const trace = [];
    traces.set(req.get('X-Test-Id'), trace);
    req.testTrace = trace;
    for (const method of ['read', 'pipe', 'resume']) {
      const original = req[method];
      req[method] = function (...args) {
        trace.push(`stream:${method}`);
        return original.apply(this, args);
      };
    }
    const originalOn = req.on;
    req.on = function (event, ...args) {
      if (event === 'data' || event === 'readable') trace.push(`stream:on:${event}`);
      return originalOn.call(this, event, ...args);
    };
    const originalEnd = res.end;
    res.end = function (...args) {
      trace.push('response');
      return originalEnd.apply(this, args);
    };
    next();
  });

  // Mismo orden relevante que producción; webhook y guardias son ficticios.
  const webhookRaw = express.raw({ type: 'application/json', limit: '1mb' });
  app.post('/api/stripe/webhook', (req, res, next) => {
    req.testTrace.push('webhook-raw');
    webhookRaw(req, res, next);
  }, (req, res) => {
    req.testTrace.push('webhook-handler');
    res.json({ raw: Buffer.isBuffer(req.body), body: req.body.toString() });
  });
  installTransferProofBodyPolicy(app);
  const jsonParser = express.json({ limit: '128kb' });
  app.use((req, res, next) => {
    req.testTrace.push('json');
    jsonParser(req, res, next);
  });

  const router = express.Router();
  const rawParser = express.raw({ type: 'application/octet-stream', limit: '8mb', inflate: false });
  router.post(['/member/transfer-proof', '/member/transfer-proof/v2'], (req, res, next) => {
    req.testTrace.push('guard');
    if (req.get('X-Test-Allow') !== 'yes') return res.status(403).json({ ok: false });
    return next();
  }, (req, res, next) => {
    req.testTrace.push('raw');
    rawParser(req, res, next);
  }, (req, res) => {
    req.testTrace.push('proof-handler');
    res.json({ raw: Buffer.isBuffer(req.body), hex: Buffer.isBuffer(req.body) ? req.body.toString('hex') : null });
  });
  app.use('/api', router);
  app.all('*', (req, res) => {
    req.testTrace.push('other');
    res.json({ body: req.body });
  });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: 'Error ficticio del parser.' }));

  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const port = server.address().port;

  function request(path, { method = 'POST', type = 'application/json', body = Buffer.from('{"ficticio":true}'),
    allow = false, partialLength = null } = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const id = String(++nextId);
    const headers = { 'X-Test-Id': id, Connection: 'close', 'Content-Length': partialLength ?? bytes.length };
    if (type !== null) headers['Content-Type'] = type;
    if (allow) headers['X-Test-Allow'] = 'yes';
    return new Promise((resolve, reject) => {
      let settled = false;
      const client = http.request({ host: '127.0.0.1', port, path, method, headers }, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          settled = true;
          const text = Buffer.concat(chunks).toString();
          if (partialLength !== null) client.destroy();
          resolve({ status: response.statusCode, text, trace: traces.get(id) || [] });
        });
      });
      client.setTimeout(4000, () => client.destroy(new Error('Tiempo agotado en solicitud de prueba.')));
      client.on('error', error => { if (!settled) reject(error); });
      if (partialLength !== null) client.write(bytes);
      else client.end(bytes);
    });
  }

  try { await run(request); }
  finally { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
}

function json(response) { return JSON.parse(response.text); }
function beforeResponse(trace) { return trace.slice(0, trace.indexOf('response')); }
function assertRejectedBeforeParsers(response, label) {
  assert.equal(response.status, 415, label);
  assert.deepEqual(json(response), rejection, label);
  const before = beforeResponse(response.trace);
  assert.ok(response.trace.includes('response'), label);
  assert.equal(before.some(step => step === 'json' || step === 'raw' || step === 'guard'), false, label);
  assert.equal(before.some(step => step.startsWith('stream:')), false, `${label}: lectura de stream antes de responder`);
}

test('producción instala la política entre el webhook y el parser JSON global', async () => {
  const source = await readFile(new URL('../server/index.js', import.meta.url), 'utf8');
  assert.match(source, /import\s*\{\s*installTransferProofBodyPolicy\s*\}\s*from\s*['"]\.\/lib\/body-policy\.js['"]/);
  const install = 'installTransferProofBodyPolicy(app);';
  assert.equal(source.split(install).length - 1, 1);
  const webhook = source.indexOf("app.post('/api/stripe/webhook'");
  const barrier = source.indexOf(install);
  const parser = source.indexOf("app.use(express.json({ limit: '128kb' }))");
  const session = source.indexOf("app.use('/api', createSessionMiddleware())");
  const csrf = source.indexOf("app.use('/api', checkOrigin)");
  assert.ok(webhook >= 0 && webhook < barrier && barrier < parser && parser < session && session < csrf);
});

test('POST v1 y v2: tipos no binarios, JSON inválido y JSON grande se rechazan antes de cualquier parser', async () => {
  await fixture(async request => {
    const samples = [
      { type: 'application/json', body: '{"ficticio":true}' },
      { type: 'APPLICATION/JSON; charset=utf-8', body: '{json inválido' },
      { type: 'application/json', body: `{"ficticio":"${'x'.repeat(256 * 1024)}"}` },
      { type: 'text/plain', body: 'texto ficticio' },
      { type: 'application/x-www-form-urlencoded', body: 'ficticio=1' },
      { type: 'multipart/form-data; boundary=ficticia', body: '--ficticia--' },
      { type: null, body: 'sin tipo' },
      { type: 'application/octet-streamx', body: 'no binario' },
      { type: 'application/octet-stream, application/json', body: 'no binario' },
    ];
    for (const base of proofPaths) {
      for (const path of pathVariants(base)) {
        for (const sample of samples) {
          const response = await request(path, sample);
          assertRejectedBeforeParsers(response, `${path} ${sample.type}`);
        }
      }
    }
    for (const path of proofPaths) {
      const empty = await request(path, { type: null, body: '' });
      assertRejectedBeforeParsers(empty, `${path} sin cuerpo ni tipo`);
    }
  });
});

test('el rechazo no espera al cuerpo completo ni registra el cuerpo o las cabeceras ficticias', async () => {
  const logs = [];
  const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
  for (const method of Object.keys(saved)) console[method] = (...args) => logs.push(args);
  try {
    await fixture(async request => {
      for (const path of proofPaths) {
        const response = await request(path, {
          type: 'application/json', body: '{"secreto-ficticio":"', partialLength: 1024 * 1024,
        });
        assertRejectedBeforeParsers(response, path);
        assert.doesNotMatch(response.text, /secreto-ficticio/);
      }
    });
  } finally {
    Object.assign(console, saved);
  }
  assert.deepEqual(logs, []);
});

test('el binario v1/v2 pasa por JSON sin lectura y llega al raw solo tras el guardia simulado', async () => {
  await fixture(async request => {
    for (const base of proofPaths) {
      for (const path of pathVariants(base)) {
        for (const type of ['application/octet-stream', 'APPLICATION/OCTET-STREAM', 'application/octet-stream; charset=binary']) {
          const denied = await request(path, { type, body: binary });
          assert.equal(denied.status, 403, `${path} ${type}`);
          const deniedBefore = beforeResponse(denied.trace);
          assert.ok(deniedBefore.includes('json') && deniedBefore.includes('guard'), path);
          assert.equal(deniedBefore.includes('raw'), false, path);
          assert.equal(deniedBefore.some(step => step.startsWith('stream:')), false, path);

          const allowed = await request(path, { type, body: binary, allow: true });
          assert.equal(allowed.status, 200, `${path} ${type}`);
          assert.deepEqual(json(allowed), { raw: true, hex: binary.toString('hex') });
          const events = allowed.trace;
          const guard = events.indexOf('guard'), raw = events.indexOf('raw'), handler = events.indexOf('proof-handler');
          assert.ok(events.indexOf('json') >= 0 && events.indexOf('json') < guard && guard < raw && raw < handler, path);
          assert.equal(events.slice(0, guard).some(step => step.startsWith('stream:')), false, path);
        }
      }
    }
  });
});

test('JSON en rutas vecinas y otros métodos conserva el parser global', async () => {
  await fixture(async request => {
    const neighbors = ['/api/member/transfer-proofs', '/api/member/transfer-proof-v2',
      '/api/member/transfer-proof/v2x', '/api/member/transfer-proof/extra',
      '/api/member/transfer-proof//', '/api/member/transfer-proof/v2//',
      '/api/member/transfer-proof/v2/extra', '/api/member/transfer-proof%2Fv2',
      '/api///member/transfer-proof', '/api/member//transfer-proof',
      '/apix/member/transfer-proof', '/api/member/transfer-proof.json'];
    for (const path of neighbors) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      assert.deepEqual(json(response), { body: { ficticio: true } }, path);
      assert.ok(response.trace.includes('json') && response.trace.includes('other'), path);
      assert.equal(response.trace.includes('guard'), false, path);
    }
    for (const path of proofPaths) {
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
        const response = await request(path, { method });
        assert.equal(response.status, 200, `${method} ${path}`);
        assert.ok(response.trace.includes('json'), method);
        if (method === 'OPTIONS') {
          // El router de justificantes simulado, no la barrera, responde automáticamente.
          assert.equal(response.text, 'POST');
          assert.equal(response.trace.includes('guard'), false);
        } else {
          if (method !== 'HEAD') assert.deepEqual(json(response), { body: { ficticio: true } });
          assert.ok(response.trace.includes('other'), method);
        }
      }
    }
    const invalid = await request('/api/otra-ruta', { body: '{json inválido' });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.trace.includes('json'));
    const large = await request('/api/otra-ruta', { body: `{"a":"${'x'.repeat(256 * 1024)}"}` });
    assert.equal(large.status, 413);
    assert.ok(large.trace.includes('json'));
  });
});

test('el webhook ficticio conserva su parser raw de JSON anterior a la barrera', async () => {
  await fixture(async request => {
    for (const path of ['/api/stripe/webhook', '/API/STRIPE/WEBHOOK/']) {
      const body = '{"evento":"ficticio"}';
      const response = await request(path, { body });
      assert.equal(response.status, 200, path);
      assert.deepEqual(json(response), { raw: true, body }, path);
      assert.ok(response.trace.includes('webhook-raw') && response.trace.includes('webhook-handler'));
      assert.equal(response.trace.includes('json'), false);
      assert.equal(response.trace.includes('guard'), false);
    }
  });
});
