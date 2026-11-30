import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { buildSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Estado y navegación sintéticos. Los efectos no se montan y fetch siempre falla:
// no se conectan servicios, no se modifica la base de datos ni se inicia un pago.
const require = createRequire(import.meta.url);
const filename = fileURLToPath(new URL('../client/src/components/MemberArea.tsx', import.meta.url));
// Resolver los imports relativos desde cada archivo real, incluido StripeBuyButton.
// CSS se descarta solo en el arnés; el test responsive lee el CSS verdadero más abajo.
const bundle = buildSync({ entryPoints: [filename], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', loader: { '.css': 'empty' }, metafile: true, logLevel: 'silent' });
for (const name of ['ManualAnnualStripe.tsx', 'StripeBuyButton.tsx']) {
  assert.ok(Object.keys(bundle.metafile.inputs).some(file => file.endsWith(`/components/${name}`)), `falta la dependencia real ${name}`);
}
const code = bundle.outputFiles[0].text;
const user = { id: 101, familyId: 201, name: 'Persona ficticia' };
const defaultFamily = { id: 201, status: 'active', payment_preference: 'manual', payment_method: 'manual' };

function render({ path = '/socios/cuotas', family = defaultFamily, charges = [], payments = [], historicalProofChargeIds = [], loading = false, gate = null, signedIn = true, testCardStatus = null, year = 2026 } = {}) {
  const initial = { 0: signedIn ? user : null, 1: { family, members: [], charges, payments, historicalProofChargeIds }, 4: loading, 5: gate, 14: testCardStatus };
  let cursor = 0;
  let fetchCalls = 0;
  const react = {
    useState(value) {
      const index = cursor++;
      const current = Object.hasOwn(initial, index) ? initial[index] : typeof value === 'function' ? value() : value;
      return [current, () => { throw new Error('No se permiten mutaciones en esta prueba.'); }];
    },
    useEffect() {},
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: value => ({ current: value }),
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [`${year}-06-01T12:00:00Z`])); }
    static now() { return new Date(`${year}-06-01T12:00:00Z`).getTime(); }
  }
  const compiled = { exports: {} };
  const sandbox = {
    module: compiled,
    exports: compiled.exports,
    require(id) {
      if (id === 'react') return react;
      if (id === 'react-router-dom') return {
        useLocation: () => ({ pathname: path, search: '' }),
        Link: ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children),
      };
      if (id.endsWith('.css')) return {};
      return require(id);
    },
    fetch() { fetchCalls++; throw new Error('Conexiones bloqueadas en la prueba.'); },
    window: {}, URL, URLSearchParams, Date: FakeDate, console,
  };
  vm.runInNewContext(code, sandbox, { filename });
  const html = renderToStaticMarkup(compiled.exports.default());
  assert.equal(fetchCalls, 0, 'el renderizado sintético no debe realizar peticiones');
  return html;
}

function transferSection(html) {
  const section = html.match(/<section class="pv-payment-choice" aria-labelledby="member-transfer-title">[\s\S]*?<\/section>/)?.[0];
  assert.ok(section, 'debe existir una sección identificada para transferencia');
  return section;
}

test('cuotas muestra los datos públicos exactos en una lista semántica y sin controles de pago', () => {
  const html = render();
  const section = transferSection(html);
  assert.match(section, /<h3 id="member-transfer-title">Pago manual por transferencia<\/h3>/);
  assert.match(section, /<dl class="pv-list"/);
  for (const [label, detail] of [
    ['IBAN', 'ES22 0081 0265 9800 0147 6850'],
    ['Titular', 'Asociación de Vecinos Vega de San Juan'],
    ['Concepto', 'Nombre del titular o dirección de la vivienda'],
    ['Importe', '20 € por familia y año desde el 1 de enero de 2027'],
  ]) {
    assert.ok(section.includes(`<dt><strong>${label}</strong></dt><dd style="margin:0;overflow-wrap:anywhere">${detail}</dd>`), `falta o cambió ${label}`);
  }
  assert.match(section, /Desde 2027, cada cuota anual puede pagarse a partir del 1 de enero de su año/);
  assert.doesNotMatch(html, /2026[^<.]*exent|exent[^<.]*2026/i);
  assert.match(section, /La transferencia no se marca como pagada automáticamente: administración la verifica y la registra/);
  assert.match(section, /Antes de transferir, comprueba tus cargos/);
  assert.match(section, /href="\/contacto"/);
  assert.doesNotMatch(section, /<(?:button|form|input)\b/i);
  assert.doesNotMatch(html, /Contacta con la asociación para gestionar el pago manual/);
});

