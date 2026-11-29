import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import Module from 'node:module';
import { build } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Solo dobles sintéticos: fetch, XHR y beacon bloqueados o simulados en el navegador.
// No se arranca servidor, base de datos ni servicio de Stripe.
const component = fileURLToPath(new URL('../client/src/components/ManualStripeReview.tsx', import.meta.url));
const fixture = fileURLToPath(new URL('./manual-stripe-review.browser.tsx', import.meta.url));
const noCss = { name: 'ignore-css', setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })); } };
const compiled = await build({ entryPoints: [component], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', plugins: [noCss], logLevel: 'silent' });
const componentModule = new Module(component);
componentModule.filename = component;
componentModule.paths = Module._nodeModulePaths(dirname(component));
componentModule._compile(compiled.outputFiles[0].text, component);
const ManualStripeReview = componentModule.exports.default;
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'manual-stripe-review-synthetic-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', plugins: [noCss], logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}

test('SSR y habilitación estricta por defecto no producen formularios ni red', () => {
  for (const enabled of [undefined, false, null, 1, 'true', {}]) {
    assert.equal(renderToStaticMarkup(React.createElement(ManualStripeReview, { enabled })), '');
  }
});
function browser(scenario) {
  const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
  const run = spawnSync(chromium, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`,
    '--virtual-time-budget=6000', '--dump-dom', page.href,
  ], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, `Chromium falló: ${run.error || run.stderr}`);
  const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(result, 'OK', `Escenario ${scenario}: ${result || 'sin resultado'}`);
}
const options = { skip: !chromium && 'Chromium no está instalado', timeout: 45000 };
for (const scenario of ['inert', 'payment', 'subscription', 'subscription-incomplete', 'refresh-consent', 'consent-race', 'payment-extra-consent', 'post-401', 'post-403', 'post-409', 'post-503', 'post-network', 'post-malformed', 'get-401', 'get-403', 'get-409', 'get-503', 'get-network', 'get-malformed', 'get-newline', 'get-duplicate', 'get-bad-id', 'stale', 'refresh-change', 'refresh-hidden-change', 'refresh-failure', 'family-lock', 'unmount', 'strict', 'race']) {
  test(`Revisión manual sintética sin red: ${scenario}`, options, () => browser(scenario));
}
