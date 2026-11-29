import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function json(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}
function csv(status = 200, mime = 'text/csv; charset=utf-8') {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => mime }, blob: async () => ({ synthetic: true }), json: async () => ({ error: 'Descarga denegada' }) };
}
const old = { ok: true, registrationVersion: null, comments: null, secondAssociate: null };
const disabled = { ok: true, registrationVersion: 2, comments: '', secondAssociate: { enabled: false, memberId: null, name: '', surname: '', phone: '', email: '', birthDate: null } };
const removed = { ok: true, registrationVersion: 2, comments: 'Comentario conservado', secondAssociate: { enabled: true, memberId: null, name: null, surname: null, phone: null, email: null, birthDate: null } };
const declared = { ok: true, registrationVersion: 2, comments: 'Línea uno\n<script>no ejecutar</script>\tfin', secondAssociate: { enabled: true, memberId: 9, name: '', surname: 'Apellido sintético', phone: '+34 600 111 222', email: 'persona@example.invalid', birthDate: '1984-02-29' } };
const summary = { family: { id: 5, status: 'active' }, members: [{ id: 9, name: '', relationship: 'Segundo asociado', birth_date: '1984-02-29' }], charges: [], payments: [] };
const families = [{ id: 5, name: 'Familia A', status: 'active' }, { id: 6, name: 'Familia B', status: 'active' }];

// Simula los hooks y su ciclo de efectos; todas las respuestas se inyectan en memoria.
// El primer efecto (carga ordinaria ya simulada con estado inicial) se omite.
function harness(component, initialPath, initialState, fetcher, runInitial = false) {
  const filename = fileURLToPath(new URL(`../client/src/components/${component}.tsx`, import.meta.url));
  const states = [], refs = [], effects = [], callbacks = [], calls = [], downloads = [], created = [], removed = [], revoked = [], timers = [], confirmations = [], hooks = {};
  const childStates = new Map(), modules = new Map();
  let activeStates = states;
  let stateIndex, refIndex, effectIndex, callbackIndex, pending = [], pathname = initialPath;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) {
      const i = stateIndex++;
      const store = activeStates;
      if (!(i in store)) store[i] = store === states && Object.hasOwn(initialState, i) ? initialState[i] : typeof initial === 'function' ? initial() : initial;
      return [store[i], next => { store[i] = typeof next === 'function' ? next(store[i]) : next; }];
    },
    useRef(initial) { const i = refIndex++; return refs[i] ||= { current: initial }; },
    useMemo: fn => fn(),
    useCallback(fn, deps) { const i = callbackIndex++; if (!callbacks[i] || !same(callbacks[i].deps, deps)) callbacks[i] = { fn, deps }; return callbacks[i].fn; },
    useEffect(fn, deps) { const i = effectIndex++; if ((i !== 0 || runInitial) && (!effects[i] || !same(effects[i].deps, deps))) pending.push({ i, fn, deps }); },
    useLayoutEffect(fn, deps) { react.useEffect(fn, deps); },
  };
  const URLMock = class extends URL {};
  URLMock.createObjectURL = blob => { created.push(blob); hooks.onCreateObjectURL?.(); return 'blob:synthetic-opaque'; };
  URLMock.revokeObjectURL = url => revoked.push(url);
  const doc = { body: { appendChild(link) { hooks.onAppend?.(link); } }, createElement(tag) { assert.equal(tag, 'a'); return { href: '', download: '', click() { downloads.push({ href: this.href, name: this.download }); }, remove() { removed.push(this); } }; } };
  const sandbox = {
    Error, AbortController, URL: URLMock, URLSearchParams, document: doc,
    window: { confirm: question => { confirmations.push(question); return hooks.confirm !== false; }, setTimeout: fn => { timers.push(fn); return fn; }, clearTimeout: fn => { const i = timers.indexOf(fn); if (i !== -1) timers.splice(i, 1); } },
    console: { log() { throw new Error('No deben registrarse datos'); }, error() { throw new Error('No deben registrarse datos'); }, warn() { throw new Error('No deben registrarse datos'); } },
    localStorage: new Proxy({}, { get() { throw new Error('No debe usarse localStorage'); } }),
    fetch(path, options) { calls.push({ path, options }); return fetcher(path, options, calls); },
  };
  function loadFile(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const child = { exports: {} };
    modules.set(file, child); // Como CommonJS, permite dependencias circulares.
    try {
      const extension = extname(file);
      if (extension === '.css') readFileSync(file); // Ignorar estilo, no un archivo inexistente.
      else if (extension === '.json') child.exports = JSON.parse(readFileSync(file, 'utf8'));
      else {
        const loader = { '.js': 'js', '.jsx': 'jsx', '.ts': 'ts', '.tsx': 'tsx' }[extension];
        if (!loader) throw new Error(`Extensión no admitida en el arnés: ${file}`);
        const code = transformSync(readFileSync(file, 'utf8'), { loader, format: 'cjs', jsx: 'automatic' }).code;
        vm.runInNewContext(code, { ...sandbox, module: child, exports: child.exports, require: id => loadRequire(id, file) }, { filename: file });
      }
      return child.exports;
    } catch (error) {
      modules.delete(file);
      throw error;
    }
  }
  function loadRequire(id, from) {
    if (id === 'react') return react;
    if (id === 'react-router-dom') return { useLocation: () => ({ pathname, search: '' }), Link: () => null };
    const fromRequire = createRequire(from);
    if (!id.startsWith('./') && !id.startsWith('../')) return fromRequire(id);
    const base = resolve(dirname(from), id);
    const extensions = ['', '.tsx', '.ts', '.jsx', '.js', '.json'];
    const file = [...extensions.map(extension => base + extension), ...extensions.slice(1).map(extension => resolve(base, `index${extension}`))]
      .find(candidate => existsSync(candidate) && statSync(candidate).isFile());
    // Si falta, Node genera MODULE_NOT_FOUND con el importador correcto; no se oculta.
    return loadFile(file || fromRequire.resolve(id));
  }
  const compiled = loadFile(filename);
  // El componente RSVP usa hooks propios: se monta realmente y se aísla su estado
  // del componente padre, sin sustituir validación ni manejadores por simulaciones.
  function expandAttendance(node) {
    if (Array.isArray(node)) return node.map(expandAttendance);
    if (!node || typeof node !== 'object' || !node.props) return node;
    if (node.type?.name === 'AttendanceForm') {
      const key = String(node.key);
      if (!childStates.has(key)) childStates.set(key, []);
      const savedStates = activeStates, savedIndex = stateIndex;
      activeStates = childStates.get(key); stateIndex = 0;
      try { return expandAttendance(node.type(node.props)); }
      finally { activeStates = savedStates; stateIndex = savedIndex; }
    }
    if (!Object.hasOwn(node.props, 'children')) return node;
    return require('react').cloneElement(node, undefined, expandAttendance(node.props.children));
  }
  return {
    calls, downloads, created, removed, revoked, timers, confirmations, hooks, modules,
    requireFrom(id, from = filename) { return loadRequire(id, from); },
    render() { stateIndex = refIndex = effectIndex = callbackIndex = 0; pending = []; return expandAttendance(compiled.default()); },
    commit() { const work = pending; pending = []; for (const { i, fn, deps } of work) { effects[i]?.cleanup?.(); effects[i] = { deps, cleanup: fn() }; } },
    html() { return renderToStaticMarkup(this.render()); },
    navigate(path) { pathname = path; const tree = this.render(); this.commit(); return tree; },
    unmount() { effects.forEach(effect => effect?.cleanup?.()); },
    setState(index, value) { states[index] = value; },
  };
}
function findAll(root, predicate) {
  const result = [];
  const visit = node => { if (Array.isArray(node)) return node.forEach(visit); if (!node || typeof node !== 'object') return; if (predicate(node)) result.push(node); if (node.props) visit(node.props.children); };
  visit(root); return result;
}
function text(node) { if (Array.isArray(node)) return node.map(text).join(''); if (node == null || typeof node === 'boolean') return ''; if (typeof node !== 'object') return String(node); return text(node.props?.children); }
function button(tree, label) {
  const labelled = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === label);
  const matches = labelled.length ? labelled : findAll(tree, node => node.type === 'button' && text(node).trim() === label);
  assert.equal(matches.length, 1, `botón ${label}`); return matches[0];
}
function member(path, fetcher, runInitial = false) {
  return harness('MemberArea', path, { 0: { id: 7, familyId: 5, name: 'Titular' }, 1: summary, 4: false }, async (url, options, calls) => {
    const response = await fetcher(url, options, calls);
    if (!url.endsWith('/v2') && !url.endsWith('/v3')) return response;
    return { ...response, async json() {
      const data = await response.json();
      return data.ok === true && !Object.hasOwn(data, 'identity') ? { ...data, identity: { userId: Number(options.headers['X-Expected-User-Id']), familyId: Number(options.headers['X-Expected-Family-Id']) } } : data;
    } };
  }, runInitial);
}
function admin(path, fetcher) { return harness('AdminArea', path, { 0: { id: 3, name: 'Admin' }, 2: families, 7: false }, fetcher); }
async function settle() { await turn(); await turn(); }

