import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import http from 'node:http';
import mysql from 'mysql2/promise';
const socket = process.env.STRIPE_MANUAL_SYNTHETIC_SOCKET;
const enabled = typeof socket === 'string' && /^\/tmp\/vegavecina-mariadb-[A-Za-z0-9]+\/mysql\.sock$/.test(socket);
test('montaje real con índices ausentes y completos en MariaDB privado', { skip: !enabled }, async () => {
  process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/synthetic'; process.env.APP_ORIGIN = 'http://localhost:3333'; delete process.env.STRIPE_MANUAL_ENABLED;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { default: db } = await import('../server/lib/db.js');
  const pool = mysql.createPool({ socketPath: socket, user: 'root', database: 'stripe_manual_synthetic', dateStrings: true, connectionLimit: 8 });
  const oldExecute = db.execute, oldConnection = db.getConnection, RealDate = Date;
  db.execute = pool.execute.bind(pool); db.getConnection = pool.getConnection.bind(pool);
  globalThis.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ['2027-06-01T12:00:00Z'])); } static now() { return new RealDate('2027-06-01T12:00:00Z').getTime(); } };
  globalThis.__annualDbSession = (req, _res, next) => { req.session = { userId: Number(req.get('x-synthetic-user')), destroy(cb) { cb(); } }; next(); };
  let source = await readFile(join(root, 'server/index.js'), 'utf8');
  source = source.replace(/from '(\.\/[^']+)'/g, (_s, relative) => `from '${pathToFileURL(resolve(root, 'server', relative)).href}'`)
    .replace("from 'express'", `from '${pathToFileURL(createRequire(import.meta.url).resolve('express')).href}'`)
    .replace("const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');", `const root = ${JSON.stringify(root)};`)
    .replace('await validateProofStorage();', '').replace("app.use('/api', createSessionMiddleware());", "app.use('/api', globalThis.__annualDbSession);")
    .replace(/startAnnualScheduler\(\);\s*app\.listen\(port,[\s\S]*$/, 'export { app };');
  const { app } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const dir = await mkdtemp('/tmp/annual-http-synthetic-'), httpSocket = join(dir, 'app.sock');
  const server = await new Promise((done, fail) => { const s = app.listen(httpSocket, () => done(s)); s.on('error', fail); });
  const create = row => new Promise((done, fail) => {
    const req = http.request({ socketPath: httpSocket, path: '/api/member/stripe-manual/intents/v2', method: 'POST', headers: { origin: 'http://localhost:3333', 'content-type': 'application/json', 'x-synthetic-user': String(row.user), 'x-expected-user-id': String(row.user), 'x-expected-family-id': String(row.family) } }, res => { let data = ''; res.on('data', c => { data += c; }); res.on('end', () => done({ status: res.statusCode, body: JSON.parse(data) })); });
    req.on('error', fail); req.end(JSON.stringify({ chargeId: row.charge, mode: 'payment', consent: false }));
  });
  async function seed(label) {
    const [family] = await pool.execute("INSERT INTO families(address,status) VALUES (?, 'active')", [`Familia sintética ${label}`]);
    const [user] = await pool.execute("INSERT INTO users(family_id,name,email,password_hash,role,active) VALUES (?, 'Sintético', ?, 'x', 'member', 1)", [family.insertId, `${label}@example.invalid`]);
    const [charge] = await pool.execute("INSERT INTO charges(family_id,kind,year,description,amount_cents,due_date,status) VALUES (?, 'annual', 2027, 'Sintética', 2000, '2027-01-01', 'pending')", [family.insertId]);
    return { family: family.insertId, user: user.insertId, charge: charge.insertId };
  }
  try {
    const a = await seed('before'); let response = await create(a); assert.equal(response.status, 503, JSON.stringify(response)); assert.match(response.body.error, /tablas e índices/);
    assert.equal((await pool.execute('SELECT COUNT(*) AS n FROM stripe_manual_intents'))[0][0].n, 0);
    await pool.execute('ALTER TABLE families ADD UNIQUE KEY uq_synthetic_family_subscription (stripe_subscription_id)');
    response = await create(a); assert.equal(response.status, 201, JSON.stringify(response)); assert.equal(response.body.intent.chargeId, a.charge);
    const b = await seed('after'); await pool.execute('CREATE INDEX ix_synthetic_charge ON stripe_manual_intents(charge_id)');
    await pool.execute('ALTER TABLE stripe_manual_intents DROP INDEX uq_manual_intent_charge');
    response = await create(b); assert.equal(response.status, 503, JSON.stringify(response));
    assert.equal((await pool.execute('SELECT COUNT(*) AS n FROM stripe_manual_intents WHERE charge_id = ?', [b.charge]))[0][0].n, 0);
    assert.equal((await pool.execute('SELECT COUNT(*) AS n FROM payments'))[0][0].n, 0);
  } finally {
    await new Promise(done => server.close(done)); await rm(dir, { recursive: true, force: true });
    db.execute = oldExecute; db.getConnection = oldConnection; globalThis.Date = RealDate; delete globalThis.__annualDbSession; await pool.end(); await db.end();
  }
});
