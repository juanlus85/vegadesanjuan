import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import MemberArea from '../client/src/components/MemberArea';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const identity = { userId: 11, familyId: 21 };
const user = { id: 11, familyId: 21, name: 'Titular', email: 'titular@example.invalid' };
const family = { id: 21, status: 'active', address: 'Casa ficticia' };
let rsvp = { eventId: 42, attending: scenario === 'historical', details: null as null | { adultQty: number; childQty: number; guestQty: number } };
let orders: any[] = [], proofs: any[] = [], calls: { path: string; options: RequestInit }[] = [];
let failOrderOnce = scenario === 'uncertain';
let changedSession = false;
const json = (data: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: changedSession ? { ...user, id: 12 } : user, family }));
  if (path === '/api/member/summary/v2') return Promise.resolve(json({ ok: true, identity, family, members: [{ id: 1 }, { id: 2 }], charges: ['charge', 'proof-uncertain', 'proof-session'].includes(scenario) ? [{ id: 8, description: 'Cargo extraordinario', amount_cents: 3333, status: 'pending' }] : [], payments: [] }));
  if (path === '/api/member/events/v2') return Promise.resolve(json({ ok: true, identity, events: [{ id: 42, title: 'Encuentro sintético', starts_at: '2099-01-01 12:00:00', rsvp: rsvp.attending, tickets_enabled: 1, price_confirmed: 1, member_price_cents: 250, guest_price_cents: 400, memberLimit: 2, memberBooked: 0 }] }));
  if (path === '/api/member/events/rsvps/v3') return Promise.resolve(json({ ok: true, identity, memberLimit: 2, rsvps: [rsvp] }));
  if (path === '/api/member/events/42/rsvp/v3') {
    const body = JSON.parse(String(options.body)); rsvp = { eventId: 42, attending: body.attending, details: body.attending ? { adultQty: body.adultQty, childQty: body.childQty, guestQty: body.guestQty } : null };
    return Promise.resolve(json({ ok: true, identity, attending: rsvp.attending, details: rsvp.details }));
  }
  if (path === '/api/member/events/orders/v3') return Promise.resolve(json({ ok: true, identity, orders }));
  if (path === '/api/member/events/42/orders/manual/v3') {
    const b = JSON.parse(String(options.body));
    if (!orders.length) orders = [{ id: 77, eventId: 42, status: 'pending', requestKey: b.requestKey, adultQty: b.adultQty, childQty: b.childQty, guestQty: b.guestQty, memberPriceCents: b.expectedMemberPriceCents, guestPriceCents: b.expectedGuestPriceCents, amountCents: (b.adultQty + b.childQty) * b.expectedMemberPriceCents + b.guestQty * b.expectedGuestPriceCents }];
    if (failOrderOnce) { failOrderOnce = false; return Promise.reject(new Error('respuesta perdida')); }
    return Promise.resolve(json({ ok: true, identity, order: orders[0], replay: true }));
  }
  if (path.startsWith('/api/member/transfer-proof/v3?')) {
    const query = new URL(path, location.href).searchParams;
    return Promise.resolve(json({ ok: true, targetType: query.get('targetType'), targetId: Number(query.get('targetId')), proofs }));
  }
  if (path === '/api/member/transfer-proof/v3' && options.method === 'POST') {
    proofs = [{ id: '11111111-1111-4111-8111-111111111111', original_name: 'recibo.pdf' }];
    if (scenario === 'proof-uncertain') return Promise.reject(new Error('respuesta perdida'));
    if (scenario === 'proof-session') changedSession = true;
    return Promise.resolve(json({ ok: true, id: proofs[0].id }, 201));
  }
  if (path === '/api/member/card/status') return Promise.resolve(json({ ok: true, enabledTest: false }));
  throw new Error(`Red no permitida: ${path}`);
}) as typeof fetch;
const root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; pantalla: ${document.body.textContent}; llamadas: ${calls.map(c => c.path).join(', ')}`); }
async function flush() { await act(async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); }); }
async function click(el: HTMLElement | null | undefined) { check(el, 'Falta un botón'); await act(async () => { el.click(); }); await flush(); }
function button(text: string) { return [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text)); }
function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
function inputs(form: HTMLFormElement) { return [...form.querySelectorAll<HTMLInputElement>('input[type=number]')]; }
async function main() {
  await act(async () => { root.render(<MemoryRouter initialEntries={[[ 'charge', 'proof-uncertain', 'proof-session' ].includes(scenario) ? '/socios/cuotas' : '/socios/eventos']}><MemberArea /></MemoryRouter>); }); await flush();
  if (scenario === 'historical') {
    check(document.body.textContent?.includes('se desconocen las cantidades'), 'Histórico sin desglose debe ser desconocido');
    const form = document.querySelector<HTMLFormElement>('form[aria-label^="Asistencia"]'); check(form, 'Falta formulario RSVP');
    const numbers = inputs(form); check(numbers.length === 3 && numbers.every(x => x.value === ''), 'No deben inferirse cantidades');
    setInput(numbers[0], '1'); setInput(numbers[1], '1'); setInput(numbers[2], '2'); await click(button('Actualizar asistencia'));
    const post = calls.find(c => c.path.endsWith('/rsvp/v3') && c.options.method === 'POST'); check(post, 'Falta POST RSVP');
    check(String(post.options.body) === JSON.stringify({ attending: true, adultQty: 1, childQty: 1, guestQty: 2 }), 'Debe enviar exactamente las cantidades declaradas');
    check(document.body.textContent?.includes('No reserva plaza ni acredita un pago'), 'No debe prometer plaza o pago');
    await click(button('Cancelar asistencia'));
    const posts = calls.filter(c => c.path.endsWith('/rsvp/v3') && c.options.method === 'POST'); check(String(posts[1].options.body) === '{"attending":false}', 'Cancelar no debe inventar cantidades');
  } else if (scenario === 'invalid') {
    const form = document.querySelector<HTMLFormElement>('form[aria-label^="Asistencia"]'); check(form, 'Falta formulario RSVP');
    const numbers = inputs(form); setInput(numbers[0], '2'); setInput(numbers[1], '1'); setInput(numbers[2], '0');
    await click(button('Confirmar asistencia'));
    check(document.body.textContent?.includes('superan las personas registradas'), 'La suma familiar debe validarse');
    check(!calls.some(c => c.path.endsWith('/rsvp/v3') && c.options.method === 'POST'), 'No debe enviarse una declaración inválida');
  } else if (scenario === 'manual' || scenario === 'uncertain') {
    const form = document.querySelector<HTMLFormElement>('form[aria-label^="Pedido"]'); check(form, 'Falta formulario manual');
    const numbers = inputs(form); check(numbers.length === 3, 'Faltan cantidades');
    setInput(numbers[0], '1'); setInput(numbers[1], '0'); setInput(numbers[2], '1');
    await click(form.querySelector<HTMLInputElement>('input[type=checkbox]')); await click(button('Solicitar pedido por transferencia'));
    const posts = calls.filter(c => c.path.endsWith('/orders/manual/v3')); check(posts.length === 1, 'Debe enviarse un pedido');
    if (scenario === 'uncertain') {
      check(document.body.textContent?.includes('Resultado incierto'), 'Debe mostrar resultado incierto');
      await click(button('Reintentar la misma solicitud'));
      const retry = calls.filter(c => c.path.endsWith('/orders/manual/v3')); check(retry.length === 2 && retry[0].options.body === retry[1].options.body, 'Reintentar conserva clave y contenido');
    }
    check(document.body.textContent?.includes('Pendiente de verificación'), 'El pedido no debe mostrarse pagado');
    check(document.body.textContent?.includes('6,50'), 'Importe correcto de adulto e invitado');
    check(document.body.textContent?.includes('no caduca automáticamente'), 'El aforo pendiente no debe caducar silenciosamente');
    if (scenario === 'manual') {
      const fileInput = document.querySelector<HTMLInputElement>('input[type=file]'); check(fileInput, 'Falta carga de justificante del pedido');
      const dt = new DataTransfer(); dt.items.add(new File(['%PDF-test'], 'recibo.pdf', { type: 'application/pdf' }));
      await act(async () => { fileInput.files = dt.files; fileInput.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
      await click(button('Enviar justificante'));
      const proof = calls.find(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'); check(proof, 'Falta carga');
      const headers = proof.options.headers as Record<string, string>;
      check(headers['X-Proof-Target-Type'] === 'ticket_order' && headers['X-Proof-Target-Id'] === '77' && headers['X-Requested-With'] === 'XMLHttpRequest', 'La carga debe vincularse al pedido y la identidad');
      check(document.body.textContent?.includes('Su envío no acredita el pago'), 'El justificante no acredita pago');
    }
  } else if (['charge', 'proof-uncertain', 'proof-session'].includes(scenario)) {
    check(document.body.textContent?.includes('Para este cargo: 33,33'), 'El cargo extraordinario conserva su importe específico');
    check(document.body.textContent?.includes('Cargo extraordinario'), 'Debe identificarse el concepto');
    const fileInput = document.querySelector<HTMLInputElement>('input[type=file]'); check(fileInput, 'Falta carga de cargo');
    const dt = new DataTransfer(); dt.items.add(new File(['%PDF-test'], 'recibo.pdf', { type: 'application/pdf' }));
    await act(async () => { fileInput.files = dt.files; fileInput.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
    await click(button('Enviar justificante'));
    const proof = calls.find(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'); check(proof, 'Falta carga');
    const headers = proof.options.headers as Record<string, string>;
    check(headers['X-Proof-Target-Type'] === 'charge' && headers['X-Proof-Target-Id'] === '8' && headers['X-Expected-Family-Id'] === '21', 'Carga vinculada al cargo y familia');
    if (scenario === 'proof-uncertain') {
      check(document.body.textContent?.includes('No se puede confirmar el resultado'), 'El fallo de red no afirma que la carga fallara');
      check(!button('Enviar justificante'), 'No se permite repetir sin revisar primero');
      await click(button('Consultar justificantes'));
      check(document.body.textContent?.includes('recibo.pdf') && document.body.textContent?.includes('Revisa la lista'), 'La revisión muestra el archivo antes de repetir');
    } else if (scenario === 'proof-session') {
      check(document.body.textContent?.includes('La subida podría haberse realizado') && !document.body.textContent?.includes('Justificante recibido para revisión'), 'La identidad cambiada invalida la vista y advierte del resultado incierto');
    } else check(document.body.textContent?.includes('Su envío no acredita el pago') && !document.body.textContent?.includes('>Pagado<'), 'La carga no cambia el estado');
  } else throw new Error('Escenario desconocido');
  check(!calls.some(c => c.path.includes('/checkout')), 'No debe iniciarse checkout de entradas');
  act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
