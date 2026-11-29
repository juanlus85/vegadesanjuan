import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// El pool nunca se usa: se sustituyen sus dos puntos de entrada y se rechazan
// las consultas inesperadas. La URL es una salvaguarda adicional, no una BD.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/legacy_events_synthetic';
const { default: db } = await import('../server/lib/db.js');
const { default: eventsRouter } = await import('../server/routes/events.js');

function syntheticDatabase() {
  const fake = {
    state: {
      families: [{ id: 1, status: 'pending' }, { id: 2, status: 'active' }],
      users: [
        { id: 11, family_id: 1, role: 'member', active: 1 },
        { id: 22, family_id: 2, role: 'admin', active: 1 },
      ],
      events: [
        { id: 42, title: 'Evento publicado', starts_at: '2026-12-10 12:00:00', published: 1 },
        { id: 43, title: 'Otro evento', starts_at: '2026-12-11 12:00:00', published: 1 },
        { id: 44, title: 'No publicado', starts_at: '2026-12-12 12:00:00', published: 0 },
      ],
      members: [{ family_id: 1 }, { family_id: 1 }, { family_id: 2 }],
      rsvps: [{ event_id: 42, family_id: 1, attending: 1 }, { event_id: 43, family_id: 2, attending: 1 }],
      orders: [
        { event_id: 42, family_id: 1, member_qty: 1, status: 'paid', expires_at: null },
        { event_id: 42, family_id: 1, member_qty: 2, status: 'pending', expires_at: null },
        { event_id: 42, family_id: 1, member_qty: 3, status: 'needs_review', expires_at: null },
        { event_id: 42, family_id: 1, member_qty: 9, status: 'pending', expires_at: 'expired' },
        { event_id: 42, family_id: 1, member_qty: 9, status: 'cancelled', expires_at: null },
        { event_id: 42, family_id: 2, member_qty: 7, status: 'paid', expires_at: null },
      ],
    },
    calls: [],
    beforeFamilyLock: null,
    beforeAccountLock: null,
    failAt: null,
    session: null,
    destroyed: false,
  };
  let inTransaction = false;
  const log = (operation, sql, args) => {
    const normalized = sql?.replace(/\s+/g, ' ').trim();
    fake.calls.push({ operation, sql: normalized, args: args ? [...args] : undefined });
    return normalized;
  };
  const maybeFail = point => {
    if (fake.failAt === point) throw new Error(`fallo sintético: ${point}`);
  };
  const userRow = id => {
    const row = fake.state.users.find(user => user.id === Number(id));
    return row ? [{ ...row }] : [];
  };
  fake.execute = async (sql, args = []) => {
    const query = log('pool', sql, args);
    assert.equal(query, 'SELECT id, family_id, role, active FROM users WHERE id = ? LIMIT 1');
    return [userRow(args[0])];
  };
  const conn = {
    async beginTransaction() { log('begin'); inTransaction = true; },
    async execute(sql, args = []) {
      assert.equal(inTransaction, true, 'las lecturas protegidas deben estar en la transacción');
      const query = log('tx', sql, args);
      if (query === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE') {
        if (fake.beforeFamilyLock) await fake.beforeFamilyLock(fake);
        maybeFail('family');
        const row = fake.state.families.find(family => family.id === Number(args[0]));
        return [row ? [{ ...row }] : []];
      }
      if (query === 'SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE') {
        if (fake.beforeAccountLock) await fake.beforeAccountLock(fake);
        maybeFail('account');
        return [userRow(args[0])];
      }
      if (query.startsWith('SELECT e.*, DATE_FORMAT(e.starts_at,')) {
        maybeFail('events');
        assert.deepEqual(args, [args[0], args[0], args[0]]);
        const familyId = Number(args[0]);
        const rows = fake.state.events.filter(event => event.published === 1).map(event => {
          const rsvp = fake.state.rsvps.find(row => row.event_id === event.id && row.family_id === familyId);
          const orders = fake.state.orders.filter(order => order.event_id === event.id && order.family_id === familyId &&
            (['paid', 'needs_review'].includes(order.status) || (order.status === 'pending' && order.expires_at !== 'expired')));
          return { ...event, rsvp: rsvp?.attending ?? 0,
            memberLimit: String(fake.state.members.filter(member => member.family_id === familyId).length),
            memberBooked: String(orders.reduce((sum, order) => sum + order.member_qty, 0)) };
        });
        return [rows];
      }
      throw new Error(`Consulta transaccional inesperada: ${query}`);
    },
    async commit() { log('commit'); maybeFail('commit'); inTransaction = false; },
    async rollback() { log('rollback'); inTransaction = false; },
    release() { log('release'); },
    destroy() { log('destroy'); },
  };
  fake.getConnection = async () => { log('getConnection'); return conn; };
  return fake;
}

