import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import App from '../client/src/App';

// Todo el tráfico está simulado. Ninguna contraseña, persona, fichero o dirección
// de correo de esta prueba corresponde a una cuenta real.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario');
const calls: { path: string; options: RequestInit }[] = [];
let resolveRegister!: (response: Response) => void;
let rejectRegister!: (reason: Error) => void;
let resolveProof!: (response: Response) => void;
let selectedProof: File | null = null;
let root: Root;
const syntheticPassword = 'ClaveSintetica123!';
const comment = 'Propuesta de horarios.\nSin información sensible.';
const basic = {
  name: 'Titular Sintético', email: 'titular@example.invalid', password: syntheticPassword,
  phone: '+34 600 123 456', birthDate: '1980-02-29', paymentPreference: 'manual', privacyAccepted: true,
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function same(actual: unknown, expected: unknown, message: string) {
  const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  if (JSON.stringify(canonical(actual)) !== JSON.stringify(canonical(expected))) {
    throw new Error(`${message}\nEsperado: ${JSON.stringify(expected)}\nRecibido: ${JSON.stringify(actual)}`);
  }
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input);
  calls.push({ path, options });
  if (path === '/api/public/config') return Promise.resolve(json({ ok: true, settings: { contactEmail: 'contacto@example.invalid' } }));
  if (path === '/api/auth/register/v2') return new Promise<Response>((resolve, reject) => { resolveRegister = resolve; rejectRegister = reject; });
  if (path === '/api/member/transfer-proof/v2') {
    if (scenario === 'old-proof') return Promise.resolve(new Response('Not Found', { status: 404 }));
    if (scenario === 'old-proof-415') return Promise.resolve(json({ ok: false }, 415));
    if (scenario === 'changed-session') return Promise.resolve(json({ ok: false }, 409));
    if (scenario === 'bad-proof-status') return Promise.resolve(json({ ok: true }, 200));
    if (scenario === 'bad-proof-ok') return Promise.resolve(json({ ok: false }, 201));
    if (scenario === 'bad-proof-json') return Promise.resolve(new Response('no es JSON', { status: 201 }));
    if (scenario === 'network-proof') return Promise.reject(new TypeError('Interrupción sintética'));
    if (scenario === 'real-proof') return new Promise<Response>(resolve => { resolveProof = resolve; });
    if (scenario === 'multi-proof') return Promise.resolve(json({ ok: true }, 201));
  }
  throw new Error(`Red no permitida en fixture: ${path}`);
}) as typeof fetch;

