import { Router } from 'express';
import db from '../lib/db.js';
import { requireUser } from '../lib/auth.js';
import { HttpError, createCheckoutReference, isCheckoutReference, madridDateTime, positiveId, requireStripeConfig, route, sendError, stripeConfig, stripeId, transaction, validCheckoutUrl } from '../lib/stripe.js';
import { ANNUAL_CARD_CENTS, SUBSCRIPTION_CONSENT_VERSION } from '../lib/subscriptions.js';

const router = Router();
const MAX_STRIPE_AMOUNT = 99999999;

function familyId(req) {
  if (!req.session.familyId) throw new HttpError(403, 'No tienes una unidad familiar asociada.');
  return positiveId(req.session.familyId);
}

async function familyLock(conn, family) {
  const [rows] = await conn.execute('SELECT * FROM families WHERE id = ? FOR UPDATE', [family]);
  if (!rows[0]) throw new HttpError(404, 'La unidad familiar no existe.');
  return rows[0];
}

async function chargeLock(conn, id) {
  const [rows] = await conn.execute("SELECT *, DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date_iso FROM charges WHERE id = ? FOR UPDATE", [id]);
  return rows[0];
}

function validCharge(charge, timestamp = Date.now()) {
  if (charge.kind !== 'annual') return charge.kind === 'extra';
  const year = Number(charge.year);
  return Number.isInteger(year) && year >= 2027 && Number(charge.amount_cents) === 2000 &&
    charge.due_date_iso === `${year}-01-01` && madridDateTime(new Date(timestamp)).slice(0, 10) >= charge.due_date_iso;
}

export function validateSubscriptionConsent(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.consent !== true) {
    throw new HttpError(400, 'Debes autorizar expresamente el cobro anual mediante la casilla de consentimiento.');
  }
  if (body.consentVersion !== SUBSCRIPTION_CONSENT_VERSION) {
    throw new HttpError(400, 'El texto de consentimiento ha cambiado. Revísalo y vuelve a aceptarlo.');
  }
}

