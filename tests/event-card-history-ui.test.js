import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {transformSync} from 'esbuild';

const filename=fileURLToPath(new URL('../client/src/components/MemberArea.tsx',import.meta.url));
const source=readFileSync(filename,'utf8')+'\nexport { ManualOrders, MemberCardHistory, parseCardHistory };\n';
const code=transformSync(source,{loader:'tsx',format:'cjs',jsx:'automatic'}).code;
const require=createRequire(import.meta.url);
const identity={userId:11,familyId:21}, user={id:11,familyId:21,role:'member'}, family={id:21,status:'active'};
const paid={id:77,eventId:42,adultQty:1,childQty:0,guestQty:1,memberPriceCents:250,guestPriceCents:400,amountCents:650,state:'paid',orderStatus:'paid',review:false,createdAtUtc:'2026-01-01T10:00:00Z'};
const response=(data,status=200)=>({ok:status>=200&&status<300,status,json:async()=>data});
const tick=()=>new Promise(r=>setImmediate(r));
async function settle(){for(let i=0;i<8;i++) await tick();}
function memory(){const m=new Map();return {get length(){return m.size},key:i=>[...m.keys()][i]??null,getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)};}
function findAll(node,pred,out=[]){if(Array.isArray(node)){node.forEach(n=>findAll(n,pred,out));return out;}if(!node||typeof node!=='object')return out;if(pred(node))out.push(node);if(node.props)findAll(node.props.children,pred,out);return out;}
function text(node){if(Array.isArray(node))return node.map(text).join('');if(node==null||typeof node==='boolean')return '';if(typeof node!=='object')return String(node);return text(node.props?.children);}
function setup({component='ManualOrders',handler,rows=[paid],props={}}={}){
  const states=[],refs=[],effects=[],calls=[],navigations=[],sessionErrors=[],local=memory(),session=memory();
  let si,ri,ei,pending=[],currentRows=rows;
  const same=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
  const react={useState(value){const i=si++;if(!(i in states))states[i]=typeof value==='function'?value():value;return [states[i],v=>{states[i]=typeof v==='function'?v(states[i]):v;}];},useRef(value){const i=ri++;return refs[i]||=( {current:value} );},useEffect(fn,deps){const i=ei++;if(!effects[i]||!same(effects[i].deps,deps))pending.push({i,fn,deps});},useMemo:fn=>fn(),useCallback:fn=>fn};react.useLayoutEffect=react.useEffect;
  const mockedFetch=async(url,options={})=>{
    calls.push({url,options}); if(handler){const r=await handler(url,options,{calls,local,session});if(r)return r;}
    if(url==='/api/auth/me')return response({ok:true,user,family});
    if(url==='/api/member/events/card-orders/v1/history')return response({ok:true,identity,orders:currentRows});
    if(url==='/api/member/events/orders/v3')return response({ok:true,identity,orders:[]});
    if(url==='/api/member/events/card-orders/v1/availability')return response({ok:true,identity,available:true});
    throw Error(`Petición no prevista: ${url}`);
  };
  const compiled={exports:{}};
  const sandbox={module:compiled,exports:compiled.exports,Error,URL,URLSearchParams,console,localStorage:local,sessionStorage:session,fetch:mockedFetch,crypto:{randomUUID:()=> 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'},window:{addEventListener(){},removeEventListener(){},location:{assign:url=>navigations.push(url)}},require(id){if(id==='react')return react;if(id==='react-router-dom')return {useLocation:()=>({pathname:'/socios/eventos',search:'',hash:'',key:'same'}),Link:()=>null};if(id==='./ManualAnnualStripe'||id.endsWith('.css'))return {};return require(id);}};
  vm.runInNewContext(code,sandbox,{filename});
  const defaults=component==='ManualOrders'?{eventId:42,title:'Evento',identity,memberLimit:3,memberBooked:0,memberPrice:250,guestPrice:400,canOrder:true,onSessionError:(...v)=>sessionErrors.push(v),onOrdersChanged(){}}:{identity,events:[],revision:0,onSessionError:(...v)=>sessionErrors.push(v)};
  return {calls,navigations,sessionErrors,local,session,compiled:compiled.exports,setRows:r=>{currentRows=r;},render(){si=ri=ei=0;pending=[];return compiled.exports[component]({...defaults,...props});},commit(){for(const {i,fn,deps} of pending){effects[i]?.cleanup?.();effects[i]={deps,cleanup:fn()};}pending=[];},unmount(){effects.forEach(e=>e?.cleanup?.());}};
}
async function mount(h){h.render();h.commit();await settle();return h.render();}
function form(tree){return findAll(tree,n=>n.type==='form'&&n.props['aria-label']==='Pedido para Evento')[0];}
function inputs(h){const numbers=findAll(h.render(),n=>n.type==='input'&&n.props.type==='number');assert.equal(numbers.length,3);numbers.forEach((n,i)=>n.props.onChange({target:{value:['1','0','1'][i]}}));}
function checkboxes(h){return findAll(h.render(),n=>n.type==='input'&&n.props.type==='checkbox');}
function submit(h){form(h.render()).props.onSubmit({preventDefault(){}});}

test('tras perder el marcador muestra los pedidos previos y exige una confirmación adicional',async()=>{
  const h=setup();let tree=await mount(h);const rows=findAll(tree,n=>n.type?.name==='CardHistoryRows');assert.equal(rows.length,1);assert.equal(rows[0].props.orders[0].id,77);
  inputs(h);let c=checkboxes(h);assert.equal(c.length,2);c[1].props.onChange({target:{checked:true}});submit(h);await settle();assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);
  assert.match(text(h.render()),/He revisado el historial/);
  c=checkboxes(h);c[0].props.onChange({target:{checked:true}});assert.equal(h.navigations.length,0);h.unmount();
});

test('si aparece un pedido distinto entre la revisión y el envío, no se envía y se exige nueva revisión',async()=>{
  const h=setup();await mount(h);inputs(h);let c=checkboxes(h);c.forEach(x=>x.props.onChange({target:{checked:true}}));
  h.setRows([paid,{...paid,id:78,guestQty:2,amountCents:1050}]);submit(h);await settle();
  assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.match(text(h.render()),/historial ha cambiado/i);assert.equal(checkboxes(h)[0].props.checked,false);h.unmount();
});

test('sin marcador local los estados abiertos, inciertos o incoherentes bloquean nuevos pagos y transferencias',async()=>{
  for(const row of [
    {...paid,state:'created',orderStatus:'pending',review:true},
    {...paid,state:'open',orderStatus:'pending',review:false},
    {...paid,state:'paid',orderStatus:'needs_review',review:false},
    {...paid,state:'failed',orderStatus:'cancelled',review:true},
  ]){const h=setup({rows:[row]});const tree=await mount(h);assert.equal(form(tree),undefined);assert.match(text(tree),/pendiente, incierto o en revisión/i);assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.equal(h.navigations.length,0);h.unmount();}
});

test('historial inaccesible o alterado permite solo transferencia con confirmación del riesgo',async()=>{
  for(const reply of [response({ok:false,error:'caída'},503),response({ok:true,identity,orders:[{...paid,url:'https://evil.invalid'}]})]){
    let saved=false;
    const manual={id:88,eventId:42,requestKey:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',status:'pending',adultQty:1,childQty:0,guestQty:1,memberPriceCents:250,guestPriceCents:400,amountCents:650};
    const h=setup({handler:async(url,options)=>{
      if(url.endsWith('/history'))return reply;
      if(url==='/api/member/events/orders/v3')return response({ok:true,identity,orders:saved?[manual]:[]});
      if(url.endsWith('/orders/manual/v3')&&options.method==='POST'){saved=true;return response({ok:true,identity,order:manual});}
    }});
    let tree=await mount(h);assert.ok(form(tree));assert.match(text(tree),/podrías pagar dos veces/i);
    assert.equal(findAll(tree,n=>n.type==='input'&&n.props.type==='radio').length,1);
    inputs(h);let c=checkboxes(h);c[1].props.onChange({target:{checked:true}});submit(h);await settle();
    assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);
    c=checkboxes(h);c[0].props.onChange({target:{checked:true}});submit(h);await settle();
    assert.equal(h.calls.filter(x=>x.options.method==='POST'&&x.url.endsWith('/orders/manual/v3')).length,1);
    assert.equal(h.calls.filter(x=>x.options.method==='POST'&&x.url.endsWith('/card-orders/v1')).length,0);
    assert.match(text(h.render()),/consulta con administración antes de transferir/i);assert.equal(h.navigations.length,0);h.unmount();
  }
});

test('errores de autorización o identidad no habilitan la excepción de transferencia',async()=>{
  for(const reply of [response({ok:false,error:'sesión'},401),response({ok:false,error:'prohibido'},403),response({ok:false,error:'sesión'},409),response({ok:true,identity:{userId:12,familyId:21},orders:[]})]){
    const h=setup({handler:async url=>url.endsWith('/history')?reply:null});await mount(h);
    assert.equal(form(h.render()),undefined);assert.ok(h.sessionErrors.length);assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);h.unmount();
  }
});

