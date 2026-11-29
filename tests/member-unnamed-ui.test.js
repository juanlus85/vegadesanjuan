import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildSync } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const members = [
  { id: 10, name: 'Ana Titular', relationship: 'Titular', birth_date: '1980-01-01' },
  { id: 21, name: '', relationship: 'Hijo/a', birth_date: '2014-03-15' },
  { id: 22, name: '', relationship: 'Hijo/a', birth_date: null },
  { id: 23, name: '', relationship: 'Segundo asociado', birth_date: null },
  { id: 24, name: 'Lucía Pérez', relationship: 'Hijo/a', birth_date: null },
  { id: 25, name: '   ', relationship: 'Hijo/a', birth_date: null },
  { id: 26, name: null, relationship: 'Segundo asociado', birth_date: null },
  { id: 27, relationship: 'Hijo/a', birth_date: null },
];
const summary = { family: { id: 5, status: 'active' }, members, charges: [], payments: [] };

// Ejecuta los componentes con estados y navegación simulados; fetch siempre falla.
// No se montan efectos y no se conecta ningún servicio, ni se modifica el código fuente.
function createHarness(component, pathname, initialState) {
  const filename = fileURLToPath(new URL(`../client/src/components/${component}.tsx`, import.meta.url));
  // Incluye los módulos locales auténticos, resolviendo cada import desde su archivo.
  const bundle = buildSync({ entryPoints: [filename], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', loader: { '.css': 'empty' }, metafile: true, logLevel: 'silent' });
  const dependencies = component === 'MemberArea' ? ['ManualAnnualStripe.tsx', 'StripeBuyButton.tsx'] : ['ManualStripeReview.tsx'];
  for (const name of dependencies) {
    assert.ok(Object.keys(bundle.metafile.inputs).some(file => file.endsWith(`/components/${name}`)), `falta la dependencia real ${name}`);
  }
  const code = bundle.outputFiles[0].text;
  const state = [];
  const confirmations = [];
  let cursor = 0;
  let fetchCalls = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) {
        state[index] = Object.hasOwn(initialState, index)
          ? initialState[index]
          : typeof initial === 'function' ? initial() : initial;
      }
      return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }];
    },
    useEffect() {},
    useLayoutEffect() {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
  };
  const compiled = { exports: {} };
  const sandbox = {
    module: compiled,
    exports: compiled.exports,
    require(id) {
      if (id === 'react') return react;
      if (id === 'react-router-dom') return { useLocation: () => ({ pathname, search: '' }), Link: () => null };
      return require(id);
    },
    window: { confirm(question) { confirmations.push(question); return false; } },
    fetch() { fetchCalls++; throw new Error('La prueba no permite conexiones.'); },
    URL,
    URLSearchParams,
    console,
  };
  vm.runInNewContext(code, sandbox, { filename });
  return {
    render() { cursor = 0; return compiled.exports.default(); },
    confirmations,
    get fetchCalls() { return fetchCalls; },
  };
}

function findAll(root, predicate) {
  const found = [];
  function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    if (predicate(node)) found.push(node);
    if (node.props) visit(node.props.children);
  }
  visit(root);
  return found;
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node !== 'object') return String(node);
  return text(node.props?.children);
}
function one(root, predicate) {
  const matches = findAll(root, predicate);
  assert.equal(matches.length, 1);
  return matches[0];
}
function memberHarness(pathname) {
  return createHarness('MemberArea', pathname, { 0: { name: 'Ana Titular' }, 1: summary, 4: false });
}

test('el resumen distingue a los familiares sin nombre y conserva los nombres registrados', () => {
  const harness = memberHarness('/socios');
  const tree = harness.render();
  const strong = findAll(tree, node => node.type === 'strong').map(text);
  for (const label of ['Ana Titular', 'Hijo/a (nombre no indicado) · ID 21', 'Hijo/a (nombre no indicado) · ID 22', 'Nombre no indicado · ID 23']) {
    assert.ok(strong.includes(label), `falta ${label}`);
  }
  const html = renderToStaticMarkup(tree);
  assert.ok(html.includes('Hijo/a (nombre no indicado) · ID 21'));
  assert.ok(html.includes('Nombre no indicado · ID 23'));
  const avatars = findAll(tree, node => node.props?.className === 'pv-person-avatar');
  assert.equal(avatars.length, 4);
  assert.ok(avatars.every(node => node.props['aria-hidden'] === 'true'));
  assert.equal(harness.fetchCalls, 0);
});

