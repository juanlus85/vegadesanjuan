import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import express from 'express';
import mysql from 'mysql2/promise';
import {randomUUID} from 'node:crypto';

const haveDb = spawnSync('sh', ['-c', 'command -v mariadbd && command -v mariadb-install-db']).status === 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const port = () => new Promise((resolve, reject) => { const s=net.createServer(); s.on('error',reject); s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));}); });

test('historial de tarjeta: lectura familiar privada con base efímera sintética', { skip: !haveDb && 'MariaDB no está instalado', timeout: 120000 }, async t => {
  const dir=await mkdtemp(join(tmpdir(),'vega-card-history-')), p=await port();
  const init=spawnSync('mariadb-install-db',['--no-defaults',`--datadir=${dir}`,'--auth-root-authentication-method=normal','--skip-test-db'],{encoding:'utf8',timeout:40000});
  assert.equal(init.status,0,init.stderr || init.stdout);
  const daemon=spawn('mariadbd',['--no-defaults',`--datadir=${dir}`,`--socket=${dir}/mysql.sock`,`--pid-file=${dir}/mysql.pid`,`--log-error=${dir}/mysql.log`,`--port=${p}`,'--bind-address=127.0.0.1','--skip-grant-tables','--skip-log-bin'],{stdio:'ignore'});
  let sql,pool,server;
  t.after(async()=>{ if(server) await new Promise(r=>server.close(r)); if(pool) await pool.end(); if(sql) await sql.end().catch(()=>{}); if(daemon.exitCode===null){daemon.kill('SIGTERM');await Promise.race([new Promise(r=>daemon.once('exit',r)),sleep(5000)]);} await rm(dir,{recursive:true,force:true}); });
  for(let i=0;i<150;i++){try{sql=await mysql.createConnection({host:'127.0.0.1',port:p,user:'root',multipleStatements:true});break;}catch{await sleep(100);}}
  assert.ok(sql,'MariaDB aislado no arrancó');
  await sql.query('CREATE DATABASE history_synthetic'); await sql.query('USE history_synthetic');
  for(const file of ['schema.sql','event_attendance_details.sql','event_communications.sql','event_card_checkout.sql']) await sql.query(await readFile(new URL(`../database/${file}`,import.meta.url),'utf8'));
  await sql.query(`INSERT INTO families (id,address,status) VALUES (1,'A','active'),(2,'B','active');
    INSERT INTO users (id,family_id,name,email,password_hash,role,active) VALUES
      (11,1,'A','a@example.invalid','x','member',1),(12,1,'C','c@example.invalid','x','member',1),
      (22,2,'B','b@example.invalid','x','member',1),(33,1,'Admin','admin@example.invalid','x','admin',1);
    INSERT INTO events (id,title,description,starts_at,published,tickets_enabled,price_confirmed,member_price_cents,guest_price_cents) VALUES
      (41,'Visible','','2099-01-01 12:00:00',1,1,1,250,400),(42,'Oculto','','2000-01-01 12:00:00',0,0,0,250,400);
    INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES
      (101,41,1,1,1,650,'paid',NULL),(102,42,1,1,1,650,'pending',NULL),(103,41,2,1,1,650,'pending',NULL);
    INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,review_reason,checkout_url,created_at_utc,updated_at_utc) VALUES
      (101,41,1,11,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA','test',1,0,1,250,400,650,'paid',NULL,'https://checkout.stripe.com/secret_a','2026-01-01 10:00:00','2026-01-01 10:00:00'),
      (102,42,1,12,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB','test',1,0,1,250,400,650,'created','creation_uncertain',NULL,'2026-01-02 10:00:00','2026-01-02 10:00:00'),
      (103,41,2,22,'cccccccc-cccc-4ccc-8ccc-cccccccccccc','CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC','test',1,0,1,250,400,650,'open',NULL,'https://checkout.stripe.com/secret_b','2026-01-03 10:00:00','2026-01-03 10:00:00');`);
  pool=mysql.createPool({host:'127.0.0.1',port:p,user:'root',database:'history_synthetic',dateStrings:true,connectionLimit:6});
  const {createEventCardRouter}=await import('../server/routes/event-card-checkout.js');
  const auth=(req,res,next)=>{ const v=req.get('X-Test-User'); if(v==='anonymous') return res.status(401).json({ok:false}); const user=Number(v||11); req.session={userId:user,familyId:user===22?2:1,role:user===33?'admin':'member'}; next(); };
  let configCalls=0;
  const app=express(); app.use(express.json()); app.use('/api',createEventCardRouter({pool,authenticate:auth,config:()=>{configCalls++;throw Error('el proveedor no debe consultarse');}}));
  server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  const base=`http://127.0.0.1:${server.address().port}/api/member/events/card-orders/v1/history`;
  const get=async(user=11,extra={})=>{const res=await fetch(base,{headers:{'X-Test-User':String(user),'X-Expected-User-Id':String(user),'X-Expected-Family-Id':String(user===22?2:1),...extra}}); return {status:res.status,headers:res.headers,body:await res.json()};};
  const a=await get(); assert.equal(a.status,200); assert.match(a.headers.get('cache-control'),/private, no-store/);
  assert.deepEqual(a.body.identity,{userId:11,familyId:1}); assert.deepEqual(a.body.orders.map(x=>x.id),[102,101]);
  assert.equal(a.body.orders[0].state,'created'); assert.equal(a.body.orders[0].review,true); assert.equal(a.body.orders[0].eventId,42);
  assert.equal(a.body.orders[1].orderStatus,'paid'); assert.equal(a.body.orders[1].review,false);
  assert.deepEqual(Object.keys(a.body.orders[0]).sort(),['id','eventId','adultQty','childQty','guestQty','memberPriceCents','guestPriceCents','amountCents','state','orderStatus','review','createdAtUtc'].sort());
  assert.doesNotMatch(JSON.stringify(a.body),/secret|aaaaaaaa|bbbbbbbb|cccccccc|creation_uncertain|checkout|stripe/i);
  const same=await get(12); assert.deepEqual(same.body.orders,a.body.orders);
  // La instalación original conservó estas dos collations. La consulta del
  // historial puede leerla, pero las operaciones de tarjeta siguen prohibidas.
  await sql.query('ALTER TABLE ticket_orders MODIFY stripe_session_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL');
  await sql.query('ALTER TABLE payments MODIFY stripe_session_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL');
  const {eventCardTransaction,assertEventCardSchema}=await import('../server/lib/event-card-config.js');
  await assert.rejects(eventCardTransaction(pool,assertEventCardSchema), error=>error.status===503 && /esquema/i.test(error.message));
  const historical=await get(); assert.equal(historical.status,200); assert.deepEqual(historical.body.orders,a.body.orders);
  const b=await get(22); assert.deepEqual(b.body.orders.map(x=>x.id),[103]); assert.doesNotMatch(JSON.stringify(b.body),/101|102|secret|checkout/i);
  assert.equal((await get('anonymous')).status,401); assert.equal((await get(33)).status,403);
  assert.equal((await get(11,{'X-Expected-Family-Id':'2'})).status,409);
  assert.equal((await get(11,{'X-Expected-User-Id':'12'})).status,409);
  await sql.execute('UPDATE users SET active=0 WHERE id=11'); assert.equal((await get()).status,409); await sql.execute('UPDATE users SET active=1 WHERE id=11');
  await sql.execute('UPDATE users SET family_id=2 WHERE id=11'); assert.equal((await get()).status,409); await sql.execute('UPDATE users SET family_id=1 WHERE id=11');
  await sql.execute('UPDATE ticket_orders SET amount_cents=651 WHERE id=101');
  const bad=await get(); assert.equal(bad.status,503); assert.equal(bad.body.orders,undefined); await sql.execute('UPDATE ticket_orders SET amount_cents=650 WHERE id=101');
  await sql.execute('UPDATE ticket_orders SET family_id=2 WHERE id=101');
  const foreign=await get(); assert.equal(foreign.status,503); assert.equal(foreign.body.orders,undefined); await sql.execute('UPDATE ticket_orders SET family_id=1 WHERE id=101');
  await sql.execute('UPDATE ticket_orders SET family_id=1 WHERE id=103');
  const inverse=await get(); assert.equal(inverse.status,503); assert.equal(inverse.body.orders,undefined); await sql.execute('UPDATE ticket_orders SET family_id=2 WHERE id=103');
  const ids=Array.from({length:499},(_,i)=>1000+i);
  await sql.query(`INSERT INTO ticket_orders (id,event_id,family_id,member_qty,guest_qty,amount_cents,status,expires_at) VALUES ${ids.map(()=>"(?,41,1,1,1,650,'paid',NULL)").join(',')}`,ids);
  const values=ids.flatMap((id,i)=>[id,randomUUID(),String(i).padStart(43,'0')]);
  await sql.query(`INSERT INTO event_card_attempts (order_id,event_id,family_id,user_id,request_key,reference,environment,adult_qty,child_qty,guest_qty,member_price_cents,guest_price_cents,amount_cents,state,created_at_utc,updated_at_utc) VALUES ${ids.map(()=>"(?,41,1,11,?,?,'test',1,0,1,250,400,650,'paid',UTC_TIMESTAMP(),UTC_TIMESTAMP())").join(',')}`,values);
  const excessive=await get(); assert.equal(excessive.status,503); assert.equal(excessive.body.orders,undefined);
  await sql.execute('DELETE FROM event_card_attempts WHERE order_id>=1000');
  await sql.execute('DELETE FROM ticket_orders WHERE id>=1000');
  await sql.query('ALTER TABLE event_card_attempts MODIFY review_reason VARCHAR(63) CHARACTER SET ascii COLLATE ascii_bin NULL');
  assert.equal((await get()).status,503); assert.equal(configCalls,0);
});
