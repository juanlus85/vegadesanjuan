import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import AdminArea from '../client/src/components/AdminArea';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const calls: { path: string; options: RequestInit }[] = [];
let navigate!: (to: string) => void;
let resolveDiagnostic!: (response: Response) => void;
let resolveLogout!: (response: Response) => void;
let authCalls = 0;
const json = (data: unknown, status = 200, type = 'application/json') => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': type }), json: async () => data } as Response);
const good = () => json({ ok: true, identity: { userId: 3 }, verified: true, category: 'success', message: 'RAW_SERVER_SECRET' });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') { authCalls++; return Promise.resolve(json({ ok: true, user: { id: scenario === 'changed-session' && authCalls > 1 ? 4 : 3, role: 'admin', name: 'Administradora sintética' } })); }
  if (path === '/api/admin/overview') return Promise.resolve(json({ ok: true, counts: {} }));
  if (path === '/api/admin/families') return Promise.resolve(json({ ok: true, families: [] }));
  if (path === '/api/admin/charges') return Promise.resolve(json({ ok: true, charges: [] }));
  if (path === '/api/admin/events') return Promise.resolve(json({ ok: true, events: [] }));
  if (path === '/api/admin/settings') return Promise.resolve(json({ ok: true, settings: {} }));
  if (path === '/api/auth/logout') return new Promise<Response>(resolve => { resolveLogout = resolve; });
  if (path === '/api/admin/settings/smtp-diagnostics') {
    if (['double', 'route', 'logout', 'unmount'].includes(scenario)) return new Promise<Response>(resolve => { resolveDiagnostic = resolve; });
    if (scenario === 'category') return Promise.resolve(json({ ok: true, verified: false, category: 'tls', identity: { userId: 3 }, message: 'RAW_SERVER_SECRET' }));
    if (scenario === 'bad-json') return Promise.resolve(json({ ok: true, verified: true, category: 'success', identity: { userId: 3 } }, 200, 'text/html'));
    if (scenario === 'bad-identity') return Promise.resolve(json({ ok: true, verified: true, category: 'success', identity: { userId: 4 } }));
    if (scenario === 'rate') return Promise.resolve(json({ ok: false, error: 'RAW_SERVER_SECRET' }, 429));
    if (scenario === 'network') return Promise.reject(new Error('RAW_SERVER_SECRET'));
    return Promise.resolve(good());
  }
  throw new Error(`Red no permitida: ${path}`);
}) as typeof fetch;
function Navigation() { navigate = useNavigate(); return null; }
const root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}: ${document.body.textContent}`); }
function button(label: string) { const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(el => el.getAttribute('aria-label') === label || el.textContent?.trim() === label); check(found, `Falta botón ${label}`); return found; }
function click(el: HTMLElement) { act(() => { el.click(); }); }
async function flush() { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); }
async function main() {
  await act(async () => { root.render(<MemoryRouter initialEntries={['/admin/configuracion']}><Navigation /><Routes><Route path="/admin/*" element={<AdminArea />} /><Route path="/fuera" element={<p>Fuera</p>} /></Routes></MemoryRouter>); });
  await flush();
  const body = () => document.body.textContent || '';
  for (const phrase of ['ajustes guardados', 'sin enviar correos', 'no garantiza la entrega', '465', 'TLS directo', '587', 'STARTTLS', 'verificación de certificados']) check(body().includes(phrase), `Falta aviso ${phrase}`);
  const control = button('Comprobar conexión SMTP'); click(control); click(control); await flush();
  const requests = calls.filter(call => call.path === '/api/admin/settings/smtp-diagnostics');
  check(requests.length === 1, 'No debe haber reintentos ni doble petición');
  const options = requests[0].options; check(options.method === 'POST' && options.body === '{}' && options.credentials === 'same-origin' && options.signal, 'Contrato de petición');
  check((options.headers as Record<string, string>)['X-Expected-User-Id'] === '3' && (options.headers as Record<string, string>)['Content-Type'] === 'application/json', 'Identidad y JSON');
  if (['route', 'logout', 'unmount'].includes(scenario)) {
    if (scenario === 'logout') click(button('Cerrar sesión'));
    else await act(async () => { navigate(scenario === 'route' ? '/admin/socios' : '/fuera'); });
    check(options.signal!.aborted, 'Salir debe abortar la solicitud');
    await act(async () => { resolveDiagnostic(good()); }); await flush();
    check(!body().includes('Conexión, TLS y autenticación SMTP comprobados'), 'No debe mostrarse un resultado tardío');
    if (scenario === 'logout') { await act(async () => { resolveLogout(json({ ok: true })); }); await flush(); }
  } else if (scenario === 'double') {
    check(button('Comprobando…').disabled, 'El botón debe quedar deshabilitado');
    await act(async () => { resolveDiagnostic(good()); }); await flush();
    check(body().includes('Conexión, TLS y autenticación SMTP comprobados'), 'Resultado válido no mostrado');
  } else if (scenario === 'success') check(body().includes('Conexión, TLS y autenticación SMTP comprobados'), 'No muestra éxito');
  else if (scenario === 'category') check(body().includes('certificado con el proveedor'), 'No muestra categoría TLS');
  else if (scenario === 'rate') check(body().includes('Demasiadas comprobaciones'), 'No muestra límite');
  else if (scenario === 'changed-session') check(body().includes('La sesión ha cambiado'), 'No detecta sesión cambiada');
  else check(!body().includes('Conexión, TLS y autenticación SMTP comprobados') && !!document.querySelector('[role="alert"]'), 'Debe mostrar fallo no éxito');
  check(!body().includes('RAW_SERVER_SECRET'), 'No debe mostrar texto arbitrario');
  act(() => { root.unmount(); }); document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