// El endpoint solo es alcanzable bajo stripeConfig: actualmente prueba local
// aislada; producción/live siguen cerrados. Nunca se repite una creación incierta.
router.post('/member/charges/:id/checkout', requireStripeConfig, requireUser, route(async (req, res) => {
  const id = positiveId(req.params.id), family = familyId(req), user = positiveId(req.session.userId);
  const role = req.session.role;
  if (role !== 'member') throw new HttpError(403, 'Se requiere una cuenta de socio.');
  const { stripe, origin } = stripeConfig();
  const expiresAt = Math.floor(Date.now() / 1000) + 35 * 60;
  const reference = createCheckoutReference();
  const state = await transaction(db, async conn => {
    const f = await familyLock(conn, family);
    if (f.status !== 'active') throw new HttpError(403, 'La unidad familiar debe estar activa.');
    if (positiveId(req.get('X-Expected-User-Id')) !== user || positiveId(req.get('X-Expected-Family-Id')) !== family) {
      throw new HttpError(409, 'La cuenta o la familia ha cambiado; actualiza la página.');
    }
    const [users] = await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [user]);
    const account = users[0];
    if (!account || Number(account.id) !== user || Number(account.family_id) !== family ||
        account.role !== role || !Number(account.active) || Number(req.session.userId) !== user ||
        Number(req.session.familyId) !== family || req.session.role !== role) {
      throw new HttpError(409, 'La cuenta o la familia ha cambiado; actualiza la página.');
    }
    const charge = await chargeLock(conn, id);
    if (!charge || Number(charge.family_id) !== family) throw new HttpError(404, 'Cuota o cargo no encontrado.');
    if (Number(madridDateTime().slice(0, 4)) < 2027 || !validCharge(charge)) {
      throw new HttpError(409, 'El cargo no puede cobrarse: revisa el año, la fecha y el importe con administración.');
    }
    if (charge.status !== 'pending') throw new HttpError(409, 'Este cargo no está pendiente de pago.');
    if (charge.kind === 'annual' && f.stripe_subscription_id) throw new HttpError(409, 'Existe una suscripción asociada; consulta con administración.');
    // Bloqueo familiar común con el protocolo manual. Si una de estas tablas
    // falta, se falla cerrado: nunca inferir que no hay intentos anteriores.
    const [subs] = await conn.execute('SELECT id FROM subscription_attempts WHERE family_id = ? FOR UPDATE', [family]);
    const [manual] = await conn.execute('SELECT id, charge_id, mode, state, stripe_subscription_id FROM stripe_manual_intents WHERE family_id = ? OR charge_id = ? FOR UPDATE', [family, id]);
    const [payments] = await conn.execute("SELECT id FROM payments WHERE (family_id = ? AND status IN ('pending','needs_review')) OR charge_id = ? FOR UPDATE", [family, id]);
    if (subs.length || payments.length || manual.some(m => Number(m.charge_id) === id ||
        ['open', 'needs_review'].includes(m.state) || m.stripe_subscription_id != null ||
        (m.mode === 'subscription' && m.state === 'reconciled'))) {
      throw new HttpError(409, 'Existe un intento o pago que administración debe conciliar antes de repetir.');
    }
    const amount = charge.kind === 'annual' ? ANNUAL_CARD_CENTS : Number(charge.amount_cents);
    if (!Number.isSafeInteger(amount) || amount < 50 || amount > MAX_STRIPE_AMOUNT) throw new HttpError(400, 'El importe no permite un pago con tarjeta.');
    const [payment] = await conn.execute("INSERT INTO payments (family_id, charge_id, amount_cents, provider, status) VALUES (?, ?, ?, 'stripe', 'pending')", [family, id, amount]);
    const paymentId = positiveId(payment.insertId);
    const [attempt] = await conn.execute(`INSERT INTO stripe_checkout_v2_attempts
      (reference, environment, family_id, user_id, charge_id, payment_id, mode, expected_cents, currency, state, session_expires_at, created_at_utc, updated_at_utc)
      VALUES (?, 'test', ?, ?, ?, ?, 'payment', ?, 'eur', 'created', ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
    [reference, family, user, id, paymentId, amount, expiresAt]);
    return { attemptId: positiveId(attempt.insertId), paymentId, amount, description: charge.description };
  });
  const meta = { kind: 'charge_v2', attempt_id: String(state.attemptId), payment_id: String(state.paymentId),
    charge_id: String(id), family_id: String(family), reference };
  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: 'payment', payment_method_types: ['card'], expires_at: expiresAt,
      client_reference_id: reference, metadata: meta, payment_intent_data: { metadata: meta },
      line_items: [{ price_data: { currency: 'eur', unit_amount: state.amount,
        product_data: { name: String(state.description).slice(0, 120) || 'Cuota de la asociación' } }, quantity: 1 }],
      success_url: `${origin}/socios/cuotas?checkout=return`, cancel_url: `${origin}/socios/cuotas?checkout=cancel`,
    }, { idempotencyKey: `charge-v2-${reference}`, maxNetworkRetries: 0 });
  } catch (error) {
    console.error('Resultado incierto al iniciar Checkout:', error?.type || error?.code || 'desconocido');
    throw new HttpError(502, 'El resultado es incierto. No repitas el pago; consulta con administración.');
  }
  if (!session || !/^cs_test_[A-Za-z0-9]+$/.test(session.id || '') || !validCheckoutUrl(session.url) ||
      session.livemode !== false || session.mode !== 'payment' || session.status !== 'open' ||
      session.client_reference_id !== reference || session.currency !== 'eur' || session.amount_total !== state.amount ||
      Object.entries(meta).some(([key, value]) => session.metadata?.[key] !== value)) {
    throw new HttpError(502, 'No se pudo verificar la sesión; administración debe conciliarla antes de repetir.');
  }
  await transaction(db, async conn => {
    await familyLock(conn, family);
    await chargeLock(conn, id);
    const [saved] = await conn.execute(`UPDATE stripe_checkout_v2_attempts SET stripe_session_id = ?, state = 'open', updated_at_utc = UTC_TIMESTAMP()
      WHERE id = ? AND family_id = ? AND charge_id = ? AND payment_id = ? AND reference = ? AND state = 'created' AND stripe_session_id IS NULL`,
    [session.id, state.attemptId, family, id, state.paymentId, reference]);
    if (saved.affectedRows !== 1) throw new HttpError(409, 'La sesión está en conciliación; no repitas el pago.');
    const [savedPayment] = await conn.execute("UPDATE payments SET stripe_session_id = ? WHERE id = ? AND family_id = ? AND charge_id = ? AND status = 'pending' AND stripe_session_id IS NULL", [session.id, state.paymentId, family, id]);
    if (savedPayment.affectedRows !== 1) throw new HttpError(409, 'El pago está en conciliación; no repitas el pago.');
  });
  res.json({ ok: true, url: session.url });
}));

router.get('/member/card/status', requireUser, (_req, res) => {
  // No anunciar disponibilidad hasta aislar los datos de prueba: el webhook de
  // suscripción puede marcar cuotas y métodos de pago en la base operativa.
  // La bandera STRIPE_ENABLE_TEST_SUBSCRIPTIONS por sí sola no resuelve esto.
  res.set('Cache-Control', 'private, no-store');
  res.json({
    ok: true, enabledTest: false, consentText: null, consentVersion: null,
    message: 'La suscripción anual con tarjeta no está disponible. No se puede aceptar consentimiento ni activar cobros recurrentes.',
  });
});

// El antiguo prototipo cobraba 20 € en enero y es incompatible con la
// autorización actual. No conserva consentimiento ni llama a Stripe.
router.post('/member/card/setup', requireStripeConfig, requireUser, route(async () => {
  throw new HttpError(503, 'El cobro periódico con tarjeta aún no está disponible. No se ha registrado consentimiento ni se ha configurado ningún cobro.');
}));

// Un único pago puede aparecer en eventos diferentes: sesión, PaymentIntent y factura.
// Las tres claves únicas del esquema, además del bloqueo de la familia, evitan duplicados.
async function paymentRow(conn, { id = null, session = null, intent = null, invoice = null }) {
  const conditions = [];
  const args = [];
  for (const [column, value] of [['id', id], ['stripe_session_id', session], ['stripe_payment_intent_id', intent], ['stripe_invoice_id', invoice]]) {
    if (value != null) { conditions.push(`${column} = ?`); args.push(value); }
  }
  if (!conditions.length) throw new Error('Pago sin identificador de conciliación');
  const [rows] = await conn.execute(`SELECT * FROM payments WHERE ${conditions.join(' OR ')} FOR UPDATE`, args);
  if (rows.length > 1) throw new Error('Identificadores Stripe asociados a pagos distintos');
  return rows[0] || null;
}

async function savePayment(conn, data) {
  const old = await paymentRow(conn, data);
  if (old && (old.provider !== 'stripe' || Number(old.family_id) !== data.family ||
    (data.order != null && old.ticket_order_id != null && Number(old.ticket_order_id) !== data.order) ||
    (data.charge != null && old.charge_id != null && Number(old.charge_id) !== data.charge) ||
    (data.order != null && old.charge_id != null) || (data.charge != null && old.ticket_order_id != null))) {
    throw new Error('Los identificadores del pago no coinciden');
  }
  if (old) {
    if ((old.stripe_session_id && data.session && old.stripe_session_id !== data.session) ||
        (old.stripe_payment_intent_id && data.intent && old.stripe_payment_intent_id !== data.intent) ||
        (old.stripe_invoice_id && data.invoice && old.stripe_invoice_id !== data.invoice)) {
      throw new Error('Conflicto de identificadores Stripe');
    }
    // Nunca rebajar un pago ya conciliado, y no resolver automáticamente un caso de revisión.
    const status = old.status === 'paid' ? 'paid' : old.status === 'needs_review' ? 'needs_review' : data.status;
    const storedAmount = old.status === 'paid' ? Number(old.amount_cents) : data.amount;
    const storedReference = old.status === 'paid' ? old.reference : data.reference;
    await conn.execute(`UPDATE payments SET stripe_session_id = COALESCE(stripe_session_id, ?),
      stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), stripe_invoice_id = COALESCE(stripe_invoice_id, ?),
      charge_id = COALESCE(charge_id, ?), ticket_order_id = COALESCE(ticket_order_id, ?),
      amount_cents = ?, status = ?, reference = ?, paid_at = CASE WHEN ? THEN COALESCE(paid_at, UTC_TIMESTAMP()) ELSE paid_at END
      WHERE id = ?`, [data.session, data.intent, data.invoice, data.charge, data.order, storedAmount, status,
      storedReference, data.received ? 1 : 0, old.id]);
    return { id: Number(old.id), status, existed: true, wasPaid: old.status === 'paid' };
  }
  const [result] = await conn.execute(`INSERT INTO payments
    (family_id, charge_id, ticket_order_id, amount_cents, provider, status, stripe_session_id, stripe_payment_intent_id, stripe_invoice_id, reference, paid_at)
    VALUES (?, ?, ?, ?, 'stripe', ?, ?, ?, ?, ?, CASE WHEN ? THEN UTC_TIMESTAMP() ELSE NULL END)`,
    [data.family, data.charge, data.order, data.amount, data.status, data.session, data.intent, data.invoice, data.reference, data.received ? 1 : 0]);
  return { id: Number(result.insertId), status: data.status, existed: false, wasPaid: false };
}

function amount(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 4294967295) throw new Error('Importe Stripe no representable');
  return value;
}
function metadataId(value) {
  try { return positiveId(value); } catch { throw new Error('Metadatos Stripe no válidos'); }
}
function chargeData(s) {
  return { family: metadataId(s.metadata?.family_id), charge: metadataId(s.metadata?.charge_id), payment: metadataId(s.metadata?.payment_id) };
}

function validateOneTimeCheckout(s, type, reference) {
  // También en los fallos y expiraciones la sesión debe corresponder al intento:
  // de lo contrario se podría liberar por error una reserva o un pago pendiente.
  if (typeof s.id !== 'string' || !s.id || s.mode !== 'payment' || s.client_reference_id !== reference) {
    throw new Error('La sesión de pago no corresponde al intento');
  }
  const unsuccessful = type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed';
  if (!unsuccessful && s.status !== 'complete') throw new Error('La sesión de pago no está completa');
  if (unsuccessful && s.payment_status === 'paid') throw new Error('El resultado del pago es contradictorio');
}

async function ticketCheckout(conn, s, type) {
  const orderId = metadataId(s.metadata?.order_id);
  const family = metadataId(s.metadata?.family_id);
  const eventId = metadataId(s.metadata?.event_id);
  validateOneTimeCheckout(s, type, `ticket:${orderId}`);
  // Mismo orden de bloqueos que la reserva: evento, familia, pedido.
  const [events] = await conn.execute('SELECT * FROM events WHERE id = ? FOR UPDATE', [eventId]);
  if (!events[0]) throw new Error('Evento de Stripe inexistente');
  const f = await familyLock(conn, family);
  const [orders] = await conn.execute('SELECT *, (expires_at > UTC_TIMESTAMP()) AS live_reservation FROM ticket_orders WHERE id = ? FOR UPDATE', [orderId]);
  const order = orders[0];
  if (!order || Number(order.family_id) !== family || Number(order.event_id) !== eventId || (order.stripe_session_id && order.stripe_session_id !== s.id)) {
    throw new Error('La sesión no corresponde al pedido');
  }
  await conn.execute('UPDATE ticket_orders SET stripe_session_id = COALESCE(stripe_session_id, ?) WHERE id = ?', [s.id, orderId]);
  if (type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed') {
    if (order.status === 'pending') await conn.execute("UPDATE ticket_orders SET status = ? WHERE id = ?", [type.endsWith('expired') ? 'expired' : 'cancelled', orderId]);
    return;
  }
  if (s.payment_status !== 'paid') return; // Una visita o un pago aún pendiente no acredita entradas.
  const intent = stripeId(s.payment_intent);
  if (!intent) throw new Error('La sesión pagada no tiene PaymentIntent');
  const paidAmount = amount(s.amount_total);
  const duplicate = await paymentRow(conn, { session: s.id, intent });
  let safe = order.status === 'pending' && Boolean(order.live_reservation) && f.status === 'active' &&
    s.currency === 'eur' && paidAmount === Number(order.amount_cents);
  if (safe) {
    const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id = ?', [family]);
    const [booked] = await conn.execute(`SELECT COALESCE(SUM(member_qty), 0) AS n FROM ticket_orders WHERE event_id = ? AND family_id = ?
      AND (status = 'paid' OR (status = 'pending' AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP())))`, [eventId, family]);
    if (Number(booked[0].n) > Number(limits[0].n)) safe = false;
  }
  const alreadySame = duplicate?.status === 'paid' && Number(duplicate.ticket_order_id) === orderId && order.status === 'paid';
  const record = await savePayment(conn, { family, charge: null, order: orderId, id: null, session: s.id, intent, invoice: null,
    amount: paidAmount, status: safe || alreadySame ? 'paid' : 'needs_review',
    reference: s.currency === 'eur' ? `Checkout ${s.id}` : `Revisar moneda ${s.currency || 'desconocida'}: ${s.id}`, received: true });
  if (!alreadySame) await conn.execute('UPDATE ticket_orders SET status = ? WHERE id = ?', [safe && record.status === 'paid' ? 'paid' : 'needs_review', orderId]);
}

async function chargeCheckout(conn, s, type) {
  const { family, charge: chargeId, payment } = chargeData(s);
  validateOneTimeCheckout(s, type, `charge-payment:${payment}`);
  const f = await familyLock(conn, family);
  const charge = await chargeLock(conn, chargeId);
  if (!charge || Number(charge.family_id) !== family) throw new Error('La sesión no corresponde al cargo');
  // La versión previa no corresponde al precio autorizado para tarjeta.
  if (charge.kind === 'annual') throw new Error('Cuota anual heredada requiere conciliación');
  const existing = await paymentRow(conn, { id: payment, session: s.id });
  if (!existing || Number(existing.id) !== payment || Number(existing.family_id) !== family || Number(existing.charge_id) !== chargeId || existing.provider !== 'stripe' ||
      (existing.stripe_session_id && existing.stripe_session_id !== s.id)) throw new Error('La sesión no corresponde al intento de pago');
  if (type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed') {
    if (existing.status === 'pending') await conn.execute("UPDATE payments SET status = 'failed', stripe_session_id = COALESCE(stripe_session_id, ?) WHERE id = ?", [s.id, payment]);
    return;
  }
  if (s.payment_status !== 'paid') return;
  const intent = stripeId(s.payment_intent);
  if (!intent) throw new Error('La sesión pagada no tiene PaymentIntent');
  const paidAmount = amount(s.amount_total);
  const safe = charge.status === 'pending' && f.status === 'active' && s.currency === 'eur' &&
    paidAmount === Number(charge.amount_cents) && validCharge(charge, Number(s.created) * 1000);
  const same = existing.status === 'paid' && charge.status === 'paid';
  const record = await savePayment(conn, { family, charge: chargeId, order: null, id: payment, session: s.id, intent, invoice: null,
    amount: paidAmount, status: safe || same ? 'paid' : 'needs_review',
    reference: s.currency === 'eur' ? `Checkout ${s.id}` : `Revisar moneda ${s.currency || 'desconocida'}: ${s.id}`, received: true });
  if (safe && record.status === 'paid') await conn.execute("UPDATE charges SET status = 'paid', paid_at = UTC_TIMESTAMP(), paid_reference = ? WHERE id = ? AND status = 'pending'", [intent, chargeId]);
}

// Función pura también utilizable por pruebas con snapshots sintéticos. El
// webhook no se acredita por una redirección ni por metadata sin correlación.
export function decideChargeV2(s, type, a, charge, payment, family, now = new Date()) {
  const meta = s?.metadata || {};
  const types = ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
    'checkout.session.async_payment_failed', 'checkout.session.expired'];
  if (!types.includes(type) || !a || !charge || !payment || !family ||
      !isCheckoutReference(a.reference) || a.environment !== 'test' || a.mode !== 'payment' ||
      !/^cs_test_[A-Za-z0-9]+$/.test(s?.id || '') || s.livemode !== false || s.mode !== 'payment' ||
      s.client_reference_id !== a.reference || meta.kind !== 'charge_v2' || meta.reference !== a.reference ||
      meta.attempt_id !== String(a.id) || meta.payment_id !== String(a.payment_id) ||
      meta.charge_id !== String(a.charge_id) || meta.family_id !== String(a.family_id) ||
      Number(charge.id) !== Number(a.charge_id) || Number(charge.family_id) !== Number(a.family_id) ||
      Number(family.id) !== Number(a.family_id) || Number(payment.id) !== Number(a.payment_id) ||
      Number(payment.family_id) !== Number(a.family_id) || Number(payment.charge_id) !== Number(a.charge_id) ||
      payment.provider !== 'stripe' || (a.stripe_session_id && a.stripe_session_id !== s.id) ||
      (payment.stripe_session_id && payment.stripe_session_id !== s.id)) {
    throw new Error('Checkout no corresponde al intento persistido');
  }
  const unsuccessful = type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed';
  if (unsuccessful && s.payment_status === 'paid') throw new Error('Resultado contradictorio');
  if (!unsuccessful && s.status !== 'complete') throw new Error('Checkout no completo');
  const intent = stripeId(s.payment_intent);
  if (intent && !/^pi_[A-Za-z0-9_]+$/.test(intent)) throw new Error('PaymentIntent no válido');
  if ((a.stripe_payment_intent_id && a.stripe_payment_intent_id !== intent) ||
      (payment.stripe_payment_intent_id && payment.stripe_payment_intent_id !== intent)) throw new Error('PaymentIntent distinto');
  if (unsuccessful) return { disposition: 'review', intent, state: type.endsWith('expired') ? 'expired' : 'failed' };
  if (s.payment_status !== 'paid') return { disposition: 'pending', intent, state: 'open' };
  if (!intent) throw new Error('Checkout pagado sin PaymentIntent');
  const expected = Number(a.expected_cents);
  const validCreated = Number.isSafeInteger(s.created) && s.created > 0 &&
    Number.isFinite(now.getTime()) && s.created * 1000 <= now.getTime() + 60_000 &&
    Number(madridDateTime(new Date(s.created * 1000)).slice(0, 4)) >= 2027;
  const expectedCharge = charge.kind === 'annual' ? ANNUAL_CARD_CENTS : Number(charge.amount_cents);
  const exact = a.currency === 'eur' && s.currency === 'eur' && Number.isSafeInteger(s.amount_total) &&
    s.amount_total === expected && expected === expectedCharge && Number(payment.amount_cents) === expected &&
    validCreated && validCharge(charge, s.created * 1000);
  const duplicate = exact && a.state === 'paid' && payment.status === 'paid' && charge.status === 'paid';
  if (duplicate) return { disposition: 'duplicate', intent, state: 'paid' };
  const safe = exact && ['created', 'open'].includes(a.state) && payment.status === 'pending' &&
    charge.status === 'pending' && family.status === 'active';
  return { disposition: safe ? 'paid' : 'review', intent, state: safe ? 'paid' : 'needs_review' };
}

async function chargeCheckoutV2(conn, s, type) {
  const family = metadataId(s.metadata?.family_id), chargeId = metadataId(s.metadata?.charge_id);
  const attemptId = metadataId(s.metadata?.attempt_id), paymentId = metadataId(s.metadata?.payment_id);
  const f = await familyLock(conn, family);
  const charge = await chargeLock(conn, chargeId);
  const [attempts] = await conn.execute('SELECT * FROM stripe_checkout_v2_attempts WHERE id = ? FOR UPDATE', [attemptId]);
  const a = attempts[0];
  const payment = await paymentRow(conn, { id: paymentId, session: s.id, intent: stripeId(s.payment_intent) });
  const decision = decideChargeV2(s, type, a, charge, payment, f);
  if (decision.disposition === 'duplicate') return;
  // Un fallo anterior recibido tarde no revierte un pago ya conciliado, pero un
  // segundo evento pagado contradictorio sí requiere revisión.
  if (a.state === 'paid' && payment.status === 'paid' && s.payment_status !== 'paid') return;
  const paymentStatus = decision.disposition === 'paid' ? 'paid' : decision.disposition === 'review' ? 'needs_review' : 'pending';
  await conn.execute(`UPDATE stripe_checkout_v2_attempts SET stripe_session_id = COALESCE(stripe_session_id, ?),
    stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), state = ?, updated_at_utc = UTC_TIMESTAMP() WHERE id = ?`,
  [s.id, decision.intent, decision.state, attemptId]);
  await conn.execute(`UPDATE payments SET stripe_session_id = COALESCE(stripe_session_id, ?),
    stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?), status = ?,
    reference = ?, paid_at = CASE WHEN ? THEN COALESCE(paid_at, UTC_TIMESTAMP()) ELSE paid_at END WHERE id = ?`,
  [s.id, decision.intent, paymentStatus, `Checkout ${s.id}`, decision.disposition === 'paid' ? 1 : 0, paymentId]);
  if (decision.disposition === 'paid') {
    const [updated] = await conn.execute("UPDATE charges SET status = 'paid', paid_at = UTC_TIMESTAMP(), paid_reference = ? WHERE id = ? AND status = 'pending'", [decision.intent, chargeId]);
    if (updated.affectedRows !== 1) throw new Error('Cargo modificado durante la conciliación');
  } else if (decision.disposition === 'review' && decision.intent) {
    await conn.execute("UPDATE charges SET status = 'pending', paid_at = NULL, paid_reference = NULL WHERE id = ? AND status = 'paid' AND paid_reference = ?", [chargeId, decision.intent]);
  }
}

// Conservador también para reembolsos parciales y disputas: no interpreta el
// saldo pendiente, ni permite otro Checkout automáticamente. Un evento que no
// se puede vincular se rechaza para no perderlo hasta que se investigue.
async function chargeRiskV2(conn, object, type) {
  const intent = stripeId(object.payment_intent);
  if (!intent || !/^pi_[A-Za-z0-9_]+$/.test(intent)) throw new Error('Evento de riesgo sin PaymentIntent vinculable');
  const ref = object.metadata?.kind === 'charge_v2' && isCheckoutReference(object.metadata.reference)
    ? object.metadata.reference : null;
  const [found] = await conn.execute(`SELECT id, family_id, charge_id FROM stripe_checkout_v2_attempts
    WHERE stripe_payment_intent_id = ? OR (reference = ? AND ? IS NOT NULL)`, [intent, ref, ref]);
  if (found.length !== 1) throw new Error('Evento de riesgo sin intento inequívoco');
  const { id, family_id: family, charge_id: charge } = found[0];
  await familyLock(conn, positiveId(family));
  await chargeLock(conn, positiveId(charge));
  const [rows] = await conn.execute('SELECT * FROM stripe_checkout_v2_attempts WHERE id = ? FOR UPDATE', [id]);
  const a = rows[0];
  if (!a || a.environment !== 'test' || a.mode !== 'payment' ||
      (a.stripe_payment_intent_id && a.stripe_payment_intent_id !== intent) ||
      (!a.stripe_payment_intent_id && a.reference !== ref)) throw new Error('Identificador de riesgo incompatible');
  const payment = await paymentRow(conn, { id: Number(a.payment_id), intent });
  if (!payment || payment.provider !== 'stripe' || Number(payment.family_id) !== Number(family) ||
      Number(payment.charge_id) !== Number(charge) || Number(payment.id) !== Number(a.payment_id) ||
      (payment.stripe_payment_intent_id && payment.stripe_payment_intent_id !== intent)) throw new Error('Pago de riesgo incompatible');
  await conn.execute(`UPDATE stripe_checkout_v2_attempts SET stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
    state = 'needs_review', updated_at_utc = UTC_TIMESTAMP() WHERE id = ?`, [intent, id]);
  await conn.execute(`UPDATE payments SET stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, ?),
    status = 'needs_review', reference = ? WHERE id = ?`, [intent, `Revisar ${type}: ${intent}`, a.payment_id]);
  // La cuota no se da por saldada tras reembolso/disputa; la fila de pago
  // bloquea cualquier nueva operación hasta revisión administrativa.
  await conn.execute("UPDATE charges SET status = 'pending', paid_at = NULL, paid_reference = NULL WHERE id = ? AND status = 'paid' AND paid_reference = ?", [charge, intent]);
}

async function subscriptionAttemptLock(conn, family, attemptId) {
  const f = await familyLock(conn, family);
  const [rows] = await conn.execute('SELECT * FROM subscription_attempts WHERE id = ? AND family_id = ? FOR UPDATE', [attemptId, family]);
  if (!rows[0]) throw new Error('Intento de suscripción inexistente');
  return { f, a: rows[0] };
}

// Ninguna factura heredada se acredita automáticamente: el prototipo anterior
// cobraba 20 € en enero. Eventos de otras aplicaciones se ignoran; los nuestros
// retornan error para permitir reenvío/conciliación sin perder la evidencia.
async function invoiceEvent(conn, invoice) {
  const meta = invoice.parent?.subscription_details?.metadata || invoice.subscription_details?.metadata || {};
  if (['annual_subscription', 'annual_subscription_v2'].includes(meta.kind)) {
    throw new Error('Factura de suscripción pendiente de conciliación');
  }
  const customer = stripeId(invoice.customer);
  const subscription = stripeId(invoice.subscription) || stripeId(invoice.parent?.subscription_details?.subscription);
  if (!customer && !subscription) return;
  const [families] = await conn.execute(`SELECT * FROM families WHERE (stripe_customer_id = ? AND ? IS NOT NULL)
    OR (stripe_subscription_id = ? AND ? IS NOT NULL) FOR UPDATE`, [customer, customer, subscription, subscription]);
  if (families.length) throw new Error('Factura de suscripción heredada requiere conciliación');
}

async function subscriptionDeleted(conn, subscription) {
  const id = stripeId(subscription);
  if (!id) return;
  if (subscription.metadata?.kind === 'annual_subscription') {
    const family = metadataId(subscription.metadata.family_id), attemptId = metadataId(subscription.metadata.attempt_id);
    const { f, a } = await subscriptionAttemptLock(conn, family, attemptId);
    const customer = stripeId(subscription.customer);
    // Una baja no es prueba de que una suscripción pertenezca a la familia.
    // Sin vínculo previo inequívoco, devolver error para revisión/reenvío.
    if (!customer || a.stripe_customer_id !== customer || a.stripe_subscription_id !== id ||
        f.stripe_customer_id !== customer || f.stripe_subscription_id !== id) {
      throw new Error('Baja sin asociación previa de suscripción');
    }
    // Tombstone durable: un checkout.completed tardío no debe revivir la suscripción.
    await conn.execute("UPDATE subscription_attempts SET state = 'cancelled', updated_at_utc = UTC_TIMESTAMP() WHERE id = ?", [attemptId]);
    return;
  }
  const [families] = await conn.execute('SELECT * FROM families WHERE stripe_subscription_id = ? FOR UPDATE', [id]);
  if (families.length > 1) throw new Error('Suscripción asignada a varias familias');
  if (families[0]) await conn.execute("UPDATE families SET stripe_subscription_id = NULL, payment_method = 'manual' WHERE id = ? AND stripe_subscription_id = ?", [families[0].id, id]);
}

/** Montar con express.raw({type:'application/json'}) ANTES de express.json y antes del control de origen de la aplicación. */
export async function webhookHandler(req, res) {
  try {
    const { stripe, webhookSecret } = stripeConfig();
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'El webhook requiere el cuerpo original sin procesar.');
    let event;
    try { event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), webhookSecret); }
    catch { throw new HttpError(400, 'Firma del webhook Stripe no válida.'); }
    if (!event?.id || !event.type || !event.data?.object) throw new HttpError(400, 'Evento Stripe no válido.');
    if (event.livemode !== false) throw new HttpError(503, 'Solo se admiten webhooks Stripe del entorno de pruebas.');
    await transaction(db, async conn => {
      try { await conn.execute('INSERT INTO stripe_events (event_id, event_type) VALUES (?, ?)', [event.id, event.type]); }
      catch (error) { if (error?.code === 'ER_DUP_ENTRY') return; throw error; }
      const s = event.data.object;
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired'].includes(event.type)) {
        if (s.metadata?.kind === 'ticket') await ticketCheckout(conn, s, event.type);
        else if (s.metadata?.kind === 'charge') await chargeCheckout(conn, s, event.type);
        else if (s.metadata?.kind === 'charge_v2') await chargeCheckoutV2(conn, s, event.type);
        else if (['annual_subscription', 'annual_subscription_v2'].includes(s.metadata?.kind)) throw new Error('Suscripción pendiente de conciliación');
      } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
        await invoiceEvent(conn, s, event.type, event.created);
      } else if (event.type === 'customer.subscription.deleted') {
        await subscriptionDeleted(conn, s);
      } else if (event.type === 'charge.refunded' || event.type === 'charge.dispute.created') {
        await chargeRiskV2(conn, s, event.type);
      }
    });
    res.json({ ok: true, received: true });
  } catch (error) { sendError(res, error); }
}

export default router;
