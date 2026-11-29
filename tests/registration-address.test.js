import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const component = path.join(project, 'client/src/components/RegistrationAddress.tsx');
const temporary = await mkdtemp(path.join(tmpdir(), 'registration-address-test-'));
await symlink(path.join(project, 'node_modules'), path.join(temporary, 'node_modules'), 'dir');
await build({
  entryPoints: [component], outfile: path.join(temporary, 'component.mjs'),
  bundle: true, platform: 'node', format: 'esm', external: ['react', 'react/jsx-runtime'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
});
const model = await import(pathToFileURL(path.join(temporary, 'component.mjs')).href);
after(async () => { await rm(temporary, { recursive: true, force: true }); });

const { composeAddress, updateAddressFields, EMPTY_ADDRESS_FIELDS } = model;
const change = (fields, name, value) => updateAddressFields(fields, name, value);

test('opciones exactas y sin selecciones predeterminadas', () => {
  assert.deepEqual([...model.URBANIZATIONS], ['Real de Valdomina', 'Valparaíso', 'Valparaiso Hills', 'Jardines de Valparaíso', 'Residencial Europa', 'Pórtico de Simón Verde', 'Célere San Juan']);
  assert.deepEqual([...model.STREETS], ['Venecia', 'Munich', 'Mónaco', 'Av. Europa', 'Londres', 'Madrid', 'París']);
  assert.deepEqual([...model.BLOCKS], Array.from({ length: 16 }, (_, i) => String(i + 1)));
  assert.deepEqual([...model.FLOORS], ['Bajo', 'Primero', 'Segundo', 'Tercero', 'Ático']);
  assert.deepEqual([...model.LETTERS], ['A', 'B', 'C', 'D']);
  assert.equal(composeAddress(EMPTY_ADDRESS_FIELDS), '');
  const html = renderToStaticMarkup(React.createElement(model.default, { onChange() {} }));
  assert.equal((html.match(/<select required=""/g) || []).length, 2);
  assert.equal((html.match(/<option value="" selected=""/g) || []).length, 2);
  assert.match(html, /Número de calle/);
  assert.doesNotMatch(html, />Bloque \*/);
});

test('solo urbanización y calle son obligatorias en el formulario de dirección', async () => {
  const source = await readFile(component, 'utf8');
  for (const field of ['block', 'floor', 'letter']) {
    assert.match(source, new RegExp(`<select value=\\{fields\\.${field}\\}`));
    assert.doesNotMatch(source, new RegExp(`<select required value=\\{fields\\.${field}\\}`));
  }
  for (const label of ['Bloque', 'Piso', 'Letra']) {
    assert.match(source, new RegExp(`${label} <span className="registration-address__optional">\\(opcional\\)</span>`));
  }
  for (const field of ['urbanization', 'street']) assert.match(source, new RegExp(`<select required value=\\{fields\\.${field}\\}`));
});

test('Real de Valdomina solo requiere urbanización y calle; número opcional', () => {
  let fields = change(EMPTY_ADDRESS_FIELDS, 'urbanization', 'Real de Valdomina');
  assert.equal(composeAddress(fields), '');
  fields = change(fields, 'street', 'Av. Europa');
  assert.equal(composeAddress(fields), 'Av. Europa, Real de Valdomina');
  fields = change(fields, 'number', '  12 bis  ');
  assert.equal(composeAddress(fields), 'Av. Europa, n.º 12 bis, Real de Valdomina');
  fields = change(fields, 'number', 'x'.repeat(100));
  assert.equal(fields.number.length, 20);
  assert.ok(composeAddress(fields).length <= 255);
});

test('bloque, piso y letra son independientes y solo se incluyen si se indican', () => {
  const base = { ...EMPTY_ADDRESS_FIELDS, urbanization: 'Célere San Juan', street: 'París' };
  const optional = [['block', '16', 'bloque 16'], ['floor', 'Ático', 'piso Ático'], ['letter', 'D', 'letra D']];
  for (let mask = 0; mask < 8; mask++) {
    const fields = { ...base };
    const expected = ['París', 'Célere San Juan'];
    optional.forEach(([name, value, part], index) => {
      if (mask & (1 << index)) { fields[name] = value; expected.push(part); }
    });
    assert.equal(composeAddress(fields), expected.join(', '));
  }
  const fields = { ...base, block: '16', floor: 'Ático', letter: 'D' };
  assert.equal(composeAddress(fields), 'París, Célere San Juan, bloque 16, piso Ático, letra D');
  for (const [name, value] of [['block', '17'], ['floor', 'Cuarto'], ['letter', 'E'], ['street', 'Otra'], ['street', ''], ['urbanization', 'Otro'], ['urbanization', '']]) {
    assert.equal(composeAddress({ ...fields, [name]: value }), '');
  }
  for (const urbanization of model.URBANIZATIONS) {
    for (const street of model.STREETS) {
      const address = composeAddress({ urbanization, street, number: 'x'.repeat(20), block: '16', floor: 'Tercero', letter: 'D' });
      assert.ok(address && address.length <= 255);
    }
  }
});

test('cambiar de urbanización elimina datos de vivienda anteriores', () => {
  const initial = { urbanization: 'Valparaíso', street: 'Madrid', number: '9', block: '3', floor: 'Bajo', letter: 'A' };
  const same = change(initial, 'urbanization', 'Valparaíso');
  assert.equal(composeAddress(same), 'Madrid, n.º 9, Valparaíso, bloque 3, piso Bajo, letra A');
  const other = change(initial, 'urbanization', 'Residencial Europa');
  assert.deepEqual(other, { ...initial, urbanization: 'Residencial Europa', block: '', floor: '', letter: '' });
  assert.equal(composeAddress(other), 'Madrid, n.º 9, Residencial Europa');
  const house = change(initial, 'urbanization', 'Real de Valdomina');
  assert.equal(composeAddress(house), 'Madrid, n.º 9, Real de Valdomina');
  assert.deepEqual([house.block, house.floor, house.letter], ['', '', '']);
  assert.equal(composeAddress(change(house, 'urbanization', '')), '');
});

let hasChromium = true;
try { await access('/usr/bin/chromium'); } catch { hasChromium = false; }

test('interacciones del componente, callback y validación HTML en navegador', { skip: !hasChromium, timeout: 45000 }, async () => {
  const browserScript = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { flushSync } from 'react-dom';
    import RegistrationAddress from ${JSON.stringify(component)};
    const report = document.getElementById('result');
    try {
      let address = '';
      const root = createRoot(document.getElementById('root'));
      flushSync(() => root.render(React.createElement('form', null, React.createElement(RegistrationAddress, { onChange: value => { address = value; } }))));
      const form = document.querySelector('form');
      const expect = (condition, message) => { if (!condition) throw new Error(message); };
      const field = label => Array.from(form.querySelectorAll('label')).find(node => node.textContent.trim().startsWith(label));
      const select = (label, value) => { const el = field(label).querySelector('select'); flushSync(() => { el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); }); };
      expect(!form.checkValidity(), 'se exige urbanización y calle');
      select('Urbanización/Conjunto', 'Real de Valdomina');
      expect(!form.checkValidity() && address === '', 'calle sigue siendo obligatoria');
      select('Calle', 'Madrid');
      expect(form.checkValidity() && address === 'Madrid, Real de Valdomina', 'casa sin número');
      const number = field('Número de calle').querySelector('input');
      flushSync(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(number, '7 bis'); number.dispatchEvent(new Event('input', { bubbles: true })); });
      expect(address === 'Madrid, n.º 7 bis, Real de Valdomina', 'callback con número opcional');
      select('Urbanización/Conjunto', 'Valparaíso');
      expect(form.checkValidity() && address === 'Madrid, n.º 7 bis, Valparaíso', 'vivienda sin datos opcionales');
      select('Bloque', '16'); select('Piso', 'Ático');
      expect(form.checkValidity() && address === 'Madrid, n.º 7 bis, Valparaíso, bloque 16, piso Ático', 'letra opcional');
      select('Letra', 'D');
      expect(form.checkValidity() && address === 'Madrid, n.º 7 bis, Valparaíso, bloque 16, piso Ático, letra D', 'dirección completa de piso');
      select('Urbanización/Conjunto', 'Residencial Europa');
      expect(form.checkValidity() && address === 'Madrid, n.º 7 bis, Residencial Europa' && field('Bloque').querySelector('select').value === '' && field('Piso').querySelector('select').value === '' && field('Letra').querySelector('select').value === '', 'limpieza al cambiar entre conjuntos');
      select('Urbanización/Conjunto', 'Real de Valdomina');
      expect(form.checkValidity() && address === 'Madrid, n.º 7 bis, Real de Valdomina' && !field('Bloque'), 'casa sin restos de piso');
      report.textContent = 'PASS';
    } catch (error) { report.textContent = 'FAIL: ' + error.message; }
  `;
  await build({ stdin: { contents: browserScript, resolveDir: project, sourcefile: 'address-browser-test.js' }, outfile: path.join(temporary, 'browser.js'), bundle: true, platform: 'browser', format: 'iife', loader: { '.css': 'empty' }, logLevel: 'silent' });
  await writeFile(path.join(temporary, 'browser.html'), '<!doctype html><html><body><div id="root"></div><pre id="result">PENDING</pre><script src="./browser.js"></script></body></html>');
  const html = execFileSync('/usr/bin/chromium', ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--user-data-dir=' + path.join(temporary, 'chrome-profile'), '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(path.join(temporary, 'browser.html')).href], { encoding: 'utf8', timeout: 40000, stdio: ['ignore', 'pipe', 'ignore'] });
  const result = /<pre id="result">(.*?)<\/pre>/.exec(html)?.[1];
  assert.equal(result, 'PASS', `Prueba de navegador: ${result}`);
});