const form = () => {
  const element = document.querySelector<HTMLFormElement>('.register-card form');
  check(element, 'El formulario de alta debe estar visible');
  return element;
};
function inputValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  check(setter, 'Debe existir setter nativo');
  act(() => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true })); });
}
function selectValue(element: HTMLSelectElement, value: string) {
  check([...element.options].some(option => option.value === value), `Opción ausente: ${value}`);
  act(() => { element.value = value; element.dispatchEvent(new Event('change', { bubbles: true })); });
}
function click(element: HTMLElement) { act(() => { element.click(); }); }
function field(scope: ParentNode, label: string): HTMLLabelElement {
  const result = [...scope.querySelectorAll<HTMLLabelElement>('label')].find(item => item.textContent?.trim().startsWith(label));
  check(result, `No se encuentra la etiqueta: ${label}`); return result;
}
function addressSelect(label: string, value: string) {
  const select = field(form().querySelector('.registration-address')!, label).querySelector('select');
  check(select, `Falta select de ${label}`); selectValue(select, value);
}
function chooseSecond(value: 'yes' | 'no') {
  const radio = form().querySelector<HTMLInputElement>(`.registration-household input[type=radio][value=${value}]`);
  check(radio, `Falta la opción ${value}`); click(radio); check(radio.checked, `No se ha seleccionado ${value}`);
}
function fillSecond() {
  const fields = [...form().querySelectorAll<HTMLInputElement>('.registration-household__second input')];
  check(fields.length === 5 && fields.every(item => !item.required), 'Los cinco datos del segundo asociado deben ser opcionales');
  ['Segunda', 'Persona Sintética', '+34 611 222 333', 'segunda@example.invalid', '1981-03-04'].forEach((value, index) => inputValue(fields[index], value));
}
function fillHolder() {
  const f = form();
  const holder = f.querySelector<HTMLInputElement>('input[autocomplete=name]')!;
  const date = f.querySelector<HTMLInputElement>('input[autocomplete=bday]')!;
  const mail = f.querySelector<HTMLInputElement>('input[autocomplete=email]')!;
  const phone = f.querySelector<HTMLInputElement>('input[autocomplete=tel]')!;
  const passwords = [...f.querySelectorAll<HTMLInputElement>('input[type=password]')];
  check(holder && date && mail && phone && passwords.length === 2, 'Campos del titular y contraseñas');
  inputValue(holder, '  ' + basic.name + '  '); inputValue(date, basic.birthDate); inputValue(mail, basic.email);
  inputValue(phone, basic.phone); passwords.forEach(password => inputValue(password, syntheticPassword));
}
function setupAddress(apartment: boolean) {
  addressSelect('Urbanización/Conjunto', 'Valparaíso'); addressSelect('Calle', 'Madrid');
  const number = field(form().querySelector('.registration-address')!, 'Número de calle').querySelector('input');
  check(number && !number.required, 'Número opcional'); inputValue(number, ' 7 bis ');
  addressSelect('Bloque', '16'); addressSelect('Piso', 'Ático'); addressSelect('Letra', 'D');
  if (!apartment) {
    addressSelect('Urbanización/Conjunto', 'Real de Valdomina');
    check(!form().querySelector('.registration-address__apartment'), 'Real de Valdomina no debe mostrar bloque/piso/letra');
  }
}
function setChildren(count: string) {
  const select = form().querySelector<HTMLSelectElement>('.registration-household__children select');
  check(select, 'Falta el número de hijos'); selectValue(select, count);
}
function setComments(value: string) {
  const textarea = form().querySelector<HTMLTextAreaElement>('.registration-household textarea');
  check(textarea && textarea.maxLength === 2000, 'Los comentarios son opcionales y tienen límite');
  const hint = document.getElementById(textarea.getAttribute('aria-describedby') || '');
  check(hint?.textContent?.includes('No incluyas datos sensibles'), 'Aviso de datos sensibles asociado a comentarios');
  inputValue(textarea, value);
}
function attachProof(large = false) {
  const file = form().querySelector<HTMLInputElement>('#transfer-proof');
  check(file && !file.required, 'Justificante opcional');
  const content = large ? new Uint8Array(8 * 1024 * 1024).fill(65) : 'contenido sintético';
  const data = new DataTransfer(); data.items.add(new File([content], 'prueba sintética.pdf', { type: 'application/pdf' }));
  act(() => { file.files = data.files; file.dispatchEvent(new Event('change', { bubbles: true })); });
  check(file.files?.length === 1, 'Archivo sintético seleccionado');
  selectedProof = file.files[0];
}
function checkPrivacyAndPayment() {
  const f = form();
  const privacy = f.querySelector<HTMLInputElement>('.privacy-box input[type=checkbox]');
  check(privacy && privacy.required && !privacy.checked, 'La privacidad requiere consentimiento explícito');
  const privacyText = f.querySelector('.privacy-box')?.textContent || '';
  check(privacyText.includes('especialmente de menores') && privacyText.includes('solo si estás autorizado') && privacyText.includes('comentarios'), 'La privacidad informa sobre terceros, menores y comentarios');
  const details = f.querySelector('.transfer-details')?.textContent || '';
  check(details.includes('ES22 0081 0265 9800 0147 6850') && details.includes('2026 está exento') && details.includes('El alta no exige pagar ahora'), 'Datos de transferencia, IBAN y condiciones');
  const manual = f.querySelector<HTMLInputElement>('input[name=paymentPreference][value=manual]');
  check(manual && manual.checked, 'Transferencia/gestión manual seleccionada'); click(manual);
  check(!f.checkValidity(), 'Sin consentimiento el formulario es inválido');
  click(f.querySelector<HTMLButtonElement>('button[type=submit], button.button-full')!);
  check(calls.every(call => call.path !== '/api/auth/register/v2'), 'Sin privacidad no se debe registrar');
  click(privacy); check(privacy.checked, 'Consentimiento aceptado');
}
function submit() {
  const f = form();
  check(f.checkValidity(), 'Todos los controles deben ser válidos antes de enviar');
  const button = f.querySelector<HTMLButtonElement>('button.button-full'); check(button, 'Falta botón de envío');
  click(button);
  check(button.disabled && button.textContent?.includes('Enviando solicitud'), 'Estado de envío ocupado');
  const controls = [...f.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>('input, select, textarea, button')];
  check(controls.length > 10 && controls.every(control => control.matches(':disabled')), 'Todos los controles están bloqueados mientras se envía');
  const manual = f.querySelector<HTMLInputElement>('input[name=paymentPreference][value=manual]')!;
  const card = f.querySelector<HTMLInputElement>('input[name=paymentPreference][value=single_card]')!;
  const file = f.querySelector<HTMLInputElement>('#transfer-proof')!;
  const selectedFile = file.files?.[0];
  click(card);
  check(manual.checked && !card.checked && f.querySelector('#transfer-proof') === file && file.files?.[0] === selectedFile,
    'No se puede cambiar la modalidad ni el justificante durante el envío');
  const remove = [...f.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes('Quitar justificante'));
  if (remove) { click(remove); check(file.files?.[0] === selectedFile && f.querySelector('#transfer-proof') === file, 'No se puede quitar el archivo durante el envío'); }
  const registers = calls.filter(call => call.path === '/api/auth/register/v2');
  check(registers.length === 1, 'Una sola petición v2');
  const call = registers[0];
  check(call.options.method === 'POST' && call.options.credentials === 'same-origin' && call.options.redirect === 'error', 'Método, credenciales y ninguna repetición por redirección');
  check((call.options.headers as Record<string, string>)['Content-Type'] === 'application/json', 'Registro en JSON');
  check(typeof call.options.body === 'string', 'El cuerpo de registro debe ser JSON');
  return JSON.parse(call.options.body as string);
}
function noUnexpectedPaths(expected: string[]) {
  same(calls.map(call => call.path), expected, 'No debe haber rutas adicionales, v1 ni Stripe');
}
async function finishRegister(response: Response) { await act(async () => { resolveRegister(response); }); }
async function waitFor(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  check(predicate(), 'La operación asíncrona no terminó');
}
function success() {
  const panel = document.querySelector('.registered');
  check(panel, 'Debe aparecer el panel de alta');
  check(panel?.textContent?.includes('Gracias por sumarte') && panel.textContent.includes('pendiente de aprobación') && panel.textContent.includes('No se ha realizado ningún cobro'), 'Pantalla de éxito, revisión y ausencia de cobro');
  check(!document.querySelector('.register-card form'), 'El formulario desaparece al terminar');
  return panel;
}
const noSecond = { enabled: false, name: '', surname: '', phone: '', email: '', birthDate: '' };
const emptyYes = { ...noSecond, enabled: true };

