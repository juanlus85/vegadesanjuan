import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import FamilyCsvImport from '../client/src/components/FamilyCsvImport';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario');
const calls: { path: string; options: RequestInit }[] = [];
let imports = 0;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: { id: scenario === 'session' ? 2 : 1, role: 'admin' } }));
  if (path === '/api/admin/family-import/preview') return Promise.resolve(json({ ok: true, identity: { userId: 1 }, importEnabled: true, rows: [
    { row: 2, status: 'valid', errors: [], review: [], warnings: [], duplicates: [{ type: 'correo_bd', familyId: '42' }], values: { nombre_titular: '<img src=x onerror=alert(1)>', fuente: 'Lista ficticia' } },
    { row: 3, status: 'review', errors: [], review: ['Falta vivienda.'], warnings: [], duplicates: [], values: { nombre_titular: 'Otra' } },
  ] }));
  if (path === '/api/admin/family-import/import') {
    imports++;
    const payload = JSON.parse(String(options.body));
    if ((scenario === 'uncertain' || scenario === 'reload') && imports === 1) return Promise.reject(new TypeError('Red interrumpida'));
    return Promise.resolve(json({ ok: true, identity: { userId: 1 }, requestId: payload.requestId, imported: [{ row: 2, familyId: '88' }] }));
  }
  if (path.includes('/result/')) return Promise.resolve(json({ ok: false, code: 'FAMILY_IMPORT_NOT_FOUND', error: 'No hay recibo disponible aún' }, 404));
  throw new Error(`Petición no permitida: ${path}`);
}) as typeof fetch;
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function waitFor(condition: () => unknown) { for (let i = 0; i < 200 && !condition(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); check(condition(), 'Tiempo de espera agotado'); }
async function run() {
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<FamilyCsvImport userId={1} />));
  check(document.body.textContent?.includes('otras rutas pueden crear'), 'Se informa de la carrera');
  const picker = document.querySelector<HTMLInputElement>('input[type=file]'); check(picker, 'Falta selector');
  const data = new DataTransfer();
  data.items.add(scenario === 'invalid' ? new File([new Uint8Array([255])], 'datos.csv') : new File(['fuente;nombre\r\nlista;Ficticio\r\n'], 'datos.csv', { type: 'text/csv' }));
  await act(async () => { picker.files = data.files; picker.dispatchEvent(new Event('change', { bubbles: true })); });
  const preview = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent?.includes('Previsualizar sin guardar')); check(preview && !preview.disabled, 'Previsualización habilitada');
  await act(async () => { preview.click(); });
  if (scenario === 'invalid') { await waitFor(() => document.body.textContent?.includes('UTF-8 válido')); check(calls.length === 0, 'No se envía UTF-8 defectuoso'); return; }
  await waitFor(() => calls.some(call => call.path === '/api/auth/me'));
  const call = calls.find(item => item.path.endsWith('/preview')); check(call, 'Falta petición');
  check(call.options.method === 'POST' && call.options.redirect === 'error' && (call.options.headers as any)['X-Expected-User-Id'] === '1', 'Identidad y método');
  if (scenario === 'session') { await waitFor(() => document.body.textContent?.includes('La sesión ha cambiado')); check(!document.body.textContent?.includes('Fila 2:'), 'No se muestran datos a otra identidad'); return; }
  await waitFor(() => document.body.textContent?.includes('Fila 2:'));
  check(document.body.textContent?.includes('Posible correo de la familia #42'), 'Duplicado visible');
  const detail = document.querySelector('details'); check(detail && !detail.querySelector('img'), 'No se interpreta HTML del CSV');
  const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
  check(boxes.length === 3 && boxes[1].disabled && boxes[2].disabled, 'Fila incompleta no seleccionable y confirmación inicialmente deshabilitada');
  await act(async () => { boxes[0].click(); });
  const confirm = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')][2];
  const send = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => /Confirmar importación/.test(x.textContent || ''));
  check(send && send.disabled, 'No se envía sin confirmación');
  await act(async () => { confirm.click(); send.click(); });
  if (scenario === 'uncertain' || scenario === 'reload') {
    await waitFor(() => document.body.textContent?.includes('Resultado posiblemente incierto'));
    const first = JSON.parse(String(calls.find(x => x.path.endsWith('/import'))!.options.body));
    const stored = localStorage.getItem('family-csv-import-pending-1');
    check(stored && JSON.parse(stored).requestId === first.requestId && /^[0-9a-f]{64}$/.test(JSON.parse(stored).payloadHash) && !stored.includes('Ficticio'), 'UUID y huella persistidos sin CSV');
    if (scenario === 'reload') {
      await act(async () => root.unmount());
      const restored = createRoot(document.getElementById('root')!);
      await act(async () => restored.render(<FamilyCsvImport userId={1} />));
      check(document.body.textContent?.includes(first.requestId), 'Referencia recuperada al recargar');
      const picker2 = document.querySelector<HTMLInputElement>('input[type=file]'); check(picker2, 'Selector tras recarga');
      const same = new DataTransfer(); same.items.add(new File(['fuente;nombre\r\nlista;Ficticio\r\n'], 'datos.csv', { type: 'text/csv' }));
      await act(async () => { picker2.files = same.files; picker2.dispatchEvent(new Event('change', { bubbles: true })); });
      const select = document.querySelector<HTMLSelectElement>('select'); check(select, 'Separador');
      const prepare = async (value: string) => {
        await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
        const previewAgain = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent?.includes('Previsualizar sin guardar')); check(previewAgain, 'Previsualizar de nuevo');
        await act(async () => { previewAgain.click(); }); await waitFor(() => document.body.textContent?.includes('Fila 2:'));
        const cb = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
        await act(async () => { cb[0].click(); }); await act(async () => { cb[2].click(); });
      };
      await prepare(',');
      let retryWrong = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent?.includes('Reintentar con la misma referencia')); check(retryWrong, 'Botón de reintento');
      await act(async () => { retryWrong!.click(); }); await waitFor(() => document.body.textContent?.includes('no coinciden con el lote pendiente'));
      check(imports === 1, 'Una carga distinta nunca se envía al reintentar');
      await prepare(';');
    }
    const checkButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent === 'Consultar recibo'); check(checkButton, 'Recuperación disponible');
    await act(async () => { checkButton.click(); });
    await waitFor(() => document.body.textContent?.includes('no demuestra'));
    const retry = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent?.includes('Reintentar con la misma referencia')); check(retry && !retry.disabled, 'Reintento disponible');
    await act(async () => { retry.click(); });
    await waitFor(() => document.body.textContent?.includes('1 familias importadas'));
    const last = JSON.parse(String(calls.filter(x => x.path.endsWith('/import'))[1].options.body));
    check(JSON.stringify(first) === JSON.stringify(last), 'El reintento conserva UUID y carga');
  } else {
    await waitFor(() => document.body.textContent?.includes('1 familias importadas'));
    const sent = JSON.parse(String(calls.find(x => x.path.endsWith('/import'))!.options.body));
    check(sent.confirm === true && JSON.stringify(sent.rows) === '[2]' && typeof sent.requestId === 'string', 'Se confirma solo fila válida con UUID');
  }
  check(localStorage.getItem('family-csv-import-pending-1') === null, 'Recibo definitivo limpia referencia pendiente');
}
run().then(() => { document.getElementById('result')!.textContent = 'OK'; }).catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error.stack || error}`; });
