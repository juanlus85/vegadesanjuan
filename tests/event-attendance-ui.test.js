import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'vega-attendance-ui-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./event-attendance.browser.tsx', import.meta.url))], bundle: true, write: false,
    outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles.find(f => f.path.endsWith('.js')).contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
for (const scenario of ['historical', 'invalid', 'manual', 'uncertain', 'no-proof', 'order-proof-uncertain', 'order-proof-session', 'invalid-file', 'oversize-file', 'ticket-historical', 'rejected-signature', 'storage-blocked', 'order-key-cleanup-fails', 'post-order-read-fails', 'charge', 'proof-uncertain', 'proof-session']) test(`Interfaz sintética: ${scenario}`, { skip: !chromium && 'Chromium no está instalado', timeout: 45000 }, () => {
  const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
  const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, scenario)}`, '--virtual-time-budget=5000', '--dump-dom', page.href], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(run.status, 0, run.error || run.stderr);
  const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(result, 'OK', `Escenario ${scenario}: ${result || 'sin resultado'}`);
});
