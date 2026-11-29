import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

// Ejecutar: node --test tests/registration-form-integration.test.js
// Solo usa file://, un perfil de Chromium temporal, datos sintéticos y fetch
// simulado. No arranca backend ni base de datos y no envía pagos ni justificantes reales.
const fixture = fileURLToPath(new URL('./registration-form-integration.browser.tsx', import.meta.url));
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'registration-form-integration-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({
    entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'),
    platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent',
  });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}

function browser(scenario) {
  const page = pathToFileURL(join(dir, 'index.html'));
  page.searchParams.set('scenario', scenario);
  const run = spawnSync(chromium, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--disable-sync', '--disable-component-update', '--disable-extensions',
    '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    `--user-data-dir=${join(dir, `profile-${scenario}`)}`, '--virtual-time-budget=5000', '--dump-dom', page.href,
  ], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, `Chromium no terminó correctamente: ${run.error || run.stderr}`);
  const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(result, 'OK', `Escenario ${scenario}: ${result || 'sin resultado'}${result === 'PENDING' ? `; stderr: ${run.stderr}` : ''}`);
}

const opts = { skip: !chromium && 'Chromium no está instalado', timeout: 45000 };
test('alta v2 integrada: piso, segundo con datos, hijos, privacidad y éxito sin Stripe', opts, () => browser('apartment'));
test('Real de Valdomina: cambiar segundo a no limpia todos los datos y el justificante se envía solo tras v2', opts, () => browser('real-proof'));
test('el navegador envía 8 MiB en una sola petición binaria con la identidad confirmada', opts, () => browser('multi-proof'));
test('sin versión confirmada no se repite el alta ni se envía el justificante', opts, () => browser('missing-version'));
test('rechazo de validación comprobado permite corregir y un nuevo envío solo manual', opts, () => browser('validation-rejected'));
for (const scenario of ['missing-ids', 'mismatched-ids', 'invalid-ids', 'missing-family', 'contradictory-success', 'success-with-error', 'changed-session', 'old-proof', 'old-proof-415', 'bad-proof-status', 'bad-proof-ok', 'bad-proof-json', 'network-proof']) {
  test(`alta o justificante sin confirmación: ${scenario}`, opts, () => browser(scenario));
}
for (const scenario of ['unmarked', 'no-version', 'version-string', 'marker-string', 'marker-false', 'ok-true', 'no-error', 'empty-error', 'error-number', 'error-control', 'extra', 'content-type', 'invalid-json', 'null', 'array', '409', '500', '404', '429', '200', '201', '302']) {
  test(`rechazo no inequívoco permanece sin confirmar: ${scenario}`, opts, () => browser(`ambiguous-${scenario}`));
}
test('backend antiguo 404 HTML: error visible y ninguna vuelta a v1 o Stripe', opts, () => browser('old-html'));
test('backend antiguo 404 HTML: el mensaje no debe invitar a repetir un alta no confirmada', opts, () => browser('old-html-no-retry'));
test('interrupción de red: el mensaje no debe invitar a repetir un alta no confirmada', opts, () => browser('network-error'));