test('arnés: importa los componentes manuales reales y su dependencia, sin iniciar peticiones', () => {
  const unexpected = () => { throw new Error('Petición inesperada'); };
  const m = member('/socios', unexpected), a = admin('/admin', unexpected);
  const annualFile = fileURLToPath(new URL('../client/src/components/ManualAnnualStripe.tsx', import.meta.url));
  const buttonFile = fileURLToPath(new URL('../client/src/components/StripeBuyButton.tsx', import.meta.url));
  const reviewFile = fileURLToPath(new URL('../client/src/components/ManualStripeReview.tsx', import.meta.url));
  const annual = m.requireFrom('./ManualAnnualStripe');
  const buyButton = m.requireFrom('./StripeBuyButton', annualFile);
  const review = a.requireFrom('./ManualStripeReview');
  assert.equal(annual.default.name, 'ManualAnnualStripe');
  assert.equal(buyButton.default.name, 'StripeBuyButton');
  assert.equal(review.default.name, 'ManualStripeReview');
  assert.equal(m.modules.get(annualFile).exports, annual);
  assert.equal(m.modules.get(buttonFile).exports, buyButton);
  assert.equal(a.modules.get(reviewFile).exports, review);
  assert.equal(review.default({}), null); // Comportamiento real por defecto, no un stub.
  assert.equal(m.calls.length, 0); assert.equal(a.calls.length, 0);
});

test('arnés: resuelve desde cada importador y propaga fallos anidados sin cachearlos', () => {
  const h = member('/socios', () => { throw new Error('Petición inesperada'); });
  const dir = mkdtempSync(join(tmpdir(), 'registration-loader-'));
  try {
    for (const name of ['a', 'b']) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'parent.tsx'), "import value from './child'; export default value;\n");
      writeFileSync(join(dir, name, 'child.ts'), `export default '${name}';\n`);
    }
    const from = join(dir, 'entry.js');
    assert.equal(h.requireFrom('./a/parent', from).default, 'a');
    assert.equal(h.requireFrom('./b/parent', from).default, 'b');
    writeFileSync(join(dir, 'broken.tsx'), "import './missing'; export default 1;\n");
    assert.throws(() => h.requireFrom('./broken', from), error => error.code === 'MODULE_NOT_FOUND' && error.message.includes('missing'));
    assert.equal(h.modules.has(join(dir, 'broken.tsx')), false);
    assert.throws(() => h.requireFrom('./missing.css', from), error => error.code === 'MODULE_NOT_FOUND');
    writeFileSync(join(dir, 'broken.tsx'), "throw new Error('fallo sintético del módulo');\n");
    assert.throws(() => h.requireFrom('./broken', from), /fallo sintético del módulo/);
    assert.equal(h.modules.has(join(dir, 'broken.tsx')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, data, expected] of [
  ['anterior desconocida', old, ['Alta anterior', 'Se desconoce si se indicaron comentarios o un segundo asociado']],
  ['segundo no declarado', disabled, ['No se indicaron comentarios', 'se indicó que no había segundo asociado']],
  ['segundo eliminado', removed, ['Comentario conservado', 'su miembro fue eliminado', 'datos de contacto ya no están disponibles']],
  ['contacto declarado', declared, ['Apellido sintético', '+34 600 111 222', 'persona@example.invalid', '29/02/1984', 'Línea uno', '&lt;script&gt;no ejecutar&lt;/script&gt;']],
]) {
  test(`miembro: presenta correctamente el caso ${label}`, async () => {
    const h = member('/socios/familia', async () => json(data));
    h.navigate('/socios/familia'); assert.match(h.html(), /Cargando datos del alta/);
    await settle(); const html = h.html();
    for (const phrase of expected) assert.ok(html.includes(phrase), phrase);
    if (label === 'contacto declarado') { assert.match(html, /white-space:pre-wrap/); assert.match(html, /No indicado/); assert.doesNotMatch(html, /<script>/); }
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/member/registration-details/v2');
    assert.equal(h.calls[0].options.cache, 'no-store'); assert.equal(h.calls[0].options.credentials, 'same-origin');
    assert.equal(h.calls[0].options.headers['X-Expected-User-Id'], '7'); assert.equal(h.calls[0].options.headers['X-Expected-Family-Id'], '5');
    h.unmount();
  });
}

