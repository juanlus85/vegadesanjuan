import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import MemberArea from '../client/src/components/MemberArea';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const identity = { userId: 11, familyId: 21 };
const user = { id: 11, familyId: 21, name: 'Titular', email: 'titular@example.invalid' };
const family = { id: 21, status: 'active', address: 'Casa ficticia' };
let rsvp = { eventId: 42, attending: ['historical', 'ticket-historical'].includes(scenario), details: null as null | { adultQty: number; childQty: number; guestQty: number } };
let orders: any[] = [], proofs: any[] = [], calls: { path: string; options: RequestInit }[] = [];
let failOrderOnce = scenario === 'uncertain';
let changedSession = false;
let rejectSignatureOnce = scenario === 'rejected-signature';
let failOrderReadOnce = false;
if (scenario === 'storage-blocked') {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function(key: string, value: string) {
    if (this === localStorage && key.startsWith('transfer-proof-upload-pending:')) throw new Error('almacenamiento no disponible');
    return original.call(this, key, value);
  };
}
if (scenario === 'order-key-cleanup-fails') {
  const original = Storage.prototype.removeItem;
  Storage.prototype.removeItem = function(key: string) {
    if (this === sessionStorage && key.startsWith('event-manual-order:')) throw new Error('no se puede retirar la clave');
    return original.call(this, key);
  };
}
const json = (data: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: changedSession ? { ...user, id: 12 } : user, family }));
  if (path === '/api/member/summary/v2') return Promise.resolve(json({ ok: true, identity, family, members: [{ id: 1 }, { id: 2 }], charges: ['charge', 'proof-uncertain', 'proof-session'].includes(scenario) ? [{ id: 8, description: 'Cargo extraordinario', amount_cents: 3333, status: 'pending' }] : [], payments: [] }));
  if (path === '/api/member/events/v2') return Promise.resolve(json({ ok: true, identity, events: [{ id: 42, title: 'Encuentro sintético', starts_at: '2099-01-01 12:00:00', rsvp: rsvp.attending, tickets_enabled: ['historical', 'invalid'].includes(scenario) ? 0 : 1, price_confirmed: 1, member_price_cents: 250, guest_price_cents: 400, memberLimit: 2, memberBooked: 0 }] }));
  if (path === '/api/member/events/rsvps/v3') return Promise.resolve(json({ ok: true, identity, memberLimit: 2, rsvps: [rsvp] }));
  if (path === '/api/member/events/42/rsvp/v3') {
    const body = JSON.parse(String(options.body)); rsvp = { eventId: 42, attending: body.attending, details: body.attending ? { adultQty: body.adultQty, childQty: body.childQty, guestQty: body.guestQty } : null };
    return Promise.resolve(json({ ok: true, identity, attending: rsvp.attending, details: rsvp.details }));
  }
  if (path === '/api/member/events/orders/v3') {
    if (failOrderReadOnce) { failOrderReadOnce = false; return Promise.reject(new Error('lectura perdida')); }
    return Promise.resolve(json({ ok: true, identity, orders }));
  }
  if (path === '/api/member/events/42/orders/manual/v3') {
    const b = JSON.parse(String(options.body));
    if (!orders.length) orders = [{ id: 77, eventId: 42, status: 'pending', requestKey: b.requestKey, adultQty: b.adultQty, childQty: b.childQty, guestQty: b.guestQty, memberPriceCents: b.expectedMemberPriceCents, guestPriceCents: b.expectedGuestPriceCents, amountCents: (b.adultQty + b.childQty) * b.expectedMemberPriceCents + b.guestQty * b.expectedGuestPriceCents }];
    if (failOrderOnce) { failOrderOnce = false; return Promise.reject(new Error('respuesta perdida')); }
    if (scenario === 'post-order-read-fails') failOrderReadOnce = true;
    return Promise.resolve(json({ ok: true, identity, order: orders[0], replay: true }));
  }
  if (path.startsWith('/api/member/transfer-proof/v3?')) {
    const query = new URL(path, location.href).searchParams;
    return Promise.resolve(json({ ok: true, targetType: query.get('targetType'), targetId: Number(query.get('targetId')), proofs }));
  }
  if (path === '/api/member/transfer-proof/v3' && options.method === 'POST') {
    if (rejectSignatureOnce) { rejectSignatureOnce = false; return Promise.resolve(json({ ok: false, error: 'Solo se admiten archivos PDF, JPEG o PNG con una firma válida.' }, 415)); }
    proofs = [{ id: '11111111-1111-4111-8111-111111111111', original_name: 'recibo.pdf' }];
    if (['proof-uncertain', 'order-proof-uncertain'].includes(scenario)) return Promise.reject(new Error('respuesta perdida'));
    if (['proof-session', 'order-proof-session'].includes(scenario)) changedSession = true;
    return Promise.resolve(json({ ok: true, id: proofs[0].id }, 201));
  }
  if (path === '/api/member/card/status') return Promise.resolve(json({ ok: true, enabledTest: false }));
  throw new Error(`Red no permitida: ${path}`);
}) as typeof fetch;
let root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; pantalla: ${document.body.textContent}; llamadas: ${calls.map(c => c.path).join(', ')}`); }
async function flush() { await act(async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); }); }
async function click(el: HTMLElement | null | undefined) { check(el, 'Falta un botón'); await act(async () => { el.click(); }); await flush(); }
function button(text: string) { return [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes(text)); }
function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
}
function inputs(form: HTMLFormElement) { return [...form.querySelectorAll<HTMLInputElement>('input[type=number]')]; }
async function selectFile(input: HTMLInputElement, name = 'recibo.pdf', type = 'application/pdf', content: BlobPart = '%PDF-test') {
  const dt = new DataTransfer(); dt.items.add(new File([content], name, { type }));
  await act(async () => { input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
}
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
  } else if (['manual', 'uncertain', 'no-proof', 'order-proof-uncertain', 'order-proof-session', 'invalid-file', 'oversize-file', 'ticket-historical', 'rejected-signature', 'storage-blocked', 'order-key-cleanup-fails', 'post-order-read-fails'].includes(scenario)) {
    const form = document.querySelector<HTMLFormElement>('form[aria-label^="Pedido"]'); check(form, 'Falta formulario manual');
    const declaration = document.querySelector<HTMLDetailsElement>('details');
    check(declaration && !declaration.open && document.body.textContent?.includes('no crea ni modifica la declaración'), 'La declaración debe ser secundaria e independiente');
    const numbers = inputs(form); check(numbers.length === 3, 'Faltan cantidades');
    setInput(numbers[0], '1'); setInput(numbers[1], '1'); setInput(numbers[2], '1');
    check(form.textContent?.includes('Total de personas: 3') && form.textContent?.includes('9,00') && form.textContent?.includes('ES22 0081 0265 9800 0147 6850'), 'Debe mostrar total, importe e IBAN antes de solicitar');
    if (scenario !== 'no-proof' && scenario !== 'ticket-historical') {
      const fileInput = form.querySelector<HTMLInputElement>('input[type=file]'); check(fileInput, 'Falta selector previo de justificante');
      if (scenario === 'invalid-file') await selectFile(fileInput, 'no-valido.txt', 'text/plain');
      else if (scenario === 'oversize-file') await selectFile(fileInput, 'grande.pdf', 'application/pdf', new Uint8Array(8 * 1024 * 1024 + 1));
      else await selectFile(fileInput);
    }
    await click(form.querySelector<HTMLInputElement>('input[type=checkbox]')); await click(button('Solicitar pedido por transferencia'));
    const posts = calls.filter(c => c.path.endsWith('/orders/manual/v3'));
    if (['invalid-file', 'oversize-file'].includes(scenario)) {
      check(posts.length === 0 && document.body.textContent?.includes('No se ha enviado el pedido'), 'Los archivos inválidos se rechazan antes de crear el pedido');
      act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK'; return;
    }
    check(posts.length === 1, 'Debe enviarse un pedido');
    const body = JSON.parse(String(posts[0].options.body));
    check(body.adultQty === 1 && body.childQty === 1 && body.guestQty === 1 && body.expectedMemberPriceCents === 250 && body.expectedGuestPriceCents === 400, 'Se envían las tres cantidades y los precios esperados');
    const orderHeaders = posts[0].options.headers as Record<string, string>;
    check(orderHeaders['X-Expected-User-Id'] === '11' && orderHeaders['X-Expected-Family-Id'] === '21' && orderHeaders['Content-Type'] === 'application/json' && posts[0].options.credentials === 'same-origin', 'El pedido conserva identidad y protección del endpoint JSON');
    check(!calls.some(c => c.path.endsWith('/rsvp/v3') && c.options.method === 'POST'), 'La reserva no modifica RSVP');
    if (scenario === 'uncertain') {
      check(document.body.textContent?.includes('Resultado incierto'), 'Debe mostrar resultado incierto');
      check(!calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'), 'No se envía el archivo con pedido incierto');
      await click(button('Reintentar la misma solicitud'));
      const retry = calls.filter(c => c.path.endsWith('/orders/manual/v3')); check(retry.length === 2 && retry[0].options.body === retry[1].options.body, 'Reintentar conserva clave y contenido');
      check(!calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'), 'No se reenvía el archivo automáticamente tras recuperar');
    }
    if (scenario === 'order-proof-session') {
      check(document.body.textContent?.includes('Pedido #77') && document.body.textContent?.includes('subida del justificante podría haberse realizado'), 'Identidad cambiada conserva la advertencia e ID del pedido');
      act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK'; return;
    }
    check(document.body.textContent?.includes('Pendiente de verificación'), 'El pedido no debe mostrarse pagado');
    check(document.body.textContent?.includes('9,00'), 'Importe correcto de adulto, niño e invitado');
    check(document.body.textContent?.includes('no caduca automáticamente'), 'El aforo pendiente no debe caducar silenciosamente');
    if (scenario === 'manual' || scenario === 'order-proof-uncertain') {
      const proof = calls.find(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'); check(proof, 'Falta carga');
      const headers = proof.options.headers as Record<string, string>;
      check(headers['X-Proof-Target-Type'] === 'ticket_order' && headers['X-Proof-Target-Id'] === '77' && headers['X-Requested-With'] === 'XMLHttpRequest' && headers['X-Expected-Family-Id'] === '21', 'La carga debe vincularse al pedido y la identidad');
      check(calls.indexOf(proof) > calls.indexOf(posts[0]), 'Solo se sube tras crear el pedido');
      if (scenario === 'manual') {
        check(document.body.textContent?.includes('Su envío no acredita el pago') && localStorage.getItem('transfer-proof-upload-pending:v1:11:21:ticket_order:77') === null, 'El justificante no acredita pago y la subida comprobada libera la marca');
      } else {
        check(document.body.textContent?.includes('Pedido #77') && document.body.textContent?.includes('resultado de la subida es incierto'), 'Se informa del pedido y del resultado incierto por separado');
        check(localStorage.getItem('transfer-proof-upload-pending:v1:11:21:ticket_order:77') !== null, 'La subida incierta deja marca persistente');
        await click(button('Actualizar mis pedidos'));
        check(document.body.textContent?.includes('Hay una subida cuyo resultado no se ha confirmado') && calls.filter(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST').length === 1, 'La recuperación consulta sin reenviar el archivo');
        act(() => root.unmount());
        root = createRoot(document.getElementById('root')!);
        await act(async () => { root.render(<MemoryRouter initialEntries={['/socios/eventos']}><MemberArea /></MemoryRouter>); }); await flush();
        check(document.body.textContent?.includes('Pedido #77') && document.body.textContent?.includes('Hay una subida cuyo resultado no se ha confirmado') && calls.filter(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST').length === 1, 'Al reabrir el pedido el bloqueo persiste y no se reenvía el justificante');
      }
    }
    if (scenario === 'no-proof') check(!calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST') && document.body.textContent?.includes('puedes añadirlo desde el pedido'), 'El justificante sigue siendo opcional y recuperable');
    if (scenario === 'storage-blocked') {
      check(!calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST') && document.body.textContent?.includes('Pedido #77') && document.body.textContent?.includes('El justificante no se ha enviado'), 'Sin protección no se envía el justificante, pero el pedido sí existe');
    }
    if (scenario === 'order-key-cleanup-fails') {
      check(document.body.textContent?.includes('Pedido #77') && document.body.textContent?.includes('no se pudo retirar la clave') && !calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'), 'El pedido confirmado se identifica sin subir si falla la limpieza de clave');
      check(button('Reintentar la misma solicitud')?.disabled, 'La clave averiada bloquea nuevos intentos');
    }
    if (scenario === 'post-order-read-fails') {
      check(document.body.textContent?.includes('pedido #77, pero no se ha podido comprobar su estado') && !calls.some(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST'), 'Una lectura fallida conserva el ID conocido sin dar por verificado el pedido ni subir el archivo');
      await click(button('Actualizar pedidos'));
      check(document.body.textContent?.includes('Pedido #77 localizado') && calls.filter(c => c.path.endsWith('/orders/manual/v3')).length === 1, 'La recuperación localiza el pedido sin duplicarlo ni subir el archivo');
    }
    if (scenario === 'rejected-signature') {
      check(document.body.textContent?.includes('rechazó el justificante por su firma') && localStorage.getItem('transfer-proof-upload-pending:v1:11:21:ticket_order:77') === null, 'El rechazo anterior a guardar permite una corrección explícita');
      const retryInput = document.querySelector<HTMLInputElement>('input[type=file]'); check(retryInput && !retryInput.disabled, 'Se recupera desde el pedido existente');
      await selectFile(retryInput, 'corregido.pdf'); await click(button('Enviar justificante'));
      const retryUploads = calls.filter(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST');
      check(retryUploads.length === 2 && (retryUploads[1].options.headers as Record<string, string>)['X-Proof-Target-Id'] === '77' && calls.filter(c => c.path.endsWith('/orders/manual/v3')).length === 1, 'La corrección se envía solo bajo acción expresa al mismo pedido');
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