async function run() {
  const mount = document.getElementById('root'); check(mount, 'Falta el contenedor');
  root = createRoot(mount);
  await act(async () => { root.render(<MemoryRouter initialEntries={['/alta']}><App /></MemoryRouter>); });
  check(calls.length === 1 && calls[0].path === '/api/public/config', 'Solo configuración pública al abrir');
  check(document.title.includes('Hazte socio'), 'Enrutado a /alta');
  check(!form().checkValidity(), 'El formulario comienza incompleto');
  fillHolder();
  setupAddress(scenario === 'apartment');
  setComments(comment);
  if (scenario === 'apartment') {
    chooseSecond('yes'); fillSecond();
    setChildren('0'); check(!form().querySelector('.registration-household__children input'), 'Cero hijos no crea nombres o fechas ficticios');
    setChildren('2');
    const dates = [...form().querySelectorAll<HTMLInputElement>('.registration-household__children input[type=date]')];
    const names = [...form().querySelectorAll<HTMLInputElement>('.registration-household__children input[type=text]')];
    check(dates.length === 2 && dates.every(date => !date.required) && names.length === 2 && names.every(name => !name.required), 'Dos nombres y fechas opcionales para los hijos');
    inputValue(names[0], 'Lucía'); inputValue(names[1], 'Mario');
    inputValue(dates[0], '2010-01-02'); inputValue(dates[1], '2012-02-29');
    check(!form().querySelector('.member-entry'), 'No se crean entradas genéricas ni nombres ficticios');
  } else if (scenario === 'real-proof') {
    chooseSecond('yes'); fillSecond(); chooseSecond('no');
    check(!form().querySelector('.registration-household__second'), 'Al elegir no se ocultan los datos del segundo asociado');
    chooseSecond('yes');
    check([...form().querySelectorAll<HTMLInputElement>('.registration-household__second input')].every(input => input.value === ''), 'Al volver a sí se comprueba que se han borrado todos los datos');
    chooseSecond('no'); setChildren('0'); attachProof();
  } else {
    chooseSecond('yes');
    check([...form().querySelectorAll<HTMLInputElement>('.registration-household__second input')].every(input => !input.required && input.value === ''), 'Es válido declarar segundo asociado con todos sus datos opcionales vacíos');
    setChildren('0');
    if (!['old-html', 'old-html-no-retry', 'network-error'].includes(scenario || '')) attachProof(scenario === 'multi-proof');
  }
  if (scenario === 'validation-rejected') {
    const add = [...form().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Añadir persona'));
    check(add, 'Botón para añadir familiar'); click(add);
    const fields = [...form().querySelectorAll<HTMLInputElement>('.member-entry input')];
    inputValue(fields[0], 'Familiar Sintético'); inputValue(fields[1], 'Titular');
  }
  checkPrivacyAndPayment();
  const payload = submit();
  const expectedAddress = scenario === 'apartment' ? 'Madrid, n.º 7 bis, Valparaíso, bloque 16, piso Ático, letra D' : 'Madrid, n.º 7 bis, Real de Valdomina';
  const expectedSecond = scenario === 'apartment' ? { enabled: true, name: 'Segunda', surname: 'Persona Sintética', phone: '+34 611 222 333', email: 'segunda@example.invalid', birthDate: '1981-03-04' } : scenario === 'real-proof' ? noSecond : emptyYes;
  same(payload, { ...basic, address: expectedAddress, secondAssociate: expectedSecond, children: scenario === 'apartment' ? [{ name: 'Lucía', birthDate: '2010-01-02' }, { name: 'Mario', birthDate: '2012-02-29' }] : [], comments: comment, members: scenario === 'validation-rejected' ? [{ name: 'Familiar Sintético', relationship: 'Titular', birthDate: '' }] : [] }, 'Cuerpo v2 completo y exacto; sin nombres inventados');
  if (scenario === 'apartment') {
    await finishRegister(json({ ok: true, registrationVersion: 2, user: { id: 11, familyId: 21, role: 'member' }, family: { id: 21 } }, 201));
    success(); noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
  } else if (scenario === 'real-proof') {
    check(calls.filter(() => true).length === 2, 'El justificante no se envía antes de confirmar v2');
    await finishRegister(json({ ok: true, registrationVersion: 2, user: { id: 11, familyId: 21, role: 'member' }, family: { id: 21 } }, 201));
    const panel = success();
    check(panel.textContent?.includes('Adjuntando el justificante') && !panel.querySelector('a[href="/acceso"]'), 'Estado de justificante pendiente');
    await waitFor(() => calls.length === 3);
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2', '/api/member/transfer-proof/v2']);
    const proof = calls[2].options;
    const headers = proof.headers as Record<string, string>;
    check(proof.method === 'POST' && proof.credentials === 'same-origin' && headers['Content-Type'] === 'application/octet-stream' && headers['X-File-Name'] === encodeURIComponent('prueba sintética.pdf') && headers['X-Expected-User-Id'] === '11' && headers['X-Expected-Family-Id'] === '21' && headers['X-Requested-With'] === 'XMLHttpRequest', 'La subida usa binario, nombre codificado, identidad confirmada y CSRF');
    check(proof.body instanceof File && proof.body === selectedProof, 'Se envía directamente el mismo archivo sintético inmutable después de confirmar v2');
    await act(async () => { resolveProof(json({ ok: true }, 201)); });
    check(panel.textContent?.includes('El justificante se ha adjuntado') && panel.querySelector('a[href="/acceso"]'), 'Resultado del justificante y acceso');
  } else if (scenario === 'multi-proof') {
    await finishRegister(json({ ok: true, registrationVersion: 2, user: { id: 11, familyId: 21, role: 'member' }, family: { id: 21 } }, 201));
    await waitFor(() => !!document.querySelector('.registered .form-notice.success'));
    success();
    const proofCalls = calls.filter(call => call.path === '/api/member/transfer-proof/v2');
    check(proofCalls.length === 1, 'Un archivo de 8 MiB requiere una única petición');
    const proof = proofCalls[0].options;
    const headers = proof.headers as Record<string, string>;
    check(proof.body instanceof File && proof.body === selectedProof && proof.body.size === 8 * 1024 * 1024, 'Se entrega el mismo archivo inmutable de 8 MiB, sin fragmentar ni transformar sus bytes');
    check(headers['Content-Type'] === 'application/octet-stream' && headers['X-Expected-User-Id'] === '11' && headers['X-Expected-Family-Id'] === '21' && headers['X-Requested-With'] === 'XMLHttpRequest', 'La petición conserva identidad y CSRF');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2', '/api/member/transfer-proof/v2']);
  } else if (scenario === 'validation-rejected') {
    const validationError = 'El parentesco Titular está reservado para el titular de la familia.';
    await finishRegister(json({ ok: false, registrationVersion: 2, registrationRejected: true, error: validationError }, 400));
    const f = form();
    check(f.querySelector('[role=alert]')?.textContent === validationError, 'Error de validación del servidor visible');
    check(!f.querySelector('fieldset')?.disabled && !f.querySelector<HTMLButtonElement>('button.button-full')?.disabled, 'Se habilitan de nuevo los controles');
    check(f.querySelector<HTMLInputElement>('.privacy-box input')?.checked, 'Se conserva el consentimiento');
    check([...f.querySelectorAll<HTMLInputElement>('input[type=password]')].every(input => input.value === syntheticPassword), 'Se conservan las contraseñas para corregir');
    check(f.querySelector<HTMLInputElement>('#transfer-proof')?.files?.[0] === selectedProof, 'Se conserva el justificante seleccionado');
    check(f.querySelector<HTMLInputElement>('input[autocomplete=email]')?.value === basic.email && f.querySelector<HTMLTextAreaElement>('.registration-household textarea')?.value === comment, 'Se conservan los demás datos');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
    const relation = f.querySelectorAll<HTMLInputElement>('.member-entry input')[1];
    inputValue(relation, 'Vecino');
    click(f.querySelector<HTMLButtonElement>('button.button-full')!);
    check(f.querySelector('fieldset')?.disabled, 'El reenvío manual vuelve a bloquear el formulario');
    const repeated = calls.filter(call => call.path === '/api/auth/register/v2');
    check(repeated.length === 2, 'Solo un nuevo envío explícito tras corregir el campo');
    check(JSON.parse(repeated[1].options.body as string).members[0].relationship === 'Vecino', 'Se envía la corrección');
    await act(async () => { rejectRegister(new TypeError('Interrupción sintética tras la corrección')); });
    const alert = document.querySelector('.register-card [role=status]')?.textContent || '';
    check(alert.includes('Resultado no confirmado') && alert.includes('No repitas el registro'), 'La red sigue siendo incierta después del reenvío manual');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2', '/api/auth/register/v2']);
  } else if (['missing-version', 'missing-ids', 'mismatched-ids', 'invalid-ids', 'missing-family', 'contradictory-success', 'success-with-error'].includes(scenario || '')) {
    const reply: Record<string, unknown> = { ok: true, registrationVersion: 2, user: { id: 11, familyId: 21, role: 'member' }, family: { id: 21 } };
    if (scenario === 'missing-version') delete reply.registrationVersion;
    if (scenario === 'missing-ids') reply.user = { role: 'member' };
    if (scenario === 'mismatched-ids') reply.family = { id: 22 };
    if (scenario === 'invalid-ids') reply.user = { id: 0, familyId: 21, role: 'member' };
    if (scenario === 'missing-family') reply.family = null;
    if (scenario === 'contradictory-success') reply.registrationRejected = true;
    if (scenario === 'success-with-error') reply.error = 'Error contradictorio';
    await finishRegister(json(reply, 201));
    const panel = document.querySelector('.register-card .registered');
    const warning = panel?.textContent || '';
    check(warning.includes('Resultado no confirmado') && warning.includes('No repitas el registro') && warning.includes('consulta con la asociación'), 'Datos no confirmados: advertencia de no repetir');
    check(!/inténtalo de nuevo|vuelve a registrar|repite el registro|Gracias por sumarte|alta se ha registrado|Ya puedes acceder/i.test(warning) && !panel?.querySelector('a[href="/acceso"]'), 'Sin éxito, acceso ni invitación a repetir');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
  } else if (['changed-session', 'old-proof', 'old-proof-415', 'bad-proof-status', 'bad-proof-ok', 'bad-proof-json', 'network-proof'].includes(scenario || '')) {
    await finishRegister(json({ ok: true, registrationVersion: 2, user: { id: 11, familyId: 21, role: 'member' }, family: { id: 21 } }, 201));
    await waitFor(() => !!document.querySelector('.registered .form-notice.warning'));
    const panel = success();
    check(panel.textContent?.includes('No repitas el registro') && panel.textContent.includes('no hemos podido adjuntar'), 'Fallo de subida: advertencia incierta');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2', '/api/member/transfer-proof/v2']);
  } else if ((scenario || '').startsWith('ambiguous-')) {
    const reply: Record<string, unknown> = { ok: false, registrationVersion: 2, registrationRejected: true, error: 'Datos incorrectos.' };
    let status = 400;
    let response: Response | undefined;
    if (scenario === 'ambiguous-unmarked') delete reply.registrationRejected;
    if (scenario === 'ambiguous-no-version') delete reply.registrationVersion;
    if (scenario === 'ambiguous-version-string') reply.registrationVersion = '2';
    if (scenario === 'ambiguous-marker-string') reply.registrationRejected = 'true';
    if (scenario === 'ambiguous-marker-false') reply.registrationRejected = false;
    if (scenario === 'ambiguous-ok-true') reply.ok = true;
    if (scenario === 'ambiguous-no-error') delete reply.error;
    if (scenario === 'ambiguous-empty-error') reply.error = '  ';
    if (scenario === 'ambiguous-error-number') reply.error = 42;
    if (scenario === 'ambiguous-error-control') reply.error = 'Dato\nincorrecto';
    if (scenario === 'ambiguous-extra') reply.user = { id: 1 };
    if (scenario === 'ambiguous-content-type') response = new Response(JSON.stringify(reply), { status, headers: { 'Content-Type': 'text/html' } });
    if (scenario === 'ambiguous-invalid-json') response = new Response('{"ok":', { status, headers: { 'Content-Type': 'application/json' } });
    if (scenario === 'ambiguous-null') response = json(null, status);
    if (scenario === 'ambiguous-array') response = json([], status);
    if (scenario === 'ambiguous-409') status = 409;
    if (scenario === 'ambiguous-500') status = 500;
    if (scenario === 'ambiguous-404') status = 404;
    if (scenario === 'ambiguous-429') status = 429;
    if (scenario === 'ambiguous-200') status = 200;
    if (scenario === 'ambiguous-201') status = 201;
    if (scenario === 'ambiguous-302') status = 302;
    await finishRegister(response || json(reply, status));
    const alert = document.querySelector('.register-card [role=status]')?.textContent || '';
    check(alert.includes('Resultado no confirmado') && alert.includes('No repitas el registro') && !document.querySelector('.register-card form'), `Respuesta ambigua no permite reenviar: ${scenario}`);
    check(!/inténtalo de nuevo|vuelve a enviar|repite el registro/i.test(alert), 'No se invita a repetir');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
  } else if (scenario === 'old-html' || scenario === 'old-html-no-retry') {
    await finishRegister(new Response('<!DOCTYPE html><title>Not Found</title><p>Cannot POST /api/auth/register/v2</p>', { status: 404, headers: { 'Content-Type': 'text/html' } }));
    const alert = document.querySelector('.register-card [role=status]')?.textContent || '';
    check(alert.toLowerCase().includes('no repitas el registro') && alert.includes('Resultado no confirmado'), `Backend antiguo: error visible, no éxito. Mensaje: ${alert}`);
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
    if (scenario === 'old-html-no-retry') check(!/inténtalo de nuevo|vuelve a enviar|repite el registro/i.test(alert), `Error ambiguo: no debe invitar a repetir un alta no confirmada. Mensaje: ${alert}`);
  } else if (scenario === 'network-error') {
    await act(async () => { rejectRegister(new TypeError('Interrupción sintética')); });
    const alert = document.querySelector('.register-card [role=status]')?.textContent || '';
    check(alert.toLowerCase().includes('no repitas el registro') && alert.includes('Resultado no confirmado'), 'Interrupción sin confirmación: error visible y sin éxito');
    noUnexpectedPaths(['/api/public/config', '/api/auth/register/v2']);
    check(!/inténtalo de nuevo|vuelve a enviar|repite el registro/i.test(alert), `Interrupción: no debe invitar a repetir un alta posiblemente confirmada. Mensaje: ${alert}`);
  } else throw new Error(`Escenario desconocido: ${scenario}`);
}

run().then(() => { document.getElementById('result')!.textContent = 'OK'; }, error => {
  document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`;
});