test('miembro: carga solo en familia, descarta respuestas tardías al salir y al cambiar la familia', async () => {
  const requests = [];
  const h = member('/socios', path => { assert.equal(path, '/api/member/registration-details/v2'); const item = deferred(); requests.push(item); return item.promise; });
  h.navigate('/socios'); assert.equal(h.calls.length, 0);
  h.navigate('/socios/familia'); assert.equal(h.calls.length, 1);
  h.navigate('/socios/perfil'); requests[0].resolve(json(declared)); await settle();
  assert.doesNotMatch(h.html(), /Apellido sintético/);
  h.navigate('/socios/familia'); assert.equal(h.calls.length, 2);
  h.setState(0, { id: 7, familyId: 6, name: 'Titular' }); h.setState(1, { ...summary, family: { id: 6, status: 'active' } }); h.navigate('/socios/familia');
  assert.equal(h.calls.length, 3); requests[1].resolve(json(declared)); await settle();
  assert.doesNotMatch(h.html(), /Apellido sintético/); assert.match(h.html(), /Cargando datos del alta/);
  requests[2].resolve(json(old)); await settle(); assert.match(h.html(), /Alta anterior/);
  assert.ok(h.calls.every(call => call.path === '/api/member/registration-details/v2'));
  h.unmount();
});

test('miembro: fallo de servicio, reintento y respuesta incompleta no muestran datos previos', async () => {
  const replies = [json(declared), json({ error: 'Fallo sintético' }, 500), json({ ok: true, registrationVersion: 2, comments: 'no debe mostrarse', secondAssociate: {} }), json(disabled)];
  const h = member('/socios/familia', async () => replies.shift());
  h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /Apellido sintético/);
  h.navigate('/socios'); h.navigate('/socios/familia'); await settle();
  assert.match(h.html(), /Fallo sintético/); assert.match(h.html(), /Unidad familiar/); assert.doesNotMatch(h.html(), /Apellido sintético/);
  button(h.render(), 'Reintentar').props.onClick(); h.navigate('/socios/familia'); await settle();
  assert.match(h.html(), /respuesta de datos del alta está incompleta/i); assert.doesNotMatch(h.html(), /no debe mostrarse/);
  button(h.render(), 'Reintentar').props.onClick(); h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /no había segundo asociado/);
  h.unmount();
});

test('miembro: un segundo asociado declarado sin datos no se confunde con ausencia o eliminación', async () => {
  const blank = { ok: true, registrationVersion: 2, comments: '', secondAssociate: { enabled: true, memberId: 11, name: '', surname: '', phone: '', email: '', birthDate: null } };
  const h = member('/socios/familia', async () => json(blank)); h.navigate('/socios/familia'); await settle();
  const html = h.html(); assert.match(html, /Datos de contacto declarados/); assert.match(html, /No indicados/); assert.match(html, /No registrada/);
  assert.doesNotMatch(html, /no había segundo asociado|su miembro fue eliminado/);
  h.unmount();
});

test('miembro: un fallo de red conserva la lista y puede reintentarse', async () => {
  let calls = 0;
  const h = member('/socios/familia', async () => { if (!calls++) throw new Error('red sintética'); return json(disabled); });
  h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /No se ha podido conectar con el servidor/); assert.match(h.html(), /Unidad familiar/);
  button(h.render(), 'Reintentar').props.onClick(); h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /no había segundo asociado/);
  h.unmount();
});

test('miembro: al cerrar sesión descarta los datos privados y las respuestas pendientes', async () => {
  const pending = deferred(), logout = deferred();
  const h = member('/socios/familia', path => path === '/api/auth/logout' ? logout.promise : pending.promise);
  h.navigate('/socios/familia'); h.render().props.onLogout(); pending.resolve(json(declared)); await settle();
  assert.doesNotMatch(h.html(), /Apellido sintético/);
  logout.resolve(json({ ok: true })); await settle(); h.navigate('/socios/familia'); assert.doesNotMatch(h.html(), /Apellido sintético/);
  h.unmount();
});

test('miembro: al eliminar al segundo asociado invalida y vuelve a consultar sus datos', async () => {
  let details = 0; const deletion = deferred();
  const h = member('/socios/familia', async (path, opts) => {
    if (path === '/api/member/registration-details/v2') return json(details++ ? removed : declared);
    if (path === '/api/member/members/9/v2' && opts.method === 'DELETE') return deletion.promise;
    if (path === '/api/member/summary/v2') return json({ ok: true, ...summary, members: [] });
    throw new Error('Ruta inesperada');
  });
  h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /Apellido sintético/);
  button(h.render(), 'Eliminar a Nombre no indicado · ID 9').props.onClick();
  assert.doesNotMatch(h.html(), /Apellido sintético/); assert.match(h.html(), /Cargando datos del alta/);
  deletion.resolve(json({ ok: true })); await settle(); h.navigate('/socios/familia'); await settle();
  assert.match(h.html(), /su miembro fue eliminado/); assert.equal(details, 2);
  h.unmount();
});

test('miembro: al actualizar una fecha deja de mostrar la anterior y recarga la fecha actual', async () => {
  let details = 0; const update = deferred();
  const updated = { ...declared, secondAssociate: { ...declared.secondAssociate, birthDate: '1990-07-08' } };
  const h = member('/socios/familia', async (path, opts) => {
    if (path === '/api/member/registration-details/v2') return json(details++ ? updated : declared);
    if (path === '/api/member/members/9/birth-date/v2' && opts.method === 'PUT') return update.promise;
    if (path === '/api/member/summary/v2') return json({ ok: true, ...summary, members: [{ ...summary.members[0], birth_date: '1990-07-08' }] });
    throw new Error('Ruta inesperada');
  });
  h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /29\/02\/1984/);
  button(h.render(), 'Editar fecha de nacimiento de Nombre no indicado · ID 9').props.onClick();
  let tree = h.render();
  const form = findAll(tree, node => node.type === 'form' && node.props['aria-label'] === 'Editar fecha de nacimiento de Nombre no indicado · ID 9')[0];
  findAll(form, node => node.type === 'input' && node.props.type === 'date')[0].props.onChange({ target: { value: '1990-07-08' } });
  tree = h.render(); findAll(tree, node => node.type === 'form' && node.props['aria-label'] === 'Editar fecha de nacimiento de Nombre no indicado · ID 9')[0].props.onSubmit({ preventDefault() {} });
  assert.match(h.html(), /Cargando datos del alta/);
  update.resolve(json({ ok: true })); await settle(); h.navigate('/socios/familia'); await settle();
  assert.match(h.html(), /08\/07\/1990/); assert.doesNotMatch(h.html(), /29\/02\/1984/); assert.equal(details, 2);
  h.unmount();
});

for (const status of [401, 403, 409]) {
  test(`miembro: un ${status} en detalle invalida tanto el detalle previo como la vista`, async () => {
    let count = 0;
    const h = member('/socios/familia', async () => count++ ? json({ ok: false, error: 'Sesión cambiada: recarga la página' }, status) : json(declared));
    h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /Apellido sintético/);
    h.navigate('/socios'); h.navigate('/socios/familia'); await settle();
    const html = h.html(); assert.doesNotMatch(html, /Apellido sintético|Unidad familiar|persona@example.invalid/);
    assert.match(html, /Sesión cambiada/);
    assert.ok(h.calls.every(call => call.path === '/api/member/registration-details/v2'));
    h.unmount();
  });
}

