import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// No se abre ninguna conexión: incluso el pool no parcheado apunta a un puerto inválido.
process.env.DATABASE_URL = 'mysql://fake:fake@127.0.0.1:1/member_actions_synthetic';
process.env.APP_ORIGIN = 'http://localhost:3333';
const { default: db } = await import('../server/lib/db.js');
const { default: core } = await import('../server/routes/core.js');
const { default: events } = await import('../server/routes/events.js');

function database() {
  let state = {
    families: [{ id: 1, status: 'pending', phone: '', address: 'A' }, { id: 2, status: 'active', phone: '22', address: 'B' }],
    users: [{ id: 1, family_id: 1, role: 'member', active: 1, name: 'Titular A', email: 'a@example.invalid' },
      { id: 2, family_id: 2, role: 'member', active: 1, name: 'Titular B', email: 'b@example.invalid' },
      { id: 3, family_id: 1, role: 'member', active: 1, name: 'Otra cuenta A', email: 'c@example.invalid' }],
    members: [{ id: 10, family_id: 1, name: 'Titular A', relationship: 'Titular' }, { id: 20, family_id: 2, name: 'Titular B', relationship: 'Titular' }],
    events: [{ id: 42, published: 1, starts_at: '9999-12-31 12:00:00' }, { id: 43, published: 0, starts_at: '9999-12-31 12:00:00' }, { id: 44, published: 1, starts_at: '2000-01-01 12:00:00' }],
    rsvps: [{ id: 1, event_id: 42, family_id: 2, attending: 1 }],
    rsvpDetails: [{ rsvp_id: 1, adult_qty: 2, child_qty: 0, guest_qty: 0 }], audits: [],
  };
  let snapshot;
  const fake = { calls: [], beforeBegin: null, beforeExecute: null, failOn: null, get state() { return state; } };
  async function execute(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    fake.calls.push({ sql: s, args: [...args] });
    if (fake.beforeExecute) fake.beforeExecute(state, s, args);
    if (fake.failOn && s.includes(fake.failOn)) { fake.failOn = null; throw new Error('fallo sintético'); }
    if (s.startsWith('SELECT id, family_id, role, active FROM users')) {
      const user = state.users.find(row => row.id === Number(args[0])); return [user ? [{ ...user }] : []];
    }
    if (s.startsWith('SELECT id, status FROM families')) {
      const family = state.families.find(row => row.id === Number(args[0])); return [family ? [{ ...family }] : []];
    }
    if (s === 'SELECT * FROM events WHERE id = ? FOR UPDATE') {
      const event = state.events.find(row => row.id === Number(args[0])); return [event ? [{ ...event }] : []];
    }
    if (s === 'SELECT starts_at, (starts_at > ?) AS upcoming FROM events WHERE id = ? FOR UPDATE') {
      const event = state.events.find(row => row.id === Number(args[1]));
      return [event ? [{ starts_at: event.starts_at, upcoming: Number(event.starts_at > args[0]) }] : []];
    }
    if (s === 'SELECT id FROM event_rsvps WHERE event_id = ? AND family_id = ? FOR UPDATE') {
      const row = state.rsvps.find(r => r.event_id === Number(args[0]) && r.family_id === Number(args[1]));
      return [row ? [{ id: row.id }] : []];
    }
    if (s.startsWith('SELECT name FROM users WHERE')) {
      const user = state.users.find(row => row.id === Number(args[0]) && row.family_id === Number(args[1])); return [user ? [{ name: user.name }] : []];
    }
    if (s.startsWith('UPDATE users SET name')) {
      const user = state.users.find(row => row.id === Number(args[2])); user.name = args[0]; user.email = args[1]; return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE families SET phone')) {
      const family = state.families.find(row => row.id === Number(args[2])); family.phone = args[0]; family.address = args[1]; return [{ affectedRows: 1 }];
    }
    if (s.startsWith('UPDATE family_members SET name')) {
      for (const member of state.members) if (member.family_id === Number(args[1]) && member.relationship === 'Titular' && member.name === args[2]) member.name = args[0];
      return [{ affectedRows: 1 }];
    }
    if (s.startsWith('INSERT INTO audit_log')) { state.audits.push([...args]); return [{ affectedRows: 1 }]; }
    if (s.startsWith('INSERT INTO event_rsvps')) {
      let row = state.rsvps.find(r => r.event_id === Number(args[0]) && r.family_id === Number(args[1]));
      if (!row) { row = { id: Math.max(0, ...state.rsvps.map(r => r.id)) + 1, event_id: Number(args[0]), family_id: Number(args[1]) }; state.rsvps.push(row); }
      row.attending = args[2]; return [{ affectedRows: 1 }];
    }
    if (s === 'DELETE FROM event_rsvp_details WHERE rsvp_id IN (SELECT id FROM event_rsvps WHERE event_id = ? AND family_id = ?)') {
      const ids = new Set(state.rsvps.filter(r => r.event_id === Number(args[0]) && r.family_id === Number(args[1])).map(r => r.id));
      const count = state.rsvpDetails.length;
      state.rsvpDetails = state.rsvpDetails.filter(detail => !ids.has(detail.rsvp_id));
      return [{ affectedRows: count - state.rsvpDetails.length }];
    }
    throw new Error(`Consulta inesperada: ${s}`);
  }
  const conn = {
    async beginTransaction() { const hook = fake.beforeBegin; fake.beforeBegin = null; if (hook) hook(state); snapshot = structuredClone(state); },
    async commit() { snapshot = null; },
    async rollback() { if (snapshot) state = snapshot; snapshot = null; },
    release() {}, execute,
  };
  return Object.assign(fake, { execute, conn });
}

