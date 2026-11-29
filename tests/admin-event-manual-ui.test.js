import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'admin-manual-event-ui-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./admin-event-manual.browser.tsx', import.meta.url))], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent' });
  for (const output of bundle.outputFiles) await writeFile(output.path, output.contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="./fixture.css"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
for (const scenario of ['display', 'verify', 'invalid', 'uncertain', 'session', 'verify-session-race', 'changed-after', 'malformed', 'close-in-flight', 'proof-error', 'cancel', 'cancel-empty', 'cancel-uncertain', 'cancel-session-race', 'destinations', 'purge-success', 'purge-pending', 'purge-uncertain']) {
  test(`Administración de entradas: ${scenario}`, { skip: !chromium && 'Chromium no está instalado', timeout: 45000 }, () => {
    const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
    const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=390,844', `--user-data-dir=${join(dir, `profile-${scenario}`)}`, '--virtual-time-budget=5000', '--dump-dom', page.href], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(run.status, 0, run.error || run.stderr);
    const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(result, 'OK', `Escenario ${scenario}: ${result || 'sin resultado'}`);
  });
}
