import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import db from '../server/lib/db.js';
import router from '../server/routes/events.js';

// El simulador verifica decisiones y auditoría, no reproduce los bloqueos de InnoDB.
// Las incidencias añadidas representan webhooks concurrentes o retrasados, no Stripe real.
const missing = table => Object.assign(new Error('tabla ausente'), {
  code: 'ER_NO_SUCH_TABLE', sqlMessage: `Table 'synthetic.${table}' doesn't exist`,
});
const admin = { id: 33, family_id: null, role: 'admin', active: 1 };
const initial = overrides => ({
  attempts: [], stripePayments: [], session: null, risks: [], record: null, audit: [], statements: [],
  failAttempts: null, failRiskQuery: null, failAudit: false, riskQueryGate: null, deliveryWriteGate: null, ...overrides,
});
function barrier() {
  let signalEntry, resume;
  const entered = new Promise(resolve => { signalEntry = resolve; });
  const released = new Promise(resolve => { resume = resolve; });
  return { entered, resume, async wait() { signalEntry(); await released; } };
}

function connection(state) {
  let stagedRecord = state.record, stagedAudit = [];
  return {
    async beginTransaction() { state.statements.push('BEGIN'); },
    async commit() { state.record = stagedRecord; state.audit.push(...stagedAudit); state.statements.push('COMMIT'); },
    async rollback() { state.statements.push('ROLLBACK'); },
    release() {}, destroy() {},
    async execute(query, args = []) {
      const sql = query.replace(/\s+/g, ' ').trim();
      state.statements.push(sql);
      if (sql.startsWith('SELECT * FROM events')) return [[{ id: 7 }]];
      if (sql.startsWith('SELECT family_id FROM ticket_orders')) return [[{ family_id: 10 }]];
      if (sql.startsWith('SELECT id, status FROM families')) return [[{ id: 10, status: 'active' }]];
      if (sql.startsWith('SELECT id, family_id, role, active FROM users')) return [[admin]];
      if (sql.startsWith('SELECT id, event_id, family_id, status, stripe_session_id FROM ticket_orders')) {
        return [[{ id: 8, event_id: 7, family_id: 10, status: 'paid', stripe_session_id: state.session }]];
      }
      if (sql.startsWith('SELECT delivered, delivered_at, delivered_by FROM event_ticket_deliveries')) return [[...(stagedRecord ? [stagedRecord] : [])]];
      if (sql.startsWith('SELECT order_id FROM event_card_attempts')) {
        if (state.failAttempts) throw state.failAttempts;
        return [state.attempts.map(order_id => ({ order_id }))];
      }
      if (sql.startsWith('SELECT id FROM payments')) return [state.stripePayments.map(id => ({ id }))];
      if (sql.startsWith('SELECT event_id FROM event_card_webhook_events')) {
        if (state.riskQueryGate) await state.riskQueryGate.wait();
        if (state.failRiskQuery) throw state.failRiskQuery;
        return [state.risks.slice(0, 1).map(event_id => ({ event_id }))];
      }
      if (sql.startsWith('INSERT INTO event_ticket_deliveries')) {
        if (state.deliveryWriteGate) await state.deliveryWriteGate.wait();
        stagedRecord = { delivered: args[1], delivered_at: args[1] ? '2026-11-29 19:00:00' : null, delivered_by: args[2] };
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith('INSERT INTO audit_log')) {
        if (state.failAudit) throw new Error('fallo sintético de auditoría');
        stagedAudit.push({ userId: args[0], orderId: args[1], details: JSON.parse(args[2]) });
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Consulta no prevista: ${sql}`);
    },
  };
}

test('Entrega: origen no disponible y declaración humana ante incidencias concurrentes', { timeout: 10000 }, async t => {
  const originalGetConnection = db.getConnection, originalExecute = db.execute;
  const silence = t.mock.method(console, 'error', () => {});
  let state;
  db.execute = async sql => {
    assert.match(sql, /SELECT id, family_id, role, active FROM users/);
    return [[admin]];
  };
  db.getConnection = async () => connection(state);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { userId: 33 }; next(); });
  app.use('/api', router);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.getConnection = originalGetConnection; db.execute = originalExecute;
    silence.mock.restore(); await db.end();
  });
  const request = async body => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/events/7/orders/8/delivery/v1`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': '33' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  };
  const confirmations = { delivered: true, confirmStripeDashboard: true, confirmStripeUnmatchedRisks: true };
  const declaration = { eventId: 7, delivered: true, stripeDashboardReviewDeclared: true,
    stripeUnmatchedRisksDeclaration: 'human_review_without_event_set_or_version' };
  const noWrites = () => {
    assert.equal(state.record, null); assert.deepEqual(state.audit, []);
    assert.ok(state.statements.includes('ROLLBACK'));
    assert.ok(!state.statements.some(sql => sql.startsWith('INSERT INTO event_ticket_deliveries')));
  };

  await t.test('tabla ausente no equivale a ningún intento, con y sin otra evidencia Stripe', async () => {
    for (const session of [null, 'cs_sintetica']) {
      state = initial({ failAttempts: missing('event_card_attempts'), session });
      const response = await request(confirmations);
      assert.equal(response.status, 503); assert.equal(response.cache, 'private, no-store');
      noWrites();
    }
  });
  await t.test('solo se traduce la tabla ausente correcta; errores de permisos fallan cerrados', async () => {
    for (const error of [missing('other_table'), Object.assign(new Error('sin permiso'), { code: 'ER_TABLEACCESS_DENIED_ERROR' })]) {
      state = initial({ failAttempts: error });
      assert.equal((await request({ delivered: true })).status, 500); noWrites();
    }
  });
  await t.test('pedido manual identificable sigue entregándose sin incidencias ni confirmaciones Stripe', async () => {
    state = initial({ risks: ['evt_unmatched'] });
    assert.equal((await request({ delivered: true })).status, 200);
    assert.deepEqual(state.audit[0].details, { eventId: 7, delivered: true });
    assert.ok(!state.statements.some(sql => sql.includes('FROM event_card_webhook_events')));
  });
  await t.test('Stripe requiere declaración si la consulta detecta un riesgo', async () => {
    state = initial({ attempts: [8], risks: ['evt_seen'] });
    assert.equal((await request({ delivered: true, confirmStripeDashboard: true })).status, 409);
    noWrites();
  });
  await t.test('webhook añadido tras el clic y antes de la consulta no se presenta como revisado', async () => {
    const gate = barrier();
    state = initial({ attempts: [8], risks: ['evt_seen_by_person'], riskQueryGate: gate });
    const delivery = request(confirmations);
    await gate.entered;
    state.risks.push('evt_new_after_click'); // Actor concurrente, después de la declaración humana.
    gate.resume();
    assert.equal((await delivery).status, 200);
    assert.deepEqual(state.risks, ['evt_seen_by_person', 'evt_new_after_click']);
    assert.deepEqual(state.audit[0], { userId: 33, orderId: '8', details: declaration });
    assert.ok(!JSON.stringify(state.audit).includes('evt_new_after_click'));
    const statements = state.statements;
    const index = part => statements.findIndex(sql => sql.includes(part));
    assert.ok(index('SELECT * FROM events') < index('SELECT id, status FROM families'));
    assert.ok(index('SELECT id, status FROM families') < index('SELECT id, family_id, role, active FROM users'));
    assert.ok(index('SELECT id, family_id, role, active FROM users') < index('SELECT id, event_id, family_id, status, stripe_session_id FROM ticket_orders'));
    assert.ok(index('SELECT order_id FROM event_card_attempts') < index('SELECT id FROM payments'));
    assert.ok(index('SELECT id FROM payments') < index('SELECT event_id FROM event_card_webhook_events'));
  });
  await t.test('una incidencia después de la consulta tampoco se convierte en verificada', async () => {
    const gate = barrier();
    state = initial({ session: 'cs_sintetica', deliveryWriteGate: gate });
    const delivery = request(confirmations);
    await gate.entered;
    state.risks.push('evt_after_query'); // El mock no pretende modelar bloqueos de InnoDB.
    gate.resume();
    assert.equal((await delivery).status, 200);
    assert.deepEqual(state.risks, ['evt_after_query']);
    assert.deepEqual(state.audit[0].details, declaration);
    assert.ok(!JSON.stringify(state.audit).includes('evt_after_query'));
    state.risks.push('evt_delayed_webhook_after_commit');
    assert.deepEqual(state.audit[0].details, declaration);
  });
  await t.test('sin declaración se registra ausencia de declaración y no se afirma que no habrá webhooks', async () => {
    state = initial({ stripePayments: [9] });
    assert.equal((await request({ delivered: true, confirmStripeDashboard: true })).status, 200);
    assert.deepEqual(state.audit[0].details, { eventId: 7, delivered: true, stripeDashboardReviewDeclared: true, stripeUnmatchedRisksDeclaration: 'none' });
  });
  await t.test('un deadlock durante la consulta se revierte y se informa del conflicto', async () => {
    state = initial({ attempts: [8], failRiskQuery: Object.assign(new Error('deadlock simulado'), { code: 'ER_LOCK_DEADLOCK' }) });
    const response = await request(confirmations);
    assert.equal(response.status, 409); assert.match(response.body.error, /conflicto/i);
    noWrites();
  });
  await t.test('fallo de auditoría revierte la entrega Stripe', async () => {
    state = initial({ attempts: [8], risks: ['evt_unmatched'], failAudit: true });
    assert.equal((await request(confirmations)).status, 500);
    assert.equal(state.record, null); assert.deepEqual(state.audit, []);
    assert.ok(state.statements.includes('ROLLBACK')); assert.ok(!state.statements.includes('COMMIT'));
  });
  await t.test('un replay o una anulación no intentan identificar un origen para una entrega nueva', async () => {
    state = initial({ failAttempts: missing('event_card_attempts'), record: { delivered: 1, delivered_at: '2026-11-29 19:00:00', delivered_by: 33 } });
    const replay = await request({ delivered: true });
    assert.equal(replay.status, 200); assert.equal(replay.body.replay, true);
    assert.equal((await request({ delivered: false })).status, 200);
    assert.equal(state.record.delivered, 0);
  });
});
