import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Hooks y fetch sintéticos: no hay navegador, red, credenciales ni Stripe.
const component = fileURLToPath(new URL('../client/src/components/AdminEventCardIncidents.tsx', import.meta.url));
const fakeReact = { name: 'synthetic-react', setup(b) {
  b.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'fake' }));
  b.onLoad({ filter: /.*/, namespace: 'fake' }, args => args.path === 'react' ?
    { contents: 'export const useState=(...x)=>globalThis.__incidentHooks.useState(...x); export const useRef=(...x)=>globalThis.__incidentHooks.useRef(...x); export const useEffect=(...x)=>globalThis.__incidentHooks.useEffect(...x);', loader: 'js' } :
    { contents: 'export const jsx=(type,props,key)=>({type,props:props||{},key}); export const jsxs=jsx; export const Fragment=Symbol.for("fragment");', loader: 'js' });
  b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
} };
const compiled = await build({ entryPoints: [component], bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', plugins: [fakeReact], logLevel: 'silent' });
const mod = new Module(component); mod.filename = component; mod.paths = Module._nodeModulePaths(dirname(component));
mod._compile(compiled.outputFiles[0].text, component);
const Component = mod.exports.default;

function target() {
  const listeners = new Map();
  return { addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    emit(type) { for (const fn of [...(listeners.get(type) || [])]) fn(); } };
}
function text(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join(' ');
  return text(node.props?.children);
}
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) { for (const child of node) { const found = find(child, predicate); if (found) return found; } return null; }
  if (predicate(node)) return node;
  return find(node.props?.children, predicate);
}
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const first = { ok: true, identity: { userId: 11 }, incidents: [
  { eventId: 'evt_risk', eventType: 'charge.refunded', createdAt: '2026-02-01 00:00:00', reason: 'risk_unmatched', orderId: null, paymentIntentId: 'pi_123' },
], nextCursor: { eventId: 'evt_risk', createdAt: '2026-02-01 00:00:00' } };
function setup(fetcher, props = { userId: 11 }) {
  const old = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, hooks: globalThis.__incidentHooks };
  const win = target(), doc = target(); doc.visibilityState = 'visible';
  win.setTimeout = setTimeout; win.clearTimeout = clearTimeout;
  globalThis.window = win; globalThis.document = doc; globalThis.fetch = fetcher;
  let cells = [], index = 0, dirty = true, pending = [], tree = null, mounted = true;
  const hook = {
    useState(initial) {
      const n = index++; if (!(n in cells)) cells[n] = typeof initial === 'function' ? initial() : initial;
      return [cells[n], value => { if (!mounted) return; const next = typeof value === 'function' ? value(cells[n]) : value; if (!Object.is(next, cells[n])) { cells[n] = next; dirty = true; } }];
    },
    useRef(initial) { const n = index++; if (!(n in cells)) cells[n] = { current: initial }; return cells[n]; },
    useEffect(fn, deps) {
      const n = index++, oldCell = cells[n];
      if (!oldCell || !deps || deps.some((v, i) => !Object.is(v, oldCell.deps[i]))) pending.push(() => {
        oldCell?.cleanup?.(); cells[n] = { deps, cleanup: fn() };
      });
    },
  };
  globalThis.__incidentHooks = hook;
  function render() {
    if (!mounted) return;
    dirty = false; index = 0; pending = []; tree = Component(props);
    if (typeof tree?.type === 'function') tree = tree.type(tree.props);
    for (const effect of pending) effect();
  }
  async function settle() { for (let i = 0; i < 20; i++) { if (dirty) render(); await tick(); if (!dirty) { await tick(); if (!dirty) break; } } }
  function unmount() { if (mounted) { mounted = false; for (const cell of cells) cell?.cleanup?.(); } }
  function dispose() {
    unmount();
    for (const [name, value] of Object.entries(old)) {
      const key = name === 'hooks' ? '__incidentHooks' : name;
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
  return { settle, unmount, dispose, win, doc, tree: () => tree, output: () => text(tree) };
}

test('no muestra filas hasta verificar /auth/me; paginación y opciones seguras', async () => {
  const auth = deferred(), calls = [];
  const h = setup((url, options) => {
    calls.push({ url, options });
    if (url === '/api/auth/me') return auth.promise;
    if (String(url).includes('beforeEvent=')) return Promise.resolve(json({ ok: true, identity: { userId: 11 }, incidents: [], nextCursor: null }));
    return Promise.resolve(json(first));
  });
  try {
    await h.settle(); assert.doesNotMatch(h.output(), /evt_risk|pi_123/);
    assert.equal(calls[0].options.headers['X-Expected-User-Id'], '11');
    assert.equal(calls[0].options.cache, 'no-store'); assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.redirect, 'error');
    auth.resolve(json({ ok: true, user: { id: 11, role: 'admin' } })); await h.settle();
    assert.match(h.output(), /evt_risk/); assert.match(h.output(), /pi_123/); assert.match(h.output(), /sin pedido asociado/i);
    assert.match(h.output(), /Consulta manualmente Stripe/i); assert.match(h.output(), /falta un proceso de resolución/i);
    assert.match(h.output(), /no permite concluir/i); assert.match(h.output(), /ausencia no garantiza/i);
    const next = find(h.tree(), n => n.type === 'button' && text(n) === 'Incidencias anteriores'); assert.equal(next.props.disabled, false); next.props.onClick();
    await h.settle(); assert.match(h.output(), /No hay incidencias registradas/); assert.doesNotMatch(h.output(), /evt_risk/);
    assert.ok(calls.some(c => String(c.url).includes('beforeEvent=evt_risk') && String(c.url).includes('beforeDate=')));
    assert.ok(calls.every(c => c.options.method === 'GET'));
  } finally { h.dispose(); }
});

