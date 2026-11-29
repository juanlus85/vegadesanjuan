import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

// Navegador temporal, file://, red simulada y sin base de datos.
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'admin-csv-lifecycle-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const fixture = fileURLToPath(new URL('./admin-csv-lifecycle.browser.tsx', import.meta.url));
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
function browser(scenario) {
  const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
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
const opts = { skip: !chromium && 'Chromium no está instalado', timeout: 45000 };
for (const scenario of ['fetch-logout', 'fetch-route', 'fetch-unmount', 'blob-logout', 'blob-route', 'blob-unmount', 'download', 'link-warning']) {
  test(`admin Chromium sintético: ${scenario}`, opts, () => browser(scenario));
}
