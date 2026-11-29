import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AdminArea from '../client/src/components/AdminArea';

// Toda la red, personas y CSV son sintéticos; no se monta App ni un backend.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const calls: { path: string; options: RequestInit }[] = [];
const created: string[] = [], revoked: string[] = [], clicked: { href: string; name: string }[] = [], confirmations: string[] = [];
let navigate!: (to: string) => void;
let resolveFetch!: (response: Response) => void;
let resolveBlob!: (blob: Blob) => void;
let resolveLogout!: (response: Response) => void;
let blobRequested = false;
const json = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
const csv = () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/csv; charset=utf-8' }), blob: () => {
  blobRequested = true;
  return scenario.startsWith('blob-') ? new Promise<Blob>(resolve => { resolveBlob = resolve; }) : Promise.resolve(new Blob(['sintético'], { type: 'text/csv' }));
} } as Response);
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ user: { id: 3, name: 'Administradora sintética' } }));
  if (path === '/api/admin/overview') return Promise.resolve(json({ counts: {} }));
  if (path === '/api/admin/families') return Promise.resolve(json({ families: [{ id: 5, name: 'Familia histórica', address: 'Dirección sintética', status: 'active' }] }));
  if (path === '/api/admin/charges') return Promise.resolve(json({ charges: [] }));
  if (path === '/api/admin/events') return Promise.resolve(json({ events: [] }));
  if (path === '/api/admin/settings') return Promise.resolve(json({ settings: {} }));
  if (path === '/api/auth/logout') return new Promise<Response>(resolve => { resolveLogout = resolve; });
  if (path === '/api/admin/link-candidates') return Promise.resolve(json({ candidates: [{ userId: 21, familyId: 10, userName: 'Cuenta sintética', email: 'cuenta@example.invalid', address: 'Origen sintético' }] }));
  if (path.startsWith('/api/admin/export/')) return scenario.startsWith('fetch-') ? new Promise<Response>(resolve => { resolveFetch = resolve; }) : Promise.resolve(csv());
  throw new Error(`Red no permitida: ${path}`);
}) as typeof fetch;
URL.createObjectURL = () => { const url = `blob:sintetico-${created.length + 1}`; created.push(url); return url; };
URL.revokeObjectURL = url => { revoked.push(url); };
HTMLAnchorElement.prototype.click = function () { clicked.push({ href: this.href, name: this.download }); };
window.confirm = question => { confirmations.push(String(question)); return false; };
function Navigation() { navigate = useNavigate(); return null; }
const root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function button(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(el => el.getAttribute('aria-label') === label || el.textContent?.trim() === label);
  check(found, `No se encuentra el botón ${label}; pantalla: ${document.body.textContent}; peticiones: ${calls.map(call => call.path).join(', ')}`); return found;
}
function click(el: HTMLElement) { act(() => { el.click(); }); }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); }); }
async function route(path: string) { await act(async () => { navigate(path); }); }
function selectValue(element: HTMLSelectElement, value: string) { act(() => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); }); }
async function main() {
  const initial = scenario === 'link-warning' ? '/admin/socios' : '/admin/configuracion';
  await act(async () => { root.render(<MemoryRouter initialEntries={[initial]}><Navigation /><Routes><Route path="/admin/*" element={<AdminArea />} /><Route path="/fuera" element={<p>Fuera de administración</p>} /></Routes></MemoryRouter>); });
  await flush();
  if (scenario === 'link-warning') {
    click(button('Vincular cuenta existente')); await flush();
    const panel = document.querySelector('[aria-labelledby="link-family-title"]'); check(panel, 'Falta el panel de vinculación');
    const checkWarning = (warning: string) => {
      for (const part of ['alta v2', 'comentarios', 'contacto del segundo asociado', 'hijos', 'fechas de nacimiento', 'familia provisional inactiva', 'No se trasladan ni se fusionan automáticamente', 'Revisa manualmente ambas familias']) check(warning.includes(part), `Falta en el aviso: ${part}`);
    };
    checkWarning(panel.textContent || '');
    const selects = panel.querySelectorAll('select'); check(selects.length === 2, 'Faltan selectores');
    selectValue(selects[0], '21'); selectValue(selects[1], '5');
    const form = panel.querySelector('form'); check(form, 'Falta formulario');
    act(() => { form.requestSubmit(); });
    check(confirmations.length === 1, 'Debe pedirse confirmación'); checkWarning(confirmations[0]);
    check(!calls.some(call => call.options.method === 'POST'), 'Cancelar no debe enviar la vinculación');
  } else if (scenario === 'download') {
    click(button('Comentarios del alta')); await flush();
    click(button('Contactos del segundo asociado')); await flush();
    check(clicked.length === 2 && clicked[0].name === 'comentarios-alta.csv' && clicked[1].name === 'contactos-segundo-asociado.csv', 'Los dos CSV deben descargarse normalmente');
    check(calls.filter(call => call.path.startsWith('/api/admin/export/')).every(call => call.options.cache === 'no-store' && call.options.credentials === 'same-origin' && call.options.signal), 'Petición autenticada y abortable');
    await route('/admin/socios');
    check(created.length === 2 && revoked.length === 2, 'Las URL deben liberarse al salir');
    check(document.querySelectorAll('a[download="comentarios-alta.csv"],a[download="contactos-segundo-asociado.csv"]').length === 0, 'Sin enlaces residuales');
  } else {
    click(button('Comentarios del alta')); await flush();
    const exportCall = calls.find(call => call.path === '/api/admin/export/registration-comments');
    check(exportCall?.options.signal && !exportCall.options.signal.aborted, 'La señal debe estar inicialmente activa');
    if (scenario.startsWith('blob-')) check(blobRequested, 'La conversión del blob debe estar pendiente');
    if (scenario.endsWith('-logout')) click(button('Cerrar sesión'));
    else if (scenario.endsWith('-unmount')) await route('/fuera');
    else await route('/admin/socios');
    check(exportCall.options.signal.aborted, 'Salir debe abortar la petición');
    await act(async () => { if (scenario.startsWith('fetch-')) resolveFetch(csv()); else resolveBlob(new Blob(['sintético'], { type: 'text/csv' })); });
    await flush();
    check(created.length === 0 && clicked.length === 0, 'Una respuesta obsoleta nunca debe crear URL ni descargar');
    check(!document.body.textContent?.includes('No se ha podido conectar con el servidor'), 'El aborto no debe mostrar error');
    if (scenario.endsWith('-logout')) { await act(async () => { resolveLogout(json({ ok: true })); }); await flush(); }
    if (scenario.endsWith('-route')) { await route('/admin/configuracion'); check(!button('Comentarios del alta').disabled, 'La descarga debe quedar disponible al volver'); }
  }
  act(() => { root.unmount(); });
  document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
