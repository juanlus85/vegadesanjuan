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

// Todo es sintético: sin base de datos, pagos reales ni carga de Stripe.
const component = fileURLToPath(new URL('../client/src/components/StripeBuyButton.tsx', import.meta.url));
const fixture = fileURLToPath(new URL('./stripe-buy-button-ui.browser.tsx', import.meta.url));
const compiled = await build({ entryPoints: [component], bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic', logLevel: 'silent' });
const componentModule = new Module(component);
componentModule.filename = component;
componentModule.paths = Module._nodeModulePaths(dirname(component));
componentModule._compile(compiled.outputFiles[0].text, component);
const StripeBuyButton = componentModule.exports.default;

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'stripe-buy-button-synthetic-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; connect-src \'none\'; img-src \'none\'; object-src \'none\'"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}

test('renderizado inicial y SSR son inertes incluso con props válidas', () => {
  assert.equal(renderToStaticMarkup(React.createElement(StripeBuyButton)), '');
  const html = renderToStaticMarkup(React.createElement(StripeBuyButton, {
    enabled: true,
    intent: { mode: 'single', clientReferenceId: 'A'.repeat(32), familyId: 1, userId: 1, serverVerified: true },
    eligibilityConfirmed: true,
    currentDate: new Date('2027-01-01T00:00:00Z'),
  }));
  assert.doesNotMatch(html, /<script|<stripe-buy-button/);
  assert.match(html, /no acredita ningún pago ni autoriza al cliente/);
  assert.match(html, /asociación debe comprobar manualmente el pago/);
});

function browser(scenario) {
  const page = pathToFileURL(join(dir, 'index.html'));
  page.searchParams.set('scenario', scenario);
  const run = spawnSync(chromium, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`,
    '--virtual-time-budget=5000', '--dump-dom', page.href,
  ], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, `Chromium no terminó correctamente: ${run.error || run.stderr}`);
  const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(result, 'OK', `Escenario ${scenario}: ${result || 'sin resultado'}`);
}

const options = { skip: !chromium && 'Chromium no está instalado', timeout: 45000 };
for (const scenario of [
  'invalid', 'madrid', 'single', 'subscription', 'dedupe-error', 'lifecycle', 'identity-gates', 'timeout', 'dom-error', 'unmount', 'strict-mode',
  'load-without-definition', 'delayed-definition', 'deadline-race', 'already-defined', 'existing-loaded', 'existing-timeout-retry',
  'existing-sync', 'identity-after-load', 'unmount-after-load', 'late-subscriber', 'retry-observer', 'registry-reject', 'registry-throws',
  'registry-false-resolution', 'registry-unavailable', 'definition-race',
]) {
  test(`Buy Button sintético sin red: ${scenario}`, options, () => browser(scenario));
}
