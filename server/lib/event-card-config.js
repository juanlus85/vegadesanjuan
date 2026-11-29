import Stripe from 'stripe';
import { HttpError, transaction } from './stripe.js';
import { assertEventCardOwnSchema } from './event-card-schema.js';

// Evita snapshots creados antes de esperar bloqueos de evento/familia/cuenta;
// el protocolo de filas bloqueadas sigue siendo necesario para todos los escritores.
export async function eventCardTransaction(pool, fn) {
  // Si se modifica la sesión, no puede volver al pool compartido con otras rutas.
  const cleanup = { discardAfterUse: false };
  return transaction({getConnection: async () => {
    let conn;
    try {
      conn = await pool.getConnection();
      // No permitir que un ENUM incompatible se convierta silenciosamente en ''.
      // La activación es por conexión, nunca global; conservamos los demás modos.
      const readState = async () => {
        const [rows] = await conn.query('SELECT @@SESSION.sql_mode AS mode, @@SESSION.foreign_key_checks AS foreign_checks, @@SESSION.unique_checks AS unique_checks');
        if (rows.length !== 1 || typeof rows[0].mode !== 'string') throw new Error();
        return rows[0];
      };
      const parseModes = mode => mode.toUpperCase().split(',').map(x => x.trim()).filter(Boolean);
      const isStrict = modes => modes.includes('STRICT_ALL_TABLES') || modes.includes('STRICT_TRANS_TABLES');
      let state = await readState();
      const before = parseModes(state.mode);
      let modes = before;
      if (!isStrict(modes)) {
        // También descartar si el resultado de SET es incierto.
        cleanup.discardAfterUse = true;
        await conn.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'STRICT_TRANS_TABLES')");
        state = await readState();
        modes = parseModes(state.mode);
        if (!before.every(mode => modes.includes(mode))) throw new Error();
      }
      if (!isStrict(modes) || Number(state.foreign_checks) !== 1 || Number(state.unique_checks) !== 1) throw new Error();
      const [checks] = await conn.query("SHOW SESSION VARIABLES LIKE 'check_constraint_checks'");
      if (checks.length > 1 || (checks.length === 1 && !['ON','1'].includes(String(checks[0].Value).toUpperCase()))) throw new Error();
      if (!checks.length) {
        // MySQL no tiene esta variable; MariaDB sí debe permitir comprobarla.
        const [versions] = await conn.query('SELECT VERSION() AS version');
        if (versions.length !== 1 || typeof versions[0].version !== 'string' || /mariadb/i.test(versions[0].version)) throw new Error();
      }
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      return conn;
    }
    catch { try { conn?.destroy(); } catch {} throw new HttpError(503, 'No se pudo preparar la transacción; consulta el estado antes de repetir.'); }
  }}, fn, cleanup);
}

