import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'smtp-ui-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const fixture = fileURLToPath(new URL('./smtp-diagnostics.browser.tsx', import.meta.url));
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
for (const scenario of ['success', 'category', 'bad-json', 'bad-identity', 'changed-session', 'rate', 'network', 'double', 'route', 'logout', 'unmount']) {
  test(`SMTP interfaz Chromium: ${scenario}`, { skip: !chromium && 'Chromium no está instalado', timeout: 45000 }, () => {
    const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
    const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`, '--virtual-time-budget=5000', '--dump-dom', page.href], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(run.status, 0, `Chromium: ${run.error || run.stderr}`);
    const result = run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert.equal(result, 'OK', `${scenario}: ${result || 'sin resultado'}`);
  });
}
