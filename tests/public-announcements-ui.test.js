import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const componentPath = fileURLToPath(new URL('../client/src/components/PublicAnnouncements.tsx', import.meta.url));
const source = readFileSync(componentPath, 'utf8');
const code = transformSync(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code;
const turn = () => new Promise(resolve => setImmediate(resolve));
const json = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

function harness(fetcher) {
  const states = [], effects = [], calls = [];
  let index = 0, effectIndex = 0, pending = [];
  const react = {
    useState(initial) {
      const i = index++;
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value; }];
    },
    useRef(initial) { return { current: initial }; },
    useEffect(fn, deps) {
      const i = effectIndex++;
      if (!effects[i] || !deps.every((value, n) => Object.is(value, effects[i].deps[n]))) pending.push({ i, fn, deps });
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, AbortController, Date, Intl, Number, Array, Object, String, Error, URL,
    encodeURIComponent,
    fetch(path, options) { calls.push({ path, options }); return fetcher(path, options, calls); },
    require(id) { if (id === 'react') return react; if (id.endsWith('.css')) return {}; if (id.endsWith('?url')) return '/assets/pdf-worker.mjs'; return require(id); },
  }, { filename: componentPath });
  return {
    calls,
    render() { index = effectIndex = 0; pending = []; return module.exports.default(); },
    html() { return renderToStaticMarkup(this.render()); },
    setNextState(value) { states[index] = value; },
    commit() { const tasks = pending; pending = []; for (const { i, fn, deps } of tasks) { effects[i]?.cleanup?.(); effects[i] = { deps, cleanup: fn() }; } },
    unmount() { for (const effect of effects) effect?.cleanup?.(); },
  };
}
function findAll(node, predicate, result = []) {
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, result); }
  else if (node && typeof node === 'object') { if (predicate(node)) result.push(node); findAll(node.props?.children, predicate, result); }
  return result;
}
function item(overrides = {}) {
  return { id: 1, title: 'Noticias del barrio', body: 'Primera línea\n<script>no ejecutar</script>\nTexto completo', published: true,
    displayDate: '2026-11-12', archived: false, createdAt: '2026-11-12 10:20:00', updatedAt: '2026-11-13 10:20:00', attachments: [], ...overrides };
}

test('publicaciones y todos sus archivos: texto escapado, imágenes permitidas y fecha mostrada', async () => {
  const attachments = [
    { id: 10, name: 'foto.jpg', mime: 'image/jpeg', size: 120 },
    { id: 11, name: 'plano.png', mime: 'image/png', size: 1024 },
    { id: 12, name: 'barrio.webp', mime: 'image/webp', size: 1048576 },
    { id: 13, name: 'informe.pdf', mime: 'application/pdf', size: 234 },
    { id: 14, name: 'vector.svg', mime: 'image/svg+xml', size: 300 },
  ];
  const h = harness(async () => json({ ok: true, announcements: [item({ attachments }), item({ id: 2, published: false, title: 'Borrador privado' })] }));
  assert.match(h.html(), /Cargando noticias/); h.commit(); await turn();
  const html = h.html();
  assert.equal(h.calls.length, 1); assert.equal(h.calls[0].path, '/api/public/announcements');
  assert.equal(h.calls[0].options.method, 'GET');
  assert.match(html, /Noticias del barrio/); assert.match(html, /Primera línea\n&lt;script&gt;no ejecutar&lt;\/script&gt;\nTexto completo/);
  assert.doesNotMatch(html, /<script>|Borrador privado/);
  assert.match(html, /Fecha:.*12 de noviembre de 2026/);
  for (const a of attachments.filter(a => a.mime !== 'application/pdf')) assert.match(html, new RegExp(`href="/api/public/announcements/attachments/${a.id}" download="${a.name.replace('.', '\\.')}"`));
  assert.match(html, /href="\/api\/public\/announcements\/attachments\/13" target="_blank" rel="noreferrer"/);
  assert.match(html, /Vista previa del PDF/);
  assert.match(html, /class="announcements-pdf-preview" href="\/api\/public\/announcements\/attachments\/13" target="_blank"/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /foto\.jpg|plano\.png|barrio\.webp|informe\.pdf|vector\.svg/);
  for (const id of [10, 11, 12]) assert.match(html, new RegExp(`<img src="/api/public/announcements/attachments/${id}"`));
  for (const id of [13, 14]) assert.doesNotMatch(html, new RegExp(`<img src="/api/public/announcements/attachments/${id}"`));
  h.unmount();
});

