import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import TicketDelivery from '../client/src/components/TicketDelivery';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const calls: { path: string; options: RequestInit }[] = [];
const events = [{ id: 7, title: 'Cartero Real', starts_at: '2026-12-13 15:00:00' }, { id: 8, title: 'Otro evento', starts_at: '2026-12-20 15:00:00' }];
const members = [
  { id: 1, status: 'paid', family_users: 'Familia socia', member_qty: 3, guest_qty: 2, adult_qty: 99, child_qty: 99, ticketsDelivered: false },
];
const publicOrders = [
  { id: 1, status: 'paid', full_name: 'Alicia pública', adult_qty: '2', child_qty: '3', guest_qty: '1', delivered: 0 },
  { id: 2, status: 'paid', full_name: 'Solo invitados', adult_qty: 0, child_qty: 0, guest_qty: 2, delivered: 0 },
  { id: 3, status: 'paid', full_name: 'Ya entregada', adult_qty: 3, child_qty: 1, guest_qty: 0, delivered: 1 },
  { id: 4, status: 'pending', full_name: 'Sin pagar', adult_qty: 7, child_qty: 1, guest_qty: 0, delivered: 0 },
];
const otherOrders = [{ id: 5, status: 'paid', full_name: 'Otro evento', adult_qty: 1, child_qty: 0, guest_qty: 0, delivered: 0 }];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/admin/events/7/attendees') return Promise.resolve(json({ ok: true, orders: members }));
  if (path === '/api/admin/events/8/attendees') return Promise.resolve(json({ ok: true, orders: [] }));
  if (path === '/api/admin/events/7/public-orders/overview') return Promise.resolve(json({ ok: true, orders: publicOrders }));
  if (path === '/api/admin/events/8/public-orders/overview') return Promise.resolve(json({ ok: true, orders: otherOrders }));
  if (path === '/api/admin/events/7/public-orders/1/deliver' && options.method === 'POST') return Promise.resolve(json({ ok: true, delivered: true }));
  throw new Error(`Solicitud inesperada: ${path}`);
}) as typeof fetch;
window.confirm = () => true;
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`${message}; pantalla: ${document.body.textContent}`);
}
async function flush() { for (let i = 0; i < 3; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
function card(name: string) {
  const result = [...document.querySelectorAll<HTMLElement>('.pv-ticket-delivery-card')].find(item => item.textContent?.includes(name));
  check(result, `Falta reserva: ${name}`); return result;
}
function summary(expected: string) { check(document.querySelector('.pv-note')?.textContent?.includes(expected), `Resumen incorrecto: ${expected}`); }
async function select(index: number, value: string) {
  const element = document.querySelectorAll<HTMLSelectElement>('.pv-ticket-delivery-filters select')[index];
  await act(async () => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); });
  await flush();
}
async function main() {
  const root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<TicketDelivery events={events} userId={1} />)); await flush();
  check(card('Alicia pública').textContent?.includes('Entradas: 6'), 'Adultos, niños e invitados públicos');
  check(card('Familia socia').textContent?.includes('Entradas: 5'), 'Socios e invitados de reserva interna');
  check(card('Solo invitados').textContent?.includes('Entradas: 2'), 'Reserva con solo invitados');
  summary('4 reserva(s) mostrada(s) · 14 ticket(s) mostrados · 14 ticket(s) pendientes de entrega');
  await select(1, '7');
  summary('3 reserva(s) mostrada(s) · 13 ticket(s) mostrados · 13 ticket(s) pendientes de entrega');
  await select(0, 'all');
  check(card('Ya entregada').textContent?.includes('Entradas: 4'), 'Reserva pública ya entregada');
  check(card('Sin pagar').textContent?.includes('Entradas: 8'), 'Reserva pública aún no pagada');
  summary('5 reserva(s) mostrada(s) · 25 ticket(s) mostrados · 13 ticket(s) pendientes de entrega');
  const deliver = card('Alicia pública').querySelector<HTMLButtonElement>('button'); check(deliver && !deliver.disabled, 'Botón de entrega disponible');
  await act(async () => { deliver.click(); }); await flush();
  const post = calls.find(call => call.path.endsWith('/public-orders/1/deliver'));
  check(post?.options.body === '{"delivered":true}', 'Entrega en la ruta pública con datos correctos');
  check(card('Alicia pública').textContent?.includes('Entregadas'), 'Se actualiza solo la reserva pública');
  check(card('Familia socia').textContent?.includes('Pendientes'), 'La reserva interna con el mismo identificador no cambia');
  summary('5 reserva(s) mostrada(s) · 25 ticket(s) mostrados · 7 ticket(s) pendientes de entrega');
  await select(0, 'pending');
  summary('2 reserva(s) mostrada(s) · 7 ticket(s) mostrados · 7 ticket(s) pendientes de entrega');
  check(document.documentElement.scrollWidth <= innerWidth + 2, 'La pantalla no debe desbordar horizontalmente');
  act(() => root.unmount());
  document.getElementById('result')!.textContent = 'OK';
}
main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error.stack || error}`; });
