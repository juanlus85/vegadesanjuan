import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import AdminArea from '../client/src/components/AdminArea';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const calls: { path: string; options: RequestInit }[] = [];
let sessionId = 1;
let settings = { pendingText: 'Pendiente inicial', confirmedText: 'Confirmado inicial' };
let loadFail = scenario === 'messages-error', saveFail = scenario === 'messages-error';
let deliveryFail = scenario === 'delivery-error';
let confirmed = true;
let orders: any[] = [
  { id: 8, family_id: 10, family_users: 'Familia ficticia', status: 'paid', ticketsDelivered: false, deliveredAt: null, ...(scenario === 'delivery-card' ? { orderMethod: 'card' } : {}) },
  { id: 9, family_id: 10, status: 'pending', ticketsDelivered: false, deliveredAt: null },
  { id: 10, family_id: 11, status: 'paid', ticketsDelivered: true, deliveredAt: '2026-11-20T10:00:00Z' },
  { id: 11, family_id: 12, status: 'paid', ticketsDelivered: null, deliveredAt: null },
];
const proofs = [
  { id: 'p-1', original_name: 'pedido.pdf', family_id: 10, ticket_order_id: 8, charge_id: null },
  { id: 'p-2', original_name: 'historico.pdf', family_id: 10, ticket_order_id: null, charge_id: null },
];
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: { id: sessionId, name: 'Admin', role: 'admin' } }));
  if (path === '/api/admin/overview') return Promise.resolve(json({ ok: true, counts: {} }));
  if (path === '/api/admin/families') return Promise.resolve(json({ ok: true, families: [] }));
  if (path === '/api/admin/charges') return Promise.resolve(json({ ok: true, charges: [] }));
  if (path === '/api/admin/settings') return Promise.resolve(json({ ok: true, settings: {} }));
  if (path === '/api/admin/events') return Promise.resolve(json({ ok: true, events: [{ id: 7, title: 'Evento ficticio', starts_at: '2026-12-01 10:00:00', published: 0 }] }));
  if (path === '/api/admin/events/7/notification-settings') {
    if (options.method === 'PUT') {
      if (scenario === 'messages-validation') return Promise.resolve(json({ ok: false, error: 'El mensaje debe ser texto plano.' }, 400));
      settings = JSON.parse(String(options.body));
      if (saveFail) { saveFail = false; return Promise.reject(new Error('respuesta perdida')); }
      return Promise.resolve(json({ ok: true }));
    }
    if (loadFail) { loadFail = false; return Promise.reject(new Error('red')); }
    return Promise.resolve(json({ ok: true, ...settings }));
  }
  if (path === '/api/admin/events/7/attendees') return Promise.resolve(json({ ok: true, orders, rsvps: [], deliveryTrackingAvailable: scenario !== 'unavailable', cardAttemptTrackingAvailable: scenario !== 'attempts-unavailable' }));
  if (path === '/api/admin/transfer-proofs') return Promise.resolve(json({ ok: true, proofs }));
  if (path === '/api/admin/events/7/orders/8/delivery/v1') {
    orders = orders.map(item => item.id === 8 ? { ...item, ticketsDelivered: true, deliveredAt: '2026-11-29T11:00:00Z' } : item);
    if (deliveryFail) { deliveryFail = false; return Promise.reject(new Error('respuesta perdida')); }
    return Promise.resolve(json({ ok: true }));
  }
  throw new Error(`Red no permitida en prueba: ${path}`);
}) as typeof fetch;
const prompts: string[] = []; let responses: boolean[] = [];
window.confirm = message => { prompts.push(String(message)); return responses.length ? responses.shift()! : confirmed; };
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; pantalla: ${document.body.textContent}; llamadas: ${calls.map(c => `${c.options.method || 'GET'} ${c.path}`).join(', ')}`); }
async function flush() { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
async function click(el: HTMLElement | null | undefined) { check(el, 'Falta control'); await act(async () => { el.click(); }); await flush(); }
function button(text: string, root: ParentNode = document) { return [...root.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text); }
function area(label: string) { const target = [...document.querySelectorAll<HTMLLabelElement>('label')].find(x => x.textContent?.trim().startsWith(label))?.querySelector<HTMLTextAreaElement>('textarea'); check(target, `Falta campo ${label}`); return target; }
function input(el: HTMLTextAreaElement, value: string) { const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!; act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }); }
const posts = () => calls.filter(c => c.path.endsWith('/delivery/v1'));
function validateLinks(root: ParentNode, expected: number) {
  const links = [...root.querySelectorAll<HTMLAnchorElement>('a[href$="/view"]')];
  check(links.length === expected, `Se esperaban ${expected} enlaces de vista`);
  for (const link of links) { check(link.target === '_blank' && link.rel.includes('noopener') && link.rel.includes('noreferrer') && link.textContent?.trim() === 'Ver', 'Apertura segura'); check(root.querySelector(`a[href="${link.getAttribute('href')!.replace('/view', '/download')}"][download]`), 'Se mantiene descarga'); }
}
async function main() {
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter initialEntries={[scenario === 'proofs' ? '/admin/socios' : '/admin/eventos']}><AdminArea /></MemoryRouter>)); await flush();
  if (scenario === 'proofs') {
    await click(button('Ver justificantes de transferencia'));
    const panel = document.getElementById('transfer-proofs-panel'); check(panel, 'Listado general'); validateLinks(panel, 2);
  } else if (scenario.startsWith('messages')) {
    await click(button('Crear evento')); check(document.body.textContent?.includes('Guarda primero el evento'), 'Indicar que hay que guardar primero');
    check(!calls.some(c => c.path.endsWith('/notification-settings')), 'Crear evento no carga configuración');
    await click(document.querySelector<HTMLButtonElement>('[aria-label="Cerrar edición"]'));
    await click(button('Editar'));
    if (scenario === 'messages-error') { check(document.body.textContent?.includes('No se pudieron cargar los mensajes'), 'Error de carga visible'); await click(button('Cargar mensajes')); }
    check(area('Mensaje para pedido pendiente').value === 'Pendiente inicial' && area('Mensaje para pedido confirmado').value === 'Confirmado inicial', 'Valores recuperados');
    input(area('Mensaje para pedido pendiente'), 'Texto pendiente\ncon segunda línea'); input(area('Mensaje para pedido confirmado'), 'Texto confirmado');
    await click(button('Guardar mensajes de correo'));
    const puts = calls.filter(c => c.path.endsWith('/notification-settings') && c.options.method === 'PUT');
    check(puts.length === 1 && puts[0].options.body === JSON.stringify({ pendingText: 'Texto pendiente\ncon segunda línea', confirmedText: 'Texto confirmado' }), 'Contrato exacto de mensajes');
    check((puts[0].options.headers as any)['X-Expected-User-Id'] === '1', 'Identidad de escritura');
    const gets = calls.filter(c => c.path.endsWith('/notification-settings') && !c.options.method);
    check(gets.every(c => (c.options.headers as any)['X-Expected-User-Id'] === '1'), 'Identidad de lectura');
    if (scenario === 'messages-error') {
      check(document.body.textContent?.includes('podrían haberse guardado'), 'Aviso de resultado incierto');
      check(!button('Guardar mensajes de correo'), 'No repetir sin consultar'); await click(button('Cargar mensajes'));
      check(area('Mensaje para pedido pendiente').value === 'Texto pendiente\ncon segunda línea', 'Consultar recupera texto persistido');
      check(calls.filter(c => c.options.method === 'PUT').length === 1, 'Sin reenvío automático');
    } else if (scenario === 'messages-validation') {
      check(document.body.textContent?.includes('El mensaje debe ser texto plano.') && area('Mensaje para pedido pendiente').value === 'Texto pendiente\ncon segunda línea', 'Rechazo de validación visible sin perder texto');
      check(!button('Guardar mensajes de correo')?.disabled, 'Permite corregir un rechazo comprobado');
    } else check(document.body.textContent?.includes('Mensajes guardados.'), 'Confirmación tras consultar estado');
    check(document.body.textContent?.includes('no garantiza la entrega'), 'Sin promesa de entrega');
  } else {
    await click(button('Asistentes y entradas'));
    const panel = document.querySelector<HTMLElement>('[aria-labelledby="attendees-title"]'); check(panel, 'Panel de asistentes');
    const paid = panel.querySelector<HTMLElement>('[aria-label="Pedido 8"]'); const pending = panel.querySelector<HTMLElement>('[aria-label="Pedido 9"]'); const delivered = panel.querySelector<HTMLElement>('[aria-label="Pedido 10"]'); const unknown = panel.querySelector<HTMLElement>('[aria-label="Pedido 11"]');
    check(paid && pending && delivered && unknown, 'Todos los pedidos visibles');
    if (scenario === 'unavailable') {
      check(paid.textContent?.includes('Estado no disponible') && button('Marcar entradas entregadas', paid)?.disabled, 'Seguimiento no disponible no implica entradas no entregadas');
      check(delivered.textContent?.includes('Estado no disponible') && posts().length === 0, 'No se inventa estado al faltar seguimiento');
      check(document.documentElement.scrollWidth <= innerWidth + 2, 'Sin desbordamiento horizontal en móvil');
      act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK'; return;
    }
    if (scenario === 'attempts-unavailable') {
      check(paid.textContent?.includes('entrega están deshabilitadas') && button('Marcar entradas entregadas', paid)?.disabled, 'Sin registro de intentos no se puede identificar ni entregar el pedido');
      await click(button('Marcar entradas entregadas', paid));
      check(posts().length === 0, 'No se envía una entrega con el origen sin verificar');
      act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK'; return;
    }
    check(paid.textContent?.includes('Sin marcar como entregadas') && pending.textContent?.includes('Pendiente') && !button('Marcar entradas entregadas', pending), 'Pago pendiente no habilita entrega');
    check(delivered.textContent?.includes('Entregadas') && delivered.textContent?.includes('Registrada:') && button('Marcar entradas entregadas', delivered)?.disabled, 'Estado entregado y fecha');
    check(unknown.textContent?.includes('Sin registro histórico') && unknown.textContent?.includes('Comprueba si las entradas ya se entregaron') && !button('Marcar entradas entregadas', unknown)?.disabled, 'Un pedido histórico requiere comprobación explícita');
    validateLinks(paid, 2);
    if (scenario === 'identity') { sessionId = 2; await click(button('Marcar entradas entregadas', paid)); check(posts().length === 0 && document.body.textContent?.includes('Acceso restringido'), 'La sesión cambiada impide el envío'); }
    else {
      confirmed = false; await click(button('Marcar entradas entregadas', paid)); check(posts().length === 0, 'Cancelar no envía'); confirmed = true;
      if (scenario === 'delivery-card') {
        check(paid.textContent?.includes('Dashboard de Stripe') && paid.textContent?.includes('reembolsos y disputas') && paid.textContent?.includes('no se asignan automáticamente'), 'Advertencia Stripe visible antes de entregar');
        check(paid.textContent?.includes('entre tu revisión y la entrega o después') && paid.textContent?.includes('no identifica ni acredita la revisión de eventos concretos'), 'Se explican la carrera y el alcance de la declaración');
        responses = [true, false]; await click(button('Marcar entradas entregadas', paid)); check(posts().length === 0, 'Cancelar la revisión de incidencias no envía');
      }
      await click(button('Marcar entradas entregadas', paid));
      const expectedBody = scenario === 'delivery-card' ? '{"delivered":true,"confirmStripeDashboard":true,"confirmStripeUnmatchedRisks":true}' : '{"delivered":true}';
      check(posts().length === 1 && posts()[0].options.body === expectedBody && (posts()[0].options.headers as any)['X-Expected-User-Id'] === '1', 'Entrega: contrato e identidad');
      if (scenario === 'delivery-card') check(prompts.some(p => p.includes('Dashboard de Stripe') && p.includes('reembolsos y disputas')) && prompts.some(p => p.includes('incidencias Stripe sin asociar') && p.includes('entre tu revisión y la entrega o después') && p.includes('no identifica ni acredita la revisión de eventos concretos')), 'Dos confirmaciones explícitas y aviso de carrera');
      if (scenario === 'delivery-error') {
        check(document.body.textContent?.includes('podría haberse registrado') && button('Marcar entradas entregadas', paid)?.disabled, 'Resultado incierto bloquea repetición');
        await click(button('Actualizar asistentes y pedidos')); check(posts().length === 1, 'Sin reintento automático');
      }
      check(document.querySelector('[aria-label="Pedido 8"]')?.textContent?.includes('Entregadas'), 'Se muestra la respuesta persistida tras actualizar');
      check(calls.filter(c => c.path.endsWith('/attendees')).length >= 2, 'Asistentes actualizados');
      await click(document.querySelector<HTMLButtonElement>('[aria-label="Cerrar asistentes"]')); await click(button('Asistentes y entradas'));
      check(document.querySelector('[aria-label="Pedido 8"]')?.textContent?.includes('Entregadas'), 'Estado conservado al volver a abrir');
    }
  }
  check(document.documentElement.scrollWidth <= innerWidth + 2, 'Sin desbordamiento horizontal en móvil');
  act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
