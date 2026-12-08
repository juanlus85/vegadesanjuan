import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const html = await readFile(new URL('../client/index.html', import.meta.url), 'utf8');
const chromium = spawnSync('sh', ['-c', 'command -v chromium || command -v chromium-browser'], { encoding: 'utf8' }).stdout.trim();
const dir = await mkdtemp(join(tmpdir(), 'vega-startup-'));
after(async () => { await rm(dir, { recursive: true, force: true }); });

test('el HTML conserva el contenido alternativo y desactiva la carga sin JavaScript', () => {
  assert.match(html, /<noscript><style>#startup-loader\{display:none\}<\/style><\/noscript>/);
  assert.match(html, /<main id="initial-content">[\s\S]*Un barrio que nos une/);
  assert.match(html, /<div id="root">\s*<div id="startup-loader"/);
  assert.match(html, /<a href="">vuelve a intentarlo<\/a>/);
});

if (chromium) {
  await build({
    stdin: {
      contents: `import React from 'react';
        import { createRoot } from 'react-dom/client';
        const result = document.getElementById('result');
        try {
          const loader = document.getElementById('startup-loader');
          const rect = loader.getBoundingClientRect();
          if (getComputedStyle(loader).position !== 'fixed' || rect.left > 0 || rect.top > 0 || rect.right < innerWidth || rect.bottom < innerHeight) throw Error('La carga no cubre la pantalla');
          if (!loader.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))) throw Error('El contenido inicial queda por delante');
          if (getComputedStyle(document.getElementById('startup-help')).visibility !== 'hidden') throw Error('El aviso aparece demasiado pronto');
          if (location.search === '?slow') {
            setTimeout(() => { result.textContent = getComputedStyle(document.getElementById('startup-help')).visibility === 'visible' ? 'OK' : 'ERROR: falta el enlace de recuperación'; }, 12500);
          } else {
            createRoot(document.getElementById('root')).render(React.createElement('main', {id: 'section'}, 'Sección solicitada'));
            setTimeout(() => { result.textContent = !document.getElementById('startup-loader') && document.getElementById('section')?.textContent === 'Sección solicitada' ? 'OK' : 'ERROR: carga no retirada'; }, 100);
          }
        } catch (error) { result.textContent = 'ERROR: ' + error.message; }`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'jsx',
    }, bundle: true, outfile: join(dir, 'fixture.js'), platform: 'browser', format: 'iife', logLevel: 'silent',
  });
  const fixture = html.replace('<script type="module" src="/src/main.tsx"></script>', '<pre id="result">PENDING</pre><script src="./fixture.js"></script>');
  await writeFile(join(dir, 'index.html'), fixture);
}

for (const [scenario, time] of [['mount', 1000], ['slow', 13500]]) {
  test(`pantalla de carga local: ${scenario}`, { skip: !chromium && 'Chromium no está instalado', timeout: 30000 }, () => {
    const page = pathToFileURL(join(dir, 'index.html')); page.search = `?${scenario}`;
    const run = spawnSync(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--disable-extensions', '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=390,844', `--user-data-dir=${join(dir, `profile-${scenario}`)}`, `--virtual-time-budget=${time}`, '--dump-dom', page.href], { encoding: 'utf8', timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(run.status, 0, run.error || run.stderr);
    assert.equal(run.stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1], 'OK');
  });
}
