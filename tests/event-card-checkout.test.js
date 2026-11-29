import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';
import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';

const haveDb=spawnSync('sh',['-c','command -v mariadbd && command -v mariadb-install-db']).status===0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function port() { return new Promise((resolve,reject)=>{const s=net.createServer();s.on('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});}); }

test('Checkout de entradas: MariaDB aislado, proveedor falso y webhook firmado sintético', {skip:!haveDb && 'MariaDB no está instalado',timeout:120000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vega-card-test-')), p=await port();
  const init=spawnSync('mariadb-install-db',['--no-defaults',`--datadir=${dir}`,'--auth-root-authentication-method=normal','--skip-test-db'],{encoding:'utf8',timeout:40000});
  assert.equal(init.status,0,init.stderr || init.stdout);
  const daemon=spawn('mariadbd',['--no-defaults',`--datadir=${dir}`,`--socket=${dir}/mysql.sock`,`--pid-file=${dir}/mysql.pid`,`--log-error=${dir}/mysql.log`,`--port=${p}`,'--bind-address=127.0.0.1','--skip-grant-tables','--skip-log-bin'],{stdio:'ignore'});
  let sql,pool,server;
  t.after(async()=>{ if(server) await new Promise(r=>server.close(r)); if(pool) await pool.end(); if(sql) await sql.end().catch(()=>{}); if(daemon.exitCode===null){daemon.kill('SIGTERM');await Promise.race([new Promise(r=>daemon.once('exit',r)),sleep(5000)]);} await rm(dir,{recursive:true,force:true}); });
  for(let i=0;i<150;i++){try{sql=await mysql.createConnection({host:'127.0.0.1',port:p,user:'root',multipleStatements:true});break;}catch{await sleep(100);}}
  assert.ok(sql,'MariaDB aislado no arrancó'); await sql.query('CREATE DATABASE card_synthetic'); await sql.query('USE card_synthetic');
  for(const file of ['schema.sql','event_attendance_details.sql','event_communications.sql','event_card_checkout.sql']) await sql.query(await readFile(new URL(`../database/${file}`,import.meta.url),'utf8'));
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'Casa A','active'),(2,'Casa B','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES (11,1,'A','a@example.invalid','x','member',1),(22,2,'B','b@example.invalid','x','member',1),(33,1,'Admin','admin@example.invalid','x','admin',1);
    INSERT INTO family_members (family_id,name) VALUES (1,'A'),(1,'C'),(2,'B'),(2,'D');
    INSERT INTO events (id,title,description,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents,capacity) VALUES
    (41,'Pago','','2099-01-01 12:00:00',1,1,1,250,400,10),(42,'Aforo','','2099-01-01 12:00:00',1,1,1,250,400,1),
    (43,'Incertidumbre','','2099-01-01 12:00:00',1,1,1,250,400,10),(44,'Caducidad','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (45,'Importe','','2099-01-01 12:00:00',1,1,1,250,400,10),(46,'Riesgo','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (47,'No publicado','','2099-01-01 12:00:00',0,1,1,250,400,10),(48,'Pasado','','2000-01-01 12:00:00',1,1,1,250,400,10),
    (49,'Manual','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (50,'Webhook anticipado','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (51,'Commit incierto','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (52,'Reembolso concurrente','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (53,'Reembolso A','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (54,'Reembolso B','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (55,'Reembolso C','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (56,'Reembolso D','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (57,'Reembolso anticipado','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (58,'Corte tarjeta','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (59,'Corte prueba reloj','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (60,'Corte tras reserva','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (61,'Demora tras comprobación','','2099-01-01 12:00:00',1,1,1,250,400,10),
    (62,'Cambio de rol','','2099-01-01 12:00:00',1,1,1,250,400,10);`);
  pool=mysql.createPool({host:'127.0.0.1',port:p,user:'root',database:'card_synthetic',dateStrings:true,connectionLimit:10});
  const {assertEventCardOwnSchema}=await import('../server/lib/event-card-schema.js');
  assert.deepEqual(await assertEventCardOwnSchema(sql),{missing:[]});
  await sql.query('ALTER TABLE event_card_attempts MODIFY review_reason VARCHAR(63) CHARACTER SET ascii COLLATE ascii_bin NULL');
  await assert.rejects(assertEventCardOwnSchema(sql),{code:'EVENT_CARD_SCHEMA_INVALID'});
  await sql.query('ALTER TABLE event_card_attempts MODIFY review_reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL');
  await sql.query('ALTER TABLE event_card_attempts DROP INDEX uq_event_card_reference');
  await assert.rejects(assertEventCardOwnSchema(sql),{code:'EVENT_CARD_SCHEMA_INVALID'});
  await sql.query('ALTER TABLE event_card_attempts ADD UNIQUE KEY uq_event_card_reference (reference)');
  await sql.query('ALTER TABLE event_card_pi_locks ENGINE=MyISAM');
  await assert.rejects(assertEventCardOwnSchema(sql),{code:'EVENT_CARD_SCHEMA_INVALID'});
  await sql.query('ALTER TABLE event_card_pi_locks ENGINE=InnoDB');
  assert.deepEqual(await assertEventCardOwnSchema(sql),{missing:[]});
  const sdk=new Stripe('sk_test_fakesynthetickey'); const whsec='whsec_syntheticonly'; let counter=0, failure=false, delay=0;
  const sessions=new Map(), keys=[]; let beforeReturn=null, observedExpiry=null, providerCalledAt=null;
  const fake={webhooks:sdk.webhooks,checkout:{sessions:{create:async (params,options)=>{ observedExpiry=params.expires_at; providerCalledAt=Date.now(); keys.push(options.idempotencyKey); if(delay) await sleep(delay); if(failure) throw new Error('synthetic timeout'); const id=`cs_test_fake${++counter}`;
    const session={id,object:'checkout.session',livemode:false,mode:'payment',status:'open',payment_status:'unpaid',currency:'eur',expires_at:params.expires_at,amount_total:params.line_items[0].price_data.unit_amount,
      client_reference_id:params.client_reference_id,metadata:params.metadata,url:`https://checkout.stripe.com/c/pay/${id}`,payment_intent:null}; sessions.set(id,session); if(beforeReturn) await beforeReturn(session); return session; }}}};
  let creationEnabled=true, validateSyntheticConfig=false, webhookMode='test';
  const {eventCardConfig,eventCardWebhookConfig,eventCardTransaction,assertEventCardSchema}=await import('../server/lib/event-card-config.js');
  const {HttpError}=await import('../server/lib/stripe.js');
  const config=options=>{
    if(options?.checkout && !creationEnabled) throw new HttpError(503,'disabled synthetic');
    if(options?.checkout && validateSyntheticConfig) eventCardConfig(options);
    return {mode:options?.checkout ? 'test' : webhookMode,origin:'https://example.invalid',webhookSecret:whsec,stripe:fake};
  };
  const {createEventCardRouter,createEventCardWebhook}=await import('../server/routes/event-card-checkout.js');
  // No SMTP: se comprueba la outbox real y se suprime la señal al worker global.
  const realNotices=await import('../server/lib/event-notices.js');
  const noticeService={enqueueEventNotice:realNotices.enqueueEventNotice,kickEventNotices:()=>{}};
  const app=express(); app.post('/api/event-card/webhook',express.raw({type:'application/json'}),createEventCardWebhook({pool,config,noticeService})); app.use(express.json());
  const authenticate=(req,res,next)=>{if(req.get('X-Test-User')==='anonymous') return res.status(401).json({ok:false});const user=Number(req.get('X-Test-User')||11);req.session={userId:user,familyId:user===22?2:1,role:user===33?'admin':'member'};next();};
  app.use('/api',createEventCardRouter({pool,config,authenticate,noticeService}));
  server=await new Promise(r=>{const s=app.listen(0,'127.0.0.1',()=>r(s));}); const base=`http://127.0.0.1:${server.address().port}/api`;
  const body=(key=randomUUID(),extra={})=>({requestKey:key,adultQty:1,childQty:0,guestQty:0,expectedMemberPriceCents:250,expectedGuestPriceCents:400,...extra});
  async function request(path,{method='GET',data,user=11,headers={}}={}){const res=await fetch(base+path,{method,headers:{'Content-Type':'application/json','X-Test-User':String(user),'X-Expected-User-Id':String(user),'X-Expected-Family-Id':String(user===22?2:1),...headers},...(data?{body:JSON.stringify(data)}:{})});return {status:res.status,json:await res.json(),headers:res.headers};}
  const create=(id,data,user=11)=>request(`/member/events/${id}/card-orders/v1`,{method:'POST',data,user});
  const status=(id,key,user=11)=>request(`/member/events/${id}/card-orders/v1/${key}`,{user});
  let eid=0;
  async function webhook(type,object,{eventId,signature=true,live=false}={}) { const payload=JSON.stringify({id:eventId||`evt_fake${++eid}`,type,livemode:live,data:{object}});const sig=signature?sdk.webhooks.generateTestHeaderString({payload,secret:whsec}):'t=1,v1=bad'; const res=await fetch(base+'/event-card/webhook',{method:'POST',headers:{'Content-Type':'application/json','Stripe-Signature':sig},body:payload});return {status:res.status,json:await res.json(),payload}; }
  const [[n0]]=await sql.query('SELECT COUNT(*) n FROM ticket_orders'); assert.equal(n0.n,0);
  await t.test('disponibilidad privada valida identidad, modo, claves ficticias, habilitación y esquema sin red',async()=>{
    const path='/member/events/card-orders/v1/availability';
    const envNames=['EVENT_CARD_STRIPE_MODE','EVENT_CARD_STRIPE_SECRET_KEY','EVENT_CARD_STRIPE_WEBHOOK_SECRET','EVENT_CARD_STRIPE_ENABLED','APP_ORIGIN'];
    const old=Object.fromEntries(envNames.map(name=>[name,process.env[name]]));
    Object.assign(process.env,{EVENT_CARD_STRIPE_MODE:'test',EVENT_CARD_STRIPE_SECRET_KEY:'sk_test_syntheticOnly123',EVENT_CARD_STRIPE_WEBHOOK_SECRET:'whsec_syntheticOnly123',EVENT_CARD_STRIPE_ENABLED:'true',APP_ORIGIN:'https://example.invalid'});
    validateSyntheticConfig=true;
    try {
      let result=await request(path);
      assert.equal(result.status,200);assert.deepEqual(result.json,{ok:true,identity:{userId:11,familyId:1},available:true});
      assert.match(result.headers.get('cache-control'),/private, no-store/);
      assert.equal((await request(path,{user:'anonymous'})).status,401);
      assert.equal((await request(path,{headers:{'X-Expected-Family-Id':'2'}})).status,409);
      await sql.execute("UPDATE families SET status='inactive' WHERE id=1");assert.equal((await request(path)).json.available,false);await sql.execute("UPDATE families SET status='active' WHERE id=1");
      await sql.execute('UPDATE users SET active=0 WHERE id=11');assert.equal((await request(path)).status,409);await sql.execute('UPDATE users SET active=1 WHERE id=11');
      const variants=[['EVENT_CARD_STRIPE_MODE','live'],['EVENT_CARD_STRIPE_SECRET_KEY','sk_live_syntheticOnly123'],['EVENT_CARD_STRIPE_WEBHOOK_SECRET','bad'],['EVENT_CARD_STRIPE_ENABLED','false'],['EVENT_CARD_STRIPE_ENABLED','TRUE'],['APP_ORIGIN','http://example.invalid']];
      for(const [name,bad] of variants) {
        const previous=process.env[name];process.env[name]=bad;
        result=await request(path);assert.equal(result.status,200);assert.equal(result.json.available,false);assert.doesNotMatch(JSON.stringify(result.json),/syntheticOnly|whsec_|sk_live_|sk_test_/);
        process.env[name]=previous;
      }
      await sql.query('ALTER TABLE event_card_attempts MODIFY review_reason VARCHAR(63) CHARACTER SET ascii COLLATE ascii_bin NULL');
      assert.equal((await request(path)).json.available,false);
      assert.equal((await create(41,body())).status,503);
      await sql.query('ALTER TABLE event_card_attempts MODIFY review_reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL');
      await sql.query('ALTER TABLE event_card_pi_locks ENGINE=MyISAM');assert.equal((await request(path)).json.available,false);await sql.query('ALTER TABLE event_card_pi_locks ENGINE=InnoDB');
      await sql.query("ALTER TABLE ticket_orders MODIFY status ENUM('pending','paid') NOT NULL DEFAULT 'pending'");
      assert.equal((await request(path)).json.available,false);assert.equal((await create(41,body())).status,503);
      await assert.rejects(eventCardTransaction(pool, assertEventCardSchema), /esquema/i);
      await sql.query("ALTER TABLE ticket_orders MODIFY status ENUM('pending','paid','expired','cancelled','refunded','needs_review') NOT NULL DEFAULT 'pending'");
      assert.equal((await request(path)).json.available,true);
      const nonStrict=await pool.getConnection();
      await nonStrict.query("SET SESSION sql_mode='NO_ENGINE_SUBSTITUTION'");
      let destroyed=false;
      const destroy=nonStrict.destroy.bind(nonStrict);
      nonStrict.destroy=()=>{destroyed=true;destroy();};
      const configured=await eventCardTransaction({getConnection:async()=>nonStrict}, async conn=>{
        const [[state]]=await conn.query('SELECT @@SESSION.sql_mode AS mode'); return state.mode;
      });
      assert.match(configured,/STRICT_TRANS_TABLES/);
      assert.match(configured,/NO_ENGINE_SUBSTITUTION/);
      assert.equal(destroyed,true);
      await assert.rejects(eventCardTransaction({getConnection:async()=>{throw new Error('pool unavailable');}}, async()=>{}), /consulta el estado/);
      const noForeignChecks=await pool.getConnection();
      await noForeignChecks.query('SET SESSION foreign_key_checks=0');
      await assert.rejects(eventCardTransaction({getConnection:async()=>noForeignChecks}, async()=>{}), /transacción/);
      await sql.query('CREATE TRIGGER card_synthetic_trigger BEFORE UPDATE ON ticket_orders FOR EACH ROW SET NEW.status=NEW.status');
      assert.equal((await request(path)).json.available,false);
      assert.equal((await create(41,body())).status,503);
      await sql.query('DROP TRIGGER card_synthetic_trigger');
      assert.equal((await request(path)).json.available,true);
      delete process.env.EVENT_CARD_STRIPE_SECRET_KEY;
      delete process.env.APP_ORIGIN;
      assert.equal(eventCardWebhookConfig().mode,'test');
      assert.throws(() => eventCardConfig({checkout:true}), /Stripe/);
      assert.equal(keys.length,0,'la señal no crea sesiones');
    } finally {
      validateSyntheticConfig=false;
      for(const name of envNames) {if(old[name]===undefined) delete process.env[name];else process.env[name]=old[name];}
    }
  });
  await t.test('identidad, precios, publicación, fecha y familia',async()=>{
    assert.equal((await create(47,body())).status,404);assert.equal((await create(48,body())).status,409);
    assert.equal((await create(41,body(randomUUID(),{expectedMemberPriceCents:251}))).status,422);
    assert.equal((await create(41,body(randomUUID(),{adultQty:3}))).status,422);
    assert.equal((await request('/member/events/41/card-orders/v1',{method:'POST',data:body(),headers:{'X-Expected-Family-Id':'2'}})).status,409);
    await sql.execute("UPDATE families SET status='inactive' WHERE id=1");assert.equal((await create(41,body())).status,403);await sql.execute("UPDATE families SET status='active' WHERE id=1");
    assert.equal((await create(41,{...body(),email:'otro@example.invalid'})).status,400);
    const before=keys.length;
    assert.equal((await request('/member/events/card-orders/v1/availability',{user:33})).json.available,false);
    assert.equal((await create(58,body(),33)).status,403);
    assert.equal(keys.length,before);
  });
  await t.test('corte de 50 minutos y transición horaria sin llamada al proveedor',async()=>{
    const {cardCheckoutTimeAllowed}=await import('../server/lib/event-card-store.js');
    const {madridDateTime}=await import('../server/lib/stripe.js');
    const fixed=new Date('2098-12-01T10:00:00Z');
    await sql.execute('UPDATE events SET starts_at=? WHERE id=59',[madridDateTime(new Date(fixed.getTime()+49*60000))]);
    assert.equal(await eventCardTransaction(pool,c=>cardCheckoutTimeAllowed(c,59,fixed)),false);
    await sql.execute('UPDATE events SET starts_at=? WHERE id=59',[madridDateTime(new Date(fixed.getTime()+51*60000))]);
    assert.equal(await eventCardTransaction(pool,c=>cardCheckoutTimeAllowed(c,59,fixed)),true);
    const transition=new Date('2027-10-31T00:30:00Z');
    assert.equal(await eventCardTransaction(pool,c=>cardCheckoutTimeAllowed(c,59,transition)),false);
    await sql.execute('UPDATE events SET starts_at=? WHERE id=58',[madridDateTime(new Date(Date.now()+49*60000))]);
    const before=keys.length,result=await create(58,body());
    assert.equal(result.status,409);assert.equal(keys.length,before);
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM ticket_orders WHERE event_id=58'))[0][0].n,0);
  });
  await t.test('si el margen se pierde tras reservar, se cierra sin contactar Stripe',async()=>{
    const {madridDateTime}=await import('../server/lib/stripe.js');
    const changingNotices={kickEventNotices:()=>{},enqueueEventNotice:async(conn,details)=>{
      await realNotices.enqueueEventNotice(conn,details);
      await conn.execute('UPDATE events SET starts_at=? WHERE id=60',[madridDateTime(new Date(Date.now()+49*60000))]);
    }};
    const isolated=express();isolated.use(express.json());isolated.use('/api',createEventCardRouter({pool,config,authenticate,noticeService:changingNotices}));
    const local=await new Promise(resolve=>{const l=isolated.listen(0,'127.0.0.1',()=>resolve(l));});
    try {
      const before=keys.length,k=randomUUID();
      const resp=await fetch(`http://127.0.0.1:${local.address().port}/api/member/events/60/card-orders/v1`,{method:'POST',headers:{'Content-Type':'application/json','X-Test-User':'11','X-Expected-User-Id':'11','X-Expected-Family-Id':'1'},body:JSON.stringify(body(k))});
      assert.equal(resp.status,409);assert.equal(keys.length,before);
      const [[row]]=await sql.execute('SELECT a.state,t.status,t.expires_at FROM event_card_attempts a JOIN ticket_orders t ON t.id=a.order_id WHERE a.request_key=?',[k]);
      assert.equal(row.state,'failed');assert.equal(row.status,'cancelled');assert.equal(row.expires_at,null);
    } finally { await new Promise(resolve=>local.close(resolve)); }
  });
  let order,key,s;
  await t.test('reserva, repetición, aislamiento, outbox y pago confirmado por webhook',async()=>{
    key=randomUUID();delay=100;const requests=await Promise.all(Array.from({length:5},()=>create(41,body(key))));delay=0;
    assert.ok(requests.every(r=>[200,201].includes(r.status)));assert.equal(new Set(requests.map(r=>r.json.order.id)).size,1);assert.equal(keys.length,1);
    const created=requests.find(r=>r.status===201);order=created.json.order;assert.equal(order.state,'open');assert.match(order.url,/^https:\/\/checkout\.stripe\.com\//);
    creationEnabled=false;
    assert.equal((await request('/member/events/card-orders/v1/availability')).json.available,false);
    assert.equal((await status(41,key)).json.order.state,'open');
    assert.equal((await create(41,body())).status,503);
    creationEnabled=true;
    assert.equal((await create(41,body(key,{childQty:1}))).status,409);assert.equal((await status(41,key,22)).status,404);
    const [[dborder]]=await sql.execute('SELECT status,expires_at,stripe_session_id FROM ticket_orders WHERE id=?',[order.id]);assert.equal(dborder.status,'pending');assert.equal(dborder.expires_at,null);
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_manual_orders WHERE order_id=?',[order.id]))[0][0].n,0);
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM event_ticket_order_details WHERE order_id=?',[order.id]))[0][0].n,1);
    const [[delivery]]=await sql.execute('SELECT delivered,delivered_at,delivered_by FROM event_ticket_deliveries WHERE order_id=?',[order.id]);
    assert.equal(delivery.delivered,0);assert.equal(delivery.delivered_at,null);assert.equal(delivery.delivered_by,null);
    assert.ok((await sql.execute("SELECT COUNT(*) n FROM event_notice_outbox WHERE order_id=? AND kind='pending'",[order.id]))[0][0].n>=1);
    creationEnabled=false; // El webhook no depende de la autorización de nuevas sesiones.
    s=sessions.get(dborder.stripe_session_id);const paid={...s,status:'complete',payment_status:'paid',payment_intent:'pi_fake1'};
    assert.equal((await webhook('checkout.session.completed',paid,{signature:false})).status,400);
    const done=await webhook('checkout.session.completed',paid,{eventId:'evt_paid1'});assert.equal(done.status,200);
    assert.equal((await status(41,key)).json.order.orderStatus,'paid');
    assert.equal((await sql.execute("SELECT COUNT(*) n FROM payments WHERE ticket_order_id=? AND status='paid'",[order.id]))[0][0].n,1);
    assert.ok((await sql.execute("SELECT COUNT(*) n FROM event_notice_outbox WHERE order_id=? AND kind='confirmed'",[order.id]))[0][0].n>=1);
    assert.equal((await webhook('checkout.session.completed',paid,{eventId:'evt_paid1'})).json.duplicate,true);
    assert.equal((await webhook('checkout.session.async_payment_succeeded',paid)).status,200);
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?',[order.id]))[0][0].n,1);
    const refund={id:'ch_fake1',object:'charge',livemode:false,payment_intent:'pi_fake1',amount:250,currency:'eur',metadata:s.metadata};
    assert.equal((await webhook('charge.refunded',refund)).status,200);
    assert.equal((await status(41,key)).json.order.orderStatus,'needs_review');
    assert.equal((await sql.execute('SELECT status FROM payments WHERE ticket_order_id=?',[order.id]))[0][0].status,'needs_review');
    assert.equal((await webhook('checkout.session.completed',paid)).status,200);
    assert.equal((await status(41,key)).json.order.orderStatus,'needs_review');
    creationEnabled=true;
  });
  await t.test('competencia de aforo y pedido pendiente entre métodos',async()=>{
    const outcomes=await Promise.all([create(42,body(),11),create(42,body(),22)]);assert.deepEqual(outcomes.map(x=>x.status).sort(),[201,422]);
    await sql.execute("INSERT INTO ticket_orders (event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES (49,1,1,0,250,'pending',NULL)");
    assert.equal((await create(49,body())).status,409);
  });
  await t.test('incertidumbre retiene plaza, no vuelve a llamar a Stripe y se recupera por UUID',async()=>{
    const k=randomUUID();failure=true;const before=keys.length;assert.equal((await create(43,body(k))).status,502);failure=false;
    const state=await status(43,k);assert.equal(state.status,200);assert.equal(state.json.order.state,'created');assert.equal(state.json.order.reviewReason,'creation_uncertain');
    assert.equal((await create(43,body(k))).json.replay,true);assert.equal(keys.length,before+1);assert.equal((await create(43,body())).status,409);
    const [[hold]]=await sql.execute('SELECT status,expires_at FROM ticket_orders WHERE id=?',[state.json.order.id]);assert.equal(hold.status,'pending');assert.equal(hold.expires_at,null);
  });
  await t.test('webhook llega antes que la respuesta de creación: no se resucita un checkout pagado',async()=>{
    const k=randomUUID();beforeReturn=async s=>assert.equal((await webhook('checkout.session.completed',{...s,status:'complete',payment_status:'paid',payment_intent:'pi_early'})).status,200);
    const r=await create(50,body(k));beforeReturn=null;
    assert.equal(r.status,201);assert.equal(r.json.order.orderStatus,'paid');assert.equal(r.json.order.url,null);
    assert.equal((await status(50,k)).json.order.state,'paid');
  });
  await t.test('COMMIT aplicado pero respuesta perdida no llama a proveedor ni permite duplicar',async()=>{
    let commits=0;const faultyPool={getConnection:async()=>{const c=await pool.getConnection();return new Proxy(c,{get(target,property){
      if(property==='commit')return async()=>{await target.commit();if(++commits===2) throw new Error('respuesta COMMIT perdida');};
      const value=target[property];return typeof value==='function'?value.bind(target):value;
    }});}};
    const isolated=express();isolated.use(express.json());isolated.use(authenticate);isolated.use('/api',createEventCardRouter({pool:faultyPool,config,authenticate:(_q,_s,n)=>n(),noticeService}));
    const local=await new Promise(resolve=>{const l=isolated.listen(0,'127.0.0.1',()=>resolve(l));});
    try {
      const k=randomUUID(),before=keys.length;
      const resp=await fetch(`http://127.0.0.1:${local.address().port}/api/member/events/51/card-orders/v1`,{method:'POST',headers:{'Content-Type':'application/json','X-Test-User':'11','X-Expected-User-Id':'11','X-Expected-Family-Id':'1'},body:JSON.stringify(body(k))});
      assert.equal(resp.status,503);assert.equal(keys.length,before);
      const recovered=await status(51,k);assert.equal(recovered.json.order.state,'created');assert.equal((await create(51,body(k))).json.replay,true);assert.equal(keys.length,before);
      assert.equal((await create(51,body())).status,409);
    } finally {await new Promise(resolve=>local.close(resolve));}
  });
  await t.test('reembolsos y pagos concurrentes, con múltiples reentregas, no dejan una entrada pagada',async()=>{
    const k=randomUUID(),r=await create(52,body(k));const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);
    const ss=sessions.get(row.stripe_session_id),paid={...ss,status:'complete',payment_status:'paid',payment_intent:'pi_concurrent'};
    const refund={id:'ch_concurrent',object:'charge',livemode:false,payment_intent:'pi_concurrent',amount:250,currency:'eur',metadata:ss.metadata};
    const deliveries=await Promise.all(Array.from({length:12},(_,i)=>i%2?webhook('charge.refunded',refund):webhook('checkout.session.completed',paid)));
    assert.ok(deliveries.every(d=>d.status===200));assert.equal((await status(52,k)).json.order.orderStatus,'needs_review');
    assert.equal((await sql.execute('SELECT COUNT(*) n FROM payments WHERE ticket_order_id=?',[r.json.order.id]))[0][0].n,1);
    assert.equal((await sql.execute('SELECT status FROM payments WHERE ticket_order_id=?',[r.json.order.id]))[0][0].status,'needs_review');
    const same=await Promise.all(Array.from({length:8},()=>webhook('charge.refunded',refund,{eventId:'evt_same_refund'})));
    assert.ok(same.every(d=>d.status===200));assert.equal(same.filter(d=>d.json.duplicate).length,7);
  });
  await t.test('solo expiración firmada correcta libera; pago tardío queda en revisión',async()=>{
    const k=randomUUID(),r=await create(44,body(k));const [[o]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);const session=sessions.get(o.stripe_session_id);
    assert.equal((await webhook('checkout.session.expired',{...session,status:'expired',amount_total:999})).status,200);
    let state=await status(44,k);assert.equal(state.json.order.orderStatus,'pending');assert.equal(state.json.order.state,'needs_review');
    // Otro pedido distinto: expiración válida y posterior cobro tardío.
    const k2=randomUUID(),other=await create(44,body(k2),22);const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[other.json.order.id]);const ss=sessions.get(row.stripe_session_id);
    await webhook('checkout.session.expired',{...ss,status:'expired'});assert.equal((await status(44,k2,22)).json.order.orderStatus,'expired');
    await webhook('checkout.session.completed',{...ss,status:'complete',payment_status:'paid',payment_intent:'pi_late'});
    assert.equal((await status(44,k2,22)).json.order.orderStatus,'needs_review');
    assert.equal((await sql.execute('SELECT status FROM payments WHERE ticket_order_id=?',[other.json.order.id]))[0][0].status,'needs_review');
  });
  await t.test('importe falso, modo equivocado y riesgo anterior al pago no acreditan',async()=>{
    const k=randomUUID(),r=await create(45,body(k));const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);const session=sessions.get(row.stripe_session_id);
    await webhook('checkout.session.completed',{...session,status:'complete',payment_status:'paid',payment_intent:'pi_wrong',amount_total:100});
    assert.equal((await status(45,k)).json.order.orderStatus,'pending');assert.equal((await status(45,k)).json.order.state,'needs_review');
    const k2=randomUUID(),r2=await create(46,body(k2));const [[row2]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r2.json.order.id]);const session2=sessions.get(row2.stripe_session_id);
    await webhook('charge.dispute.created',{id:'dp_fake',object:'dispute',livemode:false,payment_intent:'pi_prior'});
    await webhook('checkout.session.completed',{...session2,status:'complete',payment_status:'paid',payment_intent:'pi_prior'});
    assert.equal((await status(46,k2)).json.order.orderStatus,'needs_review');
    assert.equal((await sql.execute("SELECT COUNT(*) n FROM event_card_webhook_events WHERE reason='risk_unmatched'"))[0][0].n,1);
    const foreign={id:'cs_live_other',object:'checkout.session',livemode:true};
    assert.equal((await webhook('checkout.session.completed',foreign,{live:true,eventId:'evt_mode_retry'})).status,503);
    assert.equal((await sql.execute("SELECT COUNT(*) n FROM event_card_webhook_events WHERE event_id='evt_mode_retry'"))[0][0].n,0);
    webhookMode='live';
    try {
      const retry=await webhook('checkout.session.completed',foreign,{live:true,eventId:'evt_mode_retry'});
      assert.equal(retry.status,200);assert.equal(retry.json.duplicate,false);
      assert.equal((await sql.execute("SELECT reason FROM event_card_webhook_events WHERE event_id='evt_mode_retry'"))[0][0].reason,'session_unmatched');
    } finally { webhookMode='test'; }
  });
  await t.test('objetos Refund sin livemode marcan revisión antes o después del pago y se deduplican',async()=>{
    const types=['charge.refund.updated','refund.created','refund.updated','refund.failed'];
    for (let i=0;i<types.length;i++) {
      const event=53+i,k=randomUUID(),r=await create(event,body(k));assert.equal(r.status,201);
      const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);
      const session=sessions.get(row.stripe_session_id),pi=`pi_refund${i}`;
      assert.equal((await webhook('checkout.session.completed',{...session,status:'complete',payment_status:'paid',payment_intent:pi})).status,200);
      const refund={id:`re_refund${i}`,object:'refund',payment_intent:pi,amount:250,currency:'eur',metadata:{}};
      const eventId=`evt_refund${i}`;
      assert.equal((await webhook(types[i],refund,{eventId})).status,200);
      assert.equal((await status(event,k)).json.order.orderStatus,'needs_review');
      assert.equal((await sql.execute('SELECT status FROM payments WHERE ticket_order_id=?',[r.json.order.id]))[0][0].status,'needs_review');
      assert.equal((await webhook(types[i],refund,{eventId})).json.duplicate,true);
    }
    const k=randomUUID(),r=await create(57,body(k));assert.equal(r.status,201);
    const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);
    const session=sessions.get(row.stripe_session_id),pi='pi_refund_first';
    const refund={id:'re_first',object:'refund',payment_intent:pi,amount:250,currency:'eur',metadata:{}};
    assert.equal((await webhook('refund.updated',refund)).status,200);
    assert.equal((await webhook('checkout.session.completed',{...session,status:'complete',payment_status:'paid',payment_intent:pi})).status,200);
    assert.equal((await status(57,k)).json.order.orderStatus,'needs_review');
  });
  await t.test('una pausa tras la última comprobación no prolonga la sesión de Stripe',async()=>{
    let commits=0, pausedAt=null;
    const delayedPool={getConnection:async()=>{const c=await pool.getConnection();return new Proxy(c,{get(target,property){
      if(property==='commit')return async()=>{await target.commit();if(++commits===3){pausedAt=Date.now();await sleep(2200);}};
      const value=target[property];return typeof value==='function'?value.bind(target):value;
    }});}};
    const isolated=express();isolated.use(express.json());isolated.use('/api',createEventCardRouter({pool:delayedPool,config,authenticate,noticeService}));
    const local=await new Promise(resolve=>{const l=isolated.listen(0,'127.0.0.1',()=>resolve(l));});
    try {
      const resp=await fetch(`http://127.0.0.1:${local.address().port}/api/member/events/61/card-orders/v1`,{method:'POST',headers:{'Content-Type':'application/json','X-Test-User':'11','X-Expected-User-Id':'11','X-Expected-Family-Id':'1'},body:JSON.stringify(body())});
      assert.equal(resp.status,201);assert.ok(pausedAt && providerCalledAt-pausedAt>=2100);
      assert.ok(observedExpiry<=Math.floor(pausedAt/1000)+35*60,'la caducidad debe fijarse antes de la pausa');
      assert.ok(observedExpiry<Math.floor(providerCalledAt/1000)+35*60,'la pausa no debe ampliar la caducidad');
    } finally {await new Promise(resolve=>local.close(resolve));}
  });
  await t.test('cambio de rol oculta la URL y un cobro posterior queda en revisión',async()=>{
    const k=randomUUID(),r=await create(62,body(k));assert.equal(r.status,201);
    const adminView=await status(62,k,33);assert.equal(adminView.status,200);assert.equal(adminView.json.order.url,null);
    const [[row]]=await sql.execute('SELECT stripe_session_id FROM ticket_orders WHERE id=?',[r.json.order.id]);
    const session=sessions.get(row.stripe_session_id);
    try {
      await sql.execute("UPDATE users SET role='admin' WHERE id=11");
      assert.equal((await webhook('checkout.session.completed',{...session,status:'complete',payment_status:'paid',payment_intent:'pi_role_changed'})).status,200);
      assert.equal((await sql.execute('SELECT status FROM ticket_orders WHERE id=?',[r.json.order.id]))[0][0].status,'needs_review');
      assert.equal((await sql.execute('SELECT status FROM payments WHERE ticket_order_id=?',[r.json.order.id]))[0][0].status,'needs_review');
    } finally {await sql.execute("UPDATE users SET role='member' WHERE id=11");}
  });
});
