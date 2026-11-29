import { createHash } from 'node:crypto';
import { HttpError, stripeId } from './stripe.js';
import { assertEventCardSchema, eventCardTransaction, isReference, isStripeId } from './event-card-config.js';
import { lockContext, upcoming } from './event-card-store.js';

const sessionTypes = new Set(['checkout.session.completed','checkout.session.async_payment_succeeded','checkout.session.async_payment_failed','checkout.session.expired']);
const riskTypes = new Set(['charge.refunded','charge.refund.updated','charge.dispute.created','charge.dispute.updated','charge.dispute.closed',
  'charge.dispute.funds_withdrawn','charge.dispute.funds_reinstated','refund.created','refund.updated','refund.failed']);
// En la API instalada, Refund no expone livemode; sí lo hacen Event, Charge y Dispute.
const refundTypes = new Set(['charge.refund.updated','refund.created','refund.updated','refund.failed']);
const safeId = (value, prefix) => isStripeId(value, prefix) ? value : null;
const amount = n => Number.isSafeInteger(n) && n >= 0 && n <= 4294967295 ? n : null;
const currency = s => typeof s === 'string' && /^[a-z]{3}$/.test(s) ? s : null;
const metaOf = a => ({ kind:'event_card_v1', reference:a.reference, order_id:String(a.order_id), event_id:String(a.event_id), family_id:String(a.family_id) });
export function matchesSession(s, a, order, expectedLive) {
  const meta = metaOf(a);
  return s && s.object === 'checkout.session' && safeId(s.id, expectedLive ? 'cs_live_' : 'cs_test_') && s.livemode === expectedLive &&
    s.mode === 'payment' && s.client_reference_id === a.reference && Object.entries(meta).every(([k,v]) => s.metadata?.[k] === v) &&
    s.currency === 'eur' && s.amount_total === Number(a.amount_cents) &&
    Number(order.id) === Number(a.order_id) && Number(order.event_id) === Number(a.event_id) && Number(order.family_id) === Number(a.family_id) &&
    Number(order.member_qty) === Number(a.adult_qty) + Number(a.child_qty) && Number(order.guest_qty) === Number(a.guest_qty) &&
    Number(order.amount_cents) === Number(a.amount_cents) &&
    Number(a.amount_cents) === (Number(a.adult_qty) + Number(a.child_qty)) * Number(a.member_price_cents) + Number(a.guest_qty) * Number(a.guest_price_cents) &&
    (!a.stripe_session_id || a.stripe_session_id === s.id) && (!order.stripe_session_id || order.stripe_session_id === s.id);
}
async function markReview(conn, a, order, reason) {
  await conn.execute("UPDATE event_card_attempts SET state='needs_review', review_reason=?, checkout_url=NULL, updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?", [reason,a.order_id]);
  // Pendientes mantienen NULL y, por tanto, la plaza. Estados ya liberados o
  // pagados se ponen en revisión; el predicado nuevo debe contar needs_review.
  if (order.status !== 'pending') await conn.execute("UPDATE ticket_orders SET status='needs_review' WHERE id=?", [a.order_id]);
  await conn.execute("UPDATE payments SET status='needs_review' WHERE ticket_order_id=? AND provider='stripe'", [a.order_id]);
}
async function lockAttempt(conn, initial) {
  const ctx = await lockContext(conn, Number(initial.event_id), Number(initial.family_id), Number(initial.user_id));
  const [rows] = await conn.execute('SELECT * FROM event_card_attempts WHERE order_id=? FOR UPDATE', [initial.order_id]);
  const [orders] = await conn.execute('SELECT * FROM ticket_orders WHERE id=? FOR UPDATE', [initial.order_id]);
  const [details] = await conn.execute('SELECT * FROM event_ticket_order_details WHERE order_id=? FOR UPDATE', [initial.order_id]);
  if (rows.length !== 1 || orders.length !== 1 || details.length !== 1 ||
      Number(details[0].adult_qty) !== Number(rows[0].adult_qty) || Number(details[0].child_qty) !== Number(rows[0].child_qty) || Number(details[0].guest_qty) !== Number(rows[0].guest_qty)) throw new Error('Pedido inconsistente.');
  return { ctx, a:rows[0], order:orders[0] };
}
async function findSessionAttempt(conn, s) {
  const ref = isReference(s?.client_reference_id) ? s.client_reference_id : null;
  const session = safeId(s?.id, 'cs_');
  if (!ref && !session) return null;
  const [rows] = await conn.execute('SELECT order_id,event_id,family_id,user_id FROM event_card_attempts WHERE (reference=? AND ? IS NOT NULL) OR (stripe_session_id=? AND ? IS NOT NULL)', [ref,ref,session,session]);
  return rows.length === 1 ? rows[0] : null;
}
async function paymentsFor(conn, a, s, pi) {
  const [rows] = await conn.execute('SELECT * FROM payments WHERE ticket_order_id=? OR (stripe_session_id=? AND ? IS NOT NULL) OR (stripe_payment_intent_id=? AND ? IS NOT NULL) FOR UPDATE', [a.order_id,s.id,s.id,pi,pi]);
  const exact = rows.length <= 1 && (!rows.length || (Number(rows[0].family_id) === Number(a.family_id) && Number(rows[0].ticket_order_id) === Number(a.order_id) && rows[0].charge_id == null && rows[0].provider === 'stripe' &&
    (!rows[0].stripe_session_id || rows[0].stripe_session_id === s.id) && (!rows[0].stripe_payment_intent_id || rows[0].stripe_payment_intent_id === pi)));
  return { rows, exact };
}
async function sessionEvent(conn, s, type, expectedLive, notices) {
  const initial = await findSessionAttempt(conn, s);
  if (!initial) return { result:'needs_review', reason:'session_unmatched' };
  const {ctx,a,order} = await lockAttempt(conn, initial);
  const live = a.environment === 'live';
  if (live !== expectedLive || !matchesSession(s,a,order,live)) {
    await markReview(conn,a,order,'session_mismatch');
    return { result:'needs_review',reason:'session_mismatch',orderId:a.order_id };
  }
  const pi = safeId(stripeId(s.payment_intent), 'pi_');
  if ((a.stripe_payment_intent_id && a.stripe_payment_intent_id !== pi) || (s.payment_intent && !pi)) {
    await markReview(conn,a,order,'intent_mismatch');
    return { result:'needs_review',reason:'intent_mismatch',orderId:a.order_id };
  }
  const [otherTickets] = await conn.execute('SELECT id FROM ticket_orders WHERE stripe_session_id=? AND id<>? FOR UPDATE', [s.id,a.order_id]);
  const [otherAttempts] = await conn.execute(`SELECT order_id FROM event_card_attempts WHERE order_id<>? AND
    (stripe_session_id=? OR (stripe_payment_intent_id=? AND ? IS NOT NULL)) FOR UPDATE`, [a.order_id,s.id,pi,pi]);
  if (otherTickets.length || otherAttempts.length) {
    await markReview(conn,a,order,'identifier_conflict');
    return {result:'needs_review',reason:'identifier_conflict',orderId:a.order_id};
  }
  const terminal = type === 'checkout.session.expired' || type === 'checkout.session.async_payment_failed';
  const terminalValid = (type === 'checkout.session.expired' && s.status === 'expired' && s.payment_status === 'unpaid') ||
    (type === 'checkout.session.async_payment_failed' && s.status === 'complete' && s.payment_status === 'unpaid');
  if (terminal) {
    if (a.state === 'paid' && order.status === 'paid' && terminalValid) return { result:'handled',orderId:a.order_id };
    if (!terminalValid) {
      await markReview(conn,a,order,'terminal_mismatch');
      return {result:'needs_review',reason:'terminal_mismatch',orderId:a.order_id};
    }
    if (['created','open'].includes(a.state) && order.status === 'pending') {
      const state = type.endsWith('expired') ? 'expired' : 'failed';
      await conn.execute('UPDATE event_card_attempts SET stripe_session_id=COALESCE(stripe_session_id,?), state=?, review_reason=NULL, checkout_url=NULL, updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?', [s.id,state,a.order_id]);
      await conn.execute('UPDATE ticket_orders SET stripe_session_id=COALESCE(stripe_session_id,?), status=? WHERE id=?', [s.id,state === 'expired' ? 'expired' : 'cancelled',a.order_id]);
      return {result:'handled',orderId:a.order_id};
    }
    if (['expired','failed'].includes(a.state) && ['expired','cancelled'].includes(order.status)) return {result:'handled',orderId:a.order_id};
    await markReview(conn,a,order,'terminal_after_review');
    return {result:'needs_review',reason:'terminal_after_review',orderId:a.order_id};
  }
  if (s.status !== 'complete') {
    await markReview(conn,a,order,'completion_mismatch');
    return {result:'needs_review',reason:'completion_mismatch',orderId:a.order_id};
  }
  if (s.payment_status === 'unpaid') return {result:'handled',orderId:a.order_id};
  if (s.payment_status !== 'paid' || !pi) {
    await markReview(conn,a,order,'payment_not_proven');
    return {result:'needs_review',reason:'payment_not_proven',orderId:a.order_id};
  }
  const payment = await paymentsFor(conn,a,s,pi);
  if (!payment.exact || (payment.rows[0] && Number(payment.rows[0].amount_cents) !== Number(a.amount_cents))) {
    await markReview(conn,a,order,'payment_conflict');
    return {result:'needs_review',reason:'payment_conflict',orderId:a.order_id};
  }
  if (a.state === 'paid' && order.status === 'paid' && payment.rows.length === 1 && payment.rows[0].status === 'paid' && payment.rows[0].stripe_payment_intent_id === pi) return {result:'handled',orderId:a.order_id};
  const [earlierRisk] = await conn.execute(`SELECT event_id FROM event_card_webhook_events WHERE payment_intent_id=? AND event_type IN (${[...riskTypes].map(() => '?').join(',')}) LIMIT 1 FOR UPDATE`, [pi,...riskTypes]);
  const [limits] = await conn.execute('SELECT COUNT(*) AS n FROM family_members WHERE family_id=?', [a.family_id]);
  const [booked] = await conn.execute(`SELECT COALESCE(SUM(member_qty),0) AS n FROM ticket_orders WHERE event_id=? AND family_id=? AND
    (status IN ('paid','needs_review') OR (status='pending' AND (expires_at IS NULL OR expires_at>UTC_TIMESTAMP())))`, [a.event_id,a.family_id]);
  const [occupancy] = await conn.execute(`SELECT COALESCE(SUM(member_qty+guest_qty),0) AS n FROM ticket_orders WHERE event_id=? AND
    (status IN ('paid','needs_review') OR (status='pending' AND (expires_at IS NULL OR expires_at>UTC_TIMESTAMP())))`, [a.event_id]);
  const safe = ['created','open'].includes(a.state) && order.status === 'pending' && order.expires_at == null &&
    ctx.family.status === 'active' && ctx.user && Number(ctx.user.active) === 1 && ctx.user.role === 'member' && Number(ctx.user.family_id) === Number(a.family_id) &&
    Number(booked[0].n) <= Number(limits[0].n) && (ctx.event.capacity == null || Number(occupancy[0].n) <= Number(ctx.event.capacity)) &&
    await upcoming(conn, Number(a.event_id)) && !earlierRisk.length && (!payment.rows.length || payment.rows[0].status === 'pending');
  // Incluso un pago tardío válido se conserva como pago de revisión, sin emitir entrada.
  if (!payment.rows.length) await conn.execute(`INSERT INTO payments (family_id,ticket_order_id,amount_cents,provider,status,stripe_session_id,stripe_payment_intent_id,reference,paid_at)
    VALUES (?,?,?,'stripe',?,?,?, ?,UTC_TIMESTAMP())`, [a.family_id,a.order_id,a.amount_cents,safe ? 'paid' : 'needs_review',s.id,pi,`Checkout ${s.id}`]);
  else await conn.execute(`UPDATE payments SET status=?,stripe_session_id=COALESCE(stripe_session_id,?),stripe_payment_intent_id=COALESCE(stripe_payment_intent_id,?),
    paid_at=COALESCE(paid_at,UTC_TIMESTAMP()) WHERE id=?`, [safe ? 'paid' : 'needs_review',s.id,pi,payment.rows[0].id]);
  await conn.execute('UPDATE event_card_attempts SET stripe_session_id=COALESCE(stripe_session_id,?),stripe_payment_intent_id=COALESCE(stripe_payment_intent_id,?),state=?,review_reason=?,checkout_url=NULL,updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?', [s.id,pi,safe ? 'paid' : 'needs_review',safe ? null : 'late_or_conflict',a.order_id]);
  await conn.execute('UPDATE ticket_orders SET stripe_session_id=COALESCE(stripe_session_id,?),status=? WHERE id=?', [s.id,safe ? 'paid' : 'needs_review',a.order_id]);
  if (safe) await notices.enqueueEventNotice(conn, {eventId:Number(a.event_id),orderId:Number(a.order_id),familyId:Number(a.family_id),userId:null,kind:'confirmed'});
  return {result:safe ? 'handled' : 'needs_review',reason:safe ? null : 'late_or_conflict',orderId:a.order_id,queued:safe};
}
async function riskEvent(conn, object, type, expectedLive) {
  const pi = safeId(stripeId(object?.payment_intent),'pi_');
  const ref = object?.metadata?.kind === 'event_card_v1' && isReference(object?.metadata?.reference) ? object.metadata.reference : null;
  if (!pi && !ref) return {result:'needs_review',reason:'risk_unmatched'};
  // Lectura actual, no snapshot REPEATABLE READ: un pago concurrente puede
  // estar vinculando el PaymentIntent mientras se recibe el reembolso. Si el
  // orden de bloqueos causa deadlock, se revierte también la deduplicación y
  // Stripe puede reentregar; nunca se descarta un evento por ese conflicto.
  const [found] = await conn.execute('SELECT order_id,event_id,family_id,user_id FROM event_card_attempts WHERE (stripe_payment_intent_id=? AND ? IS NOT NULL) OR (reference=? AND ? IS NOT NULL) FOR UPDATE', [pi,pi,ref,ref]);
  if (found.length !== 1) return {result:'needs_review',reason:'risk_unmatched'};
  const {a,order} = await lockAttempt(conn,found[0]);
  if ((a.environment === 'live') !== expectedLive || (a.stripe_payment_intent_id && a.stripe_payment_intent_id !== pi)) {
    await markReview(conn,a,order,'risk_mismatch');
    return {result:'needs_review',reason:'risk_mismatch',orderId:a.order_id};
  }
  await markReview(conn,a,order,'refund_or_dispute');
  return {result:'needs_review',reason:'refund_or_dispute',orderId:a.order_id};
}
export async function reconcileEvent(pool, event, raw, mode, notices) {
  if (!event || !safeId(event.id,'evt_') || typeof event.type !== 'string' || !/^[a-z][a-z0-9_.]{0,119}$/.test(event.type) ||
      !event.data?.object || typeof event.livemode !== 'boolean') throw new HttpError(400, 'Evento Stripe no válido.');
  const s=event.data.object, digest=createHash('sha256').update(raw).digest(), live=mode === 'live';
  // Un modo equivocado debe provocar reentrega, no una deduplicación irreversible.
  if (event.livemode !== live) throw new HttpError(503, 'El modo de Stripe no coincide con este webhook.');
  if (sessionTypes.has(event.type) || riskTypes.has(event.type)) {
    const expectedObject = sessionTypes.has(event.type) ? 'checkout.session' : refundTypes.has(event.type) ? 'refund'
      : event.type === 'charge.refunded' ? 'charge' : 'dispute';
    if (s.object !== expectedObject || (refundTypes.has(event.type)
      ? s.livemode !== undefined && s.livemode !== live
      : s.livemode !== live)) throw new HttpError(400, 'Objeto o entorno del webhook Stripe no válido.');
  }
  const objectId = typeof s.id === 'string' && /^[A-Za-z0-9_]{1,255}$/.test(s.id) ? s.id : null;
  const pi = safeId(stripeId(s.payment_intent),'pi_');
  const ref = isReference(s.client_reference_id) ? s.client_reference_id : isReference(s.metadata?.reference) ? s.metadata.reference : null;
  let queued = false;
  try {
    return await eventCardTransaction(pool, async conn => {
      await assertEventCardSchema(conn);
      // Adquirir antes de insertar la fila de evento: de lo contrario una
      // búsqueda de riesgos puede esperar a otra entrega que espera este mismo
      // cerrojo. Una transacción abortada no deja marca de deduplicación.
      if (pi && (sessionTypes.has(event.type) || riskTypes.has(event.type))) {
        await conn.execute('INSERT INTO event_card_pi_locks (payment_intent_id) VALUES (?) ON DUPLICATE KEY UPDATE payment_intent_id=VALUES(payment_intent_id)', [pi]);
      }
      try {
        await conn.execute(`INSERT INTO event_card_webhook_events (event_id,event_type,payload_sha256,livemode,object_id,payment_intent_id,reference,amount_cents,currency,result,created_at_utc)
          VALUES (?,?,?,?,?,?,?,?,?,'ignored',UTC_TIMESTAMP())`, [event.id,event.type,digest,event.livemode ? 1 : 0,objectId,pi,ref,amount(s.amount_total ?? s.amount),currency(s.currency)]);
      } catch (error) {
        if (error?.code !== 'ER_DUP_ENTRY') throw error;
        const [previous] = await conn.execute('SELECT payload_sha256 FROM event_card_webhook_events WHERE event_id=? FOR UPDATE', [event.id]);
        if (previous.length !== 1 || !Buffer.from(previous[0].payload_sha256).equals(digest)) throw new Error('Evento repetido con contenido distinto.');
        return {duplicate:true};
      }
      let result;
      if (sessionTypes.has(event.type) || riskTypes.has(event.type)) {
        result=sessionTypes.has(event.type) ? await sessionEvent(conn,s,event.type,live,notices) : await riskEvent(conn,s,event.type,live);
      }
      else result={result:'ignored'};
      await conn.execute('UPDATE event_card_webhook_events SET result=?,reason=?,order_id=? WHERE event_id=?', [result.result,result.reason || null,result.orderId || null,event.id]);
      queued = !!result.queued;
      return {duplicate:false,result:result.result};
    });
  } finally { if (queued) Promise.resolve().then(() => notices.kickEventNotices()).catch(() => {}); }
}