test('el botón opcional aparece tras el texto y antes de los adjuntos con enlaces seguros', async () => {
  const h = harness(async () => json({ ok: true, announcements: [
    item({ id: 1, buttonText: 'Más información', buttonUrl: 'https://example.com/actividad', attachments: [{ id: 10, name: 'foto.jpg', mime: 'image/jpeg', size: 120 }] }),
    item({ id: 2, title: 'Enlace interno', buttonText: 'Ver evento', buttonUrl: '/eventos/carteroreal' }),
    item({ id: 3, title: 'Sin botón' }),
  ] }));
  h.render(); h.commit(); await turn();
  const html = h.html();
  assert.match(html, /class="announcements-action" href="https:\/\/example\.com\/actividad" target="_blank" rel="noopener noreferrer">Más información<\/a>/);
  assert.match(html, /class="announcements-action" href="\/eventos\/carteroreal">Ver evento<\/a>/);
  assert.equal((html.match(/class="announcements-action"/g) || []).length, 2);
  assert.ok(html.indexOf('Texto completo') < html.indexOf('Más información'));
  assert.ok(html.indexOf('Más información') < html.indexOf('class="announcements-images"'));
  h.unmount();
});

test('un enlace no seguro o incompleto nunca se presenta como botón', async () => {
  const invalid = ['javascript:alert(1)', 'data:text/html,mal', '//evil.invalid', '/\\evil.invalid', 'https://user:pass@example.com', 'https://example.com/\n'];
  const h = harness(async () => json({ ok: true, announcements: [
    ...invalid.map((buttonUrl, index) => item({ id: index + 1, buttonText: 'Enlace inseguro', buttonUrl })),
    item({ id: 20, buttonText: 'Sin enlace', buttonUrl: null }),
  ] }));
  h.render(); h.commit(); await turn();
  assert.doesNotMatch(h.html(), /class="announcements-action"/);
  h.unmount();
});

test('si falla la miniatura el aviso explica cómo abrir el PDF', async () => {
  const h = harness(async () => json({ ok: true, announcements: [item({ attachments: [{ id: 13, name: 'archivo.pdf', mime: 'application/pdf', size: 120 }] })] }));
  h.render(); h.commit(); await turn();
  const tree = h.render();
  const thumbnail = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'PdfThumbnail')[0];
  assert.ok(thumbnail); h.setNextState('error');
  const html = renderToStaticMarkup(thumbnail.type(thumbnail.props));
  assert.match(html, /Vista previa del PDF no disponible/);
  assert.match(html, /Haz clic aquí para abrirlo en una pestaña nueva/);
  assert.match(html, /href="\/api\/public\/announcements\/attachments\/13" target="_blank"/);
  h.unmount();
});

test('al pulsar una imagen aparece el visor con opción de descarga', async () => {
  const h = harness(async () => json({ ok: true, announcements: [item({ attachments: [{ id: 10, name: 'foto.jpg', mime: 'image/jpeg', size: 120 }] })] }));
  h.render(); h.commit(); await turn();
  let tree = h.render();
  const image = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'AnnouncementImage')[0];
  assert.ok(image);
  const open = findAll(image.type(image.props), node => node.type === 'button')[0];
  assert.ok(open); open.props.onClick();
  tree = h.render();
  const modal = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0];
  assert.equal(modal.props.gallery.images[0].id, '10'); h.setNextState(0);
  const html = renderToStaticMarkup(modal.type(modal.props));
  assert.match(html, /<dialog/); assert.match(html, /Imagen ampliada/);
  assert.match(html, /href="\/api\/public\/announcements\/attachments\/10" download="foto\.jpg"/);
  modal.props.onClose();
  tree = h.render();
  assert.equal(findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0].props.gallery, null);
  h.unmount();
});

test('la galería navega por las imágenes de la noticia sin incluir otras', async () => {
  const h = harness(async () => json({ ok: true, announcements: [
    item({ attachments: [{ id: 10, name: 'a.jpg', mime: 'image/jpeg', size: 120 }, { id: 11, name: 'b.png', mime: 'image/png', size: 130 }, { id: 12, name: 'c.pdf', mime: 'application/pdf', size: 200 }] }),
    item({ id: 2, attachments: [{ id: 20, name: 'otra.jpg', mime: 'image/jpeg', size: 140 }] }),
  ] }));
  h.render(); h.commit(); await turn();
  let tree = h.render();
  const images = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'AnnouncementImage');
  assert.equal(images.length, 3); images[0].props.onOpen();
  tree = h.render();
  let modal = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0];
  assert.deepEqual(Array.from(modal.props.gallery.images, a => a.id), ['10', '11']);
  h.setNextState(0);
  let viewer = modal.type(modal.props);
  const next = findAll(viewer, node => node.type === 'button' && node.props['aria-label'] === 'Imagen siguiente')[0];
  assert.ok(next); next.props.onClick();
  tree = h.render(); modal = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0];
  viewer = modal.type(modal.props);
  let html = renderToStaticMarkup(viewer);
  assert.match(html, /attachments\/11/); assert.match(html, /Imagen 2 de 2/); assert.doesNotMatch(html, /attachments\/20/);
  const previous = findAll(viewer, node => node.type === 'button' && node.props['aria-label'] === 'Imagen anterior')[0];
  assert.ok(previous); previous.props.onClick();
  tree = h.render(); modal = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0];
  viewer = modal.type(modal.props); html = renderToStaticMarkup(viewer);
  assert.match(html, /attachments\/10/); assert.match(html, /Imagen 1 de 2/);
  viewer.props.onKeyDown({ key: 'ArrowRight', preventDefault() {} });
  tree = h.render(); modal = findAll(tree, node => typeof node.type === 'function' && node.type.name === 'ImageModal')[0];
  assert.match(renderToStaticMarkup(modal.type(modal.props)), /Imagen 2 de 2/);
  h.unmount();
});