test('un intento no terminal conocido sigue bloqueando tras fallar la actualización del historial',async()=>{
  let fail=false;
  const h=setup({rows:[{...paid,state:'open',orderStatus:'pending'}],handler:async url=>url.endsWith('/history')&&fail?response({ok:false,error:'caída'},503):null});
  let tree=await mount(h);assert.equal(form(tree),undefined);fail=true;
  findAll(tree,n=>n.type==='button'&&text(n).includes('Actualizar historial de este evento'))[0].props.onClick();
  h.render();h.commit();await settle();tree=h.render();
  assert.equal(form(tree),undefined);assert.match(text(tree),/desactualizada/i);assert.match(text(tree),/pendiente, incierto o en revisión/i);h.unmount();
});

test('si vuelve el historial durante el envío, exige revisarlo de nuevo sin crear pedido',async()=>{
  let checks=0;
  const h=setup({handler:async url=>url.endsWith('/history')&&++checks===1?response({ok:false,error:'caída'},503):null});
  await mount(h);inputs(h);checkboxes(h).forEach(c=>c.props.onChange({target:{checked:true}}));submit(h);await settle();
  assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.match(text(h.render()),/historial vuelve a estar disponible/i);
  assert.equal(checkboxes(h)[0].props.checked,false);h.unmount();
});