test('cambio de sesión al volver oculta los datos y notifica 409', async () => {
  let who = 11; const errors = [];
  const h = setup(url => Promise.resolve(url === '/api/auth/me' ? json({ ok: true, user: { id: who, role: 'admin' } }) : json(first)),
    { userId: 11, onAccessError: status => errors.push(status) });
  try {
    await h.settle(); assert.match(h.output(), /evt_risk/);
    h.win.emit('blur'); await h.settle(); assert.doesNotMatch(h.output(), /evt_risk/);
    who = 13; h.win.emit('focus'); await h.settle();
    assert.doesNotMatch(h.output(), /evt_risk/); assert.match(h.output(), /identidad administradora ha cambiado/); assert.deepEqual(errors, [409]);
  } finally { h.dispose(); }
});

test('desmontar durante /auth/me ignora resultado y no llama al padre', async () => {
  const auth = deferred(), errors = [];
  const h = setup(url => url === '/api/auth/me' ? auth.promise : Promise.resolve(json(first)), { userId: 11, onAccessError: status => errors.push(status) });
  try {
    await h.settle(); assert.doesNotMatch(h.output(), /evt_risk/); h.unmount();
    auth.resolve(json({ ok: true, user: { id: 13, role: 'admin' } })); await tick(); await tick(); assert.deepEqual(errors, []);
  } finally { h.dispose(); }
});

test('respuesta maliciosa, sin sesión o tabla ausente falla sin exponer datos', async () => {
  for (const [response, status] of [[json({ ...first, incidents: [{ ...first.incidents[0], reason: '<script>secret</script>' }] }), 0], [json({}, 401), 401], [json({}, 503), 503]]) {
    const errors = []; let authCalled = false;
    const h = setup(url => { if (url === '/api/auth/me') { authCalled = true; return Promise.resolve(json({ ok: true, user: { id: 11, role: 'admin' } })); } return Promise.resolve(response); },
      { userId: 11, onAccessError: value => errors.push(value) });
    try {
      await h.settle(); assert.doesNotMatch(h.output(), /evt_risk|secret|<script>/); assert.equal(authCalled, false);
      if (status === 401) assert.deepEqual(errors, [401]);
      if (status === 503) assert.match(h.output(), /no está disponible/i);
    } finally { h.dispose(); }
  }
});

test('identidad inesperada y pérdida de rol notifican al padre sin mostrar filas', async () => {
  for (const [response, profile, expected] of [
    [json({ ...first, identity: { userId: 13 } }), null, 409],
    [json(first), { ok: true, user: { id: 11, role: 'member' } }, 403],
    [json(first), { ok: true, user: null }, 401],
  ]) {
    const errors = [];
    const h = setup(url => Promise.resolve(url === '/api/auth/me' ? json(profile) : response),
      { userId: 11, onAccessError: value => errors.push(value) });
    try { await h.settle(); assert.deepEqual(errors, [expected]); assert.doesNotMatch(h.output(), /evt_risk|pi_123/); }
    finally { h.dispose(); }
  }
});
