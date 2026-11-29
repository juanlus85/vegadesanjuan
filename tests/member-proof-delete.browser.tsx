import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import MemberArea from '../client/src/components/MemberArea';

// Todas las identidades, archivos y respuestas son sintéticos. La única petición
// real posible va al servidor efímero local del test de Origin, nunca a producción.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const idA = '11111111-1111-4111-8111-111111111111';
const idB = '22222222-2222-4222-8222-222222222222';
const idC = '33333333-3333-4333-8333-333333333333';
const idNew = '44444444-4444-4444-8444-444444444444';
const longName = 'nombre-muy-largo-'.repeat(12) + '.pdf';
const aName = scenario === 'responsive' ? longName : 'primero.pdf';
const closed = /^closed-(charge|order)-(paid|cancelled)-(success|pending|pre-user|late-family|empty)$/.exec(scenario);
const transition = /^transition-order-(paid|cancelled)$/.exec(scenario);
const orderScenario = ['order', 'orders-unpublished', 'orders-disabled', 'orders-events-error'].includes(scenario) || closed?.[1] === 'order' || !!transition;
const uploadScenario = scenario.startsWith('upload-');
const baseUser = { id: 11, familyId: 21, name: 'Socio ficticio' };
const baseFamily = { id: 21, status: 'active' };
let session: { user: any; family: any } | null = { user: baseUser, family: baseFamily };
const calls: { path: string; options: RequestInit }[] = [];
const lists: Record<string, { id: string; original_name: string }[]> = {
  'charge:8': [{ id: idA, original_name: aName }, { id: idB, original_name: 'segundo.pdf' }],
  'charge:9': [{ id: idC, original_name: 'otro-cargo.pdf' }],
  'ticket_order:77': [{ id: idA, original_name: aName }, { id: idB, original_name: 'segundo.pdf' }],
  'ticket_order:78': [{ id: idC, original_name: 'otro-pedido.pdf' }],
};
if (closed?.[3] === 'empty') lists[closed[1] === 'charge' ? 'charge:8' : 'ticket_order:77'] = [];
if (uploadScenario) lists['charge:8'] = [];
const identity = { userId: 11, familyId: 21 };
const json = (data: any, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
let resolveDelete: ((r: Response) => void) | undefined;
let resolvePreAuth: ((r: Response) => void) | undefined;
let resolveList: ((r: Response) => void) | undefined;
let resolveUpload: ((r: Response) => void) | undefined;
let originResponse: Promise<Response> | undefined;
let deferNextAuth = false, deferredListUsed = false, failNextList = false, unexpected = 0;
let navigate!: (path: string) => void;
let orderStatus = closed?.[1] === 'order' ? closed[2] : 'pending';
const realFetch = window.fetch.bind(window);
const pending = ['double', 'late-route', 'late-unmount', 'late-logout', 'late-user', 'late-family', 'late-expired'].includes(scenario) || closed?.[3] === 'late-family';
if (scenario === 'upload-storage-unavailable') {
  const original = Storage.prototype.setItem;
  Storage.prototype.setItem = function(key, value) {
    if (key.startsWith('transfer-proof-upload-pending:')) throw new Error('almacenamiento sintéticamente inaccesible');
    return original.call(this, key, value);
  };
}
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') {
    if (deferNextAuth) { deferNextAuth = false; return new Promise<Response>(r => { resolvePreAuth = r; }); }
    return Promise.resolve(json(session ? { ok: true, ...session } : { ok: true, user: null, family: null }));
  }
  if (path === '/api/member/summary/v2') return Promise.resolve(json({ ok: true, identity, family: baseFamily, members: [{ id: 1 }], charges: [
    { id: 8, description: 'Cargo sintético uno', amount_cents: 2000, status: closed?.[1] === 'charge' ? closed[2] : 'pending', ...(closed?.[1] === 'charge' && closed[2] === 'paid' ? { kind: 'annual', year: 2026 } : {}) },
    { id: 9, description: 'Cargo sintético dos', amount_cents: 3000, status: 'pending' },
  ], payments: [] }));
  if (path === '/api/member/events/v2') {
    if (scenario === 'orders-events-error') return Promise.reject(new Error('error sintético de eventos'));
    return Promise.resolve(json({ ok: true, identity, events: scenario === 'orders-unpublished' ? [] : [{ id: 42, title: 'Evento sintético', starts_at: '2099-01-01 12:00:00', tickets_enabled: scenario === 'orders-disabled' ? 0 : 1, price_confirmed: 1, member_price_cents: 250, guest_price_cents: 400, memberLimit: 1, memberBooked: 0 }] }));
  }
  if (path === '/api/member/events/rsvps/v3') return Promise.resolve(json({ ok: true, identity, memberLimit: 1, rsvps: [] }));
  if (path === '/api/member/events/orders/v3') return Promise.resolve(json({ ok: true, identity, orders: [
    { id: 77, eventId: 42, status: orderStatus, requestKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', adultQty: 1, childQty: 0, guestQty: 0, memberPriceCents: 250, guestPriceCents: 400, amountCents: 250 },
    ...(!closed && !transition && orderScenario && scenario !== 'order' ? [{ id: 78, eventId: 42, status: 'paid', requestKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', adultQty: 1, childQty: 0, guestQty: 0, memberPriceCents: 250, guestPriceCents: 400, amountCents: 250 }] : []),
  ] }));
  if (path === '/api/member/card/status') return Promise.resolve(json({ ok: true, enabledTest: false }));
  if (path === '/api/auth/logout') return Promise.resolve(json({ ok: true }));
  if (path.startsWith('/api/member/transfer-proof/v3?')) {
    if (failNextList) { failNextList = false; return Promise.reject(new Error('fallo sintético de consulta')); }
    const q = new URL(path, location.href).searchParams;
    const type = q.get('targetType'), id = Number(q.get('targetId'));
    const data = { ok: true, targetType: type, targetId: id, proofs: [...(lists[`${type}:${id}`] || [])] };
    if (scenario === 'late-list' && !deferredListUsed && id === 8) { deferredListUsed = true; return new Promise<Response>(r => { resolveList = r; }); }
    return Promise.resolve(json(data));
  }
  if (path === '/api/member/transfer-proof/v3' && options.method === 'POST') {
    if (scenario === 'upload-persist') return Promise.reject(new Error('respuesta de subida perdida'));
    if (scenario === 'upload-late') return new Promise<Response>(r => { resolveUpload = r; });
    const h = options.headers as Record<string, string>;
    const key = `${h['X-Proof-Target-Type']}:${h['X-Proof-Target-Id']}`;
    lists[key] = [{ id: idNew, original_name: (options.body as File).name }, ...lists[key]];
    return Promise.resolve(json({ ok: true, id: idNew }, 201));
  }
  if (path === `/api/member/transfer-proof/${idA}` && options.method === 'DELETE') {
    if (scenario === 'origin') { originResponse = realFetch(input, options).then(async r => json(await r.json(), r.status)); return originResponse; }
    if (pending) return new Promise<Response>(r => { resolveDelete = r; });
    if (scenario === 'network') return Promise.reject(new Error('respuesta perdida'));
    if (scenario === 'uncertain-503' || scenario === 'review-fail') return Promise.resolve(json({ ok: false, reference: idA, purgePending: null }, 503));
    if (scenario === 'pending-202' || closed?.[3] === 'pending') { const key = closed?.[1] === 'order' ? 'ticket_order:77' : 'charge:8'; lists[key] = lists[key].filter(p => p.id !== idA); return Promise.resolve(json({ ok: true, id: idA, purgePending: true }, 202)); }
    if (scenario === 'malformed') return Promise.resolve(json({ ok: true, id: idA, purgePending: true }, 200));
    if (scenario === 'wrong-id') return Promise.resolve(json({ ok: true, id: idB, purgePending: false }, 200));
    if (scenario === 'expired-response') return Promise.resolve(json({ ok: false, error: 'Sesión caducada' }, 401));
    if (scenario === 'late-post-auth-route') deferNextAuth = true;
    for (const key of Object.keys(lists)) lists[key] = lists[key].filter(p => p.id !== idA);
    return Promise.resolve(json({ ok: true, id: idA, purgePending: false, backupNotice: 'copias de seguridad' }));
  }
  unexpected++; return Promise.reject(new Error(`Red no permitida: ${path}`));
}) as typeof fetch;
XMLHttpRequest.prototype.open = function() { unexpected++; throw new Error('Red bloqueada'); } as typeof XMLHttpRequest.prototype.open;
Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => { unexpected++; return false; } });
function Navigation() { navigate = useNavigate(); return null; }
const root = createRoot(document.getElementById('root')!);
function check(v: unknown, m: string): asserts v { if (!v) throw new Error(`${m}; pantalla: ${document.body.textContent}; llamadas: ${calls.map(c => `${c.options.method || 'GET'} ${c.path}`).join(', ')}`); }
function button(label: string, container: ParentNode = document) { return [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.getAttribute('aria-label') === label || b.textContent?.trim() === label); }
async function flush() { await act(async () => { for (let i = 0; i < 35; i++) await Promise.resolve(); }); }
async function click(el: HTMLElement | null | undefined) { check(el, 'Falta botón'); await act(async () => { el.click(); }); await flush(); }
async function route(path: string) { await act(async () => { navigate(path); }); await flush(); }
function boxes() { return [...document.querySelectorAll<HTMLDivElement>('.pv-ticket-box')]; }
function box() { const b = boxes().find(x => x.textContent?.includes(aName)); check(b, 'Falta la lista esperada'); return b; }
function deletes() { return calls.filter(c => c.options.method === 'DELETE'); }
function listsRead() { return calls.filter(c => c.path.startsWith('/api/member/transfer-proof/v3?')); }
function assertDelete() {
  const found = deletes(); check(found.length === 1, 'Debe enviarse un solo DELETE');
  const opt = found[0].options, h = opt.headers as Record<string, string>;
  check(found[0].path === `/api/member/transfer-proof/${idA}`, 'Solo debe eliminarse el archivo elegido');
  check(opt.credentials === 'same-origin' && opt.cache === 'no-store' && opt.redirect === 'error' && h['X-Expected-User-Id'] === '11' && h['X-Expected-Family-Id'] === '21' && h['X-Requested-With'] === 'XMLHttpRequest', 'Faltan condiciones de identidad, sesión o CSRF');
  check(!Object.keys(h).some(k => k.toLowerCase() === 'origin'), 'Origin debe establecerlo el navegador, no JavaScript');
}
function assertNoSuccess() { check(!document.body.textContent?.includes('Justificante eliminado.'), 'Un resultado no confirmado no debe anunciar éxito'); }
async function openConfirmation() {
  await click(button(`Eliminar justificante ${aName}`, box()));
  const group = box().querySelector('[role=group]'); check(group?.textContent?.includes('irreversible') && group.textContent.includes('ni modifica su pago') && group.textContent.includes('retención'), 'La confirmación debe explicar las consecuencias');
  check(deletes().length === 0, 'Abrir confirmación no debe enviar DELETE');
}
async function main() {
  const start = orderScenario ? '/socios/eventos' : '/socios/cuotas';
  await act(async () => { root.render(<MemoryRouter initialEntries={[start]}><Navigation /><MemberArea /></MemoryRouter>); }); await flush();
  if (closed) {
    const target = closed[1] === 'charge' ? 'charge' : 'ticket_order', targetId = closed[1] === 'charge' ? 8 : 77;
    const initial = closed[3] === 'empty' ? boxes().find(b => b.textContent?.includes('No hay justificantes visibles')) : box();
    check(initial, 'Falta el panel del objetivo cerrado');
    check(initial.textContent?.includes('No se admiten nuevas subidas') && !initial.querySelector('input[type=file]') && !button('Enviar justificante', initial), 'El objetivo cerrado no ofrece formulario de subida');
    const read = listsRead().find(c => c.path === `/api/member/transfer-proof/v3?targetType=${target}&targetId=${targetId}`);
    const h = read?.options.headers as Record<string, string>;
    check(read?.options.cache === 'no-store' && h?.['X-Expected-User-Id'] === '11' && h['X-Expected-Family-Id'] === '21', 'La consulta del objetivo cerrado conserva identidad y evita caché');
    check(!calls.some(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3'), 'No se envía ningún archivo para el objetivo cerrado');
    if (closed[3] !== 'empty') {
      check(initial.textContent?.includes('segundo.pdf'), 'Los justificantes existentes siguen visibles');
      await openConfirmation();
      await click(button('Cancelar', initial));
      check(deletes().length === 0 && initial.textContent?.includes(aName) && initial.textContent.includes('segundo.pdf'), 'Cancelar no borra ningún archivo');
      await openConfirmation();
      if (closed[3] === 'pre-user') session = { user: { ...baseUser, id: 12 }, family: baseFamily };
      await click(button('Confirmar eliminación', initial));
      if (closed[3] === 'pre-user') {
        check(deletes().length === 0 && document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La cuenta cambiada impide el borrado');
      } else {
        assertDelete();
        if (closed[3] === 'late-family') {
          check(resolveDelete, 'Debe quedar pendiente el DELETE');
          session = { user: { ...baseUser, familyId: 22 }, family: { ...baseFamily, id: 22 } };
          await act(async () => { resolveDelete!(json({ ok: true, id: idA, purgePending: false })); }); await flush();
          check(document.body.textContent?.includes('El borrado podría haberse realizado'), 'Una familia cambiada tras DELETE exige revisión');
          assertNoSuccess();
        } else if (closed[3] === 'pending') {
          assertNoSuccess();
          check(initial.textContent?.includes(aName) && initial.textContent.includes('eliminación física aún está pendiente') && initial.textContent.includes(idA), '202 no confirma la purga ni retira el archivo de la vista');
          await click(button('Consultar justificantes', initial));
          check(!initial.textContent?.includes(aName) && initial.textContent?.includes('segundo.pdf') && initial.textContent.includes('no confirma') && deletes().length === 1, 'La lista consultada no confirma el borrado físico ni repite DELETE');
          assertNoSuccess();
        } else {
          check(initial.textContent?.includes('Justificante eliminado.') && !initial.textContent.includes(aName) && initial.textContent.includes('segundo.pdf'), 'Solo 200 con purga terminada confirma el borrado seleccionado');
          check(document.body.textContent?.includes(closed[2] === 'paid' ? (closed[1] === 'order' ? 'Pago verificado' : 'Pagado') : 'Cancelado'), 'El borrado no cambia el estado del cargo o pedido');
        }
      }
    }
    check(!calls.some(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3'), 'Ninguna interacción envía una subida indebida');
  } else if (transition) {
    const initial = box();
    const file = initial.querySelector<HTMLInputElement>('input[type=file]'); check(file && !file.disabled, 'El pedido inicialmente pendiente permite subir');
    const dt = new DataTransfer(); dt.items.add(new File(['%PDF-test'], 'pendiente.pdf', { type: 'application/pdf' }));
    await act(async () => { file.files = dt.files; file.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
    deferNextAuth = true;
    await click(button('Enviar justificante', initial));
    check(resolvePreAuth, 'La precomprobación de subida debe quedar pendiente');
    orderStatus = transition[1];
    await click(button('Actualizar mis pedidos'));
    check(initial.textContent?.includes(aName) && initial.textContent.includes('No se admiten nuevas subidas') && !initial.querySelector('input[type=file]'), 'Al actualizar el estado se conserva la lista pero desaparece la subida');
    await act(async () => { resolvePreAuth!(json({ ok: true, user: baseUser, family: baseFamily })); }); await flush();
    check(!calls.some(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3') && localStorage.getItem('transfer-proof-upload-pending:v1:11:21:ticket_order:77') === null, 'El cambio de estado antes del POST cancela la subida sin dejar marca');
    check(button(`Eliminar justificante ${aName}`, initial) && !button(`Eliminar justificante ${aName}`, initial)?.disabled, 'El borrado permanece accesible tras el cambio de estado');
    orderStatus = 'pending';
    await click(button('Actualizar mis pedidos'));
    check(initial.querySelector<HTMLInputElement>('input[type=file]') && button('Enviar justificante', initial)?.disabled, 'Al volver a pendiente no se conserva ni se envía el archivo seleccionado antes del cierre');
    check(!calls.some(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3'), 'Actualizar los estados no provoca una subida');
  } else if (uploadScenario) {
    const targetBox = () => boxes().find(b => b.closest('section')?.textContent?.includes('Cargo sintético uno') && b.textContent?.includes('No hay justificantes visibles'));
    const b = targetBox(); check(b, 'Falta el objetivo con lista vacía');
    const key = 'transfer-proof-upload-pending:v1:11:21:charge:8';
    if (scenario !== 'upload-persist-check') {
      const input = b.querySelector<HTMLInputElement>('input[type=file]'); check(input && !input.disabled, 'La primera subida debe estar disponible');
      const dt = new DataTransfer(); dt.items.add(new File(['%PDF-test'], 'perdido.pdf', { type: 'application/pdf' }));
      await act(async () => { input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
      await click(button('Enviar justificante', b));
      if (scenario === 'upload-storage-unavailable') {
        check(!calls.some(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3') && b.textContent?.includes('No se ha enviado'), 'Sin almacenamiento no se envía el archivo');
      } else {
        check(calls.filter(c => c.options.method === 'POST' && c.path === '/api/member/transfer-proof/v3').length === 1 && localStorage.getItem(key) !== null, 'La marca se guarda antes del POST');
        if (scenario === 'upload-persist') {
          await click(button('Consultar justificantes', b));
          check(b.textContent?.includes('lista vacía no demuestra') && b.querySelector<HTMLInputElement>('input[type=file]')?.disabled, 'La lista vacía no autoriza un nuevo POST');
        }
        await route('/socios/perfil'); await route('/socios/cuotas');
        if (scenario === 'upload-late') {
          check(resolveUpload, 'La subida original sigue pendiente');
          await act(async () => { resolveUpload!(json({ ok: true, id: idNew }, 201)); }); await flush();
        }
      }
    }
    const again = targetBox(); check(again, 'Falta el objetivo tras navegar');
    if (scenario !== 'upload-storage-unavailable') {
      check(again.textContent?.includes('No vuelvas a subir') && again.textContent.includes('lista vacía no demuestra') && again.querySelector<HTMLInputElement>('input[type=file]')?.disabled, 'El bloqueo persiste al volver o recargar');
      const other = boxes().find(x => x.textContent?.includes('otro-cargo.pdf'));
      check(other?.querySelector<HTMLInputElement>('input[type=file]') && !other.querySelector<HTMLInputElement>('input[type=file]')?.disabled, 'La marca no bloquea otro objetivo');
      check(localStorage.getItem(key) !== null, 'Una respuesta tardía o consulta no borra la marca');
    }
  } else if (scenario === 'late-list') {
    check(!!resolveList, 'Debe quedar pendiente la lista anterior');
    await route('/socios/perfil'); await route('/socios/cuotas');
    check(box().textContent?.includes('segundo.pdf'), 'La vista nueva debe mostrar su propia lista');
    await act(async () => { resolveList!(json({ ok: true, targetType: 'charge', targetId: 8, proofs: [{ id: idA, original_name: 'lista-obsoleta.pdf' }] })); }); await flush();
    check(!document.body.textContent?.includes('lista-obsoleta.pdf') && box().textContent?.includes('segundo.pdf'), 'La lista antigua no debe sobrescribir la nueva');
  } else {
    const initial = box(); check(initial.textContent?.includes('segundo.pdf'), 'Se conservan todos los justificantes del objetivo');
    if (orderScenario) {
      const panel = document.querySelector('section[aria-labelledby="member-orders-title"]');
      check(panel && [...panel.querySelectorAll('strong')].filter(x => x.textContent?.startsWith('Pedido #77')).length === 1, 'El pedido aparece una sola vez en la sección independiente');
      check(panel.textContent?.includes('Pendiente de verificación') && panel.querySelector('input[type=file]'), 'El pedido pendiente conserva estado y carga');
      if (scenario !== 'order') {
        const paidBox = boxes().find(b => b.textContent?.includes('otro-pedido.pdf'));
        check(panel.textContent?.includes('Pedido #78') && panel.textContent.includes('Pago verificado') && panel.querySelectorAll('input[type=file]').length === 1 && paidBox && button('Eliminar justificante otro-pedido.pdf', paidBox) && !paidBox.querySelector('input[type=file]'), 'El pedido pagado conserva lista y borrado sin permitir subir');
      }
      if (scenario === 'orders-unpublished' || scenario === 'orders-events-error') check(panel.textContent?.includes('Evento #42'), 'Se identifica el evento no disponible por ID');
      if (scenario === 'orders-disabled' || scenario === 'orders-unpublished') check(!button('Solicitar pedido por transferencia'), 'No se habilitan compras para evento no disponible');
      const get = calls.find(c => c.path === '/api/member/events/orders/v3'); const h = get?.options.headers as Record<string, string>;
      check(h?.['X-Expected-User-Id'] === '11' && h['X-Expected-Family-Id'] === '21', 'La consulta de pedidos conserva identidad');
    }
    check(initial.textContent?.includes('copias de seguridad') && initial.textContent?.includes('retención') && initial.textContent?.includes('reemplazar'), 'Debe informar sobre retención y reemplazo');
    let selected: File | undefined;
    if (scenario === 'cancel') {
      const input = initial.querySelector<HTMLInputElement>('input[type=file]'); check(input, 'Falta la subida');
      const dt = new DataTransfer(); selected = new File(['%PDF-test'], 'preparado.pdf', { type: 'application/pdf' }); dt.items.add(selected);
      await act(async () => { input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
    }
    await openConfirmation();
    if (scenario === 'cancel') {
      await click(button('Cancelar', box()));
      check(deletes().length === 0 && box().textContent?.includes(aName) && box().textContent?.includes('segundo.pdf'), 'Cancelar conserva la lista sin borrar');
      check(initial.querySelector<HTMLInputElement>('input[type=file]')?.files?.[0] === selected, 'Cancelar conserva la selección de archivo');
    } else if (scenario === 'pre-user' || scenario === 'pre-family' || scenario === 'pre-route') {
      if (scenario === 'pre-user') session = { user: { ...baseUser, id: 12 }, family: baseFamily };
      if (scenario === 'pre-family') session = { user: { ...baseUser, familyId: 22 }, family: { ...baseFamily, id: 22 } };
      if (scenario === 'pre-route') deferNextAuth = true;
      await click(button('Confirmar eliminación', box()));
      if (scenario === 'pre-route') {
        check(!!resolvePreAuth, 'Falta precomprobación pendiente'); await route('/socios/perfil');
        await act(async () => { resolvePreAuth!(json({ ok: true, user: baseUser, family: baseFamily })); }); await flush();
      } else check(document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La sesión cambiada invalida la vista');
      check(deletes().length === 0, 'No se debe borrar con sesión cambiada o vista obsoleta');
    } else {
      const confirm = button('Confirmar eliminación', box());
      if (scenario === 'double') {
        check(confirm, 'Falta confirmar'); await act(async () => { confirm.click(); confirm.click(); }); await flush();
      } else await click(confirm);
      if (scenario === 'origin') { check(originResponse, 'Falta la petición HTTP local'); await act(async () => { await originResponse; }); await flush(); }
      assertDelete();
      if (pending) {
        check(!!resolveDelete, 'La respuesta DELETE debe quedar pendiente');
        if (scenario === 'late-route') { await route('/socios/perfil'); await route('/socios/cuotas'); }
        if (scenario === 'late-unmount') { act(() => root.unmount()); }
        if (scenario === 'late-logout') await click(button('Cerrar sesión'));
        if (scenario === 'late-user') session = { user: { ...baseUser, id: 12 }, family: baseFamily };
        if (scenario === 'late-family') session = { user: { ...baseUser, familyId: 22 }, family: { ...baseFamily, id: 22 } };
        if (scenario === 'late-expired') session = null;
        await act(async () => { resolveDelete!(json({ ok: true, id: idA, purgePending: false })); }); await flush();
        check(deletes().length === 1, 'No se reenvía el borrado');
        if (scenario === 'double') check(document.body.textContent?.includes('Justificante eliminado.'), 'La única respuesta confirmada completa el borrado');
        else if (scenario === 'late-user' || scenario === 'late-family' || scenario === 'late-expired') {
          check(document.body.textContent?.includes('El borrado podría haberse realizado') && !document.body.textContent?.includes('Justificante eliminado.'), 'La sesión cambiada oculta el resultado y advierte');
        } else assertNoSuccess();
        if (scenario === 'late-route') check(box().textContent?.includes(aName) && box().textContent?.includes('segundo.pdf'), 'El resultado tardío no altera la vista nueva');
      } else if (scenario === 'late-post-auth-route') {
        check(!!resolvePreAuth, 'Falta la comprobación posterior a DELETE');
        await route('/socios/perfil'); await route('/socios/cuotas');
        await act(async () => { resolvePreAuth!(json({ ok: true, user: baseUser, family: baseFamily })); }); await flush();
        assertNoSuccess(); check(boxes().some(b => b.textContent?.includes('segundo.pdf')), 'La respuesta posterior obsoleta no altera la nueva vista');
      } else if (['pending-202', 'uncertain-503', 'review-fail', 'network', 'malformed', 'wrong-id'].includes(scenario)) {
        assertNoSuccess(); check(box().textContent?.includes(aName) && box().textContent?.includes('segundo.pdf'), 'No se altera la lista ante un resultado no confirmado');
        check(document.body.textContent?.includes(idA), 'Debe mostrarse la referencia para administración');
        check(scenario === 'pending-202' ? document.body.textContent?.includes('eliminación física aún está pendiente') : document.body.textContent?.includes('No se puede confirmar el resultado del borrado'), 'Debe distinguirse la purga pendiente del resultado desconocido');
        check(!button('Enviar justificante', box()) && button(`Eliminar justificante ${aName}`, box())?.disabled, 'No se puede mutar mientras no se revise');
        const reads = listsRead().length;
        check(deletes().length === 1, 'No se reenvía automáticamente');
        if (scenario === 'review-fail') {
          failNextList = true; await click(button('Consultar justificantes', box()));
          check(box().textContent?.includes(aName) && !button('Enviar justificante', box()) && button(`Eliminar justificante ${aName}`, box())?.disabled, 'Una consulta fallida conserva la lista y el bloqueo');
        }
        await click(button('Consultar justificantes', box()));
        check(listsRead().length === reads + (scenario === 'review-fail' ? 2 : 1) && deletes().length === 1, 'Solo consultas manuales, sin nuevo DELETE');
        check(document.body.textContent?.includes('no confirma') && !document.body.textContent?.includes('Justificante eliminado.'), 'La consulta de visibles no confirma purga física');
      } else if (scenario === 'expired-response') {
        check(document.body.textContent?.includes('Sesión caducada') && document.body.textContent?.includes('borrado podría haberse realizado'), '401 invalida y advierte'); assertNoSuccess();
      } else {
        check(document.body.textContent?.includes('Justificante eliminado.'), 'Solo 200 con purga finalizada confirma éxito');
        check(!initial.textContent?.includes(aName) && initial.textContent?.includes('segundo.pdf'), 'Solo desaparece el justificante elegido');
        if (!orderScenario) check(document.body.textContent?.includes('otro-cargo.pdf'), 'No se altera el otro cargo');
        check(document.body.textContent?.includes('Pendiente') && !calls.some(c => /\/orders\/manual|\/rsvp|\/checkout/.test(c.path) && c.options.method === 'POST'), 'No se marca ningún pago ni se modifica el objetivo');
        if (scenario === 'success') {
          const file = initial.querySelector<HTMLInputElement>('input[type=file]'); check(file, 'Falta el formulario de reemplazo');
          const dt = new DataTransfer(); dt.items.add(new File(['%PDF-test'], 'reemplazo.pdf', { type: 'application/pdf' }));
          await act(async () => { file.files = dt.files; file.dispatchEvent(new Event('change', { bubbles: true })); }); await flush();
          await click(button('Enviar justificante', initial));
          check(initial.textContent?.includes('reemplazo.pdf') && initial.textContent?.includes('segundo.pdf') && initial.textContent?.includes('Su envío no acredita el pago'), 'El reemplazo se sube al mismo objetivo sin afectar los demás');
          const post = calls.find(c => c.path === '/api/member/transfer-proof/v3' && c.options.method === 'POST');
          const h = post?.options.headers as Record<string, string>; check(h?.['X-Proof-Target-Type'] === 'charge' && h['X-Proof-Target-Id'] === '8', 'La subida de reemplazo conserva el objetivo');
          check(localStorage.getItem('transfer-proof-upload-pending:v1:11:21:charge:8') === null && !initial.querySelector<HTMLInputElement>('input[type=file]')?.disabled, 'Una subida confirmada retira su marca de bloqueo');
        }
      }
    }
  }
  if (scenario === 'responsive') for (const b of boxes()) check(b.scrollWidth <= b.clientWidth + 1, 'El panel de justificantes no debe desbordarse en móvil');
  check(unexpected === 0, 'No debe haber red inesperada');
  if (scenario !== 'late-unmount') act(() => root.unmount());
  document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
