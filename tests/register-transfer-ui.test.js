import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Module from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';

const appPath = fileURLToPath(new URL('../client/src/App.tsx', import.meta.url));
const initialPreference = "useState<PaymentPreference>('manual')";

// Compila en memoria; los efectos de React no se ejecutan durante el renderizado estático.
// Cambiar solo el estado inicial en memoria permite comprobar las otras modalidades sin abrir un navegador.
async function renderRegistration(preference) {
  const source = await readFile(appPath, 'utf8');
  assert.equal(source.split(initialPreference).length, 2, 'debe existir un único estado inicial de modalidad');
  const result = await build({
    entryPoints: [appPath],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    logLevel: 'silent',
    plugins: [{
      name: 'initial-payment-preference',
      setup(builder) {
        builder.onLoad({ filter: /App\.tsx$/ }, () => ({
          contents: source.replace(initialPreference, `useState<PaymentPreference>('${preference}')`),
          loader: 'tsx',
          resolveDir: dirname(appPath),
        }));
      },
    }],
  });
  const compiled = new Module(appPath);
  compiled.filename = appPath;
  compiled.paths = Module._nodeModulePaths(dirname(appPath));
  compiled._compile(result.outputFiles[0].text, appPath);
  const App = compiled.exports.default;
  const html = renderToStaticMarkup(React.createElement(StaticRouter, { location: '/alta' }, React.createElement(App)));
  const fieldset = html.match(/<fieldset class="payment-options">([\s\S]*?)<\/fieldset>/);
  assert.ok(fieldset, 'se muestra la modalidad de pago del alta');
  return { html, paymentOptions: fieldset[1] };
}

function selectedPreference(html) {
  const radios = [...html.matchAll(/<input\b[^>]*type="radio"[^>]*>/g)].map(match => match[0]);
  const selected = radios.filter(radio => /\bchecked=""/.test(radio));
  assert.equal(selected.length, 1);
  return selected[0].match(/\bvalue="([^"]+)"/)[1];
}

function assertPaymentNotice(html) {
  assert.match(html, /El alta no inicia ningún pago y 2026 está exento\./);
  assert.match(html, /Desde 2027, con tu familia aprobada y una cuota pendiente, podrás iniciar el pago con tarjeta en el panel de socios\./);
  assert.match(html, /La asociación comprobará el pago manualmente\./);
}

test('la modalidad manual muestra los datos de transferencia y no exige pagar para el alta', async () => {
  const { paymentOptions: html } = await renderRegistration('manual');
  assert.equal(selectedPreference(html), 'manual');
  assert.match(html, /<dt>IBAN<\/dt><dd>ES22 0081 0265 9800 0147 6850<\/dd>/);
  assert.match(html, /<dt>Titular<\/dt><dd>Asociación de Vecinos Vega de San Juan<\/dd>/);
  assert.match(html, /<dt>Concepto<\/dt><dd>Nombre o domicilio y, si ayuda, el año de la cuota\.<\/dd>/);
  assert.match(html, /20,00 € por familia\/vivienda y año, a partir del 1 de enero de 2027/);
  assert.match(html, /2026 está exento: no corresponde transferir la cuota de 2026/);
  assert.match(html, /El alta no exige pagar ahora/);
  assert.match(html, /consulta con la asociación si tienes alguna cuota vencida/);
  assertPaymentNotice(html);
  assert.match(html, /Justificante de transferencia <span class="optional">\(opcional\)<\/span>/);
  const fileInput = html.match(/<input\b[^>]*type="file"[^>]*>/);
  assert.ok(fileInput);
  assert.doesNotMatch(fileInput[0], /\brequired(?:=|\s|>)/);
  assert.match(html, /PDF, JPEG o PNG; máximo 8 MiB\. Se enviará después de registrar el alta\./);
});

for (const preference of ['single_card', 'subscription']) {
  test(`la modalidad ${preference} informa de las condiciones de pago y oculta el bloque manual`, async () => {
    const { paymentOptions: html } = await renderRegistration(preference);
    assert.equal(selectedPreference(html), preference);
    assertPaymentNotice(html);
    assert.doesNotMatch(html, /ES22 0081 0265 9800 0147 6850|Datos para transferencia|transfer-proof/);
  });
}

test('el alta informa de la privacidad, requiere consentimiento y no cobra ni pide tarjeta', async () => {
  const { html } = await renderRegistration('manual');
  assert.match(html, /2026 está exento\. La cuota anual se aplica desde el 1 de enero de 2027\./);
  assert.match(html, /Al completar este formulario no se realiza ningún cobro ni se solicitan datos de tarjeta\./);
  assert.match(html, /Al solicitar el alta no se realiza ningún pago\./);
  const privacy = html.match(/<div class="privacy-box">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(privacy, 'se muestra la información de privacidad');
  assert.match(privacy, /Si adjuntas un justificante, se utilizará para revisar el pago\./);
  assert.match(privacy, /especialmente de menores, solo si estás autorizado a facilitarlos/);
  const checkbox = privacy.match(/<input\b[^>]*type="checkbox"[^>]*>/)?.[0];
  assert.ok(checkbox, 'existe una casilla de consentimiento');
  assert.match(checkbox, /\brequired(?:=""|\s|>)/);
  assert.doesNotMatch(checkbox, /\bchecked(?:=|\s|>)/);
});

test('los nombres públicos de urbanizaciones coinciden en la lista y en la asociación', async () => {
  const source = await readFile(appPath, 'utf8');
  const list = source.match(/const neighbourhoods = \[([\s\S]*?)\];/)?.[1];
  const association = source.match(/function Association\(\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(list && association);
  for (const name of ['Valparaiso Hills', 'Jardines de Valparaíso', 'Célere San Juan']) {
    assert.ok(list.includes(name), `falta ${name} en la lista`);
    assert.ok(association.includes(name), `falta ${name} en la asociación`);
  }
  for (const oldName of ['Valparaíso Hills', 'Jardines de Europa', 'Vía Célere San Juan']) {
    assert.ok(!list.includes(oldName) && !association.includes(oldName), `${oldName} no es el nombre público correcto`);
  }
});
