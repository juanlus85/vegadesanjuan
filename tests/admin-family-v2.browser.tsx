import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import AdminArea from '../client/src/components/AdminArea';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario');
const calls: { path: string; options: RequestInit }[] = [];
let resolvePost!: (r: Response) => void;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (path === '/api/auth/me') return Promise.resolve(json({ ok: true, user: { id: 1, name: 'Admin', role: 'admin' } }));
  if (path === '/api/admin/overview') return Promise.resolve(json({ ok: true, counts: {} }));
  if (path === '/api/admin/families') return Promise.resolve(json({ ok: true, families: scenario === 'contact' ? [{ id: 10, name: 'Titular', email: 'cuenta@example.invalid', address: 'Dirección', status: 'pending' }] : [] }));
  if (path === '/api/admin/families/10/registration-details') return Promise.resolve(json({ ok: true, registrationVersion: 2, comments: '', secondAssociate: { enabled: false, memberId: null, name: '', surname: '', phone: '', email: '', birthDate: null } }));
  if (path === '/api/admin/families/10/admin-contact/v2') return Promise.resolve(json({ ok: true, identity: { userId: 1 }, contactEmail: 'contacto@example.invalid' }));
  if (path === '/api/admin/charges') return Promise.resolve(json({ ok: true, charges: [] }));
  if (path === '/api/admin/settings') return Promise.resolve(json({ ok: true, settings: {} }));
  if (path === '/api/admin/events/7' && options.method === 'PUT') return Promise.resolve(json({ ok: true }));
  if (path === '/api/admin/events' && options.method === 'POST') return Promise.resolve(json({ ok: true, id: 2 }, 201));
  if (path === '/api/admin/events') return Promise.resolve(json({ ok: true, events: [{ id: 7, title: 'Evento', starts_at: '2026-06-01 10:00:00', capacity: 50, published: 1 }] }));
  if (path === '/api/admin/events/7/attendees') return Promise.resolve(json({ ok: true, rsvps: [{ id: 4, attending: 1, family_users: 'Familia', adultQty: 2, childQty: 0, guestQty: 3 }, { id: 5, attending: 1, family_users: 'Antigua', adultQty: null, childQty: null, guestQty: null }], orders: [{ id: 8, family_users: 'Pedido', member_qty: 2, guest_qty: 1, status: 'pending', adultQty: 1, childQty: 1, guestQty: 1 }] }));
  if (path === '/api/admin/families/v2') return new Promise<Response>(resolve => { resolvePost = resolve; });
  throw new Error(`Red no permitida en prueba: ${path}`);
}) as typeof fetch;
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function click(element: HTMLElement | null) { check(element, 'Falta botón'); act(() => element.click()); }
function button(text: string): HTMLButtonElement { const element = [...document.querySelectorAll<HTMLButtonElement>('button')].find(x => x.textContent?.trim() === text); check(element, `Falta botón ${text}`); return element; }
function field(root: ParentNode, text: string) { const label = [...root.querySelectorAll<HTMLLabelElement>('label')].find(x => x.textContent?.trim().startsWith(text)); check(label, `Falta campo ${text}`); const input = label.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea'); check(input, `Falta entrada ${text}`); return input; }
function input(element: HTMLInputElement | HTMLTextAreaElement, v: string) { const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!; act(() => { setter.call(element, v); element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); }); }
function select(element: HTMLSelectElement, v: string) { act(() => { element.value = v; element.dispatchEvent(new Event('change', { bubbles: true })); }); }
async function waitFor(condition: () => unknown) { for (let i = 0; i < 200 && !condition(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); check(condition(), 'Tiempo de espera agotado'); }
async function run() {
  const root = createRoot(document.getElementById('root')!);
  await act(async () => { root.render(<MemoryRouter initialEntries={[scenario === 'events' ? '/admin/eventos' : '/admin/socios']}><AdminArea /></MemoryRouter>); });
  await waitFor(() => document.querySelector('.pv-heading'));
  if (scenario === 'events') {
    click(button('Asistentes y entradas')); await waitFor(() => document.querySelector('#attendees-title'));
    const text = document.body.textContent || '';
    check(text.includes('Desglose: Adultos: 2 · Niños: 0 · Invitados: 3'), 'Desglose RSVP real con cero');
    check(text.includes('Desglose: Adultos: 1 · Niños: 1 · Invitados: 1'), 'Desglose de pedido si viene incluido');
    check((text.match(/Desglose:/g) || []).length === 2, 'No inventar desglose histórico');
    click(button('Crear evento')); const form = document.querySelector<HTMLFormElement>('[aria-labelledby=event-edit-title] form')!;
    check((field(form, 'Aforo') as HTMLInputElement).value === '', 'Aforo vacío por defecto');
    input(field(form, 'Título') as HTMLInputElement, 'Encuentro'); input(field(form, 'Fecha y hora') as HTMLInputElement, '2026-06-01T10:00');
    click(button('Guardar evento')); await waitFor(() => calls.some(c => c.path === '/api/admin/events' && c.options.method === 'POST'));
    const payload = JSON.parse(String(calls.find(c => c.path === '/api/admin/events' && c.options.method === 'POST')!.options.body)); check(payload.capacity === null, 'Sin aforo significa null');
    await waitFor(() => document.body.textContent?.includes('Evento creado.'));
    click(button('Editar')); const edit = document.querySelector<HTMLFormElement>('[aria-labelledby=event-edit-title] form')!; const cap = field(edit, 'Aforo') as HTMLInputElement; check(cap.value === '50', 'La edición conserva el aforo previo'); input(cap, '127'); click(button('Guardar evento')); await waitFor(() => calls.some(c => c.path === '/api/admin/events/7' && c.options.method === 'PUT')); const updated = JSON.parse(String(calls.find(c => c.path === '/api/admin/events/7' && c.options.method === 'PUT')!.options.body)); check(updated.capacity === 127, 'El aforo editado se envía como entero');
    return;
  }
  if (scenario === 'contact') {
    check(document.body.textContent?.includes('cuenta@example.invalid'), 'Correo de cuenta original visible');
    click(document.querySelector<HTMLButtonElement>('[aria-label="Ver datos del alta de Titular, familia 10"]')); await waitFor(() => document.querySelector('#family-registration-title')); await waitFor(() => [...document.querySelectorAll<HTMLButtonElement>('button')].some(x => x.textContent?.trim() === 'Ver correo de contacto')); click(button('Ver correo de contacto')); await waitFor(() => document.body.textContent?.includes('contacto@example.invalid'));
    check(document.body.textContent?.includes('cuenta@example.invalid'), 'El contacto administrativo no sustituye el correo de cuenta'); const call = calls.find(c => c.path === '/api/admin/families/10/admin-contact/v2'); check((call?.options.headers as any)['X-Expected-User-Id'] === '1', 'Lectura vinculada a identidad'); return;
  }
  click(button('Registrar familia'));
  const form = document.querySelector<HTMLFormElement>('[aria-labelledby=new-family-v2-title] form'); check(form, 'Formulario nuevo');
  check(!form.querySelector('input[type=password]') && !form.querySelector('input[type=checkbox]'), 'No crea credenciales ni consentimiento');
  input(field(form, 'Nombre del titular') as HTMLInputElement, 'Titular Sintético');
  input(field(form, 'Fecha de nacimiento del titular') as HTMLInputElement, '1980-02-29');
  input(field(form, 'Correo de contacto del titular') as HTMLInputElement, 'titular@example.invalid');
  input(field(form, 'Teléfono del titular') as HTMLInputElement, '+34 600 111 222');
  select(field(form, 'Urbanización/Conjunto') as HTMLSelectElement, 'Valparaíso'); select(field(form, 'Calle') as HTMLSelectElement, 'Madrid');
  input(field(form, 'Número de calle') as HTMLInputElement, '7'); select(field(form, 'Bloque') as HTMLSelectElement, '16'); select(field(form, 'Piso') as HTMLSelectElement, 'Ático'); select(field(form, 'Letra') as HTMLSelectElement, 'D');
  click(form.querySelector<HTMLInputElement>('.registration-household input[value=yes]'));
  const second = form.querySelector('.registration-household__second')!;
  input(field(second, 'Nombre') as HTMLInputElement, 'Segunda'); input(field(second, 'Apellidos') as HTMLInputElement, 'Persona'); input(field(second, 'Teléfono') as HTMLInputElement, '+34 611 222 333'); input(field(second, 'Correo electrónico') as HTMLInputElement, 'segunda@example.invalid'); input(field(second, 'Fecha de nacimiento') as HTMLInputElement, '1984-02-29');
  select(field(form, 'Número de hijos') as HTMLSelectElement, '1'); input(field(form, 'Nombre del hijo') as HTMLInputElement, 'Lucía'); input(field(form, 'Fecha de nacimiento del hijo') as HTMLInputElement, '2015-01-02'); input(field(form, 'Comentarios') as HTMLTextAreaElement, 'Comentario ficticio');
  click(button('Añadir otra persona')); input(field(form, 'Nombre de otra persona') as HTMLInputElement, 'Otra'); input(field(form, 'Relación') as HTMLInputElement, 'Familiar'); input(field(form, 'Fecha de nacimiento (opcional)') as HTMLInputElement, '2000-01-01');
  select(field(form, 'Preferencia de pago') as HTMLSelectElement, 'single_card');
  if (scenario === 'responsive') { const apartment = form.querySelector<HTMLElement>('.registration-address__apartment')!; check(innerWidth <= 600 && getComputedStyle(apartment).gridTemplateColumns.trim().split(/\s+/).length === 1, 'Vivienda en una columna en móvil'); check(document.documentElement.scrollWidth <= innerWidth + 2, 'Sin desbordamiento horizontal en móvil'); return; }
  check(form.checkValidity(), 'Formulario completo'); click(button('Registrar familia pendiente'));
  check(calls.filter(c => c.path === '/api/admin/families/v2').length === 1, 'Una única petición');
  const call = calls.find(c => c.path === '/api/admin/families/v2')!; check(call.options.redirect === 'error' && (call.options.headers as any)['X-Expected-User-Id'] === '1', 'Control de identidad y redirección');
  const body = JSON.parse(String(call.options.body)); check(body.address === 'Madrid, n.º 7, Valparaíso, bloque 16, piso Ático, letra D' && body.contactEmail === 'titular@example.invalid' && body.secondAssociate.email === 'segunda@example.invalid' && body.children[0].name === 'Lucía' && body.children[0].birthDate === '2015-01-02' && body.members[0].birthDate === '2000-01-01' && body.paymentPreference === 'single_card' && body.comments === 'Comentario ficticio', 'Carga completa sin pérdidas');
  check(!('password' in body) && !('privacyAccepted' in body), 'No se atribuye consentimiento ni cuenta');
  if (scenario === 'success') {
    await act(async () => resolvePost(json({ ok: true, familyCreateVersion: 2, id: 99, identity: { userId: 1 } }, 201)));
    await waitFor(() => document.body.textContent?.includes('Familia #99 registrada como pendiente'));
  } else if (scenario === 'rejected') {
    await act(async () => resolvePost(json({ ok: false, familyCreateVersion: 2, familyCreateRejected: true, error: 'Dato no válido.' }, 400)));
    await waitFor(() => document.body.textContent?.includes('Dato no válido.'));
    check(!button('Registrar familia pendiente').disabled, 'Rechazo verificado permite corrección manual');
  } else {
    await act(async () => resolvePost(json({ ok: true, familyCreateVersion: 2, id: 99, identity: { userId: 2 } }, 201)));
    await waitFor(() => document.body.textContent?.includes('La familia podría haberse creado'));
    check(button('Registrar familia pendiente').matches(':disabled'), 'Resultado incierto bloquea el envío');
    click(button('Actualizar lista de familias')); await waitFor(() => calls.filter(c => c.path === '/api/admin/families').length >= 2);
    check(calls.filter(c => c.path === '/api/admin/families/v2').length === 1, 'Sin reintento automático');
  }
}
run().then(() => { document.getElementById('result')!.textContent = 'OK'; }).catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error.stack || error}`; });