test('la familia muestra identificadores en acciones, edición y confirmaciones sin alterar la protección del titular', () => {
  const harness = memberHarness('/socios/familia');
  let tree = harness.render();
  const strong = findAll(tree, node => node.type === 'strong').map(text);
  for (const label of ['Ana Titular', 'Lucía Pérez', 'Hijo/a (nombre no indicado) · ID 21', 'Hijo/a (nombre no indicado) · ID 22', 'Nombre no indicado · ID 23', 'Hijo/a (nombre no indicado) · ID 25', 'Nombre no indicado · ID 26', 'Hijo/a (nombre no indicado) · ID 27']) {
    assert.ok(strong.includes(label), `falta ${label}`);
  }
  assert.ok(!strong.some(label => label === 'Lucía Pérez · ID 24'));
  const titular = one(tree, node => node.type === 'button' && node.props['aria-label'] === 'Eliminar a Ana Titular');
  assert.equal(titular.props.disabled, true);
  assert.equal(titular.props.title, 'No se puede eliminar al titular');

  const child21 = 'Hijo/a (nombre no indicado) · ID 21';
  const child22 = 'Hijo/a (nombre no indicado) · ID 22';
  const removeDate = one(tree, node => node.type === 'button' && node.props['aria-label'] === `Eliminar fecha de nacimiento de ${child21}`);
  removeDate.props.onClick();
  const removeChild = one(tree, node => node.type === 'button' && node.props['aria-label'] === `Eliminar a ${child22}`);
  assert.equal(removeChild.props.disabled, false);
  removeChild.props.onClick();
  assert.deepEqual(harness.confirmations, [
    `¿Eliminar la fecha de nacimiento de ${child21}?`,
    `¿Eliminar a ${child22} de la unidad familiar?`,
  ]);
  const editDate = one(tree, node => node.type === 'button' && node.props['aria-label'] === `Editar fecha de nacimiento de ${child21}`);
  editDate.props.onClick();
  tree = harness.render();
  const dateForm = one(tree, node => node.type === 'form' && node.props['aria-label'] === `Editar fecha de nacimiento de ${child21}`);
  assert.ok(text(dateForm).includes(`Fecha de nacimiento de ${child21}`));
  const html = renderToStaticMarkup(tree);
  assert.ok(html.includes(`aria-label="Editar fecha de nacimiento de ${child21}"`));
  assert.ok(html.includes(`Fecha de nacimiento de ${child21}`));
  assert.equal(one(dateForm, node => node.type === 'input' && node.props.type === 'date').props.value, '2014-03-15');
  assert.equal(harness.fetchCalls, 0);
});

test('administración muestra los mismos nombres de sustitución sin convertirlos en datos', () => {
  const family = { id: 5, name: 'Ana Titular', status: 'active' };
  const harness = createHarness('AdminArea', '/admin/socios', {
    0: { name: 'Administradora' }, 2: [family], 7: false, 19: { family, members, error: '' },
  });
  const panel = one(harness.render(), node => node.type === 'section' && node.props.id === 'family-members-panel');
  const strong = findAll(panel, node => node.type === 'strong').map(text);
  assert.deepEqual(strong, [
    'Ana Titular', 'Hijo/a (nombre no indicado) · ID 21', 'Hijo/a (nombre no indicado) · ID 22',
    'Nombre no indicado · ID 23', 'Lucía Pérez', 'Hijo/a (nombre no indicado) · ID 25',
    'Nombre no indicado · ID 26', 'Hijo/a (nombre no indicado) · ID 27',
  ]);
  const html = renderToStaticMarkup(panel);
  assert.ok(html.includes('Hijo/a (nombre no indicado) · ID 22'));
  assert.ok(html.includes('Nombre no indicado · ID 23'));
  assert.equal(members[1].name, '');
  assert.equal(members[3].name, '');
  assert.equal(harness.fetchCalls, 0);
});