// Separado del checkout anterior y de la cuota anual. El webhook sigue operativo
// aunque se desactive la creación de nuevas sesiones, para recibir pagos tardíos.
export function eventCardWebhookConfig() {
  const mode = process.env.EVENT_CARD_STRIPE_MODE;
  const webhookSecret = process.env.EVENT_CARD_STRIPE_WEBHOOK_SECRET;
  if (!['test', 'live'].includes(mode) || !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret || '')) {
    throw new HttpError(503, 'El webhook de entradas no está configurado correctamente.');
  }
  // Un pago de prueba nunca debe acreditar entradas sobre la base operativa.
  // La variable NODE_ENV debe configurarse correctamente también en Plesk.
  if (mode === 'test' && process.env.NODE_ENV === 'production') {
    throw new HttpError(503, 'El modo de prueba de entradas no está disponible en producción.');
  }
  return { mode, webhookSecret, stripe: { webhooks: Stripe.webhooks() } };
}
export function eventCardConfig({ checkout = false } = {}) {
  const { mode, webhookSecret } = eventCardWebhookConfig();
  // El checkout live requiere activación explícita. El webhook se configura
  // por separado para seguir recibiendo pagos tardíos al apagar el checkout.
  const key = process.env.EVENT_CARD_STRIPE_SECRET_KEY;
  if (!new RegExp(`^(?:sk|rk)_${mode}_[A-Za-z0-9]+$`).test(key || '')) {
    throw new HttpError(503, 'Stripe para entradas no está configurado correctamente.');
  }
  if (checkout && process.env.EVENT_CARD_STRIPE_ENABLED !== 'true') {
    throw new HttpError(503, 'La creación de pagos de entradas está desactivada.');
  }
  let origin;
  try {
    const u = new URL(process.env.APP_ORIGIN);
    if ((u.protocol !== 'https:' && !(mode === 'test' && u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) ||
        u.username || u.password || u.pathname !== '/' || u.search || u.hash || u.origin === 'null') throw new Error();
    origin = u.origin;
  } catch { throw new HttpError(503, 'APP_ORIGIN debe ser un origen HTTPS válido sin ruta.'); }
  return { mode, origin, webhookSecret, stripe: new Stripe(key, { maxNetworkRetries: 0 }) };
}

const requiredTables = [
  'events', 'families', 'users', 'family_members', 'ticket_orders', 'payments',
  'event_manual_orders', 'event_ticket_order_details', 'event_card_attempts', 'event_card_webhook_events', 'event_card_pi_locks',
  'event_notification_templates', 'event_ticket_deliveries', 'event_notice_outbox', 'settings',
];
const unique = {
  ticket_orders: [['id'], ['stripe_session_id']],
  payments: [['id'], ['stripe_session_id'], ['stripe_payment_intent_id']],
  event_ticket_order_details: [['order_id']],
  event_card_attempts: [['order_id'], ['family_id', 'request_key'], ['reference'], ['stripe_session_id'], ['stripe_payment_intent_id']],
  event_card_webhook_events: [['event_id']],
  event_card_pi_locks: [['payment_intent_id']],
  event_notice_outbox: [['id'], ['order_id', 'kind', 'recipient_key']],
};

// Retener MDL durante cada transacción; IF NOT EXISTS no garantiza InnoDB ni
// índices. La revisión de todas las columnas/FKs y los escritores sigue siendo
// condición de despliegue, no la reemplaza esta comprobación parcial.
export async function assertEventCardSchema(conn) {
  return checkEventCardSchema(conn, false);
}

// Solo para el historial de lectura: este no compara ni devuelve los IDs de
// Stripe de las tablas compartidas. Los escritores siguen exigiendo binario.
export async function assertEventCardHistorySchema(conn) {
  return checkEventCardSchema(conn, true);
}

async function checkEventCardSchema(conn, historyOnly) {
  try {
    for (const table of requiredTables) await conn.execute(`SELECT * FROM ${table} LIMIT 0`);
    await assertEventCardOwnSchema(conn);
    const [tables] = await conn.execute(`SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${requiredTables.map(() => '?').join(',')})`, requiredTables);
    if (requiredTables.some(name => !tables.some(t => t.TABLE_NAME === name && t.TABLE_TYPE === 'BASE TABLE' && String(t.ENGINE).toLowerCase() === 'innodb'))) throw new Error();
    const [triggers] = await conn.execute(`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${requiredTables.map(() => '?').join(',')})`, requiredTables);
    if (triggers.length) throw new Error();
    const [states] = await conn.execute(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='ticket_orders' AND COLUMN_NAME IN ('status','expires_at')) OR (TABLE_NAME='payments' AND COLUMN_NAME IN ('status','provider'))) `);
    for (const [table,column,type,nullable] of [
      ['ticket_orders','status',"enum('pending','paid','expired','cancelled','refunded','needs_review')",'NO'],
      ['ticket_orders','expires_at','datetime','YES'],
      ['payments','status',"enum('pending','paid','failed','refunded','needs_review')",'NO'],
      ['payments','provider',"enum('manual','stripe')",'NO'],
    ]) {
      const found=states.filter(row => row.TABLE_NAME === table && row.COLUMN_NAME === column);
      if (found.length !== 1 || String(found[0].COLUMN_TYPE).toLowerCase() !== type || found[0].IS_NULLABLE !== nullable) throw new Error();
    }
    const [numbers] = await conn.execute(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND ((TABLE_NAME='ticket_orders' AND COLUMN_NAME IN ('id','event_id','family_id','member_qty','guest_qty','amount_cents')) OR
      (TABLE_NAME='payments' AND COLUMN_NAME IN ('id','family_id','ticket_order_id','amount_cents')) OR
      (TABLE_NAME='events' AND COLUMN_NAME IN ('id','starts_at','capacity','member_price_cents','guest_price_cents'))) `);
    const normal = value => String(value).toLowerCase().replace(/\b(bigint|int)\(\d+\)/g,'$1');
    for (const [table,column,type,nullable] of [
      ...['id','event_id','family_id'].map(c=>['ticket_orders',c,'bigint unsigned','NO']),
      ...['member_qty','guest_qty','amount_cents'].map(c=>['ticket_orders',c,'int unsigned','NO']),
      ...['id','family_id'].map(c=>['payments',c,'bigint unsigned','NO']),
      ['payments','ticket_order_id','bigint unsigned','YES'], ['payments','amount_cents','int unsigned','NO'],
      ['events','id','bigint unsigned','NO'], ['events','starts_at','datetime','NO'],
      ['events','capacity','int unsigned','YES'], ['events','member_price_cents','int unsigned','NO'], ['events','guest_price_cents','int unsigned','NO'],
    ]) {
      const found=numbers.filter(row => row.TABLE_NAME === table && row.COLUMN_NAME === column);
      if (found.length !== 1 || normal(found[0].COLUMN_TYPE) !== type || found[0].IS_NULLABLE !== nullable) throw new Error();
    }
    const keys = Object.keys(unique);
    const [indexes] = await conn.execute(`SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, SUB_PART FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${keys.map(() => '?').join(',')}) ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, keys);
    for (const [table, specs] of Object.entries(unique)) {
      const groups = new Map();
      for (const row of indexes.filter(r => r.TABLE_NAME === table)) {
        if (!groups.has(row.INDEX_NAME)) groups.set(row.INDEX_NAME, []);
        groups.get(row.INDEX_NAME).push(row);
      }
      if (specs.some(spec => ![...groups.values()].some(rows => rows.length === spec.length && rows.every((r, i) => r.COLUMN_NAME === spec[i] && Number(r.SEQ_IN_INDEX) === i + 1 && Number(r.NON_UNIQUE) === 0 && r.SUB_PART == null)))) throw new Error();
    }
    const [columns] = await conn.execute(`SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
      AND ((TABLE_NAME='ticket_orders' AND COLUMN_NAME='stripe_session_id') OR (TABLE_NAME='payments' AND COLUMN_NAME IN ('stripe_session_id','stripe_payment_intent_id')) OR
      (TABLE_NAME='event_card_attempts' AND COLUMN_NAME IN ('request_key','reference','stripe_session_id','stripe_payment_intent_id')) OR
      (TABLE_NAME='event_card_webhook_events' AND COLUMN_NAME IN ('event_id','payment_intent_id','reference')) OR
      (TABLE_NAME='event_card_pi_locks' AND COLUMN_NAME='payment_intent_id'))`);
    for (const [table, column] of [['ticket_orders','stripe_session_id'],['payments','stripe_session_id'],['payments','stripe_payment_intent_id'],
      ...['request_key','reference','stripe_session_id','stripe_payment_intent_id'].map(c => ['event_card_attempts', c]),
      ...['event_id','payment_intent_id','reference'].map(c => ['event_card_webhook_events', c]), ['event_card_pi_locks','payment_intent_id']]) {
      const match = columns.filter(c => c.TABLE_NAME === table && c.COLUMN_NAME === column);
      const historicalSharedId = historyOnly && ((table === 'ticket_orders' && column === 'stripe_session_id') ||
        (table === 'payments' && ['stripe_session_id','stripe_payment_intent_id'].includes(column)));
      const allowed = historicalSharedId ? ['ascii_bin','utf8mb4_bin','utf8mb4_unicode_ci'] : ['ascii_bin','utf8mb4_bin'];
      if (match.length !== 1 || !allowed.includes(match[0].COLLATION_NAME)) throw new Error();
    }
  } catch {
    throw new HttpError(503, 'El esquema de entradas con tarjeta requiere revisión antes de continuar.');
  }
}

export const isUuid = s => typeof s === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
export const isReference = s => typeof s === 'string' && /^[A-Za-z0-9_-]{43}$/.test(s);
export const isStripeId = (s, prefix) => typeof s === 'string' && new RegExp(`^${prefix}[A-Za-z0-9_]{1,245}$`).test(s) && s.length <= 255;
export function validEventCheckoutUrl(s) {
  try { const u = new URL(s); return u.protocol === 'https:' && u.hostname === 'checkout.stripe.com' && !u.username && !u.password && !u.port; }
  catch { return false; }
}