test('lista vacía, fecha no válida y respuesta incompleta no se confunden', async () => {
  const empty = harness(async () => json({ ok: true, announcements: [] }));
  empty.render(); empty.commit(); await turn(); assert.match(empty.html(), /Todavía no hay noticias/); empty.unmount();
  const dated = harness(async () => json({ ok: true, announcements: [item({ displayDate: '2026-02-31' })] }));
  dated.render(); dated.commit(); await turn(); assert.match(dated.html(), /Fecha no disponible/); dated.unmount();
  const invalid = harness(async () => json({ ok: true, announcements: [item({ attachments: null })] }));
  invalid.render(); invalid.commit(); await turn(); assert.match(invalid.html(), /No se han podido cargar/); assert.doesNotMatch(invalid.html(), /Todavía no hay noticias/); invalid.unmount();
});

test('error de red reintentable y cancelación de la petición anterior', async () => {
  const h = harness(async (_url, _options, calls) => calls.length === 1 ? json({ ok: false }, 503) : json({ ok: true, announcements: [item()] }));
  h.render(); h.commit(); await turn();
  const errorTree = h.render(); assert.match(renderToStaticMarkup(errorTree), /No se han podido cargar/);
  const button = findAll(errorTree, node => node.type === 'button' && node.props.children === 'Reintentar')[0];
  assert.ok(button); button.props.onClick();
  h.render(); h.commit(); assert.equal(h.calls[0].options.signal.aborted, true); await turn();
  assert.match(h.html(), /Noticias del barrio/); assert.equal(h.calls.length, 2);
  h.unmount(); assert.equal(h.calls[1].options.signal.aborted, true);
});

test('noticias antiguas: se consultan solo al pulsar y no muestran borradores', async () => {
  const old = item({ id: 3, title: 'Historia del barrio', archived: true, displayDate: '1999-04-12' });
  const h = harness(async path => json({ ok: true, announcements: path.includes('archived=1')
    ? [old, item({ id: 4, title: 'Borrador antiguo', archived: true, published: false })]
    : [item(), old] }));
  h.render(); h.commit(); await turn();
  let tree = h.render(); let html = renderToStaticMarkup(tree);
  assert.equal(h.calls.length, 1); assert.doesNotMatch(html, /Historia del barrio/);
  const open = findAll(tree, node => node.type === 'button' && node.props.children === 'Ver noticias antiguas')[0];
  assert.ok(open); open.props.onClick();
  h.render(); h.commit(); assert.equal(h.calls[1].path, '/api/public/announcements?archived=1'); await turn();
  tree = h.render(); html = renderToStaticMarkup(tree);
  assert.match(html, /Historia del barrio/); assert.match(html, /12 de abril de 1999/);
  assert.doesNotMatch(html, /Borrador antiguo/);
  const close = findAll(tree, node => node.type === 'button' && node.props.children === 'Ocultar noticias antiguas')[0];
  assert.ok(close); close.props.onClick();
  assert.doesNotMatch(h.html(), /Historia del barrio/); h.commit();
  h.unmount();
});

test('rutas públicas, metadatos y manifiesto incluyen noticias', () => {
  const app = readFileSync(new URL('../client/src/App.tsx', import.meta.url), 'utf8');
  const manifest = JSON.parse(readFileSync(new URL('../public/manus-routes.json', import.meta.url), 'utf8'));
  assert.match(app, /path="\/noticias" element=\{<PublicLayout><PublicAnnouncements \/><\/PublicLayout>\}/);
  assert.ok((app.match(/<Link to="\/noticias">Noticias<\/Link>/g) || []).length >= 2);
  assert.match(app, /'\/noticias': 'Noticias y comunicados \| Vega de San Juan'/);
  assert.ok(manifest.routes.some(route => route.path === '/noticias'));
});