test('no se salta un intento local ni un reintento manual incierto durante el fallo',async()=>{
  const draft={requestKey:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',adultQty:1,childQty:0,guestQty:1,expectedMemberPriceCents:250,expectedGuestPriceCents:400};
  const handler=async url=>url.endsWith('/history')?response({ok:false,error:'caída'},503):null;
  const card=setup({handler});card.local.setItem('event-card-order:v1:21:42',JSON.stringify({...identity,eventId:42,draft}));
  let tree=await mount(card);assert.equal(form(tree),undefined);assert.match(text(tree),/Intento de tarjeta guardado/);card.unmount();
  const manual=setup({handler});manual.session.setItem('event-manual-order:11:21:42',JSON.stringify(draft));
  tree=await mount(manual);assert.equal(form(tree),undefined);
  const retry=findAll(tree,n=>n.type==='button'&&text(n).includes('Reintentar la misma solicitud'))[0];assert.ok(retry.props.disabled);manual.unmount();
});

test('el Checkout guardado no se abre si el historial es inaccesible o falla al reconsultarlo',async()=>{
  for(const initialFailure of [true,false]){
    let checks=0;
    const key='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const draft={requestKey:key,adultQty:1,childQty:0,guestQty:1,expectedMemberPriceCents:250,expectedGuestPriceCents:400};
    const order={id:90,eventId:42,requestKey:key,adultQty:1,childQty:0,guestQty:1,memberPriceCents:250,guestPriceCents:400,amountCents:650,state:'open',orderStatus:'pending',reviewReason:null,url:'https://checkout.stripe.com/c/pay/cs_test_synthetic'};
    const h=setup({handler:async url=>{
      if(url.endsWith('/history')&&(initialFailure||++checks>1))return response({ok:false,error:'caída'},503);
      if(url.endsWith('/card-orders/v1/'+key))return response({ok:true,identity,order});
    }});
    h.local.setItem('event-card-order:v1:21:42',JSON.stringify({...identity,eventId:42,draft}));
    let tree=await mount(h);findAll(tree,n=>n.type==='button'&&text(n).includes('Consultar estado del intento'))[0].props.onClick();await settle();
    tree=h.render();const open=findAll(tree,n=>n.type==='button'&&text(n).includes('Abrir Checkout'))[0];assert.ok(open);
    assert.equal(open.props.disabled,initialFailure);open.props.onClick();await settle();
    assert.equal(h.navigations.length,0);assert.match(text(h.render()),/No se puede consultar el historial de tarjeta/i);h.unmount();
  }
});

test('una sesión que no se puede verificar o una marca de tarjeta nueva impide el envío alternativo',async()=>{
  for(const problem of ['session','marker']){
    let afterMount=false;
    const draft={requestKey:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',adultQty:1,childQty:0,guestQty:1,expectedMemberPriceCents:250,expectedGuestPriceCents:400};
    const h=setup({handler:async(url,_options,ctx)=>{
      if(url==='/api/auth/me'&&afterMount&&problem==='session')return response({ok:false,error:'caída'},503);
      if(url.endsWith('/history')){if(afterMount&&problem==='marker')ctx.local.setItem('event-card-order:v1:21:42',JSON.stringify({...identity,eventId:42,draft}));return response({ok:false,error:'caída'},503);}
    }});
    await mount(h);inputs(h);checkboxes(h).forEach(c=>c.props.onChange({target:{checked:true}}));afterMount=true;submit(h);await settle();
    assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.equal(h.navigations.length,0);h.unmount();
  }
});

test('un pedido adicional legítimo por transferencia solo se envía tras confirmar y reconsultar',async()=>{
  let saved=false;
  const manual={id:88,eventId:42,requestKey:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',status:'pending',adultQty:1,childQty:0,guestQty:1,memberPriceCents:250,guestPriceCents:400,amountCents:650};
  const h=setup({handler:async(url,options)=>{
    if(url==='/api/member/events/orders/v3')return response({ok:true,identity,orders:saved?[manual]:[]});
    if(url.endsWith('/orders/manual/v3')&&options.method==='POST'){saved=true;return response({ok:true,identity,order:manual});}
  }});
  await mount(h);inputs(h);checkboxes(h).forEach(x=>x.props.onChange({target:{checked:true}}));submit(h);await settle();
  assert.equal(h.calls.filter(x=>x.options.method==='POST'&&x.url.endsWith('/orders/manual/v3')).length,1);
  assert.ok(h.calls.filter(x=>x.url.endsWith('/history')).length>=2);assert.equal(h.navigations.length,0);h.unmount();
});

test('historial familiar de eventos ocultos no contiene URL ni abre pagos',async()=>{
  const h=setup({component:'MemberCardHistory',rows:[{...paid,eventId:99}]});const tree=await mount(h);const child=findAll(tree,n=>n.type?.name==='CardHistoryRows')[0];assert.equal(child.props.orders[0].eventId,99);assert.equal(child.props.events.length,0);
  assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.equal(h.navigations.length,0);const req=h.calls.find(x=>x.url.endsWith('/history'));assert.equal(req.options.cache,'no-store');assert.equal(req.options.redirect,'error');assert.equal(req.options.headers['X-Expected-Family-Id'],'21');h.unmount();
});

test('compra adicional de tarjeta conserva clave antes del único POST y abre solo tras confirmación',async()=>{
  const key='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const card={id:90,eventId:42,requestKey:key,adultQty:1,childQty:0,guestQty:1,memberPriceCents:250,guestPriceCents:400,amountCents:650,state:'open',orderStatus:'pending',reviewReason:null,url:'https://checkout.stripe.com/c/pay/cs_test_synthetic'};
  const h=setup({handler:async(url,options,ctx)=>{
    if(url==='/api/member/events/42/card-orders/v1'&&options.method==='POST'){
      const stored=JSON.parse(ctx.local.getItem('event-card-order:v1:21:42'));assert.equal(stored.draft.requestKey,key);
      return response({ok:true,identity,order:card},201);
    }
  }});
  await mount(h);inputs(h);
  const radios=findAll(h.render(),n=>n.type==='input'&&n.props.type==='radio');assert.equal(radios.length,2);radios[1].props.onChange();
  checkboxes(h).forEach(x=>x.props.onChange({target:{checked:true}}));submit(h);await settle();
  assert.equal(h.calls.filter(x=>x.options.method==='POST'&&x.url.endsWith('/card-orders/v1')).length,1);assert.deepEqual(h.navigations,[card.url]);
  assert.ok(h.calls.filter(x=>x.url.endsWith('/history')).length>=2);h.unmount();
});

test('una respuesta de historial tras desmontar la vista no provoca navegación ni envíos',async()=>{
  let release;
  const wait=new Promise(resolve=>{release=resolve;});
  const h=setup({handler:async url=>url.endsWith('/history')?wait:null});
  h.render();h.commit();await settle();h.unmount();release(response({ok:true,identity,orders:[paid]}));await settle();
  assert.equal(h.calls.filter(x=>x.options.method==='POST').length,0);assert.equal(h.navigations.length,0);assert.equal(h.sessionErrors.length,0);
});
