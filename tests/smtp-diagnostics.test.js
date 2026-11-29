import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import nodemailer from 'nodemailer';

process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/smtp_test_synthetic';
process.env.APP_ORIGIN = 'http://localhost:3333';
process.env.SMTP_PASSWORD = 'PASSWORD_SECRET_SYNTHETIC';
const { default: db } = await import('../server/lib/db.js');
const { classifySmtpError, verifySmtp } = await import('../server/lib/mail.js');
const { default: router } = await import('../server/routes/core.js');
const originalTransport = nodemailer.createTransport;
const originalDb = { execute: db.execute, query: db.query, getConnection: db.getConnection };
const settings = { smtpHost: 'smtp-secret.example.invalid', smtpPort: '587', smtpSecure: 'false', smtpUser: 'usuario-secret@example.invalid', smtpFrom: 'remitente-secret@example.invalid', contactRecipients: 'destino-secret@example.invalid' };
const secrets = ['PASSWORD_SECRET_SYNTHETIC', 'smtp-secret.example.invalid', 'usuario-secret@example.invalid', 'remitente-secret@example.invalid', 'destino-secret@example.invalid', 'RESPUESTA_CRUDA_SECRETA', 'MENSAJE_PRIVADO', 'COMANDO_PRIVADO'];
const logs = [];
const originalError = console.error;
console.error = (...args) => logs.push(args.join(' '));
let verifyCalls = 0, sendCalls = 0, closed = 0, optionsSeen, behavior = 'success', resolveVerify;
nodemailer.createTransport = options => {
  optionsSeen = options;
  if (behavior === 'create-error') { const e = new Error('RESPUESTA_CRUDA_SECRETA'); e.code = 'EAUTH'; throw e; }
  return {
    async verify() {
      verifyCalls++;
      if (behavior === 'hold') return new Promise(resolve => { resolveVerify = resolve; });
      if (behavior === 'false') return false;
      if (behavior !== 'success') { const e = new Error('RESPUESTA_CRUDA_SECRETA COMANDO_PRIVADO'); e.code = behavior; e.response = secrets.join(' '); throw e; }
      return true;
    },
    async sendMail() {
      sendCalls++;
      const error = new Error('RESPUESTA_CRUDA_SECRETA MENSAJE_PRIVADO'); error.code = 'EAUTH'; error.response = secrets.join(' '); throw error;
    },
    close() { closed++; },
  };
};
let account = { id: 1, family_id: null, role: 'admin', active: 1 }, saved = { ...settings }, sessionGone = false, contactWrites = [];
db.query = async sql => {
  assert.equal(sql, 'SELECT setting_key, setting_value FROM settings');
  return [Object.entries(saved).map(([setting_key, setting_value]) => ({ setting_key, setting_value }))];
};
db.execute = async (sql) => {
  if (sql.startsWith('SELECT id, family_id, role, active FROM users')) return [account ? [{ ...account }] : []];
  if (sql.startsWith('INSERT INTO contacts')) return [{ insertId: 71 }];
  if (sql.startsWith('UPDATE contacts')) { contactWrites.push(sql); return [{ affectedRows: 1 }]; }
  throw new Error('Unexpected synthetic database query');
};
db.getConnection = async () => ({ async beginTransaction() {}, async commit() {}, async rollback() {}, release() {}, async execute(sql) { contactWrites.push(sql); return [{ affectedRows: 1 }]; } });
const app = express(); app.set('trust proxy', 1); app.use(express.json());
app.use((req, _res, next) => {
  req.session = { userId: Number(req.get('X-Test-User')) || undefined, role: 'admin', destroy(cb) { cb(); }, reload(cb) { cb(sessionGone ? new Error('not found') : null); } };
  next();
});
app.use('/api', router);
const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
let ipCounter = 1;
async function request(path, { user = 1, expected = 1, origin = 'http://localhost:3333', type = 'application/json', data = '{}', ip = `192.0.2.${ipCounter++}` } = {}) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: 'POST', headers: { 'X-Test-User': String(user), 'X-Expected-User-Id': String(expected), 'X-Forwarded-For': ip, Origin: origin, 'Content-Type': type }, body: data });
  return { status: response.status, headers: response.headers, text: await response.text() };
}
const diag = (options) => request('/admin/settings/smtp-diagnostics', options);
const noSecrets = text => { for (const secret of secrets) assert.ok(!text.includes(secret), `No debe divulgarse ${secret}`); };

