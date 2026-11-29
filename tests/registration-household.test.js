import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'node:module';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const componentPath = fileURLToPath(new URL('../client/src/components/RegistrationHousehold.tsx', import.meta.url));
const fixturePath = fileURLToPath(new URL('./registration-household.browser.tsx', import.meta.url));
const max = '2026-11-24';

const compiled = await build({
  entryPoints: [componentPath], bundle: true, write: false, platform: 'node', format: 'cjs',
  packages: 'external', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
});
const componentModule = new Module(componentPath);
componentModule.filename = componentPath;
componentModule.paths = Module._nodeModulePaths(dirname(componentPath));
componentModule._compile(compiled.outputFiles[0].text, componentPath);
const { default: RegistrationHousehold, createEmptyRegistrationHousehold, isValidOptionalHouseholdBirthDate, validateRegistrationHousehold } = componentModule.exports;

function render(value = createEmptyRegistrationHousehold()) {
  return renderToStaticMarkup(React.createElement(RegistrationHousehold, { value, onChange() {}, maxBirthDate: max }));
}

test('el estado inicial es independiente y exige una decisión explícita', () => {
  const first = createEmptyRegistrationHousehold();
  const second = createEmptyRegistrationHousehold();
  assert.deepEqual(first, { secondAssociate: { enabled: null, name: '', surname: '', phone: '', email: '', birthDate: '' }, children: [], comments: '' });
  first.children.push({ name: '', birthDate: '' });
  first.secondAssociate.name = 'Ejemplo';
  assert.deepEqual(second.children, []);
  assert.equal(second.secondAssociate.name, '');
  assert.match(validateRegistrationHousehold(second, max), /Indica si hay/);
  second.secondAssociate.enabled = false;
  assert.equal(validateRegistrationHousehold(second, max), null);
  second.secondAssociate.enabled = true;
  assert.equal(validateRegistrationHousehold(second, max), null, 'los campos individuales son opcionales');
});

test('fechas civiles opcionales, reales, desde 1000 y no posteriores al límite', () => {
  for (const date of ['', '1000-01-01', '2000-02-29', max]) assert.equal(isValidOptionalHouseholdBirthDate(date, max), true, date);
  for (const date of ['0999-12-31', '0000-01-01', '1900-02-29', '2023-02-29', '2024-02-30', '2024-04-31', '2024-13-01', '2024-00-01', '2024-01-00', '2026-11-25', '2000-2-29', ' 2000-02-29', '2024-01-01T00:00:00Z']) {
    assert.equal(isValidOptionalHouseholdBirthDate(date, max), false, date);
  }
  assert.equal(isValidOptionalHouseholdBirthDate('', '2026-02-30'), false);
  assert.equal(isValidOptionalHouseholdBirthDate('', ''), false);
  const value = createEmptyRegistrationHousehold();
  value.secondAssociate.enabled = true;
  value.secondAssociate.birthDate = '1900-02-29';
  assert.match(validateRegistrationHousehold(value, max), /segundo asociado.*real/);
  value.secondAssociate.birthDate = '';
  value.children = [{ name: '', birthDate: '2026-11-25' }];
  assert.match(validateRegistrationHousehold(value, max), /hijo o hija 1.*real/);
  value.children = [{ name: '', birthDate: '' }, { name: 'Lucía', birthDate: '2000-02-29' }];
  assert.equal(validateRegistrationHousehold(value, max), null);
  assert.match(validateRegistrationHousehold(value, '2024-02-30'), /fecha actual/);
});

test('se rechazan datos ocultos, exceso de hijos y comentarios fuera del límite', () => {
  const value = createEmptyRegistrationHousehold();
  value.secondAssociate.enabled = false;
  value.secondAssociate.name = 'No debe enviarse';
  assert.match(validateRegistrationHousehold(value, max), /No pueden enviarse/);
  value.secondAssociate.name = '';
  value.children = Array.from({ length: 5 }, () => ({ name: '', birthDate: '' }));
  value.comments = 'x'.repeat(2000);
  assert.equal(validateRegistrationHousehold(value, max), null);
  value.children.push({ name: '', birthDate: '' });
  assert.match(validateRegistrationHousehold(value, max), /entre 0 y 5/);
  value.children.pop();
  value.comments += 'x';
  assert.match(validateRegistrationHousehold(value, max), /2000/);
});

