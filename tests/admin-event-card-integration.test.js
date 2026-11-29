import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Module, { createRequire } from 'node:module';
import { build } from 'esbuild';

// Renderizado del componente con React SSR: sin Chromium, red, SMTP ni Stripe.
const component = fileURLToPath(new URL('../client/src/components/AdminArea.tsx', import.meta.url));
const source = await readFile(component, 'utf8');
const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const originalDocument = globalThis.document, originalStorage = globalThis.localStorage;
globalThis.document = { visibilityState: 'visible' };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
test.after(() => {
  if (originalDocument === undefined) delete globalThis.document; else globalThis.document = originalDocument;
  if (originalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = originalStorage;
  delete globalThis.__accessStatus;
});
async function loadComponent(stubNotices = false) {
  const result = await build({ stdin: { contents: `${source}\nexport { AdminEventAttendees };\n`, resolveDir: dirname(component), sourcefile: 'AdminArea.tsx', loader: 'tsx' },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', packages: 'external', logLevel: 'silent', loader: { '.css': 'empty' },
    plugins: stubNotices ? [{ name: 'synthetic-notices', setup(build) {
      build.onResolve({ filter: /^\.\/AdminEventNotices$/ }, () => ({ path: 'notices', namespace: 'synthetic' }));
      build.onLoad({ filter: /.*/, namespace: 'synthetic' }, () => ({ contents: 'export default function Notices(props) { props.onAccessError(globalThis.__accessStatus); return null; }', loader: 'js' }));
    } }] : [] });
  const filename = join(dirname(component), '__admin_card_ssr_fixture__.cjs');
  const fixture = new Module(filename); fixture.filename = filename; fixture.paths = Module._nodeModulePaths(dirname(component));
  fixture._compile(result.outputFiles[0].text, filename);
  return fixture.exports.AdminEventAttendees;
}
const props = { event: { id: 101, title: 'Evento sintético' }, userId: 33, initialRsvps: [], onClose() {}, onSessionError() {} };
function render(Component, orders, overrides = {}) {
  const originalError = console.error;
  console.error = () => {}; // React avisa de useLayoutEffect en SSR, no se ejecuta en estas pruebas.
  try { return renderToStaticMarkup(React.createElement(Component, { ...props, initialOrders: orders, ...overrides })); }
  finally { console.error = originalError; }
}
const card = { id: 504, family_id: 2, member_qty: 2, guest_qty: 2, amount_cents: 1300, adultQty: 1, childQty: 1, guestQty: 2,
  status: 'pending', orderMethod: 'card', cardAttemptState: 'needs_review', cardAttemptReason: 'amount_mismatch', ticketsDelivered: null, deliveryTrackingAvailable: true, cardAttemptTrackingAvailable: true };
const manual = { id: 505, family_id: 2, member_qty: 1, guest_qty: 1, amount_cents: 650, adultQty: 0, childQty: 1,
  status: 'pending', orderMethod: 'manual', ticketsDelivered: null, deliveryTrackingAvailable: true, cardAttemptTrackingAvailable: true };
function article(html, id) { return html.match(new RegExp(`<article[^>]*aria-label="Pedido ${id}"[\\s\\S]*?<\\/article>`))?.[0] || ''; }

test('tarjeta y manual mantienen estados y acciones separados, con avisos visibles', async () => {
  const Attendees = await loadComponent();
  const html = render(Attendees, [card, manual]);
  const cardHtml = article(html, 504), manualHtml = article(html, 505);
  assert.match(cardHtml, /Adultos: 1 · Niños: 1 · Invitados: 2/);
  assert.match(cardHtml, /Tarjeta \(Stripe\)/);
  assert.match(cardHtml, /Estado del pedido:[\s\S]*Pendiente/);
  assert.match(cardHtml, /Estado del intento de tarjeta:[\s\S]*En revisión/);
  assert.match(cardHtml, /amount_mismatch/);
  assert.doesNotMatch(cardHtml, /Registrar transferencia|Cancelar reserva pendiente/);
  assert.match(manualHtml, /Transferencia manual/);
  assert.match(manualHtml, /Registrar transferencia/);
  assert.match(html, /Avisos de reserva y confirmación/);
  const unavailable = article(render(Attendees, [{ ...manual, cardAttemptTrackingAvailable: false }]), 505);
  assert.match(unavailable, /gestión manual está deshabilitada/);
  assert.doesNotMatch(unavailable, /Registrar transferencia|Cancelar reserva pendiente/);
});

test('pérdida de acceso en avisos cierra asistentes y activa la puerta de sesión', async () => {
  const Attendees = await loadComponent(true);
  for (const [status, expected] of [[401, 401], [403, 403], [409, 401]]) {
    globalThis.__accessStatus = status;
    let closed = false, received = null;
    render(Attendees, [], { onClose: () => { closed = true; }, onSessionError: error => { received = error; } });
    assert.equal(closed, true); assert.equal(received?.status, expected);
  }
});

test('familias integra la importación CSV dentro de su tarjeta visible', () => {
  assert.match(source, /import FamilyCsvImport from '\.\/FamilyCsvImport'/);
  const start = source.indexOf("{path === '/admin/socios'");
  const end = source.indexOf("{path === '/admin/cuotas'", start);
  assert.ok(start >= 0 && end > start);
  const families = source.slice(start, end);
  assert.match(families, /<section className="pv-card pv-section-gap" aria-label="Importación de familias">[\s\S]*?<FamilyCsvImport userId=\{Number\(user\.id\)\} \/>[\s\S]*?<\/section>/);
});