test('la información se mantiene disponible con distintas preferencias y sin generar un cargo de 2026', () => {
  for (const preference of ['manual', 'single_card', 'subscription', null]) {
    for (const year of [2026, 2027]) {
      const html = render({ family: { ...defaultFamily, payment_preference: preference }, year });
      const section = transferSection(html);
      assert.match(section, /Desde 2027, cada cuota anual puede pagarse a partir del 1 de enero de su año/);
      assert.doesNotMatch(html, /2026[^<.]*exent|exent[^<.]*2026/i);
      assert.match(section, /20 € por familia y año desde el 1 de enero de 2027/);
      assert.doesNotMatch(html, /Cuota anual 2026|Cuota 2026|2026[^<.]*pendiente de pago/i);
      assert.match(html, /Sin cargos registrados/);
      assert.match(html, /Sin pagos registrados/);
      assert.doesNotMatch(html, /Al corriente según tus cargos/);
    }
  }
});

test('la vista omite únicamente la cuota anual exenta de 2026 sin modificar los registros sintéticos', () => {
  const charges = [
    { id: 1, kind: 'annual', year: 2026, description: 'Cuota anual 2026: exenta', amount_cents: 0, status: 'exempt' },
    { id: 2, kind: 'annual', year: 2027, description: 'Cuota anual 2027', amount_cents: 2000, status: 'pending' },
    { id: 3, kind: 'extra', year: 2026, description: 'Cargo extraordinario', amount_cents: 100, status: 'pending' },
    { id: 4, kind: 'annual', year: 2025, description: 'Cuota anual 2025', amount_cents: 2000, status: 'paid' },
  ];
  const original = JSON.stringify(charges);
  const html = render({ charges, year: 2027 });
  assert.doesNotMatch(html, /Cuota anual 2026|>Exento</i);
  assert.match(html, /Cuota anual 2027/);
  assert.match(html, /Cargo extraordinario/);
  assert.match(html, /Cuota anual 2025/);
  assert.equal(JSON.stringify(charges), original);
  const onlyHistorical = render({ charges: [charges[0]], year: 2026 });
  assert.match(onlyHistorical, /Sin cargos registrados/);
  assert.doesNotMatch(onlyHistorical, /2026[^<.]*exent|exent[^<.]*2026|>Exento</i);
});

test('justificantes anteriores: sección neutral solo con IDs y sin subidas', () => {
  const html = render({ historicalProofChargeIds: [31] });
  const section = html.match(/<section class="pv-card"><h2>Justificantes anteriores<\/h2>[\s\S]*?<\/section>/)?.[0];
  assert.ok(section);
  assert.match(section, /Puedes consultar y eliminar los justificantes existentes/);
  assert.match(section, /No se admiten nuevas subidas/);
  assert.doesNotMatch(section, /<form|type="file"|Enviar justificante|2026|exent|exenci[oó]n/i);
  assert.doesNotMatch(render(), /Justificantes anteriores/);
  assert.doesNotMatch(render({ path: '/socios', historicalProofChargeIds: [31] }), /Justificantes anteriores/);
});

test('un cargo anómalo de 2026 conserva su estado y acceso al justificante sin exponer una descripción de exención', () => {
  const charge = { id: 8, kind: 'annual', year: 2026, description: 'Cuota 2026 — exenta', amount_cents: 0, status: 'pending' };
  const original = JSON.stringify(charge);
  const html = render({ charges: [charge], year: 2026 });
  assert.match(html, /Cuota anual 2026/);
  assert.match(html, /Pendiente/);
  assert.match(html, /Justificante opcional/);
  assert.doesNotMatch(html, /exent|exenci[oó]n/i);
  assert.equal(JSON.stringify(charge), original);
});

