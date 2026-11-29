import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import AdminArea from '../client/src/components/AdminArea';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const calls: { path: string; options: RequestInit }[] = [];
const user = { id: scenario.startsWith('cancel') ? 346 : 137, name: 'Admin sintético', role: 'admin' };
const uuid = '11111111-1111-4111-8111-111111111111';
let changedSession = false, failProofs = scenario === 'proof-error';
let manualMutation = false;
let resolvePost: ((response: Response) => void) | null = null;
let orders = [
  { id: 77, family_id: 21, family_users: 'Familia ficticia', status: 'pending', orderMethod: 'manual', member_qty: 2, adultQty: 1, childQty: 1, guest_qty: 1, amount_cents: 650 },
  { id: 78, family_id: 21, status: 'pending', stripe_session_id: 'cs_fake', member_qty: 1, guest_qty: 0, amount_cents: 250 },
  { id: 79, family_id: 21, status: 'paid', orderMethod: 'manual', member_qty: 1, guest_qty: 0, amount_cents: 250 },
  { id: 80, family_id: 30, status: 'pending', orderMethod: 'manual', member_qty: 1, adultQty: 1, childQty: 0, guest_qty: 0, amount_cents: 250 },
];
const proofs = [
  { id: uuid, family_id: 21, ticket_order_id: 77, charge_id: null, original_name: '/secreto/banco.pdf', created_at: '2026-01-01' },
  { id: '22222222-2222-4222-8222-222222222222', family_id: 21, ticket_order_id: null, charge_id: null, original_name: 'historico.pdf' },
  { id: '33333333-3333-4333-8333-333333333333', family_id: 21, ticket_order_id: null, charge_id: 33, original_name: 'cargo.pdf' },
  { id: '44444444-4444-4444-8444-444444444444', family_id: 21, ticket_order_id: 123, charge_id: null, original_name: 'otro.pdf' },
];
const json = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: changedSession ? { ...user, id: 2 } : user }));
  if (path === '/api/admin/overview') return Promise.resolve(json({ ok: true, counts: {} }));
  if (path === '/api/admin/families') return Promise.resolve(json({ ok: true, families: [] }));
  if (path === '/api/admin/charges') return Promise.resolve(json({ ok: true, charges: [] }));
  if (path === '/api/admin/settings') return Promise.resolve(json({ ok: true, settings: {} }));
  if (path === '/api/admin/events') return Promise.resolve(json({ ok: true, events: [{ id: 7, title: 'Evento sintético', starts_at: '2099-01-01 10:00:00' }] }));
  if (path === '/api/admin/events/7/attendees') return Promise.resolve(json({ ok: true, rsvps: [], orders }));
  if (path === '/api/admin/transfer-proofs') return failProofs ? Promise.reject(new Error('/secret/error')) : Promise.resolve(json({ ok: true, proofs }));
  if (path === '/api/admin/transfer-proofs/purges') return Promise.resolve(json({ ok: true, purges: [{ proof_id: uuid, family_id: 21, storage: 'filesystem', created_at: '2026-01-01', stored_name: '/secret/file' }] }));
  if (path === `/api/admin/transfer-proofs/${uuid}/purge`) {
    if (scenario === 'purge-uncertain') return Promise.reject(new Error('fallo de red'));
    return new Promise<Response>(resolve => { resolvePost = resolve; });
  }
  if (/^\/api\/admin\/events\/7\/orders\/(77|80)\/(verify|cancel)-manual\/v1$/.test(path)) {
    if (scenario === 'verify-session-race' || scenario === 'cancel-session-race') {
      changedSession = true; // La sesión cambia después de /api/auth/me, pero antes del POST.
      if (new Headers(options.headers).get('X-Expected-User-Id') !== '2') return Promise.resolve(json({ ok: false }, 403));
      manualMutation = true;
      return Promise.resolve(json({ ok: true, orderId: 77, status: scenario.startsWith('verify') ? 'paid' : 'cancelled', replay: false }));
    }
    if (scenario === 'uncertain' || scenario === 'cancel-uncertain') return Promise.reject(new Error('respuesta perdida'));
    return new Promise<Response>(resolve => { resolvePost = resolve; });
  }
  return Promise.reject(new Error(`Red no permitida: ${path}`));
}) as typeof fetch;
window.confirm = () => true;
const root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; pantalla: ${document.body.textContent}; llamadas: ${calls.map(c => c.path).join(', ')}`); }
async function flush() { await act(async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); }); }
async function click(el: HTMLElement | null | undefined) { check(el, 'Falta botón'); await act(async () => el.click()); await flush(); }
function button(text: string, within: ParentNode = document) { return [...within.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text); }
function article(id: number) { const el = document.querySelector<HTMLElement>(`article[aria-label="Pedido ${id}"]`); check(el, `Falta pedido ${id}`); return el; }
function field(form: ParentNode, label: string) { const el = [...form.querySelectorAll<HTMLLabelElement>('label')].find(l => l.textContent?.trim().startsWith(label)); check(el, `Falta campo ${label}`); const input = el.querySelector<HTMLInputElement | HTMLTextAreaElement>('input,textarea'); check(input, `Falta entrada ${label}`); return input; }
function input(el: HTMLInputElement | HTMLTextAreaElement, value: string) { const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!; act(() => { setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }); }
function posts() { return calls.filter(c => c.options.method === 'POST'); }
async function openEvents() { await click(button('Asistentes y entradas')); await flush(); check(article(77).textContent?.includes('banco.pdf'), 'No cargó justificantes vinculados'); }
async function openVerify(id = 77) { await click(button('Registrar transferencia', article(id))); const f = article(id).querySelector<HTMLFormElement>('form'); check(f, 'Falta formulario verificación'); return f; }
async function openCancel(id = 77) { await click(button('Cancelar reserva pendiente', article(id))); const f = article(id).querySelector<HTMLFormElement>('form'); check(f, 'Falta formulario cancelación'); return f; }
async function answer(data: unknown, status = 200) { check(resolvePost, 'Falta petición en curso'); const resolve = resolvePost; resolvePost = null; await act(async () => resolve(json(data, status))); await flush(); }
async function main() {
  const familyPage = scenario.startsWith('purge') || scenario === 'destinations';
  await act(async () => root.render(<MemoryRouter initialEntries={[familyPage ? '/admin/socios' : '/admin/eventos']}><AdminArea /></MemoryRouter>)); await flush();
  if (familyPage) {
    await click(button('Ver justificantes de transferencia'));
    const text = document.body.textContent || '';
    check(text.includes('Destino: Pedido de entradas #77') && text.includes('Destino: Cargo #33') && text.includes('Histórico sin vincular'), 'Faltan destinos');
    check(!text.includes('/secreto/') && !text.includes('/secret/'), 'No deben mostrarse rutas');
    if (scenario !== 'destinations') {
      await click(button('Ver purgas pendientes')); check(document.body.textContent?.includes('Purgas físicas pendientes'), 'Falta lista de purgas');
      const retry = button('Reintentar purga'); check(retry, 'Falta reintento');
      await click(retry); const post = posts().find(c => c.path.endsWith('/purge')); check(post, 'Falta POST purga');
      check((post.options.headers as Record<string,string>)['X-Requested-With'] === 'XMLHttpRequest' && post.options.credentials === 'same-origin', 'Cabeceras de seguridad');
      if (scenario === 'purge-uncertain') {
        check(document.body.textContent?.includes('Resultado incierto') && button('Reintentar purga')?.disabled, 'Resultado incierto debe bloquear reenvío');
        await click(button('Actualizar purgas')); check(!button('Reintentar purga')?.disabled && posts().length === 1, 'GET permite revisión, no reenviar');
      } else {
        await answer({ ok: true, id: uuid, purgePending: scenario === 'purge-pending' }, scenario === 'purge-pending' ? 202 : 200);
        check(document.body.textContent?.includes(scenario === 'purge-pending' ? 'continúa pendiente' : 'se ha completado'), 'Estado de purga incorrecto');
      }
    }
  } else {
    await click(button('Asistentes y entradas')); await flush();
    if (scenario === 'proof-error') {
      check(document.body.textContent?.includes('No se pudo consultar la lista de justificantes') && button('Registrar transferencia', article(77))?.disabled, 'No actuar con justificantes desconocidos');
      check(!document.body.textContent?.includes('/secret/'), 'No mostrar errores con rutas'); return;
    }
    const a = article(77), text = a.textContent || '';
    check(text.includes('Pedido #77') && text.includes('Adultos: 1') && text.includes('Niños: 1') && text.includes('6,50') && text.includes('Transferencia manual') && text.includes('Pendiente'), 'Datos del pedido incompletos');
    check(text.includes('banco.pdf') && text.includes('historico.pdf') && !text.includes('cargo.pdf') && !text.includes('otro.pdf') && !text.includes('/secreto/'), 'Asignación de justificantes incorrecta');
    check(!button('Registrar transferencia', article(78)) && !button('Cancelar reserva pendiente', article(79)), 'No actuar sobre Stripe ni pedidos pagados');
    if (scenario === 'display') {
      if (innerWidth <= 600) check(document.documentElement.scrollWidth <= innerWidth + 2, 'Desbordamiento móvil');
      return;
    }
    if (scenario === 'verify' || scenario === 'uncertain' || scenario === 'session' || scenario === 'verify-session-race' || scenario === 'invalid' || scenario === 'changed-after' || scenario === 'malformed' || scenario === 'close-in-flight') {
      const f = await openVerify(); input(field(f, 'Importe ingresado'), scenario === 'invalid' ? '6,51' : '6,50'); input(field(f, 'Referencia bancaria'), 'MOV-2026-XYZ'); await click(f.querySelector<HTMLInputElement>('input[type=checkbox]'));
      if (scenario === 'session') changedSession = true;
      const submit = button('Confirmar transferencia recibida', f); check(submit, 'Falta confirmar');
      await act(async () => { submit.click(); submit.click(); }); await flush();
      if (scenario === 'invalid') { check(posts().length === 0 && document.body.textContent?.includes('importe exacto'), 'Importe distinto no debe enviarse'); return; }
      if (scenario === 'session') { check(posts().length === 0 && document.body.textContent?.includes('Acceso restringido'), 'Cambio de sesión debe bloquear POST'); return; }
      check(posts().length === 1, 'El doble clic no debe duplicar'); const post = posts()[0];
      check(post.path.endsWith('/77/verify-manual/v1') && post.options.body === '{"amountCents":650,"reference":"MOV-2026-XYZ"}', 'Contrato de verificación exacto');
      check(new Headers(post.options.headers).get('X-Expected-User-Id') === String(user.id), 'Identidad esperada incorrecta en verificación');
      if (scenario === 'verify-session-race') {
        check(!manualMutation && article(77).textContent?.includes('Pendiente') && article(77).textContent?.includes('resultado no confirmado'), 'Cambio de sesión durante verificación debe rechazar la operación y conservar el bloqueo');
      } else if (scenario === 'close-in-flight') {
        await click(document.querySelector<HTMLButtonElement>('[aria-label="Cerrar asistentes"]'));
        await openEvents(); check(article(77).textContent?.includes('resultado no confirmado'), 'El envío en curso bloquea al reabrir');
        await answer({ ok: true, orderId: 77, status: 'paid', replay: false });
        check(article(77).textContent?.includes('resultado no confirmado') && posts().length === 1, 'Una respuesta tardía no altera la vista nueva');
      } else if (scenario === 'changed-after' || scenario === 'malformed') {
        if (scenario === 'changed-after') changedSession = true;
        await answer(scenario === 'malformed' ? { ok: true, orderId: 77, status: 'paid' } : { ok: true, orderId: 77, status: 'paid', replay: false });
        check(article(77).textContent?.includes('resultado no confirmado') && article(77).textContent?.includes('Pendiente'), 'Una respuesta no verificable o sesión cambiada no confirma el pago');
      } else if (scenario === 'verify') {
        await answer({ ok: true, orderId: 77, status: 'paid', replay: false });
        check(article(77).textContent?.includes('Pagado') && !button('Registrar transferencia', article(77)), 'Solo confirmar tras éxito');
      } else {
        check(article(77).textContent?.includes('resultado no confirmado') && article(77).textContent?.includes('Pendiente'), 'Conservar estado y bloqueo');
        check((field(f, 'Referencia bancaria') as HTMLInputElement).value === 'MOV-2026-XYZ', 'Conservar borrador');
        await click(document.querySelector<HTMLButtonElement>('[aria-label="Cerrar asistentes"]'));
        await openEvents(); check(article(77).textContent?.includes('resultado no confirmado'), 'Bloqueo sobrevive al desmontaje');
        check(button('He revisado el resultado; retirar bloqueo local', article(77))?.disabled, 'Debe consultar antes de retirar bloqueo');
        await click(button('Actualizar asistentes y pedidos')); check(posts().length === 1, 'No debe reenviar automáticamente');
        await click(button('He revisado el resultado; retirar bloqueo local', article(77))); check(!button('Registrar transferencia', article(77))?.disabled, 'Desbloqueo manual posterior a revisión');
      }
    } else {
      const id = scenario === 'cancel-empty' ? 80 : 77; const f = await openCancel(id);
      check(f.textContent?.includes('no se garantiza plaza') && f.textContent?.includes('reembolso'), 'Falta aviso de ingreso tardío');
      input(field(f, 'Motivo'), 'Reserva no pagada');
      const submit = button('Confirmar cancelación de reserva', f); check(submit?.disabled, 'Debe exigirse ausencia de ingreso');
      const boxes = [...f.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]; await click(boxes[0]);
      if (id === 77) { check(submit.disabled, 'Debe exigirse revisión adicional de justificantes'); await click(boxes[1]); }
      await act(async () => { submit.click(); submit.click(); }); await flush();
      check(posts().length === 1, 'Solo una cancelación'); const post = posts()[0];
      check(post.path.endsWith(`/${id}/cancel-manual/v1`), 'Ruta cancelación');
      check(new Headers(post.options.headers).get('X-Expected-User-Id') === String(user.id), 'Identidad esperada incorrecta en cancelación');
      const body = JSON.parse(String(post.options.body)); check(body.confirmNoPayment === true && body.reason === 'Reserva no pagada' && (id === 77 ? body.confirmProofNoPayment === true : !('confirmProofNoPayment' in body)), 'Contrato de cancelación');
      if (scenario === 'cancel-session-race') check(!manualMutation && article(77).textContent?.includes('Pendiente') && article(77).textContent?.includes('resultado no confirmado'), 'Cambio de sesión durante cancelación debe rechazar la operación y conservar el bloqueo');
      else if (scenario === 'cancel-uncertain') check(article(77).textContent?.includes('Pendiente') && article(77).textContent?.includes('resultado no confirmado'), 'Cancelar incierto conserva estado');
      else { await answer({ ok: true, orderId: id, status: 'cancelled', replay: false, warning: 'Un pago tardío no garantiza plaza.' }); check(article(id).textContent?.includes('Cancelado'), 'Cancelación confirmada'); }
    }
  }
}
main().then(() => { act(() => root.unmount()); document.getElementById('result')!.textContent = 'OK'; }).catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
