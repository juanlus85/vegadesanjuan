import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const component = await readFile(new URL('../client/src/components/ManualAnnualStripe.tsx', import.meta.url), 'utf8');
const server = await readFile(new URL('../server/routes/manual-stripe-intents.js', import.meta.url), 'utf8');
test('texto y versión de consentimiento están sincronizados literalmente', () => {
  for (const name of ['VERSION', 'TEXT']) {
    const find = source => source.match(new RegExp(`(?:MANUAL_)?SUBSCRIPTION_CONSENT_${name} = '([^']+)'`))?.[1];
    assert.ok(find(server)); assert.equal(find(component), find(server));
  }
});
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'manual-annual-ui-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const fixture = fileURLToPath(new URL('./manual-annual-stripe.browser.tsx', import.meta.url));
  const noCss = { name: 'no-css', setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })); } };
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', plugins: [noCss], logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
for (const scenario of [
  'payment', 'subscription', 'session-changed', 'pre-session-changed', 'preexisting', 'unsupported-lock', 'safe-disabled', 'safe-busy',
  'safe-session-changed', 'safe-session-network', 'safe-slow-session',
  'unsafe-generic', 'unsafe-network', 'unsafe-commit', 'unsafe-malformed', 'unsafe-late',
  'unsafe-identity', 'unsafe-family', 'unsafe-request', 'unsafe-charge', 'unsafe-mode', 'unsafe-status', 'unsafe-ok',
  'unsafe-replaced', 'unsafe-owner-replaced', 'unsafe-owner-deleted', 'unsafe-remove-error', 'unsafe-interference', 'unsafe-unmounted', 'cross-tab-lock',
]) {
  test(`Flujo anual sintético sin red: ${scenario}`, { skip: !chromium, timeout: 45000 }, () => {
    const url = pathToFileURL(join(dir, 'index.html')); url.searchParams.set('scenario', scenario);
    const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`, '--virtual-time-budget=100000', '--dump-dom', url.href], { encoding: 'utf8', timeout: 40000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr); assert.equal(run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1], 'OK');
  });
}