test('una transferencia informativa no altera el estado de cargos y pagos sintéticos', () => {
  const charges = [{ id: 1, kind: 'annual', year: 2027, description: 'Cuota anual 2027', amount_cents: 2000, status: 'pending' }];
  const payments = [{ id: 2, provider: 'manual', amount_cents: 2000, status: 'needs_review' }];
  const original = JSON.stringify({ charges, payments });
  const html = render({ charges, payments, year: 2027 });
  transferSection(html);
  assert.match(html, /Cuota anual 2027/);
  assert.match(html, /Pendiente/);
  assert.match(html, /En revisión/);
  assert.doesNotMatch(html, />Pagado</);
  assert.equal(JSON.stringify({ charges, payments }), original);
});

test('se conserva el estado existente de tarjeta de prueba y no se añade información fuera de cuotas', () => {
  const testCardStatus = { consentText: 'Consentimiento ficticio', consentVersion: 'v-ficticia' };
  const html = render({ testCardStatus, year: 2027 });
  transferSection(html);
  assert.match(html, /Entorno de pruebas de Stripe: no se realizarán cobros reales/);
  assert.match(html, /Probar suscripción con Stripe/);
  assert.match(html, /Consentimiento ficticio/);
  assert.doesNotMatch(render({ testCardStatus, year: 2026 }), /Probar suscripción con Stripe|Consentimiento ficticio/);
  for (const path of ['/socios', '/socios/familia', '/socios/perfil']) {
    assert.doesNotMatch(render({ path }), /member-transfer-title|ES22 0081 0265 9800 0147 6850/);
  }
  assert.doesNotMatch(render({ loading: true }), /member-transfer-title/);
  assert.doesNotMatch(render({ signedIn: false, gate: { status: 401, message: 'Inicia sesión' } }), /member-transfer-title/);
});

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
test('el bloque se ajusta al ancho disponible en móvil, tableta y escritorio', { skip: !chromium && 'Chromium no está instalado', timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'member-transfer-ui-'));
  try {
    const globalCss = readFileSync(new URL('../client/src/App.css', import.meta.url), 'utf8').replace(/^@import[^\n]*\n/gm, '');
    const css = globalCss + '\n' + readFileSync(new URL('../client/src/components/Private.css', import.meta.url), 'utf8');
    const content = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${render()}</body></html>`;
    const wrapper = `<!doctype html><html><body><pre id="result">PENDING</pre><script>
      const content = ${JSON.stringify(content)};
      const sizes = [320, 375, 768, 1280];
      const errors = [];
      let done = 0;
      for (const size of sizes) {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'display:block;border:0;width:' + size + 'px;height:5000px';
        frame.onload = () => {
          try {
            const d = frame.contentDocument;
            const section = d.querySelector('[aria-labelledby="member-transfer-title"]');
            if (!section) throw new Error('falta la sección');
            if (section.scrollWidth > section.clientWidth + 1) throw new Error('desbordamiento horizontal de la sección');
            if (section.getBoundingClientRect().right > size + 1) throw new Error('sección fuera del ancho disponible');
            for (const dd of section.querySelectorAll('dd')) {
              if (getComputedStyle(dd).overflowWrap !== 'anywhere') throw new Error('valor sin ajuste de línea');
              if (dd.getBoundingClientRect().right > section.getBoundingClientRect().right + 1) throw new Error('valor fuera de la sección');
            }
            // La cabecera existente puede desbordar a 320 px; el bloque nuevo no debe empeorarla.
            const withSection = d.documentElement.scrollWidth;
            section.remove();
            if (withSection > d.documentElement.scrollWidth + 1) throw new Error('la sección aumenta el desbordamiento preexistente');
          } catch (error) { errors.push(size + ': ' + error.message); }
          if (++done === sizes.length) document.querySelector('#result').textContent = errors.length ? errors.join('; ') : 'OK';
        };
        frame.srcdoc = content;
        document.body.appendChild(frame);
      }
    </script></body></html>`;
    const file = join(dir, 'index.html');
    await writeFile(file, wrapper);
    const run = spawnSync(chromium, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-sync', '--disable-component-update', '--disable-extensions',
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
      `--user-data-dir=${join(dir, 'profile')}`, '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href,
    ], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(run.status, 0, `Chromium no terminó correctamente: ${run.error || run.stderr}`);
    const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(result, 'OK', `comprobación responsive: ${result || 'sin resultado'}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
