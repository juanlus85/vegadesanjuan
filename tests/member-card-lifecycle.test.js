import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { build } from 'esbuild';

// Las peticiones API y las identidades son completamente ficticias. Solo se
// intercepta la asignación de ubicación para observarla sin salir de la página;
// el resto del componente, incluida la validación de la URL, es el real.
const component = fileURLToPath(new URL('../client/src/components/MemberArea.tsx', import.meta.url));
const fixture = fileURLToPath(new URL('./member-card-lifecycle.browser.tsx', import.meta.url));
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'member-card-lifecycle-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });
if (chromium) {
  const bundle = await build({
    entryPoints: [fixture], bundle: true, write: false, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    plugins: [{ name: 'intercept-only-navigation', setup(builder) {
      builder.onLoad({ filter: /MemberArea\.tsx$/ }, async args => {
        assert.equal(args.path, component);
        const source = await readFile(args.path, 'utf8');
        const original = 'window.location.assign(target.href);';
        assert.equal(source.split(original).length, 2, 'El test debe interceptar un solo punto de navegación');
        return { contents: source.replace(original, '(globalThis as any).__syntheticCheckoutAssign(target.href);'), loader: 'tsx', resolveDir: join(component, '..') };
      });
    } }],
  });
  await writeFile(join(dir, 'fixture.js'), bundle.outputFiles.find(file => file.path.endsWith('.js')).contents);
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="es"><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="result">PENDING</pre><script src="./fixture.js"></script></body></html>');
}
// El tiempo virtual de --dump-dom puede terminar antes de que Chromium ejecute
// tareas nativas de Web Locks. CDP utiliza una tubería local y espera el
// resultado observable en tiempo real, sin abrir un puerto ni acceder a red.
async function browser(scenario) {
  const page = pathToFileURL(join(dir, 'index.html'));
  page.searchParams.set('scenario', scenario);
  const run = spawn(chromium, [
    '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${join(dir, `profile-${scenario}`)}`,
    '--remote-debugging-pipe', '--no-startup-window',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '', buffer = '', nextId = 0, exited = false;
  const pending = new Map(), externalRequests = [];
  run.stderr.setEncoding('utf8');
  run.stdio[4].setEncoding('utf8');
  run.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
  const failPending = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  run.on('error', failPending);
  run.on('exit', (code, signal) => { exited = true; failPending(new Error(`Chromium terminó (${code ?? signal}): ${stderr}`)); });
  run.stdio[3].on('error', failPending);
  run.stdio[4].on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (message.method === 'Network.requestWillBeSent' && /^(https?|wss?):/i.test(message.params.request.url)) externalRequests.push(message.params.request.url);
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
    run.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
  });
  const closed = new Promise(resolve => run.once('close', resolve));
  const timer = setTimeout(() => { failPending(new Error(`Tiempo agotado en Chromium: ${stderr}`)); run.kill('SIGKILL'); }, 35000);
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
      if (result && result !== 'PENDING') {
        assert.equal(result, 'OK', `Escenario ${scenario}: ${result}`);
        assert.deepEqual(externalRequests, [], `No se permite ningún intento de red: ${scenario}`);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } finally {
    clearTimeout(timer);
    if (!exited) run.kill('SIGKILL');
    await closed;
  }
}
const options = { skip: !chromium && 'Chromium no está instalado', timeout: 45000 };
for (const scenario of [
  'notice-return', 'notice-cancel', 'initial-loading', 'initial-summary', 'initial-events',
  'initial-no-session', 'initial-invalid-identity', 'initial-summary-mismatch',
  'status-pre-auth-route', 'status-pre-auth-user', 'status-401',
  'status-route', 'status-logout', 'status-unmount', 'status-user', 'status-family', 'status-expired',
  'setup-disabled', 'setup-valid', 'setup-invalid-url', 'setup-401', 'setup-pre-auth-route', 'setup-pre-auth-user', 'setup-route', 'setup-logout', 'setup-unmount',
  'setup-user', 'setup-family', 'setup-expired', 'setup-post-auth-route',
  'annual-2026-exempt', 'annual-2026-forged-status', 'annual-2026-pending', 'annual-2026-future',
  'annual-2027-no-charge', 'annual-2027-ineligible', 'annual-2027-future-due', 'annual-2027-wrong-year', 'annual-2027-wrong-family', 'annual-2027-paid', 'annual-2027-extra', 'annual-2027-inactive', 'annual-2027-nonmember',
  'annual-single', 'annual-subscription', 'annual-double-click', 'annual-pre-auth-user', 'annual-post-auth-user', 'annual-route',
]) test(`Tarjeta y avisos sintéticos sin red: ${scenario}`, options, () => browser(scenario));