test('miembro: identidad incorrecta o ausente nunca se presenta y un servidor antiguo no provoca fallback', async () => {
  for (const response of [
    json({ ...declared, identity: { userId: 8, familyId: 6 }, comments: 'SECRETO B' }),
    json({ ...declared, identity: null, comments: 'SECRETO B' }),
  ]) {
    const h = member('/socios/familia', async () => response);
    h.navigate('/socios/familia'); await settle();
    assert.doesNotMatch(h.html(), /SECRETO B|Apellido sintético|Unidad familiar/);
    assert.match(h.html(), /sesión, cuenta o familia ha cambiado/i); h.unmount();
  }
  const h = member('/socios/familia', async () => json({ error: 'No existe v2' }, 404));
  h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /No existe v2/);
  assert.deepEqual(h.calls.map(c => c.path), ['/api/member/registration-details/v2']); h.unmount();
});

test('carga inicial: cambio de cookie entre auth/me y resumen no muestra datos de B bajo A', async () => {
  const auth = deferred(); let cookie = 'A';
  const h = member('/socios', path => {
    if (path === '/api/auth/me') return auth.promise;
    if (path === '/api/member/summary/v2') return json({ ok: true, identity: { userId: 8, familyId: 6 }, family: { id: 6, address: 'DIRECCION B' }, members: [{ name: 'SECRETO B' }], charges: [], payments: [] });
    throw new Error(`Ruta inesperada con cookie ${cookie}: ${path}`);
  }, true);
  h.navigate('/socios'); cookie = 'B';
  auth.resolve(json({ ok: true, user: { id: 7, familyId: 5, name: 'Titular A' }, family: { id: 5 } }));
  await settle(); const html = h.html();
  assert.doesNotMatch(html, /Titular A|SECRETO B|DIRECCION B/); assert.match(html, /sesión, cuenta o familia ha cambiado/i);
  assert.deepEqual(h.calls.map(c => c.path), ['/api/auth/me', '/api/member/summary/v2']);
  assert.equal(h.calls[1].options.headers['X-Expected-User-Id'], '7'); assert.equal(h.calls[1].options.headers['X-Expected-Family-Id'], '5');
  h.unmount();
});

test('carga inicial: cambio de cookie tras el resumen no muestra los eventos familiares de B bajo A', async () => {
  const h = member('/socios', async path => {
    if (path === '/api/auth/me') return json({ ok: true, user: { id: 7, familyId: 5, name: 'Titular A' }, family: { id: 5 } });
    if (path === '/api/member/summary/v2') return json({ ok: true, ...summary });
    if (path === '/api/member/events/v2') return json({ ok: true, identity: { userId: 8, familyId: 6 }, events: [{ title: 'EVENTO SECRETO B', rsvp: true }] });
    throw new Error(`Ruta inesperada: ${path}`);
  }, true);
  h.navigate('/socios'); await settle(); const html = h.html();
  assert.doesNotMatch(html, /Titular A|EVENTO SECRETO B|Unidad familiar/); assert.match(html, /sesión, cuenta o familia ha cambiado/i);
  assert.deepEqual(h.calls.map(c => c.path), ['/api/auth/me', '/api/member/summary/v2', '/api/member/events/v2']); h.unmount();
});

for (const operation of ['añadir miembro', 'añadir fecha', 'eliminar fecha', 'eliminar miembro']) {
  test(`respuesta perdida tras commit: ${operation} invalida ambas fuentes y prohíbe repetir sin revisar`, async () => {
    let committed = false, mutations = 0;
    const h = member('/socios/familia', async (path, opts) => {
      if (path === '/api/member/registration-details/v2') return json(declared);
      if (opts.method && opts.method !== 'GET') { committed = true; mutations++; throw new Error('respuesta perdida tras commit sintético'); }
      throw new Error('No debe recargarse automáticamente una sola fuente');
    });
    h.navigate('/socios/familia'); await settle(); assert.match(h.html(), /Apellido sintético/);
    let tree = h.render();
    if (operation === 'añadir miembro') {
      const form = findAll(tree, n => n.type === 'form' && text(n).includes('Añadir a mi familia'))[0];
      findAll(form, n => n.type === 'input')[0].props.onChange({ target: { value: 'Nuevo sintético' } });
      tree = h.render(); findAll(tree, n => n.type === 'form' && text(n).includes('Añadir a mi familia'))[0].props.onSubmit({ preventDefault() {} });
    } else if (operation === 'añadir fecha') {
      button(tree, 'Editar fecha de nacimiento de Nombre no indicado · ID 9').props.onClick(); tree = h.render();
      let form = findAll(tree, n => n.type === 'form' && n.props['aria-label'] === 'Editar fecha de nacimiento de Nombre no indicado · ID 9')[0];
      findAll(form, n => n.type === 'input')[0].props.onChange({ target: { value: '1991-01-02' } });
      tree = h.render(); form = findAll(tree, n => n.type === 'form' && n.props['aria-label'] === 'Editar fecha de nacimiento de Nombre no indicado · ID 9')[0];
      form.props.onSubmit({ preventDefault() {} });
    } else if (operation === 'eliminar fecha') button(tree, 'Eliminar fecha de nacimiento de Nombre no indicado · ID 9').props.onClick();
    else button(tree, 'Eliminar a Nombre no indicado · ID 9').props.onClick();
    await settle(); const html = h.html();
    assert.equal(committed, true); assert.equal(mutations, 1);
    assert.match(html, /operación podría haberse realizado/i); assert.match(html, /antes de repetirla/i); assert.match(html, /Recargar y revisar/);
    assert.doesNotMatch(html, /Apellido sintético|Unidad familiar|Añadir a mi familia|29\/02\/1984/);
    assert.equal(h.calls.filter(c => c.path === '/api/member/summary/v2').length, 0);
    h.unmount();
  });
}

test('fallo al actualizar resumen después del éxito también invalida ambos datos', async () => {
  const h = member('/socios/familia', async (path, opts) => {
    if (path === '/api/member/registration-details/v2') return json(declared);
    if (opts.method === 'DELETE') return json({ ok: true });
    if (path === '/api/member/summary/v2') throw new Error('resumen perdido');
    throw new Error('Ruta inesperada');
  });
  h.navigate('/socios/familia'); await settle(); button(h.render(), 'Eliminar a Nombre no indicado · ID 9').props.onClick();
  await settle(); assert.match(h.html(), /operación podría haberse realizado/i); assert.doesNotMatch(h.html(), /Apellido sintético|Unidad familiar/);
  assert.equal(h.calls.filter(c => c.path === '/api/member/registration-details/v2').length, 1); h.unmount();
});

test('sesión caducada al confirmar el resumen mantiene la advertencia de posible commit', async () => {
  const h = member('/socios/familia', async (path, opts) => {
    if (path === '/api/member/registration-details/v2') return json(declared);
    if (opts.method === 'DELETE') return json({ ok: true });
    if (path === '/api/member/summary/v2') return json({ ok: false, error: 'Debes iniciar sesión.' }, 401);
    throw new Error('Ruta inesperada');
  });
  h.navigate('/socios/familia'); await settle(); button(h.render(), 'Eliminar a Nombre no indicado · ID 9').props.onClick();
  await settle(); const html = h.html();
  assert.match(html, /Debes iniciar sesión/); assert.match(html, /operación podría haberse realizado/i); assert.match(html, /antes de repetirla/i);
  assert.doesNotMatch(html, /Apellido sintético|Unidad familiar/); h.unmount();
});