async function withApp(fn) {
  const fake = syntheticDatabase();
  const original = { execute: db.execute, getConnection: db.getConnection };
  db.execute = fake.execute;
  db.getConnection = fake.getConnection;
  const app = express();
  app.use((req, _res, next) => {
    const match = /(?:^|;\s*)test\.sid=(\d+)/.exec(req.get('Cookie') || '');
    fake.session = { userId: match ? Number(match[1]) : undefined, destroy(callback) { fake.destroyed = true; callback(); } };
    req.session = fake.session;
    next();
  });
  app.use('/api', eventsRouter);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: 'Error sintético' }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  async function request({ userId = 11, headers = {} } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/member/events`, {
      headers: { ...(userId == null ? {} : { Cookie: `test.sid=${userId}` }), ...headers },
    });
    return { status: response.status, body: await response.json() };
  }
  try { await fn(fake, request); }
  finally {
    await new Promise(resolve => server.close(resolve));
    db.execute = original.execute;
    db.getConnection = original.getConnection;
  }
}

function assertNoFamilyDataRead(fake, body) {
  assert.equal(body.ok, false);
  assert.equal(body.events, undefined);
  assert.equal(body.identity, undefined);
  assert.ok(!fake.calls.some(call => /\b(?:events|family_members|event_rsvps|ticket_orders)\b/i.test(call.sql || '')),
    'no debe consultarse información de eventos o reservas familiares');
}
function assertAborted(fake) {
  assert.equal(fake.calls.filter(call => call.operation === 'commit').length, 0);
  assert.equal(fake.calls.filter(call => call.operation === 'rollback').length, 1);
  assert.equal(fake.calls.at(-1).operation, 'release');
}

test('sin autenticar, cuenta inactiva y cuenta sin familia conservan sus respuestas normales', async () => {
  await withApp(async (fake, request) => {
    const response = await request({ userId: null });
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { ok: false, error: 'Debes iniciar sesión.' });
    assert.equal(fake.calls.length, 0);
  });
  await withApp(async (fake, request) => {
    fake.state.users[0].active = 0;
    const response = await request();
    assert.equal(response.status, 401);
    assert.equal(fake.destroyed, true);
    assertNoFamilyDataRead(fake, response.body);
    assert.ok(!fake.calls.some(call => call.operation === 'getConnection'));
  });
  await withApp(async (fake, request) => {
    fake.state.users[0].family_id = null;
    const response = await request();
    assert.equal(response.status, 403);
    assertNoFamilyDataRead(fake, response.body);
    assert.ok(!fake.calls.some(call => call.operation === 'getConnection'));
  });
});

test('familias pending y active conservan eventos y formato antiguo sin cabeceras v2', async () => {
  for (const status of ['pending', 'active']) await withApp(async (fake, request) => {
    fake.state.families[0].status = status;
    const response = await request();
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true, events: [
      { id: 42, title: 'Evento publicado', starts_at: '2026-12-10 12:00:00', published: 1, rsvp: true, memberLimit: 2, memberBooked: 6 },
      { id: 43, title: 'Otro evento', starts_at: '2026-12-11 12:00:00', published: 1, rsvp: false, memberLimit: 2, memberBooked: 0 },
    ] });
    const tx = fake.calls.filter(call => call.operation === 'tx');
    assert.equal(tx.length, 3);
    assert.match(tx[0].sql, /FROM families WHERE id = \? FOR UPDATE$/);
    assert.match(tx[1].sql, /FROM users WHERE id = \? FOR UPDATE$/);
    assert.deepEqual(tx.map(call => call.args), [[1], [11], [1, 1, 1]]);
    assert.match(tx[2].sql, /FROM family_members/);
    assert.match(tx[2].sql, /FROM ticket_orders/);
    assert.match(tx[2].sql, /LEFT JOIN event_rsvps/);
    assert.match(tx[2].sql, /t\.status IN \('paid',\s*'needs_review'\).*t\.status = 'pending'.*UTC_TIMESTAMP\(\)/);
    assert.match(tx[2].sql, /WHERE e\.published = 1 ORDER BY e\.starts_at ASC, e\.id ASC$/);
    assert.deepEqual(fake.calls.map(call => call.operation), ['pool', 'getConnection', 'begin', 'tx', 'tx', 'tx', 'commit', 'release']);
  });
  await withApp(async (_fake, request) => {
    // Incluso una cuenta administradora con familia conserva el acceso antiguo.
    const response = await request({ userId: 22 });
    assert.equal(response.status, 200);
    assert.equal(response.body.identity, undefined);
    assert.equal(response.body.events[0].memberLimit, 1);
    assert.equal(response.body.events[0].memberBooked, 7);
    assert.equal(response.body.events[1].rsvp, true);
  });
});

test('rechaza familia inactive, desconocida o eliminada antes de leer datos familiares', async () => {
  for (const change of ['inactive', 'unknown-status', 'missing', 'pending-to-inactive', 'active-to-inactive', 'removed-before-lock']) {
    await withApp(async (fake, request) => {
      if (change === 'inactive') fake.state.families[0].status = 'inactive';
      if (change === 'unknown-status') fake.state.families[0].status = 'unknown';
      if (change === 'missing') fake.state.families.shift();
      if (change === 'active-to-inactive') fake.state.families[0].status = 'active';
      if (change.endsWith('-to-inactive')) fake.beforeFamilyLock = db => { db.state.families[0].status = 'inactive'; };
      if (change === 'removed-before-lock') fake.beforeFamilyLock = db => { db.state.families.shift(); };
      const response = await request();
      assert.equal(response.status, 403, change);
      assertNoFamilyDataRead(fake, response.body);
      assert.equal(fake.calls.filter(call => call.operation === 'tx').length, 1, change);
      assert.match(fake.calls.find(call => call.operation === 'tx').sql, /FROM families.*FOR UPDATE/);
      assertAborted(fake);
    });
  }
});

test('revalida la cuenta si cambia entre requireUser y el bloqueo, antes de leer eventos', async () => {
  for (const change of ['family', 'no-family', 'inactive', 'role', 'deleted']) {
    await withApp(async (fake, request) => {
      fake.beforeAccountLock = db => {
        const user = db.state.users[0];
        if (change === 'family') user.family_id = 2;
        if (change === 'no-family') user.family_id = null;
        if (change === 'inactive') user.active = 0;
        if (change === 'role') user.role = 'admin';
        if (change === 'deleted') db.state.users.shift();
      };
      const response = await request();
      assert.equal(response.status, 409, change);
      assertNoFamilyDataRead(fake, response.body);
      const tx = fake.calls.filter(call => call.operation === 'tx');
      assert.equal(tx.length, 2);
      assert.match(tx[0].sql, /FROM families.*FOR UPDATE/);
      assert.match(tx[1].sql, /FROM users.*FOR UPDATE/);
      assertAborted(fake);
    });
  }
  await withApp(async (fake, request) => {
    // La cuenta también puede cambiar antes de que se adquiera el lock familiar.
    fake.beforeFamilyLock = db => { db.state.users[0].family_id = 2; };
    const response = await request();
    assert.equal(response.status, 409);
    assertNoFamilyDataRead(fake, response.body);
    assertAborted(fake);
  });
});

test('si una petición espera el bloqueo, un cambio concurrente se observa antes de leer datos', async () => {
  for (const target of ['family', 'account']) await withApp(async (fake, request) => {
    let notifyWaiting, releaseLock;
    const waiting = new Promise(resolve => { notifyWaiting = resolve; });
    const released = new Promise(resolve => { releaseLock = resolve; });
    const pause = async () => { notifyWaiting(); await released; };
    if (target === 'family') fake.beforeFamilyLock = pause;
    else fake.beforeAccountLock = pause;
    const pendingResponse = request();
    try {
      await waiting;
      const tx = fake.calls.filter(call => call.operation === 'tx');
      assert.match(tx.at(-1).sql, target === 'family' ? /FROM families.*FOR UPDATE/ : /FROM users.*FOR UPDATE/);
      assert.ok(!fake.calls.some(call => /FROM events\b/.test(call.sql || '')));
      if (target === 'family') fake.state.families[0].status = 'inactive';
      else fake.state.users[0].family_id = 2;
    } finally { releaseLock(); }
    const response = await pendingResponse;
    assert.equal(response.status, target === 'family' ? 403 : 409);
    assertNoFamilyDataRead(fake, response.body);
    assertAborted(fake);
  });
});

test('un cambio de identidad de la sesión durante la espera tampoco permite leer datos', async () => {
  for (const field of ['userId', 'familyId', 'role']) await withApp(async (fake, request) => {
    fake.beforeAccountLock = db => { db.session[field] = field === 'role' ? 'admin' : 999; };
    const response = await request();
    assert.equal(response.status, 409, field);
    assertNoFamilyDataRead(fake, response.body);
    assertAborted(fake);
  });
});

test('un fallo en la consulta o el commit no devuelve resultados parciales', async t => {
  t.mock.method(console, 'error', () => {});
  for (const point of ['family', 'account', 'events', 'commit']) await withApp(async (fake, request) => {
    fake.failAt = point;
    const response = await request();
    assert.equal(response.status, point === 'commit' ? 503 : 500, point);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.events, undefined);
    assert.equal(response.body.identity, undefined);
    assert.equal(fake.calls.filter(call => call.operation === 'rollback').length, point === 'commit' ? 0 : 1);
    assert.equal(fake.calls.filter(call => call.operation === 'commit').length, point === 'commit' ? 1 : 0);
    assert.equal(fake.calls.at(-1).operation, point === 'commit' ? 'destroy' : 'release');
    if (point === 'commit') {
      assert.match(response.body.error, /incierto/);
      assert.equal(fake.calls.some(call => call.operation === 'release'), false);
    }
    if (['family', 'account'].includes(point)) assertNoFamilyDataRead(fake, response.body);
  });
});

test.after(async () => { await db.end(); });