async function withApp(fn) {
  const fake = database(), original = { execute: db.execute, getConnection: db.getConnection };
  db.execute = fake.execute; db.getConnection = async () => fake.conn;
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { const match = /(?:^|;\s*)test\.sid=(\d+)/.exec(req.get('Cookie') || ''); req.session = { userId: match ? Number(match[1]) : undefined, destroy(cb) { cb(); } }; next(); });
  app.use('/api', core, events);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ ok: false, error: error.status ? error.message : 'Error sintético' }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  async function request(path, { cookie = 1, expected = { userId: 1, familyId: 1 }, method = 'PUT', data = profile } = {}) {
    const headers = { Origin: 'http://localhost:3333', 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = `test.sid=${cookie}`;
    if (expected) { if (expected.userId !== undefined) headers['X-Expected-User-Id'] = String(expected.userId); if (expected.familyId !== undefined) headers['X-Expected-Family-Id'] = String(expected.familyId); }
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method, headers, body: JSON.stringify(data) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  try { await fn(fake, request); }
  finally { await new Promise(resolve => server.close(resolve)); db.execute = original.execute; db.getConnection = original.getConnection; }
}
const profile = { name: ' Nuevo Nombre ', email: ' NUEVO@EXAMPLE.INVALID ', phone: ' 123 ', address: ' Dirección nueva ' };
const profilePath = '/member/profile/v2';
const rsvpPath = '/member/events/42/rsvp/v2';
const post = { method: 'POST', data: { attending: true } };
const noWrites = calls => assert.ok(!calls.some(c => /^(UPDATE|INSERT|DELETE)/.test(c.sql)));

for (const [path, options] of [[profilePath, {}], [rsvpPath, post]]) {
  test(`${path}: cabeceras como precondición, sin acceso ni escrituras con cookie cambiada`, async () => {
    await withApp(async (fake, request) => {
      for (const changes of [{ cookie: 2 }, { cookie: 3 }, { cookie: 0 }, { expected: null }, { expected: { userId: 1 } }, { expected: { userId: '01', familyId: 1 } }, { expected: { userId: 1, familyId: '99999999999999999999' } }]) {
        const before = fake.calls.length, response = await request(path, { ...options, ...changes });
        assert.ok([400, 401, 409].includes(response.status), `${JSON.stringify(changes)}: ${response.status}`);
        assert.equal(response.headers.get('cache-control'), 'private, no-store'); noWrites(fake.calls.slice(before));
        assert.equal(response.body.identity, undefined);
      }
    });
  });
  for (const change of ['family_id', 'active', 'role', 'deleted']) {
    test(`${path}: revalida ${change} bajo bloqueo antes de escribir`, async () => {
      await withApp(async (fake, request) => {
        if (path === rsvpPath) fake.state.families[0].status = 'active';
        fake.beforeBegin = state => {
          const user = state.users[0];
          if (change === 'family_id') user.family_id = 2;
          else if (change === 'active') user.active = 0;
          else if (change === 'role') user.role = 'admin';
          else state.users.shift();
        };
        const response = await request(path, options);
        assert.equal(response.status, 409); noWrites(fake.calls);
        assert.ok(fake.calls.some(c => c.sql === 'SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE'), 'debe alcanzar la revalidación bloqueada');
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
      });
    });
  }
}

test('perfil pendiente o activo: normaliza, conserva el titular, audita y bloquea familia antes de cuenta', async () => {
  for (const status of ['pending', 'active']) await withApp(async (fake, request) => {
    fake.state.families[0].status = status;
    const response = await request(profilePath);
    assert.equal(response.status, 200); assert.deepEqual(response.body.identity, { userId: 1, familyId: 1 });
    assert.deepEqual(response.body.user, { id: 1, familyId: 1, role: 'member', name: 'Nuevo Nombre', email: 'nuevo@example.invalid' });
    assert.equal(fake.state.members[0].name, 'Nuevo Nombre'); assert.equal(fake.state.members[1].name, 'Titular B');
    assert.equal(fake.state.families[0].phone, '123'); assert.equal(fake.state.families[0].address, 'Dirección nueva');
    assert.deepEqual(fake.state.audits[0].slice(0, 4), [1, 'profile_update', 'family', '1']);
    const locks = fake.calls.filter(c => c.sql.includes('FOR UPDATE')).map(c => c.sql);
    assert.match(locks[0], /FROM families/); assert.match(locks[1], /FROM users/);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });
});

test('perfil: estado inválido, validación y fallo de auditoría no producen cambios parciales', async () => {
  await withApp(async (fake, request) => {
    fake.state.families[0].status = 'inactive'; const before = structuredClone(fake.state);
    assert.equal((await request(profilePath)).status, 409); assert.deepEqual(fake.state, before);
    fake.state.families[0].status = 'pending'; const beforePending = structuredClone(fake.state);
    for (const data of [{ ...profile, name: '' }, { ...profile, email: 'incorrecto' }, { ...profile, phone: 'x'.repeat(41) }, { ...profile, address: '' }]) {
      assert.equal((await request(profilePath, { data })).status, 400); assert.deepEqual(fake.state, beforePending);
    }
    fake.failOn = 'INSERT INTO audit_log'; assert.equal((await request(profilePath)).status, 500); assert.deepEqual(fake.state, beforePending);
  });
});

test('RSVP: solo familia activa y evento publicado futuro; alterna sin alterar relaciones ajenas', async () => {
  await withApp(async (fake, request) => {
    assert.equal((await request(rsvpPath, post)).status, 403); assert.deepEqual(fake.state.rsvps, [{ id: 1, event_id: 42, family_id: 2, attending: 1 }]);
    fake.state.families[0].status = 'active';
    for (const [path, status] of [['/member/events/43/rsvp/v2', 404], ['/member/events/44/rsvp/v2', 409], ['/member/events/999/rsvp/v2', 404]]) assert.equal((await request(path, post)).status, status);
    assert.equal((await request(rsvpPath, { ...post, data: { attending: 'true' } })).status, 400);
    const before = fake.calls.length, yes = await request(rsvpPath, post);
    assert.equal(yes.status, 200); assert.deepEqual(yes.body.identity, { userId: 1, familyId: 1 });
    const locks = fake.calls.slice(before).filter(c => c.sql.includes('FOR UPDATE')).map(c => c.sql);
    assert.match(locks[0], /FROM events/); assert.match(locks[1], /FROM families/); assert.match(locks[2], /FROM users/);
    assert.match(locks[3], /FROM event_rsvps/); assert.match(locks[4], /SELECT starts_at/);
    assert.deepEqual(fake.state.rsvps, [{ id: 1, event_id: 42, family_id: 2, attending: 1 }, { id: 2, event_id: 42, family_id: 1, attending: 1 }]);
    fake.state.rsvpDetails.push({ rsvp_id: 2, adult_qty: 1, child_qty: 1, guest_qty: 0 });
    const no = await request(rsvpPath, { ...post, data: { attending: false } }); assert.equal(no.status, 200);
    assert.equal(fake.state.rsvps[0].attending, 1); assert.equal(fake.state.rsvps[1].attending, 0);
    assert.deepEqual(fake.state.rsvpDetails, [{ rsvp_id: 1, adult_qty: 2, child_qty: 0, guest_qty: 0 }]);
  });
});

test('RSVP: error durante escritura revierte la transacción', async t => {
  t.mock.method(console, 'error', () => {});
  await withApp(async (fake, request) => {
    fake.state.families[0].status = 'active'; const before = structuredClone(fake.state);
    fake.failOn = 'INSERT INTO event_rsvps'; assert.equal((await request(rsvpPath, post)).status, 500);
    assert.equal(fake.failOn, null, 'el fallo debe producirse en la inserción prevista');
    assert.deepEqual(fake.state, before);
    fake.failOn = 'DELETE FROM event_rsvp_details'; assert.equal((await request(rsvpPath, post)).status, 500);
    assert.equal(fake.failOn, null, 'el fallo debe producirse al borrar el detalle, después de insertar');
    assert.deepEqual(fake.state, before);
  });
});

test('perfil y RSVP conservan el acceso de una cuenta con familia sin exigir un rol nuevo', async () => {
  for (const [path, options] of [[profilePath, {}], [rsvpPath, post]]) await withApp(async (fake, request) => {
    fake.state.users[0].role = 'admin'; fake.state.families[0].status = 'active';
    assert.equal((await request(path, options)).status, 200);
  });
});

test('perfil no reemplaza el nombre del titular si ya no coincide con el nombre antiguo de la cuenta', async () => {
  await withApp(async (fake, request) => {
    fake.state.members[0].name = 'Titular independiente';
    assert.equal((await request(profilePath)).status, 200);
    assert.equal(fake.state.members[0].name, 'Titular independiente');
  });
});

test('ambas operaciones detectan la revinculación justo antes del bloqueo de la cuenta', async () => {
  for (const [path, options] of [[profilePath, {}], [rsvpPath, post]]) await withApp(async (fake, request) => {
    fake.state.families[0].status = 'active';
    fake.beforeExecute = (state, sql) => {
      if (sql.startsWith('SELECT id, family_id, role, active FROM users') && sql.endsWith('FOR UPDATE')) {
        state.users[0].family_id = 2; fake.beforeExecute = null;
      }
    };
    const response = await request(path, options);
    assert.equal(response.status, 409); noWrites(fake.calls);
    assert.equal(fake.beforeExecute, null, 'la revinculación debe ocurrir justo al bloquear la cuenta');
  });
});

test.after(async () => { await db.end(); });
