import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const filename = fileURLToPath(new URL('../client/src/components/MemberArea.tsx', import.meta.url));
const original = readFileSync(filename, 'utf8');
const require = createRequire(import.meta.url);
const identity = { userId: 11, familyId: 21 };
const user = { id: 11, familyId: 21, role: 'member' };
const family = { id: 21, status: 'active' };
const key = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const markerKey = 'event-card-order:v1:21:42';
const transferKey = 'event-transfer-order:v1:21:42';
const draft = { requestKey: key, adultQty: 1, childQty: 0, guestQty: 1, expectedMemberPriceCents: 250, expectedGuestPriceCents: 400 };
const order = { id: 77, eventId: 42, requestKey: key, adultQty: 1, childQty: 0, guestQty: 1, memberPriceCents: 250, guestPriceCents: 400, amountCents: 650, state: 'open', orderStatus: 'pending', reviewReason: null, url: 'https://checkout.stripe.com/c/pay/cs_test_SYNTHETIC' };
// El historial no incluye requestKey, URL ni el motivo privado de revisión.
const historyOrder = { id: 77, eventId: 42, adultQty: 1, childQty: 0, guestQty: 1, memberPriceCents: 250, guestPriceCents: 400, amountCents: 650, state: 'paid', orderStatus: 'paid', review: false, createdAtUtc: '2026-01-01T10:00:00Z' };
const historyUrl = '/api/member/events/card-orders/v1/history';
const response = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let i = 0; i < 5; i++) await tick(); }
function memory(seed = {}) {
  const values = new Map(Object.entries(seed));
  return { values, get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, getItem: k => values.has(k) ? values.get(k) : null, setItem: (k, v) => values.set(k, String(v)), removeItem: k => values.delete(k) };
}
function findAll(node, predicate, out = []) {
  if (Array.isArray(node)) { node.forEach(item => findAll(item, predicate, out)); return out; }
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (node.props) findAll(node.props.children, predicate, out);
  return out;
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node !== 'object') return String(node);
  return text(node.props?.children);
}
function button(tree, label) {
  const found = findAll(tree, node => node.type === 'button' && text(node).includes(label));
  assert.equal(found.length, 1, `botón ${label}`);
  return found[0];
}
function form(tree, label) {
  const found = findAll(tree, n => n.type === 'form' && (!label || n.props['aria-label'] === label));
  assert.equal(found.length, 1, `formulario ${label || ''}`); return found[0];
}
function setup({ component = 'ManualOrders', enabled = false, local = memory(), session = memory(), handler, props = {}, initial = {}, history = [] } = {}) {
  const source = original + '\nexport { ManualOrders, HiddenCardAttempts, ProofUpload, validCardOrder, cardCheckoutUrl };\n';
  const code = transformSync(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code;
  const states = [], refs = [], effects = [], calls = [], navigations = [], listeners = new Map(), sessionErrors = [];
  let si, ri, ei, pending = [], path = '/socios/eventos', ordersChanged = 0, historyRows = history;
  const setHistory = rows => { historyRows = rows; };
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(value) { const i = si++; if (!(i in states)) states[i] = Object.hasOwn(initial, i) ? initial[i] : typeof value === 'function' ? value() : value; return [states[i], v => { states[i] = typeof v === 'function' ? v(states[i]) : v; }]; },
    useRef(value) { const i = ri++; return refs[i] ||= { current: value }; },
    useEffect(fn, deps) { const i = ei++; if (!effects[i] || !same(effects[i].deps, deps)) pending.push({ i, fn, deps }); },
    useMemo: fn => fn(), useCallback: fn => fn,
  };
  react.useLayoutEffect = react.useEffect;
  const window = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name), location: { assign: url => navigations.push(url) } };
  const mockedFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (handler) { const result = await handler(url, options, { local, session, calls, setHistory }); if (result) return result; }
    if (url === '/api/auth/me') return response({ ok: true, user, family });
    if (url === '/api/member/events/card-orders/v1/availability') return response({ ok: true, identity, available: enabled });
    if (url === historyUrl) return response({ ok: true, identity, orders: historyRows });
    if (url === '/api/member/events/orders/v3') return response({ ok: true, identity, orders: [] });
    if (url.startsWith('/api/member/transfer-proof/v3?')) return response({ ok: true, targetType: 'ticket_order', targetId: 77, proofs: [] });
    throw new Error(`Petición no prevista: ${url}`);
  };
  const compiled = { exports: {} };
  const sandbox = { module: compiled, exports: compiled.exports, Error, URL, URLSearchParams, console, window, localStorage: local, sessionStorage: session, fetch: mockedFetch, crypto: { randomUUID: () => key }, require(id) {
    if (id === 'react') return react;
    if (id === 'react-router-dom') return { useLocation: () => ({ pathname: path, search: '', hash: '', key: 'same' }), Link: () => null };
    if (id === './ManualAnnualStripe' || id.endsWith('.css')) return {};
    return require(id);
  } };
  vm.runInNewContext(code, sandbox, { filename });
  const defaults = component === 'ManualOrders' ? { eventId: 42, title: 'Evento ficticio', identity, memberLimit: 3, memberBooked: 0, memberPrice: 250, guestPrice: 400, canOrder: true, onSessionError: (...args) => sessionErrors.push(args), onOrdersChanged: () => ordersChanged++ } : component === 'ProofUpload' ? { targetType: 'ticket_order', targetId: 77, identity, canUpload: true, onSessionError: (...args) => sessionErrors.push(args) } : {};
  return {
    calls, navigations, local, session, sessionErrors, setHistory, compiled: compiled.exports,
    get ordersChanged() { return ordersChanged; },
    render() { si = ri = ei = 0; pending = []; return compiled.exports[component]({ ...defaults, ...props }); },
    commit() { for (const { i, fn, deps } of pending) { effects[i]?.cleanup?.(); effects[i] = { deps, cleanup: fn() }; } pending = []; },
    unmount() { effects.forEach(e => e?.cleanup?.()); },
    storageEvent(k) { listeners.get('storage')?.({ key: k }); },
  };
}
async function mount(h) { h.render(); h.commit(); await settle(); return h.render(); }
// React real ejecuta los efectos tras el commit; este simulador los dispara explícitamente.
async function flush(h) { h.render(); h.commit(); await settle(); return h.render(); }
function selectQuantities(h) {
  let t = h.render();
  const inputs = findAll(t, n => n.type === 'input' && n.props.type === 'number');
  assert.equal(inputs.length, 3);
  inputs.forEach((input, i) => input.props.onChange({ target: { value: ['1', '0', '1'][i] } }));
}
function chooseCard(h) {
  const radio = findAll(h.render(), n => n.type === 'input' && n.props.type === 'radio');
  assert.equal(radio.length, 2); radio[1].props.onChange();
}
function confirmations(tree) {
  const checkboxes = findAll(tree, n => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(checkboxes.length, 2, 'confirmaciones independientes de historial y método');
  const get = label => {
    const labels = findAll(tree, n => n.type === 'label' && text(n).includes(label));
    assert.equal(labels.length, 1, `confirmación ${label}`);
    const inputs = findAll(labels[0], n => n.type === 'input' && n.props.type === 'checkbox');
    assert.equal(inputs.length, 1);
    return inputs[0];
  };
  return { history: get('He revisado el historial de tarjeta'), method: get('Entiendo que') };
}
function acceptAndSubmit(h) {
  let t = h.render();
  const checks = confirmations(t);
  checks.history.props.onChange({ target: { checked: true } });
  checks.method.props.onChange({ target: { checked: true } });
  t = h.render(); form(t, 'Pedido para Evento ficticio').props.onSubmit({ preventDefault() {} });
}

test('por defecto hay un solo formulario y transferencia no depende de Stripe ni de localStorage', async () => {
  const unavailable = { getItem() { throw Error('denegado'); }, setItem() { throw Error('denegado'); }, removeItem() { throw Error('denegado'); } };
  const h = setup({ local: unavailable }); const tree = await mount(h);
  assert.equal(findAll(tree, n => n.type === 'form').length, 1);
  assert.equal(findAll(tree, n => n.type === 'input' && n.props.type === 'number').length, 3);
  assert.equal(findAll(tree, n => n.type === 'input' && n.props.type === 'radio').length, 1);
  assert.match(text(tree), /Solicitar pedido por transferencia/);
  h.unmount();
});

test('tarjeta usa las mismas cantidades y guarda UUID antes del POST; solo Stripe seguro y con sesión comprobada', async () => {
  const h = setup({ enabled: true, handler: async (url, options, ctx) => {
    if (url === '/api/member/events/42/card-orders/v1') {
      assert.deepEqual(JSON.parse(ctx.local.getItem(markerKey)).draft, draft);
      assert.deepEqual(JSON.parse(options.body), draft);
      assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error'); assert.equal(options.cache, 'no-store');
      assert.equal(options.headers['X-Expected-User-Id'], '11'); assert.equal(options.headers['X-Expected-Family-Id'], '21');
      assert.equal(options.headers['Content-Type'], 'application/json'); assert.equal(options.headers['X-Requested-With'], 'XMLHttpRequest');
      return response({ ok: true, identity, order }, 201);
    }
  } });
  await mount(h); selectQuantities(h); chooseCard(h);
  let t = h.render(); assert.doesNotMatch(text(t), /ES22 0081|Justificante opcional/);
  assert.equal(findAll(t, n => n.type === 'input' && n.props.type === 'number').length, 3);
  acceptAndSubmit(h); await settle();
  assert.deepEqual(h.navigations, [order.url]);
  assert.ok(h.calls.filter(c => c.url === '/api/auth/me').length >= 6);
  assert.ok(h.local.getItem(markerKey)); assert.equal(h.ordersChanged, 1);
  assert.doesNotMatch(text(h.render()), /pago realizado|pago exitoso/i);
  h.unmount();
});

test('red incierta conserva la clave entre recargas, bloquea transferencia y consulta la misma solicitud sin volver a enviar', async () => {
  const local = memory();
  const h = setup({ enabled: true, local, handler: async url => { if (url.endsWith('/card-orders/v1')) throw Error('red interrumpida'); } });
  await mount(h); selectQuantities(h); chooseCard(h); acceptAndSubmit(h); await settle();
  assert.ok(local.getItem(markerKey)); assert.equal(h.navigations.length, 0);
  assert.match(text(h.render()), /Resultado incierto/); h.unmount();
  const again = setup({ local, handler: async url => url.endsWith('/card-orders/v1/' + key) ? response({ ok: true, identity, order: { ...order, state: 'created', url: null } }) : null });
  let tree = await mount(again); assert.equal(findAll(tree, n => n.type === 'form').length, 0);
  button(tree, 'Consultar estado del intento').props.onClick(); await settle();
  assert.match(text(again.render()), /La consulta no inicia un pago/);
  assert.equal(again.calls.filter(c => c.options.method === 'POST').length, 0);
  assert.equal(again.calls.filter(c => c.url.endsWith(key)).length, 1);
  assert.equal(again.navigations.length, 0); assert.ok(local.getItem(markerKey)); again.unmount();
});

test('una marca dañada u otra cuenta de la misma familia impide cambiar a transferencia', async () => {
  for (const raw of ['{roto', JSON.stringify({ userId: 12, familyId: 21, eventId: 42, draft })]) {
    const h = setup({ local: memory({ [markerKey]: raw }) }); const tree = await mount(h);
    assert.equal(findAll(tree, n => n.type === 'form').length, 0); assert.match(text(tree), /contacta con administración/i); h.unmount();
  }
});

test('una transferencia pendiente en otra pestaña impide enviar tarjeta', async () => {
  const local = memory({ [transferKey]: JSON.stringify({ requestKey: key }) });
  const h = setup({ enabled: true, local }); await mount(h); selectQuantities(h); chooseCard(h); acceptAndSubmit(h); await settle();
  assert.equal(h.calls.filter(c => c.url.endsWith('/card-orders/v1')).length, 0);
  assert.equal(local.getItem(markerKey), null); assert.equal(h.navigations.length, 0); h.unmount();
});

test('respuesta de tarjeta alterada o URL hostil nunca navega ni retira la marca', async () => {
  for (const bad of [
    { ...order, url: 'https://checkout.stripe.com.attacker.invalid/a' },
    { ...order, url: 'https://user@checkout.stripe.com/a' },
    { ...order, url: 'http://checkout.stripe.com/a' },
    { ...order, adultQty: 2 },
  ]) {
    const h = setup({ enabled: true, handler: async url => url.endsWith('/card-orders/v1') ? response({ ok: true, identity, order: bad }) : null });
    await mount(h); selectQuantities(h); chooseCard(h); acceptAndSubmit(h); await settle();
    assert.equal(h.navigations.length, 0); assert.ok(h.local.getItem(markerKey)); assert.match(text(h.render()), /Resultado incierto/); h.unmount();
  }
});

test('la consulta posterior no abre Checkout y solo abre tras nueva consulta y sesión válida', async () => {
  const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  const h = setup({ local, handler: async url => url.endsWith('/card-orders/v1/' + key) ? response({ ok: true, identity, order }) : null });
  let tree = await mount(h); button(tree, 'Consultar estado del intento').props.onClick(); await settle();
  assert.deepEqual(h.navigations, []); tree = h.render(); button(tree, 'Abrir Checkout').props.onClick(); await settle();
  assert.deepEqual(h.navigations, [order.url]); assert.equal(h.calls.filter(c => c.url.endsWith(key)).length, 2); h.unmount();
});

for (const [name, status, error, unlocked] of [
  ['firma exacta rechazada', 415, 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.', true],
  ['otro rechazo 415', 415, 'Otro error de tipo de archivo.', false],
  ['error del servidor', 500, 'Fallo sintético', false],
]) {
  test(`ProofUpload: ${name}`, async () => {
    const h = setup({ component: 'ProofUpload', handler: async (url, options) => url === '/api/member/transfer-proof/v3' && options.method === 'POST' ? response({ ok: false, error }, status) : null });
    let tree = await mount(h);
    const input = findAll(tree, n => n.type === 'input' && n.props.type === 'file')[0]; assert.ok(input);
    input.props.onChange({ target: { files: [{ name: 'falso.pdf', type: 'application/pdf', size: 10 }] } });
    tree = h.render(); form(tree).props.onSubmit({ preventDefault() {} }); await settle();
    const uploadKey = 'transfer-proof-upload-pending:v1:11:21:ticket_order:77';
    assert.equal(h.local.getItem(uploadKey) === null, unlocked);
    tree = h.render();
    if (unlocked) { assert.match(text(tree), /rechazó el justificante por su firma/); assert.doesNotMatch(text(tree), /subida cuyo resultado no se ha confirmado/); }
    else assert.match(text(tree), /resultado no se ha confirmado/);
    h.unmount();
  });
}

test('el callback de cambio de pedidos actualiza eventos y cupo con la función de identidad existente', () => {
  assert.match(original, /const ordersChanged = \(\) => \{[\s\S]*?setOrdersRevision\(n => n \+ 1\);[\s\S]*?refreshEvents\(\)\.catch\(error => \{/);
  assert.match(original, /onOrdersChanged=\{ordersChanged\}/);
  assert.match(original, /No se puede actualizar el cupo familiar/);
  assert.match(original, /familyApi\('\/api\/member\/events\/v2', identity\)/);
});


test('si cambia la identidad antes de navegar no se abre Checkout y se conserva el intento', async () => {
  let posted = false;
  const h = setup({ enabled: true, handler: async url => {
    if (url === '/api/auth/me' && posted) return response({ ok: true, user: { ...user, id: 12 }, family });
    if (url.endsWith('/card-orders/v1')) { posted = true; return response({ ok: true, identity, order }); }
  } });
  await mount(h); selectQuantities(h); chooseCard(h); acceptAndSubmit(h); await settle();
  assert.equal(h.navigations.length, 0); assert.ok(h.local.getItem(markerKey)); assert.equal(h.sessionErrors.length, 1); h.unmount();
});

test('cambios de pedidos recargan el resumen y actualizan memberBooked; errores de sesión invalidan la vista', async () => {
  const event = { id: 42, title: 'Evento ficticio', ticketsEnabled: true, priceConfirmed: true, startsAt: '2099-12-31T12:00:00Z', memberLimit: 3, memberBooked: 0, memberPriceCents: 250, guestPriceCents: 400 };
  let fail = false;
  const h = setup({ component: 'default', initial: { 0: user, 1: { family, members: [], charges: [], payments: [] }, 2: [event], 4: false }, handler: async url => {
    if (url === '/api/member/events/v2') return fail ? response({ ok: false, error: 'Sesión caducada' }, 401) : response({ ok: true, identity, events: [{ ...event, memberBooked: 2 }] });
    if (url === '/api/member/events/rsvps/v3') return response({ ok: true, identity, memberLimit: 3, rsvps: [{ eventId: 42, attending: false, details: null }] });
  } });
  let tree = h.render();
  let card = findAll(tree, n => n.type?.name === 'ManualOrders')[0]; assert.ok(card); assert.equal(card.props.memberBooked, 0);
  card.props.onOrdersChanged(); await settle();
  tree = h.render(); card = findAll(tree, n => n.type?.name === 'ManualOrders')[0];
  assert.equal(card.props.memberBooked, 2);
  assert.ok(h.calls.some(c => c.url === '/api/member/events/v2' && c.options.headers['X-Expected-Family-Id'] === '21'));
  fail = true; card.props.onOrdersChanged(); await settle();
  tree = h.render(); assert.equal(findAll(tree, n => n.type?.name === 'ManualOrders').length, 0); assert.equal(tree.type.name, 'Gate');
});

test('si localStorage deja de funcionar tras observar un intento, no se rehabilita transferencia', async () => {
  const backing = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  let broken = false;
  const local = { ...backing, getItem(k) { if (broken) throw Error('almacenamiento denegado'); return backing.getItem(k); } };
  const h = setup({ local }); await mount(h);
  broken = true; h.storageEvent(markerKey);
  const tree = h.render(); assert.equal(findAll(tree, n => n.type === 'form').length, 0);
  assert.match(text(tree), /clave de un intento de tarjeta no se puede leer/i); h.unmount();
});

test('transferencia conserva creación, reconciliación por UUID y ausencia de justificante automático', async () => {
  const manual = { id: 77, eventId: 42, requestKey: key, status: 'pending', adultQty: 1, childQty: 0, guestQty: 1, memberPriceCents: 250, guestPriceCents: 400, amountCents: 650 };
  let saved = false;
  const h = setup({ handler: async (url, options, ctx) => {
    if (url === '/api/member/events/orders/v3') return response({ ok: true, identity, orders: saved ? [manual] : [] });
    if (url.endsWith('/orders/manual/v3')) {
      assert.deepEqual(JSON.parse(ctx.session.getItem('event-manual-order:11:21:42')), draft);
      assert.deepEqual(JSON.parse(options.body), draft); saved = true;
      return response({ ok: true, identity, order: manual });
    }
  } });
  await mount(h); selectQuantities(h); acceptAndSubmit(h); await settle();
  assert.equal(h.calls.filter(c => c.url.endsWith('/orders/manual/v3')).length, 1);
  assert.equal(h.calls.filter(c => (c.url.includes('card-orders') && c.options.method === 'POST') || c.url === '/api/member/transfer-proof/v3').length, 0);
  assert.equal(h.session.getItem('event-manual-order:11:21:42'), null);
  assert.match(text(h.render()), /Pedido #77/); assert.match(text(h.render()), /no acredita un pago/);
  h.unmount();
});

test('si falla el desbloqueo tras el rechazo exacto 415 no se permite subir otro archivo', async () => {
  const base = memory(); const local = { ...base, removeItem() { throw Error('denegado'); } };
  const h = setup({ component: 'ProofUpload', local, handler: async (url, options) => url === '/api/member/transfer-proof/v3' && options.method === 'POST' ? response({ ok: false, error: 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.' }, 415) : null });
  let tree = await mount(h);
  findAll(tree, n => n.type === 'input' && n.props.type === 'file')[0].props.onChange({ target: { files: [{ name: 'falso.pdf', type: 'application/pdf', size: 10 }] } });
  form(h.render()).props.onSubmit({ preventDefault() {} }); await settle();
  assert.ok(local.getItem('transfer-proof-upload-pending:v1:11:21:ticket_order:77'));
  tree = h.render(); assert.match(text(tree), /no se puede retirar la protección/);
  assert.equal(findAll(tree, n => n.type === 'input' && n.props.type === 'file')[0].props.disabled, true); h.unmount();
});


test('disponibilidad exige booleano positivo, identidad, respuesta íntegra y sin redirecciones', async () => {
  for (const reply of [
    response({ ok: true, identity, available: false }),
    response({ ok: true, identity, available: 'true' }),
    response({ ok: true, identity, available: 1 }),
    response({ ok: true, identity, available: null }),
    response({ ok: true, identity }),
    response({ ok: false, error: 'sintético' }, 503),
  ]) {
    const h = setup({ enabled: true, handler: async url => url.endsWith('/card-orders/v1/availability') ? reply : null });
    const tree = await mount(h);
    assert.equal(findAll(tree, n => n.type === 'input' && n.props.type === 'radio').length, 1);
    assert.match(text(tree), /transferencia/i);
    const call = h.calls.find(c => c.url.endsWith('/card-orders/v1/availability'));
    assert.equal(call.options.credentials, 'same-origin'); assert.equal(call.options.cache, 'no-store'); assert.equal(call.options.redirect, 'error');
    assert.equal(call.options.headers['X-Expected-User-Id'], '11'); assert.equal(call.options.headers['X-Expected-Family-Id'], '21');
    h.unmount();
  }
  const mismatch = setup({ handler: async url => url.endsWith('/card-orders/v1/availability') ? response({ ok: true, identity: { userId: 12, familyId: 21 }, available: true }) : null });
  await mount(mismatch); assert.equal(mismatch.sessionErrors.length, 1); assert.equal(findAll(mismatch.render(), n => n.type === 'input' && n.props.type === 'radio').length, 1); mismatch.unmount();
  const offline = setup({ handler: async url => { if (url.endsWith('/card-orders/v1/availability')) throw Error('red'); } });
  const tree = await mount(offline); assert.equal(findAll(tree, n => n.type === 'input' && n.props.type === 'radio').length, 1); offline.unmount();
});

test('si se desactiva la creación antes de enviar, no se guarda clave ni se hace POST', async () => {
  let checks = 0;
  const h = setup({ enabled: true, handler: async url => url.endsWith('/card-orders/v1/availability') ? response({ ok: true, identity, available: ++checks === 1 }) : null });
  await mount(h); selectQuantities(h); chooseCard(h); acceptAndSubmit(h); await settle();
  assert.equal(checks, 2); assert.equal(h.local.getItem(markerKey), null);
  assert.equal(h.calls.filter(c => c.options.method === 'POST' && c.url.endsWith('/card-orders/v1')).length, 0);
  assert.match(text(h.render()), /no está disponible/); h.unmount();
});

for (const [state, orderStatus] of [['paid','paid'], ['expired','expired'], ['failed','cancelled']]) {
  test(`retirada del marcador ${state} exige consulta, confirmación y nueva consulta`, async () => {
    const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
    const terminal = { ...order, state, orderStatus, url: null };
    const h = setup({ local, enabled: false, handler: async url => url.endsWith('/card-orders/v1/' + key) ? response({ ok: true, identity, order: terminal }) : null });
    let tree = await mount(h); assert.equal(findAll(tree, n => n.type === 'form').length, 0);
    button(tree, 'Consultar estado del intento').props.onClick(); await settle();
    tree = h.render(); button(tree, 'Retirar marcador local').props.onClick(); tree = h.render();
    assert.match(text(tree), /No cancela, reembolsa ni borra/); assert.match(text(tree), /pagar dos veces/); assert.ok(local.getItem(markerKey));
    button(tree, 'Confirmar retirada del marcador').props.onClick(); await settle();
    assert.equal(h.calls.filter(c => c.url.endsWith('/card-orders/v1/' + key)).length, 2);
    assert.equal(local.getItem(markerKey), null); assert.equal(h.navigations.length, 0);
    tree = h.render(); assert.match(text(tree), /Marcador local retirado/); assert.equal(findAll(tree, n => n.type === 'form').length, 1);
    h.unmount();
  });
}

test('estados activos, inconsistentes y en revisión nunca ofrecen retirada', async () => {
  const variants = [
    { ...order, state: 'created', url: null }, order,
    { ...order, state: 'needs_review', orderStatus: 'pending', url: null },
    { ...order, state: 'paid', orderStatus: 'needs_review', url: null },
    { ...order, state: 'expired', orderStatus: 'cancelled', url: null },
    { ...order, state: 'failed', orderStatus: 'cancelled', reviewReason: 'uncertain', url: null },
  ];
  for (const candidate of variants) {
    const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
    const h = setup({ local, handler: async url => url.endsWith('/card-orders/v1/' + key) ? response({ ok: true, identity, order: candidate }) : null });
    let tree = await mount(h); button(tree, 'Consultar estado del intento').props.onClick(); await settle(); tree = h.render();
    assert.equal(findAll(tree, n => n.type === 'button' && text(n).includes('Retirar marcador')).length, 0);
    assert.equal(findAll(tree, n => n.type === 'form').length, 0); assert.ok(local.getItem(markerKey)); h.unmount();
  }
});

test('cambio terminal a revisión o red incierta durante confirmación conserva bloqueo', async () => {
  for (const variant of ['review','offline','identity','marker']) {
    let count = 0;
    const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
    const paid = { ...order, state: 'paid', orderStatus: 'paid', url: null };
    const h = setup({ local, handler: async url => {
      if (!url.endsWith('/card-orders/v1/' + key)) return null;
      count++;
      if (count === 1) return response({ ok: true, identity, order: paid });
      if (variant === 'offline') throw Error('red');
      if (variant === 'identity') return response({ ok: true, identity: { userId: 12, familyId: 21 }, order: paid });
      if (variant === 'marker') local.setItem(markerKey, JSON.stringify({ ...identity, eventId: 42, draft: { ...draft, requestKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } }));
      return response({ ok: true, identity, order: variant === 'review' ? { ...paid, state: 'needs_review', orderStatus: 'needs_review' } : paid });
    } });
    let tree = await mount(h); button(tree, 'Consultar estado del intento').props.onClick(); await settle();
    tree = h.render(); button(tree, 'Retirar marcador local').props.onClick(); tree = h.render();
    button(tree, 'Confirmar retirada del marcador').props.onClick(); await settle();
    assert.ok(local.getItem(markerKey)); assert.equal(findAll(h.render(), n => n.type === 'form').length, 0); assert.equal(h.navigations.length, 0); h.unmount();
  }
});

test('intentos de eventos ocultos o con venta desactivada siguen recuperables', async () => {
  const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  const h = setup({ component: 'HiddenCardAttempts', local, props: { identity, events: [], revision: 0, onSessionError() {}, onOrdersChanged() {} } });
  const tree = await mount(h);
  const child = findAll(tree, n => n.type?.name === 'ManualOrders'); assert.equal(child.length, 1); assert.equal(child[0].props.eventId, 42); assert.equal(child[0].props.canOrder, false);
  assert.match(text(tree), /solo están en este navegador/i); h.unmount();
});


test('fallo de almacenamiento al retirar no rehabilita el formulario', async () => {
  const backing = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  const local = { ...backing, removeItem() { throw Error('denegado'); } };
  const paid = { ...order, state: 'paid', orderStatus: 'paid', url: null };
  const h = setup({ local, handler: async url => url.endsWith('/card-orders/v1/' + key) ? response({ ok: true, identity, order: paid }) : null });
  let tree = await mount(h); button(tree, 'Consultar estado del intento').props.onClick(); await settle();
  button(h.render(), 'Retirar marcador local').props.onClick(); button(h.render(), 'Confirmar retirada del marcador').props.onClick(); await settle();
  assert.ok(backing.getItem(markerKey)); assert.equal(findAll(h.render(), n => n.type === 'form').length, 0); assert.match(text(h.render()), /contacta con administración/i); h.unmount();
});

test('cambio de sesión después de la consulta terminal impide retirar el marcador', async () => {
  let statusCalls = 0, changed = false;
  const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  const paid = { ...order, state: 'paid', orderStatus: 'paid', url: null };
  const h = setup({ local, handler: async url => {
    if (url === '/api/auth/me' && changed) return response({ ok: true, user: { ...user, id: 12 }, family });
    if (url.endsWith('/card-orders/v1/' + key)) { if (++statusCalls === 2) changed = true; return response({ ok: true, identity, order: paid }); }
  } });
  let tree = await mount(h); button(tree, 'Consultar estado del intento').props.onClick(); await settle();
  button(h.render(), 'Retirar marcador local').props.onClick(); button(h.render(), 'Confirmar retirada del marcador').props.onClick(); await settle();
  assert.ok(local.getItem(markerKey)); assert.equal(h.sessionErrors.length, 1); assert.equal(findAll(h.render(), n => n.type === 'form').length, 0); h.unmount();
});

test('la retirada de otra pestaña no rehabilita la vista que observó el intento', async () => {
  const local = memory({ [markerKey]: JSON.stringify({ ...identity, eventId: 42, draft }) });
  const h = setup({ local }); await mount(h); local.removeItem(markerKey); h.storageEvent(markerKey);
  assert.equal(findAll(h.render(), n => n.type === 'form').length, 0); assert.match(text(h.render()), /Intento de tarjeta guardado/); h.unmount();
});
