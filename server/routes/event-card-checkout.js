import { Router } from 'express';
import db from '../lib/db.js';
import { requireUser } from '../lib/auth.js';
import { HttpError, positiveId, route, sendError } from '../lib/stripe.js';
import * as notices from '../lib/event-notices.js';
import { assertEventCardSchema, assertEventCardHistorySchema, eventCardConfig, eventCardWebhookConfig, eventCardTransaction, validEventCheckoutUrl, isStripeId } from '../lib/event-card-config.js';
import { cardCheckoutTimeAllowed, checkIdentity, createReservation, getOrderStatus, identityFrom, lockContext, parseOrder, publicOrder, readAttempt } from '../lib/event-card-store.js';
import { matchesSession, reconcileEvent } from '../lib/event-card-reconcile.js';

const privateNoStore = (_req,res,next) => { res.set('Cache-Control','private, no-store'); next(); };
// assertEventCardSchema valida motores, unicidad y collations; el preflight
// propio valida las cuatro tablas nuevas. También exigir las columnas usadas
// por reserva, conciliación y outbox y los estados compartidos imprescindibles.
// Esto no sustituye el preflight de migración completo ni prueba otros escritores.
async function assertSharedCardColumns(conn) {
  const columns = {
    events:'id,title,location,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity',
    families:'id,status', users:'id,family_id,role,active,email', family_members:'id,family_id',
    ticket_orders:'id,event_id,family_id,member_qty,guest_qty,amount_cents,status,stripe_session_id,expires_at',
    payments:'id,family_id,charge_id,ticket_order_id,amount_cents,provider,status,stripe_session_id,stripe_payment_intent_id,reference,paid_at',
    event_manual_orders:'order_id,family_id,request_key,adult_qty,child_qty,member_price_cents,guest_price_cents,amount_cents',
    event_notification_templates:'event_id,pending_text,confirmed_text',
    event_ticket_deliveries:'order_id,delivered,delivered_at,delivered_by',
    event_notice_outbox:'id,event_id,order_id,family_id,recipient_user_id,kind,recipient_role,recipient_key,recipient_email,subject,body,state,reason,attempts,claimed_at,completed_at',
    settings:'setting_key,setting_value',
  };
  for (const [table, fields] of Object.entries(columns)) await conn.execute(`SELECT ${fields} FROM ${table} LIMIT 0`);
  const [types] = await conn.execute(`SELECT TABLE_NAME,COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='ticket_orders' AND COLUMN_NAME IN ('status','expires_at')) OR (TABLE_NAME='payments' AND COLUMN_NAME IN ('status','provider')))`);
  const required = [
    ['ticket_orders','status',"enum('pending','paid','expired','cancelled','refunded','needs_review')",'NO'],
    ['ticket_orders','expires_at','datetime','YES'],
    ['payments','status',"enum('pending','paid','failed','refunded','needs_review')",'NO'],
    ['payments','provider',"enum('manual','stripe')",'NO'],
  ];
  for (const [table,name,type,nullable] of required) {
    const match = types.filter(c => c.TABLE_NAME === table && c.COLUMN_NAME === name);
    if (match.length !== 1 || String(match[0].COLUMN_TYPE).toLowerCase() !== type || match[0].IS_NULLABLE !== nullable) throw new Error('Esquema compartido incompatible.');
  }
}
async function assertCreationSchema(conn) {
  await assertEventCardSchema(conn);
  await assertSharedCardColumns(conn);
}
function responseMatches(s, reservation, input, eventId, identity, mode) {
  const meta = {kind:'event_card_v1',reference:reservation.reference,order_id:String(reservation.orderId),event_id:String(eventId),family_id:String(identity.familyId)};
  return s && s.object === 'checkout.session' && isStripeId(s.id, mode === 'live' ? 'cs_live_' : 'cs_test_') && s.livemode === (mode === 'live') &&
    s.mode === 'payment' && s.status === 'open' && s.payment_status === 'unpaid' && s.currency === 'eur' && s.amount_total === reservation.amount &&
    s.client_reference_id === reservation.reference && Object.entries(meta).every(([k,v]) => s.metadata?.[k] === v) && validEventCheckoutUrl(s.url);
}
async function setFailure(pool, eventId, identity, requestKey, reason, review) {
  return eventCardTransaction(pool, async conn => {
    await assertEventCardSchema(conn);
    await lockContext(conn,eventId,identity.familyId,identity.userId);
    const a = await readAttempt(conn,identity.familyId,requestKey,true);
    if (a && a.state === 'created') await conn.execute('UPDATE event_card_attempts SET state=?,review_reason=?,updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?', [review ? 'needs_review' : 'created',reason,a.order_id]);
  });
}
async function beforeProvider(pool, req, eventId, identity, requestKey) {
  return eventCardTransaction(pool, async conn => {
    await assertEventCardSchema(conn);
    const ctx = await lockContext(conn,eventId,identity.familyId,identity.userId);
    checkIdentity(ctx,identity,req);
    if (identity.role !== 'member') throw new HttpError(403, 'El pago de entradas solo está disponible para socios.');
    const a = await readAttempt(conn,identity.familyId,requestKey,true);
    if (!a || Number(a.event_id) !== eventId || a.state !== 'created' || a.order_status !== 'pending') {
      throw new HttpError(409, 'Consulta el estado del pedido antes de continuar.');
    }
    const checkedAt = new Date();
    if (await cardCheckoutTimeAllowed(conn,eventId,checkedAt)) return Math.floor(checkedAt.getTime()/1000) + 35*60;
    // Todavía no se ha iniciado ninguna petición a Stripe para esta reserva.
    const [attempt] = await conn.execute("UPDATE event_card_attempts SET state='failed',review_reason=NULL,updated_at_utc=UTC_TIMESTAMP() WHERE order_id=? AND state='created'", [a.order_id]);
    const [order] = await conn.execute("UPDATE ticket_orders SET status='cancelled' WHERE id=? AND status='pending' AND stripe_session_id IS NULL", [a.order_id]);
    if (attempt.affectedRows !== 1 || order.affectedRows !== 1) throw new Error('No se pudo verificar el cierre de la reserva.');
    return null;
  });
}
async function saveSession(pool, req, eventId, identity, input, session, mode) {
  return eventCardTransaction(pool, async conn => {
    await assertEventCardSchema(conn);
    const ctx = await lockContext(conn,eventId,identity.familyId,identity.userId);
    // La creación ya sucedió: no se devuelve URL si el usuario dejó de tener acceso.
    checkIdentity(ctx,identity,req,false);
    const a = await readAttempt(conn,identity.familyId,input.requestKey,true);
    if (!a || Number(a.event_id) !== eventId || a.environment !== mode) throw new Error('Intento no disponible.');
    const [orders] = await conn.execute('SELECT * FROM ticket_orders WHERE id=? FOR UPDATE', [a.order_id]);
    if (orders.length !== 1 || !matchesSession(session,a,orders[0],mode === 'live')) {
      if (orders.length === 1) {
        await conn.execute("UPDATE event_card_attempts SET state='needs_review',review_reason='session_mismatch',checkout_url=NULL,updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?", [a.order_id]);
        if (orders[0].status !== 'pending') await conn.execute("UPDATE ticket_orders SET status='needs_review' WHERE id=?", [a.order_id]);
      }
      return null;
    }
    if (a.state === 'created' && orders[0].status === 'pending') {
      await conn.execute("UPDATE event_card_attempts SET stripe_session_id=?,checkout_url=?,state='open',review_reason=NULL,updated_at_utc=UTC_TIMESTAMP() WHERE order_id=?", [session.id,session.url,a.order_id]);
      await conn.execute('UPDATE ticket_orders SET stripe_session_id=? WHERE id=?', [session.id,a.order_id]);
      a.state='open'; a.order_status='pending'; a.checkout_url=session.url;
    }
    return publicOrder(a);
  });
}
// Dependencias inyectables para pruebas sintéticas aisladas. Producción usa la
// configuración y el SDK reales; ninguna clave o red se utiliza en los tests.
export function createEventCardRouter({pool=db, config=eventCardConfig, authenticate=requireUser, noticeService=notices}={}) {
  const router=Router();
  // Señal local, no una prueba de conectividad ni de entrega del webhook. La
  // creación y la consulta de un intento siguen comprobando por separado sus
  // propias condiciones; nunca se exponen claves, modo ni motivos de fallo.
  router.get('/member/events/card-orders/v1/availability', privateNoStore, authenticate, route(async (req,res) => {
    const identity=identityFrom(req);
    const available=await eventCardTransaction(pool, async conn => {
      const [families]=await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [identity.familyId]);
      const [users]=await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [identity.userId]);
      if (families.length !== 1 || users.length !== 1) throw new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; actualiza la página.');
      checkIdentity({family:families[0],user:users[0]},identity,req,false);
      if (families[0].status !== 'active' || identity.role !== 'member') return false;
      try {
        config({checkout:true});
        await assertCreationSchema(conn);
        return true;
      } catch { return false; }
    });
    res.json({ok:true,identity:{userId:identity.userId,familyId:identity.familyId},available});
  }));
  // Historial familiar, independiente de la configuración del proveedor y de
  // la publicación del evento. Nunca devuelve URLs, claves ni datos de cuentas.
  router.get('/member/events/card-orders/v1/history', privateNoStore, authenticate, route(async (req,res) => {
    const identity=identityFrom(req);
    const orders=await eventCardTransaction(pool, async conn => {
      await assertEventCardHistorySchema(conn);
      // No se adquiere ningún bloqueo de evento después del de familia. Los
      // escritores de tarjeta bloquean la familia antes de cambiar sus pedidos.
      const [families]=await conn.execute('SELECT id, status FROM families WHERE id = ? FOR UPDATE', [identity.familyId]);
      const [users]=await conn.execute('SELECT id, family_id, role, active FROM users WHERE id = ? FOR UPDATE', [identity.userId]);
      if (families.length !== 1 || users.length !== 1) throw new HttpError(409, 'Tu sesión, cuenta o familia ha cambiado; actualiza la página.');
      checkIdentity({family:families[0],user:users[0]},identity,req,false);
      if (identity.role !== 'member') throw new HttpError(403, 'El historial de entradas solo está disponible para socios.');
      // También detectar el caso inverso: un pedido de esta familia enlazado
      // a un intento que, por corrupción, figura con otra familia.
      const [foreignAttempts]=await conn.execute(`SELECT a.order_id FROM ticket_orders t
        JOIN event_card_attempts a ON a.order_id=t.id
        WHERE t.family_id=? AND a.family_id<>? LIMIT 1`, [identity.familyId,identity.familyId]);
      if (foreignAttempts.length) throw new HttpError(503, 'El historial requiere revisión; contacta con administración.');
      const [rows]=await conn.execute(`SELECT a.order_id,a.event_id,a.adult_qty,a.child_qty,a.guest_qty,
        a.member_price_cents,a.guest_price_cents,a.amount_cents,a.state,a.review_reason,
        DATE_FORMAT(a.created_at_utc, '%Y-%m-%d %H:%i:%s') AS created_utc,
        t.id AS ticket_id,t.event_id AS ticket_event,t.family_id AS ticket_family,t.member_qty AS ticket_members,
        t.guest_qty AS ticket_guests,t.amount_cents AS ticket_amount,t.status AS order_status
        FROM event_card_attempts a LEFT JOIN ticket_orders t ON t.id=a.order_id
        WHERE a.family_id=? ORDER BY a.order_id DESC LIMIT 501`, [identity.familyId]);
      // Una lista truncada o incoherente no es prueba de ausencia de pedidos.
      if (rows.length > 500) throw new HttpError(503, 'El historial requiere revisión; contacta con administración.');
      const quantity=n => Number.isSafeInteger(n) && n >= 0 && n <= 4294967295;
      return rows.map(row => {
        const id=Number(row.order_id), eventId=Number(row.event_id);
        const [adultQty,childQty,guestQty,memberPriceCents,guestPriceCents,amountCents]=
          [row.adult_qty,row.child_qty,row.guest_qty,row.member_price_cents,row.guest_price_cents,row.amount_cents].map(Number);
        if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(eventId) || eventId < 1 ||
            ![adultQty,childQty,guestQty,memberPriceCents,guestPriceCents,amountCents].every(quantity) ||
            Number(row.ticket_id) !== id || Number(row.ticket_family) !== identity.familyId || Number(row.ticket_event) !== eventId ||
            Number(row.ticket_members) !== adultQty+childQty || Number(row.ticket_guests) !== guestQty ||
            Number(row.ticket_amount) !== amountCents || (adultQty+childQty)*memberPriceCents+guestQty*guestPriceCents !== amountCents ||
            !['created','open','paid','expired','failed','needs_review'].includes(row.state) ||
            !['pending','paid','expired','cancelled','refunded','needs_review'].includes(row.order_status) ||
            typeof row.created_utc !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(row.created_utc)) {
          throw new HttpError(503, 'El historial requiere revisión; contacta con administración.');
        }
        return {id,eventId,adultQty,childQty,guestQty,memberPriceCents,guestPriceCents,amountCents,
          state:row.state,orderStatus:row.order_status,review:row.review_reason !== null,createdAtUtc:row.created_utc.replace(' ','T')+'Z'};
      });
    });
    res.json({ok:true,identity:{userId:identity.userId,familyId:identity.familyId},orders});
  }));
  router.post('/member/events/:id/card-orders/v1', privateNoStore, authenticate, route(async (req,res) => {
    const eventId=positiveId(req.params.id), identity=identityFrom(req), input=parseOrder(req.body);
    const cfg=config({checkout:true});
    // Una señal previa no autoriza el POST. Repetir el preflight antes de
    // reservar; createReservation vuelve a comprobar su esquema bajo bloqueo.
    // DDL concurrente y escritores antiguos requieren una ventana controlada.
    try { await eventCardTransaction(pool, assertCreationSchema); }
    catch { throw new HttpError(503, 'La creación de entradas con tarjeta no está disponible.'); }
    const created=await createReservation(pool,req,eventId,identity,input,cfg.mode,noticeService);
    const outIdentity={userId:identity.userId,familyId:identity.familyId};
    if (created.replay) return res.json({ok:true,identity:outIdentity,replay:true,order:created.order});
    const expiresAt = await beforeProvider(pool,req,eventId,identity,input.requestKey);
    if (expiresAt === null) {
      throw new HttpError(409, 'Ya no queda margen para pagar con tarjeta; la reserva sin solicitud a Stripe se ha cancelado.');
    }
    const meta={kind:'event_card_v1',reference:created.reference,order_id:String(created.orderId),event_id:String(eventId),family_id:String(identity.familyId)};
    let session;
    try {
      // Se llama UNA vez, fuera de la transacción y tras COMMIT confirmado. No
      // se reenvía ciegamente si el resultado es incierto o tras el TTL de Stripe.
      session=await cfg.stripe.checkout.sessions.create({mode:'payment',payment_method_types:['card'],
        expires_at:expiresAt, client_reference_id:created.reference,metadata:meta,
        payment_intent_data:{metadata:meta},
        line_items:[{price_data:{currency:'eur',unit_amount:created.amount,product_data:{name:`Entradas: ${created.eventTitle}`.slice(0,120)}},quantity:1}],
        success_url:`${cfg.origin}/socios/eventos?checkout=return`,cancel_url:`${cfg.origin}/socios/eventos?checkout=cancel`,
      }, {idempotencyKey:`event-card-${created.reference}`,maxNetworkRetries:0});
    } catch {
      try { await setFailure(pool,eventId,identity,input.requestKey,'creation_uncertain',false); } catch { /* COMMIT o conexión inciertos: conservar hold y consultar UUID */ }
      throw new HttpError(502, 'Resultado incierto al iniciar Stripe. Consulta el estado con la misma clave; no repitas con otra.');
    }
    if (!responseMatches(session,created,input,eventId,identity,cfg.mode)) {
      try { await setFailure(pool,eventId,identity,input.requestKey,'provider_response_mismatch',true); } catch { /* conserva hold */ }
      throw new HttpError(502, 'La sesión requiere revisión. Consulta el estado con la misma clave; no repitas el pago.');
    }
    const order=await saveSession(pool,req,eventId,identity,input,session,cfg.mode);
    if (!order) throw new HttpError(409, 'La sesión requiere revisión; no repitas el pago.');
    return res.status(201).json({ok:true,identity:outIdentity,replay:false,order});
  }));
  router.get('/member/events/:id/card-orders/v1/:requestKey', privateNoStore, authenticate, route(async (req,res) => {
    const eventId=positiveId(req.params.id),identity=identityFrom(req);
    const order=await getOrderStatus(pool,req,eventId,identity,req.params.requestKey);
    res.json({ok:true,identity:{userId:identity.userId,familyId:identity.familyId},order});
  }));
  return router;
}

// Montar con express.raw({type:'application/json',limit:'1mb'}) ANTES de
// express.json, sesión y checkOrigin. No reutilizar el webhook de cuota anual.
export function createEventCardWebhook({pool=db,config=eventCardWebhookConfig,noticeService=notices}={}) {
  return async (req,res) => {
    try {
      const cfg=config({checkout:false});
      if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Se requiere el cuerpo original del webhook.');
      let event;
      try { event=cfg.stripe.webhooks.constructEvent(req.body,req.get('stripe-signature'),cfg.webhookSecret); }
      catch { throw new HttpError(400, 'Firma Stripe no válida.'); }
      const result=await reconcileEvent(pool,event,req.body,cfg.mode,noticeService);
      res.json({ok:true,received:true,duplicate:result.duplicate});
    } catch (error) { sendError(res,error); }
  };
}
export const eventCardWebhookHandler=createEventCardWebhook();
export default createEventCardRouter();
