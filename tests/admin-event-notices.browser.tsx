import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import AdminEventNotices from '../client/src/components/AdminEventNotices';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const calls: { path: string; options: RequestInit }[] = [];
const accessErrors: number[] = [];
let noticesStatus = 200, authStatus = 200, sessionId = 1, role = 'admin';
let firstPending: ((response: Response) => void) | null = null;
let authPending: ((response: Response) => void) | null = null;
let delayFirst = scenario === 'event-race' || scenario === 'user-race' || scenario === 'unmount';
let delayAuth = scenario === 'auth-race';
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const makeRow = (id: number, state: string, reason: string | null = null) => ({ id: String(id), orderId: String(900 + id), kind: id % 2 ? 'pending' : 'confirmed', audience: id % 2 ? 'member' : 'organization', state, reason, reasonText: 'no mostrar este texto arbitrario', createdAt: '2026-01-02 03:04:05', claimedAt: null, completedAt: null });
const rows = [makeRow(47, 'queued'), makeRow(46, 'sending'), makeRow(45, 'accepted'), makeRow(44, 'rejected', 'smtp_rejected'), makeRow(43, 'unknown', 'smtp_uncertain'), makeRow(42, 'needs_review', 'smtp_not_configured'), makeRow(41, 'superseded', 'order_paid')];
const payload = (eventId: number, userId: number, items = rows, nextBefore: string | null = '41') => ({ ok: true, identity: { userId }, eventId, notices: items, nextBefore });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if ((options.method || 'GET') !== 'GET') throw new Error('Prohibida cualquier acción de envío');
  if (path === '/api/auth/me') {
    if (delayAuth) { delayAuth = false; return new Promise<Response>(resolve => { authPending = resolve; }); }
    return Promise.resolve(json(authStatus === 200 ? { ok: true, user: sessionId === 0 ? null : { id: sessionId, role } } : { ok: false }, authStatus));
  }
  const match = /^\/api\/admin\/events\/(\d+)\/notices\?/.exec(path);
  if (!match) throw new Error(`Red no permitida: ${path}`);
  const eventId = Number(match[1]); const userId = Number((options.headers as Record<string, string>)['X-Expected-User-Id']);
  if (delayFirst) { delayFirst = false; return new Promise<Response>(resolve => { firstPending = resolve; }); }
  if (noticesStatus !== 200) return Promise.resolve(json({ ok: false }, noticesStatus));
  if (scenario === 'bad-payload') return Promise.resolve(json(payload(999, userId)));
  if (path.includes('before=41')) return Promise.resolve(json(payload(eventId, userId, [makeRow(40, 'accepted')], null)));
  if (eventId === 8 || userId === 2) return Promise.resolve(json(payload(eventId, userId, [makeRow(21, 'accepted')], null)));
  return Promise.resolve(json(payload(eventId, userId)));
}) as typeof fetch;
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; vista: ${document.body.textContent}; llamadas: ${calls.map(c => c.path).join(', ')}`); }
async function flush() { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
function button(text: string) { return [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text); }
async function click(text: string) { const el = button(text); check(el && !el.disabled, `Falta botón habilitado ${text}`); await act(async () => { el.click(); }); await flush(); }
async function main() {
  const root = createRoot(document.getElementById('root')!);
  const render = async (eventId: number, userId: number) => { await act(async () => { root.render(<AdminEventNotices eventId={eventId} userId={userId} onAccessError={status => accessErrors.push(status)} />); }); await flush(); };
  await render(7, 1);
  if (scenario === 'event-race' || scenario === 'user-race' || scenario === 'auth-race') {
    check(scenario === 'auth-race' ? authPending : firstPending, 'Primera petición aplazada');
    if (scenario === 'event-race') await render(8, 1); else { sessionId = 2; await render(7, 2); }
    check(document.body.textContent?.includes('Pedido #921'), 'Vista nueva cargada');
    if (scenario === 'auth-race') { const resolve = authPending!; await act(async () => resolve(json({ ok: true, user: { id: 1, role: 'admin' } }))); }
    else { const resolve = firstPending!; await act(async () => resolve(json(payload(7, 1)))); }
    await flush();
    check(document.body.textContent?.includes('Pedido #921') && !document.body.textContent?.includes('Pedido #947'), 'No mostrar resultado obsoleto');
  } else if (scenario === 'unmount') {
    check(firstPending, 'Solicitud pendiente'); act(() => root.unmount());
    const resolve = firstPending!; await act(async () => resolve(json(payload(7, 1)))); await flush();
    check(!document.body.textContent?.includes('Pedido #947') && accessErrors.length === 0, 'Desmontado ignora respuesta');
    document.getElementById('result')!.textContent = 'OK'; return;
  } else if (scenario === 'bad-payload') {
    check(document.body.textContent?.includes('lista válida') && !document.body.textContent?.includes('Pedido #947'), 'No mostrar datos de otro evento');
  } else {
    const text = document.body.textContent || '';
    for (const label of ['En cola', 'En proceso de envío', 'Aceptado por SMTP', 'Rechazado por SMTP', 'Resultado incierto', 'Requiere revisión', 'Sustituido o descartado']) check(text.includes(label), `Falta ${label}`);
    check(text.includes('no garantiza la entrega') && text.includes('no confirma que el aviso no se enviara'), 'Advertencias de entrega e incertidumbre');
    check(text.includes('SMTP no estaba configurado') && text.includes('no lo enviará automáticamente'), 'SMTP sin configurar no se promete reenvío');
    check(text.includes('Resumen de esta página') && text.includes('zona no verificada'), 'Resumen y zona honesta');
    check(!text.includes('no mostrar este texto arbitrario'), 'No mostrar texto arbitrario de la respuesta');
    const initial = calls.find(c => c.path.startsWith('/api/admin/events/7/notices'))!;
    check((initial.options.headers as any)['X-Expected-User-Id'] === '1' && initial.options.cache === 'no-store' && initial.options.credentials === 'same-origin', 'Cabeceras y caché');
    if (scenario === 'pagination') {
      await click('Avisos anteriores'); check(document.body.textContent?.includes('Pedido #940') && !document.body.textContent?.includes('Pedido #947'), 'Página antigua sin mezclar filas');
      check(calls.some(c => c.path.includes('before=41')), 'Cursor enviado'); await click('Página anterior');
      check(document.body.textContent?.includes('Pedido #947') && !document.body.textContent?.includes('Pedido #940'), 'Retorno a página original');
    }
    if (scenario === 'focus-changed') {
      act(() => window.dispatchEvent(new Event('blur'))); await flush();
      check(!document.body.textContent?.includes('Pedido #947') && document.body.textContent?.includes('lista está oculta'), 'La pérdida de foco oculta la lista');
      sessionId = 2;
      act(() => window.dispatchEvent(new Event('focus'))); await flush();
      check(accessErrors.includes(409) && !document.body.textContent?.includes('Pedido #947'), 'La cuenta cambiada al volver no revela resultados');
    }
    if (scenario === '401' || scenario === '403' || scenario === 'session-changed' || scenario === 'auth-401') {
      if (scenario === '401') noticesStatus = 401;
      if (scenario === '403') noticesStatus = 403;
      if (scenario === 'session-changed') sessionId = 2;
      if (scenario === 'auth-401') authStatus = 401;
      await click('Actualizar esta página');
      const expected = scenario === '403' ? 403 : scenario === 'session-changed' ? 409 : 401;
      check(accessErrors.includes(expected) && !document.body.textContent?.includes('Pedido #947'), 'Acceso revocado oculta resultados y notifica al padre');
      check(!button('Actualizar esta página'), 'Bloqueo hasta renovar contexto');
    }
  }
  check(calls.every(c => (c.options.method || 'GET') === 'GET'), 'Sin reenvío ni escritura');
  check(document.documentElement.scrollWidth <= innerWidth + 2, 'Sin desbordamiento en móvil');
  act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