test('una sesión cambiada durante una mutación pendiente advierte del posible commit y descarta respuestas tardías', async () => {
  const deletion = deferred(); let details = 0;
  const h = member('/socios/familia', async (path, opts) => {
    if (path === '/api/member/registration-details/v2') return details++ ? json({ ok: false, error: 'Sesión cambiada' }, 409) : json(declared);
    if (opts.method === 'DELETE') return deletion.promise;
    throw new Error('No debe recargarse el resumen');
  });
  h.navigate('/socios/familia'); await settle(); button(h.render(), 'Eliminar a Nombre no indicado · ID 9').props.onClick();
  h.navigate('/socios'); h.navigate('/socios/familia'); await settle();
  assert.match(h.html(), /Sesión cambiada/); assert.match(h.html(), /operación podría haberse realizado/i);
  deletion.resolve(json({ ok: true })); await settle();
  assert.match(h.html(), /antes de repetirla/i); assert.doesNotMatch(h.html(), /Apellido sintético|Unidad familiar/);
  assert.equal(h.calls.filter(c => c.path === '/api/member/summary/v2').length, 0); h.unmount();
});

test('admin: selección rápida, fallos, reintento y cierre nunca mezclan familias', async () => {
  const pending = [];
  const h = admin('/admin/socios', path => { const req = deferred(); pending.push({ path, ...req }); return req.promise; });
  h.navigate('/admin/socios'); assert.equal(h.calls.length, 0);
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick();
  assert.match(h.html(), /Cargando datos del alta/);
  button(h.render(), 'Ver datos del alta de Familia B, familia 6').props.onClick();
  assert.deepEqual(pending.map(x => x.path), ['/api/admin/families/5/registration-details', '/api/admin/families/6/registration-details']);
  pending[0].resolve(json(declared)); await settle(); assert.doesNotMatch(h.html(), /Apellido sintético/);
  pending[1].resolve(json(removed)); await settle(); assert.match(h.html(), /su miembro fue eliminado/); assert.match(h.html(), /FAMILIA #6/);
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick(); assert.doesNotMatch(h.html(), /Comentario conservado/);
  pending[2].resolve(json({ error: 'Fallo sintético' }, 500)); await settle(); assert.match(h.html(), /Fallo sintético/); assert.match(h.html(), /Familia B/); assert.doesNotMatch(h.html(), /Comentario conservado/);
  button(h.render(), 'Reintentar').props.onClick(); assert.match(h.html(), /Cargando datos del alta/);
  pending[3].resolve(json(old)); await settle(); assert.match(h.html(), /Alta anterior/);
  button(h.render(), 'Cerrar datos del alta').props.onClick(); assert.doesNotMatch(h.html(), /Alta anterior/);
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick(); h.navigate('/admin/configuracion');
  pending[4].resolve(json(declared)); await settle(); h.navigate('/admin/socios'); assert.doesNotMatch(h.html(), /Apellido sintético/);
  assert.ok(h.calls.every(call => call.options.cache === 'no-store' && call.options.credentials === 'same-origin'));
  h.unmount();
});

test('admin: cerrar una consulta pendiente impide mostrar su resultado tardío', async () => {
  const pending = deferred();
  const h = admin('/admin/socios', () => pending.promise); h.navigate('/admin/socios');
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick();
  button(h.render(), 'Cerrar datos del alta').props.onClick();
  pending.resolve(json(declared)); await settle();
  assert.doesNotMatch(h.html(), /Apellido sintético/); assert.doesNotMatch(h.html(), /family-registration-panel/);
  h.unmount();
});

test('admin: cerrar sesión limpia los datos del alta y descarta respuestas pendientes', async () => {
  const pending = deferred(); const logout = deferred();
  const h = admin('/admin/socios', path => path === '/api/auth/logout' ? logout.promise : pending.promise); h.navigate('/admin/socios');
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick();
  h.render().props.onLogout(); pending.resolve(json(declared)); await settle();
  assert.doesNotMatch(h.html(), /Apellido sintético|family-registration-panel/);
  logout.resolve(json({ ok: true })); await settle(); h.unmount();
});

test('admin: se distinguen ausencia declarada, datos disponibles y respuesta inválida', async () => {
  const replies = [json(disabled), json(declared), json({ ok: true, registrationVersion: 2, comments: '', secondAssociate: { enabled: true } })];
  const h = admin('/admin/socios', async () => replies.shift()); h.navigate('/admin/socios');
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick(); await settle(); assert.match(h.html(), /no había segundo asociado/);
  button(h.render(), 'Ver datos del alta de Familia B, familia 6').props.onClick(); await settle(); assert.match(h.html(), /Apellido sintético/);
  button(h.render(), 'Ver datos del alta de Familia A, familia 5').props.onClick(); await settle();
  assert.match(h.html(), /respuesta de datos del alta está incompleta/i); assert.doesNotMatch(h.html(), /Apellido sintético/); assert.match(h.html(), /Familia B/);
  h.unmount();
});

test('admin: descarga ambos CSV por petición autenticada, limita su conservación y muestra errores', async () => {
  const replies = [csv(), csv(), csv(403), csv(200, 'text/html')];
  const h = admin('/admin/configuracion', async () => replies.shift()); h.navigate('/admin/configuracion'); assert.equal(h.calls.length, 0);
  assert.match(h.html(), /Restringe su acceso y conservación/);
  button(h.render(), 'Comentarios del alta').props.onClick(); await settle();
  button(h.render(), 'Contactos del segundo asociado').props.onClick(); await settle();
  assert.deepEqual(h.calls.map(call => call.path), ['/api/admin/export/registration-comments', '/api/admin/export/member-contacts']);
  assert.ok(h.calls.every(call => call.options.cache === 'no-store' && call.options.credentials === 'same-origin'));
  assert.deepEqual(h.downloads.map(x => x.name), ['comentarios-alta.csv', 'contactos-segundo-asociado.csv']);
  assert.ok(h.downloads.every(x => x.href === 'blob:synthetic-opaque'));
  h.timers.splice(0).forEach(fn => fn()); assert.deepEqual(h.revoked, ['blob:synthetic-opaque', 'blob:synthetic-opaque']);
  button(h.render(), 'Comentarios del alta').props.onClick(); await settle(); assert.match(h.html(), /Descarga denegada/); assert.equal(h.downloads.length, 2);
  button(h.render(), 'Contactos del segundo asociado').props.onClick(); await settle(); assert.match(h.html(), /no ha devuelto un CSV válido/); assert.equal(h.downloads.length, 2);
  h.unmount();
});

for (const phase of ['fetch', 'blob']) {
  for (const exit of ['logout', 'ruta', 'desmontaje', 'identidad']) {
    test(`admin: ${exit} invalida el CSV con ${phase} pendiente aunque la respuesta ignore el aborto`, async () => {
      const fetchPending = deferred(), blobPending = deferred(), logout = deferred();
      let blobCalled = false;
      const response = { ...csv(), blob: () => { blobCalled = true; return blobPending.promise; } };
      const h = admin('/admin/configuracion', path => {
        if (path === '/api/auth/logout') return logout.promise;
        return phase === 'fetch' ? fetchPending.promise : Promise.resolve(response);
      });
      h.navigate('/admin/configuracion');
      const staleButton = button(h.render(), 'Comentarios del alta');
      staleButton.props.onClick();
      const signal = h.calls[0].options.signal;
      assert.ok(signal); assert.equal(signal.aborted, false);
      if (phase === 'blob') { await settle(); assert.equal(blobCalled, true); }
      if (exit === 'logout') {
        h.render().props.onLogout();
        staleButton.props.onClick();
        assert.equal(h.calls.filter(call => call.path.startsWith('/api/admin/export/')).length, 1, 'sin nueva descarga mientras se cierra sesión');
      } else if (exit === 'ruta') {
        h.navigate('/admin/socios');
        staleButton.props.onClick();
        assert.equal(h.calls.length, 1, 'un manejador obsoleto no puede descargar desde otra pantalla');
      } else if (exit === 'desmontaje') h.unmount();
      else { h.setState(0, { id: 99, name: 'Otra identidad sintética' }); h.navigate('/admin/configuracion'); staleButton.props.onClick(); assert.equal(h.calls.length, 1); }
      assert.equal(signal.aborted, true);
      if (phase === 'fetch') fetchPending.resolve(csv());
      else blobPending.resolve({ synthetic: true });
      await settle();
      assert.equal(h.created.length, 0); assert.equal(h.downloads.length, 0); assert.equal(h.timers.length, 0);
      if (exit !== 'desmontaje') {
        if (exit === 'ruta') h.navigate('/admin/configuracion');
        assert.doesNotMatch(h.html(), /Descarga denegada|No se ha podido conectar|Descargando…/);
        if (exit === 'logout') { logout.resolve(json({ ok: true })); await settle(); }
        h.unmount();
      }
    });
  }
}

test('admin: errores tardíos no aparecen ni terminan una descarga nueva tras volver a configuración', async () => {
  const first = deferred(), second = deferred();
  const h = admin('/admin/configuracion', () => h.calls.length === 1 ? first.promise : second.promise);
  h.navigate('/admin/configuracion'); button(h.render(), 'Comentarios del alta').props.onClick();
  h.navigate('/admin/socios'); h.navigate('/admin/configuracion');
  button(h.render(), 'Contactos del segundo asociado').props.onClick();
  first.reject(new Error('error privado obsoleto')); await settle();
  assert.match(h.html(), /Descargando…/); assert.doesNotMatch(h.html(), /error privado obsoleto|No se ha podido conectar/);
  second.resolve(csv()); await settle();
  assert.deepEqual(h.downloads.map(download => download.name), ['contactos-segundo-asociado.csv']);
  assert.doesNotMatch(h.html(), /Descargando…/); h.unmount();
  assert.deepEqual(h.revoked, ['blob:synthetic-opaque']); assert.equal(h.timers.length, 0);
});

test('admin: navegar durante la creación o inserción del enlace impide el clic y libera recursos', async () => {
  for (const phase of ['onCreateObjectURL', 'onAppend']) {
    const h = admin('/admin/configuracion', async () => csv()); h.navigate('/admin/configuracion');
    h.hooks[phase] = () => h.navigate('/admin/socios');
    button(h.render(), 'Comentarios del alta').props.onClick(); await settle();
    assert.equal(h.created.length, 1); assert.equal(h.downloads.length, 0);
    assert.deepEqual(h.revoked, ['blob:synthetic-opaque']); assert.equal(h.timers.length, 0);
    assert.equal(h.removed.length, phase === 'onAppend' ? 1 : 0);
    h.unmount();
  }
});

test('admin: la respuesta de error y un fallo de red activos siguen siendo visibles y permiten reintentar', async () => {
  const replies = [Promise.reject(new Error('fallo de red')), Promise.resolve(csv(403)), Promise.resolve(csv())];
  // La promesa rechazada ya está asociada al fetch antes de que termine el turno.
  const h = admin('/admin/configuracion', () => replies.shift()); h.navigate('/admin/configuracion');
  button(h.render(), 'Comentarios del alta').props.onClick(); await settle();
  assert.match(h.html(), /No se ha podido conectar con el servidor/);
  button(h.render(), 'Comentarios del alta').props.onClick(); await settle();
  assert.match(h.html(), /Descarga denegada/);
  button(h.render(), 'Comentarios del alta').props.onClick(); await settle();
  assert.doesNotMatch(h.html(), /Descarga denegada/); assert.equal(h.downloads.length, 1); h.unmount();
});

test('admin: el aviso y la confirmación describen los datos v2 sin fusionarlos automáticamente', async () => {
  const candidate = { userId: 21, userName: 'Cuenta sintética', email: 'cuenta@example.invalid', familyId: 10, address: 'Origen sintético' };
  const h = admin('/admin/socios', async (path, options) => {
    if (path === '/api/admin/link-candidates') return json({ candidates: [candidate] });
    if (path === '/api/admin/families/5/link-user') return json({ ok: true });
    if (path === '/api/admin/families') return json({ families });
    if (path === '/api/admin/overview') return json({ counts: {} });
    throw new Error(`Petición inesperada: ${path} ${options?.method || 'GET'}`);
  });
  h.navigate('/admin/socios');
  const heading = findAll(h.render(), node => node.type?.name === 'Heading')[0];
  button(heading.props.aside, 'Vincular cuenta existente').props.onClick(); await settle();
  const verifyWarning = warning => {
    for (const phrase of [/alta v2/i, /comentarios/i, /contacto del segundo asociado/i, /hijos/i, /fechas de nacimiento/i, /familia provisional inactiva/i, /no se trasladan ni se fusionan automáticamente/i, /revisa manualmente ambas familias/i]) assert.match(warning, phrase);
  };
  verifyWarning(h.html());
  let form = findAll(h.render(), node => node.type === 'form' && text(node).includes('Revisar y vincular'))[0];
  assert.ok(form);
  let selects = findAll(form, node => node.type === 'select');
  selects[0].props.onChange({ target: { value: '21' } });
  form = findAll(h.render(), node => node.type === 'form' && text(node).includes('Revisar y vincular'))[0];
  selects = findAll(form, node => node.type === 'select'); selects[1].props.onChange({ target: { value: '5' } });
  form = findAll(h.render(), node => node.type === 'form' && text(node).includes('Revisar y vincular'))[0];
  h.hooks.confirm = false; form.props.onSubmit({ preventDefault() {} });
  assert.equal(h.confirmations.length, 1); verifyWarning(h.confirmations[0]);
  assert.match(h.confirmations[0], /solicitud familiar #10/); assert.match(h.confirmations[0], /familia histórica #5/);
  assert.equal(h.calls.filter(call => call.options?.method === 'POST').length, 0);
  h.hooks.confirm = true; form.props.onSubmit({ preventDefault() {} }); await settle();
  const posts = h.calls.filter(call => call.options?.method === 'POST');
  assert.equal(posts.length, 1); assert.equal(posts[0].path, '/api/admin/families/5/link-user');
  assert.deepEqual(JSON.parse(posts[0].options.body), { userId: 21 });
  h.unmount();
});

// Perfil conserva v2; RSVP declara cantidades por v3 y confirma ambas lecturas.
const actionProfile = { name: '  Nombre Nuevo  ', email: ' NUEVO@EXAMPLE.INVALID ', phone: ' 600 ', address: ' Calle nueva ' };
const actionUser = { id: 7, familyId: 5, role: 'member', name: 'Nombre Nuevo', email: 'nuevo@example.invalid' };
const actionSummary = { ok: true, ...summary, family: { id: 5, status: 'active', phone: '600', address: 'Calle nueva' } };
const actionEvent = { id: 42, title: 'Encuentro sintético', starts_at: '2099-01-01 19:00:00', rsvp: false };
const actionDetails = { adultQty: 1, childQty: 0, guestQty: 2 };
const attendancePath = '/api/member/events/rsvps/v3';
const attendanceResponse = (attending, details = attending ? actionDetails : null) => ({ ok: true, memberLimit: 1, rsvps: [{ eventId: 42, attending, details }] });
async function actionHarness(operation, fetcher) {
  const isProfile = operation === 'perfil';
  let initialAttendance = !isProfile;
  const h = member(isProfile ? '/socios/perfil' : '/socios/eventos', (path, options, calls) => {
    if (path === attendancePath && initialAttendance) { initialAttendance = false; return json(attendanceResponse(operation === 'desconfirmar')); }
    return fetcher(path, options, calls);
  });
  h.setState(12, actionProfile);
  h.setState(2, [{ ...actionEvent, rsvp: operation === 'desconfirmar' }]);
  h.navigate(isProfile ? '/socios/perfil' : '/socios/eventos');
  if (!isProfile) {
    await settle();
    assert.deepEqual(h.calls.map(call => call.path), [attendancePath]);
    assert.ok(h.calls[0].options.cache === 'no-store' && h.calls[0].options.credentials === 'same-origin');
    assert.equal(h.calls[0].options.headers['X-Expected-User-Id'], '7');
    assert.equal(h.calls[0].options.headers['X-Expected-Family-Id'], '5');
    h.calls.length = 0;
  }
  return h;
}
function startAction(h, operation) {
  let tree = h.render();
  let trigger;
  if (operation === 'perfil') {
    const form = findAll(tree, node => node.type === 'form' && text(node).includes('Guardar cambios'))[0];
    assert.ok(form); trigger = () => form.props.onSubmit({ preventDefault() {} });
  } else if (operation === 'confirmar') {
    const getForm = () => findAll(h.render(), node => node.type === 'form' && node.props['aria-label'] === 'Asistencia para Encuentro sintético')[0];
    assert.ok(getForm());
    for (const [index, value] of ['1', '0', '2'].entries()) {
      const inputs = findAll(getForm(), node => node.type === 'input' && node.props.type === 'number');
      assert.equal(inputs.length, 3); inputs[index].props.onChange({ target: { value } });
    }
    const form = getForm();
    trigger = () => form.props.onSubmit({ preventDefault() {} });
  } else {
    const cancel = button(tree, 'Cancelar asistencia');
    trigger = () => cancel.props.onClick();
  }
  trigger();
  return trigger;
}
const actionPath = operation => operation === 'perfil' ? '/api/member/profile/v2' : '/api/member/events/42/rsvp/v3';
const confirmedAction = operation => operation === 'perfil' ? json({ ok: true, user: actionUser }) : json({ ok: true, attending: operation === 'confirmar', details: operation === 'confirmar' ? actionDetails : null });
const confirmedRead = (operation, path) => operation === 'perfil' ? json(actionSummary) : path === attendancePath ? json(attendanceResponse(operation === 'confirmar')) : json({ ok: true, events: [{ ...actionEvent, rsvp: operation === 'confirmar' }] });
const actionSuccess = /Tus datos se han actualizado|Tu asistencia se ha confirmado|Tu asistencia se ha cancelado|Declaración de asistencia guardada|Declaración de asistencia cancelada/;

for (const operation of ['perfil', 'confirmar', 'desconfirmar']) {
  test(`${operation}: éxito solo tras la mutación y todas sus lecturas de confirmación`, async () => {
    const confirmation = deferred();
    const finalRead = operation === 'perfil' ? '/api/member/summary/v2' : attendancePath;
    const h = await actionHarness(operation, async (path, opts) => {
      if (path === actionPath(operation)) return confirmedAction(operation);
      if (path === finalRead) return confirmation.promise;
      if (path === (operation === 'perfil' ? '/api/member/summary/v2' : '/api/member/events/v2') || (operation !== 'perfil' && path === attendancePath)) return confirmedRead(operation, path);
      throw new Error(`Ruta inesperada: ${path}`);
    });
    const repeat = startAction(h, operation);
    if (operation !== 'perfil') { repeat(); assert.equal(h.calls.filter(c => c.path === actionPath(operation)).length, 1, 'doble clic no envía otra mutación'); }
    await settle();
    assert.equal(h.calls.at(-1).path, finalRead); assert.doesNotMatch(h.html(), actionSuccess);
    confirmation.resolve(confirmedRead(operation, finalRead)); await settle();
    assert.deepEqual(h.calls.map(c => c.path), operation === 'perfil' ? [actionPath(operation), '/api/member/summary/v2'] : [actionPath(operation), '/api/member/events/v2', attendancePath]);
    assert.ok(h.calls.every(c => c.options.cache === 'no-store' && c.options.credentials === 'same-origin' && c.options.headers['X-Expected-User-Id'] === '7' && c.options.headers['X-Expected-Family-Id'] === '5'));
    if (operation !== 'perfil') {
      assert.equal(h.calls[0].options.method, 'POST');
      assert.deepEqual(JSON.parse(h.calls[0].options.body), operation === 'confirmar' ? { attending: true, ...actionDetails } : { attending: false });
    }
    const html = h.html();
    assert.match(html, operation === 'perfil' ? /Tus datos se han actualizado/ : operation === 'confirmar' ? /Declaración de asistencia guardada\. No reserva plaza ni acredita un pago/ : /Declaración de asistencia cancelada/);
    if (operation === 'perfil') { assert.match(html, /Nombre Nuevo/); assert.match(html, /nuevo@example.invalid/); }
    h.unmount();
  });
  for (const failure of ['404', 'red', 'identidad', 'lectura', ...(operation === 'perfil' ? [] : ['lectura desglose']), 'resultado']) {
    test(`${operation}: ${failure} invalida la vista y advierte de una posible operación aplicada`, async () => {
      const h = await actionHarness(operation, async path => {
        if (path === actionPath(operation)) {
          if (failure === '404') return json({ ok: false, error: 'Servidor antiguo' }, 404);
          if (failure === 'red') throw new Error('respuesta perdida tras commit');
          if (failure === 'identidad') return json({ ok: true, identity: { userId: 8, familyId: 6 }, user: actionUser });
          return confirmedAction(operation);
        }
        if (failure === 'lectura') throw new Error('respuesta de confirmación perdida');
        if (failure === 'lectura desglose' && path === attendancePath) throw new Error('respuesta de desglose perdida');
        if (failure === 'resultado' && operation === 'perfil') return json({ ...actionSummary, family: { ...actionSummary.family, phone: 'incorrecto' } });
        if (failure === 'resultado' && path === attendancePath) return json(attendanceResponse(operation !== 'confirmar'));
        if (operation !== 'perfil' && [attendancePath, '/api/member/events/v2'].includes(path)) return confirmedRead(operation, path);
        throw new Error(`No debe llamarse ${path}`);
      });
      startAction(h, operation); await settle();
      const html = h.html(); assert.match(html, /operación podría haberse realizado/i); assert.match(html, /antes de repetirla/i); assert.match(html, /Recargar y revisar/);
      assert.doesNotMatch(html, actionSuccess); assert.doesNotMatch(html, /Encuentro sintético|Guardar cambios/);
      assert.ok(!h.calls.some(c => c.path === '/api/member/profile' || c.path === '/api/member/events/42/rsvp' || c.path === '/api/member/events/42/rsvp/v2'));
      if (failure === '404') assert.deepEqual(h.calls.map(c => c.path), [actionPath(operation)]);
      h.unmount();
    });
  }
  for (const phase of ['mutación', 'lectura', ...(operation === 'perfil' ? [] : ['lectura desglose'])]) {
    test(`${operation}: logout con ${phase} pendiente oculta la vista e impide el éxito tardío`, async () => {
      const pending = deferred(), logout = deferred();
      const h = await actionHarness(operation, async path => {
        if (path === '/api/auth/logout') return logout.promise;
        if (path === actionPath(operation)) return phase === 'mutación' ? pending.promise : confirmedAction(operation);
        if (phase === 'lectura desglose' && path === '/api/member/events/v2') return confirmedRead(operation, path);
        return pending.promise;
      });
      const staleAction = startAction(h, operation);
      if (phase !== 'mutación') await settle();
      if (phase === 'lectura desglose') assert.equal(h.calls.at(-1).path, attendancePath);
      h.render().props.onLogout();
      const count = h.calls.length;
      staleAction();
      assert.equal(h.calls.length, count, 'un manejador obsoleto no envía otra mutación');
      pending.resolve(phase === 'mutación' ? confirmedAction(operation) : confirmedRead(operation, phase === 'lectura desglose' ? attendancePath : operation === 'perfil' ? '/api/member/summary/v2' : '/api/member/events/v2'));
      await settle(); const html = h.html();
      assert.match(html, /operación podría haberse realizado/i); assert.match(html, /antes de repetirla/i);
      assert.doesNotMatch(html, actionSuccess); assert.doesNotMatch(html, /Encuentro sintético/);
      assert.equal(h.calls.length, count, 'una respuesta tardía no inicia más lecturas');
      logout.resolve(json({ ok: true })); await settle(); h.unmount();
    });
  }
}

test('cambio de cookie entre mutación y confirmación no presenta éxito ni datos de otra familia', async () => {
  for (const operation of ['perfil', 'confirmar', 'desconfirmar']) {
    const h = await actionHarness(operation, async path => {
      if (path === actionPath(operation)) return confirmedAction(operation);
      return json({ ok: false, error: 'Sesión cambiada' }, 409);
    });
    startAction(h, operation); await settle();
    const html = h.html(); assert.match(html, /Sesión cambiada/); assert.match(html, /operación podría haberse realizado/i);
    assert.doesNotMatch(html, actionSuccess); assert.doesNotMatch(html, /Encuentro sintético/); h.unmount();
  }
});

for (const operation of ['perfil', 'confirmar', 'desconfirmar']) {
  test(`${operation}: una confirmación con identidad ajena no revela sus datos ni declara éxito`, async () => {
    for (const target of operation === 'perfil' ? ['perfil'] : ['eventos', 'desglose']) {
      const h = await actionHarness(operation, async path => {
        if (path === actionPath(operation)) return confirmedAction(operation);
        if (target === 'perfil') return json({ ...actionSummary, identity: { userId: 8, familyId: 6 }, family: { id: 6, status: 'active', address: 'DIRECCION PRIVADA B', phone: '600' } });
        if (target === 'eventos') return json({ ok: true, identity: { userId: 8, familyId: 6 }, events: [{ ...actionEvent, title: 'EVENTO PRIVADO B', rsvp: true }] });
        if (path === '/api/member/events/v2') return json({ ok: true, events: [{ ...actionEvent, title: 'EVENTO AÚN NO VALIDADO' }] });
        if (path === attendancePath) return json({ ...attendanceResponse(operation === 'confirmar'), identity: { userId: 8, familyId: 6 }, secret: 'DETALLE PRIVADO B' });
        throw new Error(`Ruta inesperada: ${path}`);
      });
      startAction(h, operation); await settle(); const html = h.html();
      assert.match(html, /operación podría haberse realizado/i);
      assert.doesNotMatch(html, /DIRECCION PRIVADA B|EVENTO PRIVADO B|EVENTO AÚN NO VALIDADO|DETALLE PRIVADO B/); assert.doesNotMatch(html, actionSuccess);
      if (target === 'desglose') assert.equal(h.calls.at(-1).path, attendancePath);
      h.unmount();
    }
  });
  test(`${operation}: desmontar durante la mutación descarta la respuesta y no inicia confirmación`, async () => {
    const pending = deferred();
    const h = member(operation === 'perfil' ? '/socios/perfil' : '/socios/eventos', async path => {
      if (path === '/api/auth/me') return json({ ok: true, user: { id: 7, familyId: 5, name: 'Titular' }, family: { id: 5 } });
      if (path === '/api/member/summary/v2') return json(actionSummary);
      if (path === '/api/member/events/v2') return json({ ok: true, events: [{ ...actionEvent, rsvp: operation === 'desconfirmar' }] });
      if (path === attendancePath) return json(attendanceResponse(operation === 'desconfirmar'));
      if (path === actionPath(operation)) return pending.promise;
      throw new Error(`Ruta inesperada: ${path}`);
    }, true);
    h.navigate(operation === 'perfil' ? '/socios/perfil' : '/socios/eventos');
    // React hace un render con loading=true antes de que termine la carga inicial.
    if (operation !== 'perfil') h.navigate('/socios/eventos');
    await settle();
    if (operation !== 'perfil') { h.navigate('/socios/eventos'); await settle(); }
    h.setState(12, actionProfile); startAction(h, operation);
    const before = h.calls.length; h.unmount(); pending.resolve(confirmedAction(operation)); await settle();
    assert.equal(h.calls.length, before, 'la respuesta tardía no consulta ni actualiza otra vista');
  });
}
