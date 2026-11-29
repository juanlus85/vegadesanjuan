import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'annual-integration-ui-'));
after(async () => rm(dir, { recursive: true, force: true }));
if (chromium) {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL('./annual-integration.browser.tsx', import.meta.url))], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', plugins: [{ name: 'no-css', setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' })); } }], logLevel: 'silent' });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles[0].contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}

// --dump-dom con tiempo virtual puede adelantarse a las tareas nativas (por
// ejemplo Response.json y Web Locks). El canal CDP usa tuberías locales, no un
// puerto de red, y permite esperar el resultado observable con tiempo real.
async function runBrowser(page, profile) {
  const browser = spawn(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-startup-window'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '', buffer = '', nextId = 0, exited = false;
  const pending = new Map();
  browser.stderr.setEncoding('utf8');
  browser.stdio[4].setEncoding('utf8');
  browser.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
  const failPending = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  browser.on('error', failPending);
  browser.on('exit', (code, signal) => { exited = true; failPending(new Error(`Chromium terminó (${code ?? signal}): ${stderr}`)); });
  browser.stdio[3].on('error', failPending);
  browser.stdio[4].on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!message.id || !pending.has(message.id)) continue;
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(`CDP ${message.error.message}`));
      else resolve(message.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (exited) return reject(new Error(`Chromium terminó antes de ${method}: ${stderr}`));
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const closed = new Promise(resolve => browser.once('close', resolve));
  const timer = setTimeout(() => { failPending(new Error(`Tiempo agotado en Chromium: ${stderr}`)); browser.kill('SIGKILL'); }, 35000);
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Network.enable', {}, sessionId);
    await send('Network.setBlockedURLs', { urls: ['http://*', 'https://*', 'ws://*', 'wss://*'] }, sessionId);
    await send('Page.navigate', { url: page.href }, sessionId);
    for (;;) {
      const evaluated = await send('Runtime.evaluate', { expression: "document.getElementById('result')?.textContent ?? ''", returnByValue: true }, sessionId);
      if (evaluated.exceptionDetails) throw new Error(JSON.stringify(evaluated.exceptionDetails));
      const result = evaluated.result.value;
      if (result && result !== 'PENDING') return result;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } finally {
    clearTimeout(timer);
    if (!exited) browser.kill('SIGKILL');
    await closed;
  }
}

for (const scenario of ['2026', 'eligible', 'inactive', 'paid', 'extra', 'wrong-family', 'wrong-amount', 'future-date', 'past-year', 'future-year', 'admin']) {
  test(`Integración anual de paneles, sin red: ${scenario}`, { skip: !chromium && 'Chromium no instalado', timeout: 45000 }, async () => {
    const page = pathToFileURL(join(dir, 'index.html')); page.searchParams.set('scenario', scenario);
    const result = await runBrowser(page, join(dir, `profile-${scenario}`));
    assert.equal(result, 'OK', result);
  });
}
