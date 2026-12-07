import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';

const require = createRequire(import.meta.url);
const componentPath = fileURLToPath(new URL('../client/src/components/AdminAnnouncements.tsx', import.meta.url));
const code = transformSync(readFileSync(componentPath, 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code;
const turn = () => new Promise(resolve => setImmediate(resolve));

function findAll(node, predicate, result = []) {
  if (Array.isArray(node)) for (const child of node) findAll(child, predicate, result);
  else if (node && typeof node === 'object') { if (predicate(node)) result.push(node); findAll(node.props?.children, predicate, result); }
  return result;
}
function text(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(text).join('');
  return node && typeof node === 'object' ? text(node.props?.children) : '';
}
function harness() {
  const states = [], effects = [], store = new Map(), writes = [];
  let index = 0, effectIndex = 0, pending = [], items = [];
  const react = {
    useState(initial) { const i = index++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }]; },
    useRef(initial) { const i = index++; if (!(i in states)) states[i] = { current: initial }; return states[i]; },
    useCallback(fn) { return fn; },
    useEffect(fn, deps) { const i = effectIndex++; if (!effects[i] || !deps.every((value, n) => Object.is(value, effects[i].deps[n]))) pending.push({ i, fn, deps }); },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, URL, Date, Intl, Number, Array, Object, String, Error, Set, Math,
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
    window: { scrollTo() {}, addEventListener() {}, removeEventListener() {}, confirm: () => true },
    async fetch(path, options = {}) {
      const method = options.method || 'GET';
      let data;
      if (method === 'GET') data = { ok: true, announcements: items };
      else {
        const payload = JSON.parse(options.body); writes.push({ path, method, payload });
        const id = method === 'POST' ? 1 : Number(path.split('/').pop());
        const announcement = { id, ...payload, createdAt: '2026-12-01 10:00:00', updatedAt: '2026-12-01 10:00:00', attachments: [] };
        items = [announcement]; data = { ok: true, announcement };
      }
      return { ok: true, status: 200, json: async () => data };
    },
    require(id) { if (id === 'react') return react; if (id.endsWith('.css')) return {}; return require(id); },
  }, { filename: componentPath });
  const api = {
    writes,
    render() { index = effectIndex = 0; pending = []; return module.exports.default({ userId: 1, onAccessError() {} }); },
    commit() { const tasks = pending; pending = []; for (const { i, fn, deps } of tasks) { effects[i]?.cleanup?.(); effects[i] = { deps, cleanup: fn() }; } },
    button(label) { return findAll(api.render(), node => node.type === 'button' && text(node.props.children).includes(label))[0]; },
    setLabel(label, value) { const element = findAll(api.render(), node => node.type === 'label' && Array.isArray(node.props.children) && node.props.children[0] === label)[0]; assert.ok(element, label); const input = findAll(element, node => node.type === 'input' || node.type === 'textarea')[0]; input.props.onChange({ target: { value } }); },
    async submit() { const form = findAll(api.render(), node => node.type === 'form')[0]; assert.ok(form); await form.props.onSubmit({ preventDefault() {} }); },
  };
  return api;
}

test('administración permite crear, editar y quitar el botón y conserva el botón al publicar', async () => {
  const h = harness(); h.render(); h.commit(); await turn();
  h.button('Nueva noticia').props.onClick();
  h.setLabel('Título', 'Nueva noticia'); h.setLabel('Texto', 'Contenido');
  h.setLabel('Texto del botón', 'Más información'); h.setLabel('Enlace del botón', 'https://example.com/');
  await h.submit();
  assert.equal(h.writes[0].payload.buttonText, 'Más información'); assert.equal(h.writes[0].payload.buttonUrl, 'https://example.com/');
  await turn(); h.button('Publicar').props.onClick(); await turn();
  assert.equal(h.writes[1].payload.published, true); assert.equal(h.writes[1].payload.buttonUrl, 'https://example.com/');
  h.button('Editar y gestionar adjuntos').props.onClick();
  h.setLabel('Texto del botón', 'Ver evento'); h.setLabel('Enlace del botón', '/eventos/carteroreal');
  await h.submit(); assert.equal(h.writes[2].payload.buttonText, 'Ver evento'); assert.equal(h.writes[2].payload.buttonUrl, '/eventos/carteroreal');
  await turn();
  h.button('Editar y gestionar adjuntos').props.onClick();
  h.setLabel('Texto del botón', ''); h.setLabel('Enlace del botón', '');
  await h.submit(); assert.equal(h.writes[3].payload.buttonText, null); assert.equal(h.writes[3].payload.buttonUrl, null);
});

test('administración no envía un botón incompleto ni un enlace inseguro', async () => {
  const h = harness(); h.render(); h.commit(); await turn();
  h.button('Nueva noticia').props.onClick();
  h.setLabel('Título', 'Noticia'); h.setLabel('Texto', 'Contenido'); h.setLabel('Texto del botón', 'Abrir');
  await h.submit(); assert.equal(h.writes.length, 0);
  for (const url of ['javascript:alert(1)', '//evil.invalid', '/\\evil.invalid', 'https://user:pass@example.com']) {
    h.setLabel('Enlace del botón', url); await h.submit(); assert.equal(h.writes.length, 0, url);
  }
});
