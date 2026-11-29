import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { build } from 'esbuild';

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'member-proof-delete-'));
const fixture = fileURLToPath(new URL('./member-proof-delete.browser.tsx', import.meta.url));
let server;
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});
if (chromium) {
  const bundle = await build({ entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent' });
  for (const file of bundle.outputFiles) await writeFile(file.path, file.contents);
}
const receipts = [];
if (chromium) {
  server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE' && req.url === '/api/member/transfer-proof/11111111-1111-4111-8111-111111111111') {
      receipts.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: '11111111-1111-4111-8111-111111111111', purgePending: false })); return;
    }
    if (req.url?.startsWith('/fixture.js')) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(await readFile(join(dir, 'fixture.js'))); return; }
    if (req.url?.startsWith('/fixture.css')) { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(await readFile(join(dir, 'fixture.css'))); return; }
    if (req.url?.startsWith('/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="/fixture.js"></script></body></html>'); return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
}
async function browser(scenario, profile = scenario) {
  const url = `http://127.0.0.1:${server.address().port}/index.html?scenario=${encodeURIComponent(scenario)}`;
  const args = [
    '--headless', '--window-size=320,900', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--user-data-dir=${join(dir, `profile-${profile}`)}`,
    '--virtual-time-budget=5000', '--dump-dom', url,
  ];
  const child = spawn(chromium, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 40000);
  const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  clearTimeout(timeout);
  assert.equal(status, 0, `Chromium no terminó correctamente: ${stderr}`);
  const result = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
  assert.equal(result, 'OK', `Escenario ${scenario}: ${result || `sin resultado; DOM: ${stdout.slice(0, 1500)}; stderr: ${stderr.slice(-1000)}`}`);
}
const scenarios = ['cancel', 'success', 'order', 'orders-unpublished', 'orders-disabled', 'orders-events-error', 'origin', 'pending-202', 'uncertain-503', 'review-fail', 'network', 'malformed', 'wrong-id', 'expired-response', 'pre-user', 'pre-family', 'pre-route', 'double', 'late-route', 'late-unmount', 'late-logout', 'late-user', 'late-family', 'late-expired', 'late-list', 'late-post-auth-route', 'responsive', 'upload-persist', 'upload-late', 'upload-storage-unavailable'];
for (const target of ['charge', 'order']) for (const status of ['paid', 'cancelled']) {
  for (const action of ['success', 'pending', 'pre-user', 'late-family', 'empty']) scenarios.push(`closed-${target}-${status}-${action}`);
}
scenarios.push('transition-order-paid', 'transition-order-cancelled');
for (const scenario of scenarios) test(`Borrado sintético de justificantes: ${scenario}`, { skip: !chromium && 'Chromium no está instalado', timeout: 45000 }, async () => {
  const before = receipts.length;
  await browser(scenario);
  if (scenario === 'upload-persist') await browser('upload-persist-check', 'upload-persist');
  if (scenario === 'origin') {
    assert.equal(receipts.length, before + 1, 'Solo un DELETE alcanza el servidor local sintético');
    const h = receipts.at(-1).headers;
    assert.equal(h.origin, `http://127.0.0.1:${server.address().port}`, 'Chromium envía Origin del navegador en DELETE');
    assert.equal(h['x-requested-with'], 'XMLHttpRequest');
    assert.equal(h['x-expected-user-id'], '11');
    assert.equal(h['x-expected-family-id'], '21');
  } else assert.equal(receipts.length, before, 'Ningún otro escenario contacta la API local');
});
