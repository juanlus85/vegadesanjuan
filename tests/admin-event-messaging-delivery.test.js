import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'admin-event-messaging-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./admin-event-messaging-delivery.browser.tsx', import.meta.url))], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  const styles = await readFile(new URL('../client/src/components/Private.css', import.meta.url), 'utf8');
  await writeFile(join(dir, 'index.html'), `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${styles}</style><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></html>`);
}
for (const scenario of ['messages', 'messages-error', 'messages-validation', 'delivery', 'delivery-card', 'delivery-error', 'identity', 'proofs', 'unavailable', 'attempts-unavailable']) test(`Interfaz administrativa de eventos y justificantes: ${scenario}`, { skip: !chromium && 'Chromium no disponible', timeout: 45000 }, () => {
  const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
  const result = spawnSync(chromium, ['--headless', '--window-size=400,1000', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`, '--virtual-time-budget=5000', '--dump-dom', page.href], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, result.error || result.stderr);
  const output = result.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(output, 'OK', output || 'Sin resultado');
});