test('clasificación por códigos conocidos, nunca por mensajes ni códigos arbitrarios', () => {
  for (const [code, category] of [['EDNS', 'dns'], ['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'], ['ECONNREFUSED', 'network'], ['ECONNECTION', 'network'], ['ETLS', 'tls'], ['CERT_HAS_EXPIRED', 'tls'], ['EAUTH', 'auth'], ['ETIMEDOUT', 'timeout'], ['OTHER_SECRET', 'other']]) {
    assert.equal(classifySmtpError({ code, message: secrets.join(' ') }).category, category);
  }
  assert.deepEqual(classifySmtpError({ code: 'ESOCKET', cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }), { category: 'tls', code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.deepEqual(classifySmtpError({ code: 'ESOCKET', originalCode: 'ERR_TLS_CERT_ALTNAME_INVALID' }), { category: 'tls', code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.deepEqual(classifySmtpError({ code: secrets.join(' ') }), { category: 'other', code: 'OTHER' });
});

test('verify usa exclusivamente la configuración guardada y la contraseña del proceso', async () => {
  const beforeSend = sendCalls, beforeVerify = verifyCalls;
  const result = await verifySmtp(settings);
  assert.equal(result.verified, true); assert.equal(result.category, 'success');
  assert.equal(verifyCalls, beforeVerify + 1); assert.equal(sendCalls, beforeSend);
  assert.equal(optionsSeen.host, settings.smtpHost); assert.equal(optionsSeen.auth.pass, process.env.SMTP_PASSWORD);
  assert.equal(optionsSeen.secure, false); assert.equal(optionsSeen.requireTLS, true); assert.equal(optionsSeen.tls.rejectUnauthorized, true); assert.equal(optionsSeen.forceAuth, true);
  await verifySmtp({ ...settings, smtpPort: '465', smtpSecure: 'true' });
  assert.equal(optionsSeen.secure, true); assert.equal(optionsSeen.requireTLS, false); assert.equal(optionsSeen.tls.rejectUnauthorized, true);
  const noMailAddresses = await verifySmtp({ ...settings, smtpFrom: '', contactRecipients: '' }); assert.equal(noMailAddresses.verified, true);
  const before = verifyCalls; delete process.env.SMTP_PASSWORD;
  assert.equal((await verifySmtp(settings)).category, 'configuration'); assert.equal(verifyCalls, before);
  process.env.SMTP_PASSWORD = 'PASSWORD_SECRET_SYNTHETIC';
  assert.equal((await verifySmtp({ ...settings, smtpPort: '0' })).category, 'configuration');
});

test('fallos y excepciones se clasifican sin filtrar datos y sin reintentos', async () => {
  for (const [fault, category] of [['EDNS', 'dns'], ['ECONNREFUSED', 'network'], ['ETLS', 'tls'], ['EAUTH', 'auth'], ['ETIMEDOUT', 'timeout'], ['secreto-arbitrario', 'other'], ['false', 'other'], ['create-error', 'auth']]) {
    behavior = fault; const before = verifyCalls, result = await verifySmtp(settings);
    assert.equal(result.category, category); assert.equal(result.verified, false); assert.ok(verifyCalls - before <= 1); noSecrets(JSON.stringify(result));
  }
  behavior = 'success'; noSecrets(logs.join('\n')); assert.ok(closed > 0);
});

test('ruta: origen, JSON, autenticación, identidad, no-store y ajuste guardado', async () => {
  const before = verifyCalls;
  assert.equal((await diag({ user: 0 })).status, 401);
  account.role = 'member'; assert.equal((await diag()).status, 403); account.role = 'admin';
  assert.equal((await diag({ expected: 2 })).status, 409);
  assert.equal((await diag({ origin: 'https://foreign.example' })).status, 403);
  assert.equal((await diag({ type: 'text/plain' })).status, 415);
  assert.equal((await diag({ data: '{"smtpHost":"attacker"}' })).status, 400);
  assert.equal(verifyCalls, before);
  const result = await diag(); assert.equal(result.status, 200); assert.match(result.headers.get('content-type'), /^application\/json/); assert.equal(result.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(JSON.parse(result.text).identity, { userId: 1 }); assert.equal(JSON.parse(result.text).verified, true); noSecrets(result.text);
  saved = { ...settings, smtpHost: '' }; const missing = await diag(); assert.equal(JSON.parse(missing.text).category, 'configuration'); saved = { ...settings };
});

test('concurrencia, sesión caducada y límite de frecuencia no desencadenan reintentos', async () => {
  behavior = 'hold'; const first = diag();
  for (let i = 0; i < 200 && !resolveVerify; i++) await new Promise(r => setTimeout(r, 1));
  assert.ok(resolveVerify); const concurrent = await diag(); assert.equal(concurrent.status, 409);
  sessionGone = true; resolveVerify(true); const expired = await first; assert.equal(expired.status, 409); assert.ok(!expired.text.includes('verified'));
  sessionGone = false; behavior = 'success'; resolveVerify = null;
  const ip = '192.0.2.250';
  for (let i = 0; i < 5; i++) assert.equal((await diag({ ip })).status, 200);
  const before = verifyCalls; const limited = await diag({ ip }); assert.equal(limited.status, 429); assert.equal(verifyCalls, before);
});

test('contacto conserva resultado incierto y registra solo categoría segura', async () => {
  behavior = 'success'; const before = sendCalls;
  const result = await request('/contact', { data: JSON.stringify({ name: 'Persona sintética', email: 'cliente@example.invalid', message: 'MENSAJE_PRIVADO' }) });
  assert.equal(result.status, 503); assert.match(result.text, /resultado es incierto; no reenvíes/i); assert.equal(sendCalls, before + 1);
  assert.equal(JSON.parse(result.text).unknownCount, 1); noSecrets(result.text); noSecrets(logs.join('\n'));
  assert.ok(logs.some(line => line.includes('contacto auth EAUTH')));
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  nodemailer.createTransport = originalTransport; Object.assign(db, originalDb); console.error = originalError;
  await db.end();
});