test('los datos opcionales del segundo asociado se comprueban cuando se facilitan', () => {
  const value = createEmptyRegistrationHousehold();
  value.secondAssociate.enabled = true;
  value.secondAssociate.name = 'a'.repeat(160);
  value.secondAssociate.surname = 'b';
  assert.match(validateRegistrationHousehold(value, max), /nombre completo/);
  value.secondAssociate.name = '';
  value.secondAssociate.surname = '';
  value.secondAssociate.phone = 'abc';
  assert.match(validateRegistrationHousehold(value, max), /teléfono válido/);
  value.secondAssociate.phone = '+34 600 123 456';
  value.secondAssociate.email = 'incorrecto';
  assert.match(validateRegistrationHousehold(value, max), /correo válido/);
  value.secondAssociate.email = 'persona@example.invalid';
  assert.equal(validateRegistrationHousehold(value, max), null);
});

test('los nombres de hijos son opcionales y se validan cuando se facilitan', () => {
  const value = createEmptyRegistrationHousehold();
  value.secondAssociate.enabled = false;
  value.children = [{ name: '', birthDate: '' }];
  assert.equal(validateRegistrationHousehold(value, max), null);
  value.children[0].name = 'x'.repeat(161);
  assert.match(validateRegistrationHousehold(value, max), /nombre del hijo o hija 1/);
  value.children[0].name = 'Nombre\u0085';
  assert.match(validateRegistrationHousehold(value, max), /nombre del hijo o hija 1/);
});

test('renderiza controles accesibles, opcionales y límites sin duplicar personas', () => {
  let html = render();
  const radios = [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(m => m[0]);
  assert.equal(radios.length, 2);
  assert.ok(radios.every(radio => /required=""/.test(radio) && !/checked=""/.test(radio)));
  assert.match(html, /<select required=""/);
  assert.equal((html.match(/<option /g) || []).length, 6);
  assert.match(html, /<option value="0" selected="">0<\/option>/);
  assert.doesNotMatch(html, /type="date"/);
  assert.match(html, /No repitas al segundo asociado ni a los hijos/);
  assert.match(html, /<textarea[^>]*maxLength="2000"[^>]*aria-describedby=/);
  assert.match(html, /No incluyas datos sensibles/);
  const value = createEmptyRegistrationHousehold();
  value.secondAssociate.enabled = true;
  value.children = [{ name: '', birthDate: '' }, { name: 'Lucía', birthDate: '2000-02-29' }];
  html = render(value);
  const dates = [...html.matchAll(/<input[^>]*type="date"[^>]*>/g)].map(m => m[0]);
  assert.equal(dates.length, 3);
  assert.ok(dates.every(input => input.includes('min="1000-01-01"') && input.includes(`max="${max}"`) && !input.includes('required')));
  assert.match(html, /Nombre del hijo o hija 2/);
  assert.match(html, /value="Lucía"/);
  assert.match(html, /Fecha de nacimiento del hijo o hija 2/);
  assert.match(html, /value="2000-02-29"/);
  assert.match(html, /type="tel"/);
  assert.match(html, /type="email"/);
});

test('varias instancias no comparten el grupo de opciones sí/no', () => {
  const props = { value: createEmptyRegistrationHousehold(), onChange() {}, maxBirthDate: max };
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(RegistrationHousehold, props), React.createElement(RegistrationHousehold, props)));
  const names = [...html.matchAll(/<input[^>]*type="radio"[^>]*name="([^"]+)"/g)].map(match => match[1]);
  assert.equal(names.length, 4);
  assert.equal(names[0], names[1]);
  assert.equal(names[2], names[3]);
  assert.notEqual(names[0], names[2]);
});

test('interacciones y validación nativa en Chromium local, sin red ni base de datos', async t => {
  const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
  if (!chromium) return t.skip('Chromium no está instalado; las pruebas de contrato y renderizado siguen disponibles.');
  const dir = await mkdtemp(join(tmpdir(), 'household-test-'));
  try {
    const browserBundle = await build({ entryPoints: [fixturePath], outdir: dir, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent' });
    const js = browserBundle.outputFiles.find(file => file.path.endsWith('.js'));
    const css = browserBundle.outputFiles.find(file => file.path.endsWith('.css'));
    assert.ok(js && css, 'Se compilan el componente y su CSS');
    await writeFile(join(dir, 'fixture.js'), js.contents);
    await writeFile(join(dir, 'fixture.css'), css.contents);
    await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><link rel="stylesheet" href="./fixture.css"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
    const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--no-first-run', '--window-size=500,800', `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', `file://${join(dir, 'index.html')}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 5 * 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr);
    const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(result, 'OK', `Resultado de Chromium: ${result}; stderr: ${run.stderr}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
