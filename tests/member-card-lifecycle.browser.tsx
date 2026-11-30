import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import MemberArea from '../client/src/components/MemberArea';

// Sin servidor, BD, Stripe ni red. Solo el punto location.assign se sustituye en
// la compilación del test, después de ejecutar la validación real de la URL.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
// El estado legado habilitado es una respuesta adversaria sintética: el servidor
// real lo devuelve deshabilitado y su antiguo setup responde 503. Nunca se llama
// a Stripe. El reloj es explícito para no depender del año del equipo de CI.
const in2026 = scenario.startsWith('initial-') || scenario.startsWith('notice-') || scenario.startsWith('annual-2026');
const instant = in2026 ? '2026-06-01T12:00:00Z' : '2027-06-01T12:00:00Z';
const RealDate = Date;
class Clock extends RealDate {
  constructor(value?: string | number) { super(value === undefined ? instant : value); }
  static now() { return new RealDate(instant).getTime(); }
}
(globalThis as any).Date = Clock;
// Elemento inerte: evita cargar el script o crear un componente real de Stripe.
customElements.define('stripe-buy-button', class extends HTMLElement {});
const paths: { path: string; options: RequestInit }[] = [];
const assigned: string[] = [];
(globalThis as any).__syntheticCheckoutAssign = (url: string) => assigned.push(url);
const identityA = { user: { id: 11, familyId: 21, name: 'Persona A', email: 'a@example.invalid', role: scenario === 'annual-2027-nonmember' ? 'admin' : 'member' }, family: { id: 21, status: scenario === 'annual-2027-inactive' ? 'pending' : 'active' } };
const identityUser = { user: { id: 12, familyId: 21, name: 'Persona B', email: 'b@example.invalid', role: 'member' }, family: { id: 21, status: 'active' } };
const identityFamily = { user: { id: 11, familyId: 22, name: 'Persona A', email: 'a@example.invalid', role: 'member' }, family: { id: 22, status: 'active' } };
const annualCharge = { id: 31, family_id: 21, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000, due_date: '2027-01-01', description: 'Cuota anual sintética 2027' };
const oldProof = { id: '12345678-1234-4234-8234-123456789abc', original_name: 'sintetico.pdf' };
// Se representa el cargo histórico exento y también casos inconsistentes para
// comprobar la presentación y que no se ofrece ningún pago en ese año.
const charges = scenario === 'annual-2026-exempt' ? [{ ...annualCharge, year: 2026, due_date: '2026-01-01', description: 'Cuota anual 2026: exenta', amount_cents: 0, status: 'exempt' }] :
  scenario === 'annual-2026-pending' ? [{ ...annualCharge, year: 2026, due_date: '2026-01-01' }] :
  scenario === 'annual-2026-future' ? [annualCharge] : in2026 || scenario === 'annual-2027-no-charge' ? [] :
  scenario === 'annual-2027-ineligible' ? [{ ...annualCharge, amount_cents: 1999 }] :
  scenario === 'annual-2027-future-due' ? [{ ...annualCharge, due_date: '2027-12-01' }] :
  scenario === 'annual-2027-wrong-year' ? [{ ...annualCharge, year: 2028, due_date: '2028-01-01' }] :
  scenario === 'annual-2027-wrong-family' ? [{ ...annualCharge, family_id: 22 }] :
  scenario === 'annual-2027-paid' ? [{ ...annualCharge, status: 'paid' }] :
  scenario === 'annual-2027-extra' ? [{ ...annualCharge, kind: 'extra' }] : [annualCharge];
let session: typeof identityA | null = scenario === 'initial-no-session' ? null : scenario === 'initial-invalid-identity' ? { ...identityA, family: identityFamily.family } : identityA;
let unexpectedNetwork = 0;
let statusCount = 0;
let authCount = 0;
let holdNextAuth = false;
let resolveInitialAuth!: (response: Response) => void;
let resolveSummary!: (response: Response) => void;
let resolveEvents!: (response: Response) => void;
let resolvePreAuth!: (response: Response) => void;
let resolveStatus!: (response: Response) => void;
let resolveSetup!: (response: Response) => void;
let resolvePostAuth!: (response: Response) => void;
let resolveAnnual!: (response: Response) => void;
let navigate!: (path: string) => void;
const json = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data } as Response);
const enabled = (text = 'CONSENTIMIENTO NUEVO', version = 'nueva') => json({ ok: true, enabledTest: true, consentText: text, consentVersion: version });
const statusPending = ['status-route', 'status-logout', 'status-unmount', 'status-user', 'status-family', 'status-expired'].includes(scenario);
const setupPending = ['setup-route', 'setup-logout', 'setup-unmount', 'setup-user', 'setup-family', 'setup-expired', 'setup-post-auth-route'].includes(scenario);
const validUrl = 'https://checkout.stripe.com/c/pay/cs_test_ABC123';

window.fetch = ((input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); paths.push({ path, options });
  if (path === '/api/auth/me') {
    authCount++;
    if (scenario === 'initial-loading' && authCount === 1) return new Promise<Response>(resolve => { resolveInitialAuth = resolve; });
    // En 2027 el justificante consulta primero su propia sesión; la siguiente
    // comprobación pertenece al estado de tarjeta.
    if ((scenario.startsWith('status-pre-auth-') && authCount === 3) || holdNextAuth) {
      holdNextAuth = false; return new Promise<Response>(resolve => { resolvePreAuth = resolve; });
    }
    if (scenario === 'setup-post-auth-route' && paths.some(call => call.path === '/api/member/card/setup') && !resolvePostAuth) return new Promise<Response>(resolve => { resolvePostAuth = resolve; });
    return Promise.resolve(json(session ? { ok: true, ...session } : { ok: true, user: null, family: null }));
  }
  if (path === '/api/member/summary/v2') {
    const active = session || identityA;
    if (scenario === 'initial-summary') return new Promise<Response>(resolve => { resolveSummary = resolve; });
    if (scenario === 'initial-summary-mismatch') return Promise.resolve(json({ ok: true, identity: { userId: 12, familyId: 21 }, family: active.family, members: [], charges: [], payments: [] }));
    return Promise.resolve(json({ ok: true, identity: { userId: active.user.id, familyId: active.family.id }, family: active.family, members: [], charges, payments: [] }));
  }
  if (path === '/api/member/events/v2') {
    const active = session || identityA;
    if (scenario === 'initial-events') return new Promise<Response>(resolve => { resolveEvents = resolve; });
    return Promise.resolve(json({ ok: true, identity: { userId: active.user.id, familyId: active.family.id }, events: [] }));
  }
  if (path === '/api/member/card/status') {
    statusCount++;
    if (scenario === 'status-401') return Promise.resolve(json({ ok: false, error: 'Sesión caducada' }, 401));
    if (scenario === 'setup-disabled' || (scenario.startsWith('annual-') && scenario !== 'annual-2026-forged-status')) return Promise.resolve(json({ ok: true, enabledTest: false, consentText: null, consentVersion: null }));
    if (statusPending && statusCount === 1) return new Promise<Response>(resolve => { resolveStatus = resolve; });
    return Promise.resolve(enabled());
  }
  if (path === '/api/member/card/setup') {
    if (!scenario.startsWith('setup-') || in2026 || JSON.stringify(charges) !== JSON.stringify([annualCharge])) {
      unexpectedNetwork++; return Promise.reject(new Error('Setup sintético no permitido sin cuota anual elegible de 2027'));
    }
    if (scenario === 'setup-401') return Promise.resolve(json({ ok: false, error: 'Sesión caducada' }, 401));
    if (setupPending) return new Promise<Response>(resolve => { resolveSetup = resolve; });
    return Promise.resolve(json({ ok: true, url: scenario === 'setup-invalid-url' ? 'https://checkout.stripe.com/c/pay/cs_live_ABC123' : validUrl }));
  }
  if (path.startsWith('/api/member/transfer-proof/v3?')) return Promise.resolve(json({ ok: true, targetType: 'charge', targetId: 31, proofs: scenario === 'annual-2026-pending' || scenario === 'annual-2026-future' ? [oldProof] : [] }));
  if (path === '/api/member/stripe-manual/intents/v2') {
    if (!scenario.startsWith('annual-') || in2026 || charges.length !== 1 || JSON.stringify(charges[0]) !== JSON.stringify(annualCharge)) {
      unexpectedNetwork++; return Promise.reject(new Error('Intención no permitida sin cuota anual elegible de 2027'));
    }
    const body = JSON.parse(String(options.body));
    if (['annual-double-click', 'annual-post-auth-user', 'annual-route'].includes(scenario)) return new Promise<Response>(resolve => { resolveAnnual = resolve; });
    return Promise.resolve(json({ ok: true, identity: { userId: 11, familyId: 21 }, intent: { id: 41, chargeId: 31, mode: body.mode, reference: 'A'.repeat(43) } }, 201));
  }
  if (path === '/api/auth/logout') return Promise.resolve(json({ ok: true }));
  unexpectedNetwork++; return Promise.reject(new Error(`Red no permitida: ${path}`));
}) as typeof fetch;
XMLHttpRequest.prototype.open = function() { unexpectedNetwork++; throw new Error('Red bloqueada'); } as typeof XMLHttpRequest.prototype.open;
Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => { unexpectedNetwork++; return false; } });

function Navigation() { navigate = useNavigate(); return null; }
const root = createRoot(document.getElementById('root')!);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(`${message}; pantalla: ${document.getElementById('root')?.textContent}; peticiones: ${paths.map(p => p.path).join(', ')}`); }
function byLabel(label: string) { return [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.getAttribute('aria-label') === label || button.textContent?.trim().startsWith(label)); }
function checkbox() { return document.querySelector<HTMLInputElement>('input[type="checkbox"]'); }
async function flush() { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); }
async function waitFor(predicate: () => boolean, message: string) {
  const deadline = performance.now() + 12000;
  while (!predicate() && performance.now() < deadline) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  check(predicate(), message);
}
async function route(path: string) { await act(async () => { navigate(path); }); await flush(); }
async function click(button: HTMLElement | undefined) { check(button, 'Falta el botón esperado'); await act(async () => { button.click(); }); await flush(); }
function noNavigation() { check(assigned.length === 0, 'Una respuesta obsoleta no debe navegar'); }
function expectFreshUnchecked() {
  check(document.body.textContent?.includes('CONSENTIMIENTO NUEVO'), 'Falta el estado nuevo');
  check(!document.body.textContent?.includes('CONSENTIMIENTO ANTERIOR'), 'Apareció el estado obsoleto');
  check(checkbox() && !checkbox()!.checked, 'El consentimiento anterior debe borrarse');
  check(byLabel('Probar suscripción con Stripe')?.disabled, 'La prueba debe requerir una nueva aceptación');
}
async function startSetup() {
  const box = checkbox(); check(box && !box.checked, 'Debe existir consentimiento sin marcar');
  await click(box);
  const button = byLabel('Probar suscripción con Stripe'); check(button && !button.disabled, 'La prueba aceptada debe estar disponible');
  await click(button);
  const setup = paths.filter(call => call.path === '/api/member/card/setup');
  check(setup.length === 1, 'Debe enviarse un solo setup sintético');
  check(setup[0].options.method === 'POST' && setup[0].options.body === JSON.stringify({ consent: true, consentVersion: 'nueva' }), 'El consentimiento y su versión deben enviarse sin cambios');
}
const annualSection = () => document.querySelector<HTMLElement>('[aria-label="Pago con tarjeta de cuota anual"]');
const annualPosts = () => paths.filter(call => call.path === '/api/member/stripe-manual/intents/v2');
const annualResponse = (mode = 'payment') => json({ ok: true, identity: { userId: 11, familyId: 21 }, intent: { id: 41, chargeId: 31, mode, reference: 'A'.repeat(43) } }, 201);
const annualKey = 'stripe-manual-annual:v1:21:31';
async function waitForAnnualLockReleased() {
  const deadline = performance.now() + 12000;
  for (;;) {
    const state = await navigator.locks.query();
    if (!state.held?.some(lock => lock.name === annualKey)) return;
    check(performance.now() < deadline, 'El bloqueo anual no se liberó');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
}
function assertAnnualPost(mode: 'payment' | 'subscription') {
  const posts = annualPosts();
  check(posts.length === 1 && posts[0].options.method === 'POST', 'Debe enviarse una sola intención anual');
  const headers = posts[0].options.headers as Record<string, string>;
  check(headers['X-Expected-User-Id'] === '11' && headers['X-Expected-Family-Id'] === '21', 'La intención debe llevar la identidad esperada');
  check(/^[a-f0-9]{32}$/.test(headers['X-Manual-Request-Id']), 'La intención debe llevar un identificador de solicitud seguro');
  const expected = mode === 'payment' ? { chargeId: 31, mode, consent: false } : { chargeId: 31, mode, consent: true, consentVersion: 'stripe-manual-subscription-v1' };
  check(JSON.stringify(JSON.parse(String(posts[0].options.body))) === JSON.stringify(expected), 'La intención debe identificar cuota, modalidad y consentimiento exactos');
}
function assertInertStripeButton() {
  const button = document.querySelector('stripe-buy-button');
  check(button?.getAttribute('client-reference-id') === 'A'.repeat(43), 'La intención debe producir solo el elemento Stripe inerte con referencia sintética');
  check(!document.querySelector('script[src*="stripe.com"]'), 'No debe cargarse el script de Stripe');
  check(document.body.textContent?.includes('La aplicación no confirma ni concilia el pago automáticamente'), 'Preparar el botón no debe presentarse como pago confirmado');
  noNavigation();
}

async function main() {
  const query = scenario === 'notice-return' ? '?checkout=return' : scenario === 'notice-cancel' ? '?checkout=cancel' : '';
  await act(async () => { root.render(<MemoryRouter initialEntries={[`/socios/cuotas${query}`]}><Navigation /><Routes><Route path="/socios/*" element={<MemberArea />} /><Route path="/fuera" element={<p>Fuera</p>} /></Routes></MemoryRouter>); });
  await flush();
  if (scenario === 'initial-loading') {
    check(!paths.some(call => call.path === '/api/member/card/status'), 'No se pide estado antes de verificar la sesión y la vista');
    await act(async () => { resolveInitialAuth(json({ ok: true, ...identityA })); }); await flush();
    check(paths.some(call => call.path === '/api/member/card/status'), 'Una vista comprobada debe consultar el estado');
  } else if (['initial-no-session', 'initial-invalid-identity', 'initial-summary-mismatch'].includes(scenario)) {
    check(!paths.some(call => call.path === '/api/member/card/status') && !checkbox(), 'La sesión ausente o inconsistente no permite pedir estado ni consentimiento');
    check(document.body.textContent?.includes(scenario === 'initial-no-session' ? 'Inicia sesión' : 'sesión, cuenta o familia ha cambiado'), 'Debe mostrarse la invalidación correspondiente');
  } else if (scenario === 'initial-summary' || scenario === 'initial-events') {
    check(!paths.some(call => call.path === '/api/member/card/status'), 'No se pide estado mientras la vista aún está cargando');
    if (scenario === 'initial-summary') await act(async () => { resolveSummary(json({ ok: true, identity: { userId: 11, familyId: 21 }, family: identityA.family, members: [], charges: [], payments: [] })); });
    else await act(async () => { resolveEvents(json({ ok: true, identity: { userId: 11, familyId: 21 }, events: [] })); });
    await flush();
    check(paths.some(call => call.path === '/api/member/card/status'), 'Se consulta solo tras completar la vista');
  } else if (scenario.startsWith('notice-')) {
    const notices = [...document.querySelectorAll('[role="status"]')].map(node => node.textContent || '');
    const notice = notices.find(text => text.includes('Volver de Stripe'));
    check(notice && notice.includes('no acredita') && notice.includes('Revisa el estado') && notice.includes('consulta con la asociación') && notice.includes('antes de volver a intentarlo'), 'El aviso debe expresar incertidumbre y pedir revisión antes de repetir');
    check(!/notificación|se actualizará|sin completar|confirmado/i.test(notice), 'El aviso no debe prometer automatización ni afirmar el resultado');
  } else if (scenario.startsWith('status-pre-auth-')) {
    check(!!resolvePreAuth && statusCount === 0, 'Debe esperar a la comprobación previa de identidad');
    if (scenario.endsWith('route')) await route('/socios/perfil');
    else session = identityUser;
    await act(async () => { resolvePreAuth(json({ ok: true, ...(session || identityA) })); }); await flush();
    check(statusCount === 0, 'La comprobación obsoleta o identidad distinta no debe pedir estado');
    if (scenario.endsWith('user')) check(document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La identidad distinta debe invalidar la vista');
  } else if (scenario === 'status-401') {
    check(document.body.textContent?.includes('Sesión caducada') && !checkbox(), 'Un 401 al pedir estado debe invalidar la sesión');
  } else if (scenario.startsWith('status-')) {
    check(statusCount === 1 && !!resolveStatus, 'El estado antiguo debe seguir pendiente');
    if (scenario === 'status-route') {
      await route('/socios/perfil'); await route('/socios/cuotas');
      check(Number(statusCount) === 2, 'Al volver se pide un estado nuevo');
      expectFreshUnchecked();
    } else if (scenario === 'status-logout') {
      await click(byLabel('Cerrar sesión'));
    } else if (scenario === 'status-unmount') {
      await route('/fuera');
    } else if (scenario === 'status-user') {
      session = identityUser;
    } else if (scenario === 'status-family') {
      session = identityFamily;
    } else if (scenario === 'status-expired') {
      session = null;
    } else throw new Error('Escenario de estado desconocido');
    await act(async () => { resolveStatus(enabled('CONSENTIMIENTO ANTERIOR', 'anterior')); }); await flush();
    check(!document.body.textContent?.includes('CONSENTIMIENTO ANTERIOR'), 'El estado tardío no debe reaparecer');
    if (scenario === 'status-route') expectFreshUnchecked();
    else if (scenario === 'status-user' || scenario === 'status-family' || scenario === 'status-expired') check(document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La discrepancia de sesión debe invalidar la vista');
    noNavigation();
  } else if (scenario === 'setup-disabled') {
    check(!checkbox() && !byLabel('Probar suscripción con Stripe'), 'El estado de producción deshabilitado no acepta consentimiento');
    check(!paths.some(call => call.path === '/api/member/card/setup'), 'Sin disponibilidad no se envía setup');
  } else if (scenario.startsWith('setup-pre-auth-')) {
    const box = checkbox(); check(box, 'Debe existir consentimiento');
    await click(box); holdNextAuth = true; await click(byLabel('Probar suscripción con Stripe'));
    check(!!resolvePreAuth && !paths.some(call => call.path === '/api/member/card/setup'), 'Setup espera la comprobación previa de sesión');
    if (scenario.endsWith('route')) await route('/socios/perfil');
    else session = identityUser;
    await act(async () => { resolvePreAuth(json({ ok: true, ...(session || identityA) })); }); await flush();
    check(!paths.some(call => call.path === '/api/member/card/setup'), 'Un cambio de vista o identidad bloquea el setup');
    if (scenario.endsWith('user')) check(document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La identidad distinta debe invalidar la vista');
    noNavigation();
  } else if (scenario === 'setup-401') {
    await startSetup();
    check(document.body.textContent?.includes('Sesión caducada') && !checkbox(), 'Un 401 de setup debe borrar el consentimiento e invalidar la sesión');
    noNavigation();
  } else if (scenario.startsWith('setup-')) {
    await startSetup();
    if (scenario === 'setup-valid') {
      check(assigned.length === 1 && assigned[0] === validUrl, 'Una sesión válida de prueba debe conservar la navegación');
    } else if (scenario === 'setup-invalid-url') {
      noNavigation();
      check(document.body.textContent?.includes('no identifica una sesión segura de Stripe en modo de prueba'), 'Una URL live debe rechazarse');
    } else {
      check(!!resolveSetup, 'El setup debe estar pendiente');
      if (scenario === 'setup-route') { await route('/socios/perfil'); await route('/socios/cuotas'); expectFreshUnchecked(); }
      else if (scenario === 'setup-logout') await click(byLabel('Cerrar sesión'));
      else if (scenario === 'setup-unmount') await route('/fuera');
      else if (scenario === 'setup-user') session = identityUser;
      else if (scenario === 'setup-family') session = identityFamily;
      else if (scenario === 'setup-expired') session = null;
      else if (scenario !== 'setup-post-auth-route') throw new Error('Escenario de setup desconocido');
      await act(async () => { resolveSetup(json({ ok: true, url: validUrl })); }); await flush();
      if (scenario === 'setup-post-auth-route') {
        check(!!resolvePostAuth, 'La comprobación posterior al setup debe estar pendiente');
        await route('/socios/perfil'); await route('/socios/cuotas');
        await act(async () => { resolvePostAuth(json({ ok: true, ...identityA })); }); await flush();
        expectFreshUnchecked();
      }
      if (scenario === 'setup-user' || scenario === 'setup-family' || scenario === 'setup-expired') check(document.body.textContent?.includes('sesión, cuenta o familia ha cambiado'), 'La discrepancia posterior al setup debe invalidar la vista');
      if (scenario === 'setup-route') expectFreshUnchecked();
      noNavigation();
    }
  } else if (scenario.startsWith('annual-2026')) {
    check(document.body.textContent?.includes('Desde 2027, cada cuota anual puede pagarse a partir del 1 de enero de su año'), 'Debe indicarse el inicio de cada cuota anual');
    check(!/2026[^.]*exent|exent[^.]*2026/i.test(document.body.textContent || ''), 'La exención no debe aparecer en la vista de socio');
    if (scenario === 'annual-2026-exempt') check(charges.length === 1 && document.body.textContent?.includes('Sin cargos registrados') && !document.body.textContent?.includes('Cuota anual 2026') && !document.body.textContent?.includes('Exento'), 'El cargo histórico exento debe permanecer en los datos, pero no en la vista de socio');
    check(!annualSection() && !checkbox() && !byLabel('Probar suscripción con Stripe') && !document.querySelector('stripe-buy-button'), '2026 no debe ofrecer tarjeta de cuota ni consentimiento, incluso con datos adversarios');
    if (charges.length && scenario !== 'annual-2026-exempt') {
      // Un cargo adversario puede tener justificantes anteriores: consultarlos y
      // permitir borrarlos no autoriza una subida ni convierte 2026 en pagadero.
      await waitFor(() => !!byLabel('Eliminar justificante sintetico.pdf'), 'Debe poder consultarse el justificante existente');
      const proofCalls = paths.filter(call => call.path.startsWith('/api/member/transfer-proof'));
      check(proofCalls.length === 1 && proofCalls[0].path === '/api/member/transfer-proof/v3?targetType=charge&targetId=31' && (!proofCalls[0].options.method || proofCalls[0].options.method === 'GET'), 'Solo debe consultarse el justificante del cargo');
      const headers = proofCalls[0].options.headers as Record<string, string>;
      check(headers['X-Expected-User-Id'] === '11' && headers['X-Expected-Family-Id'] === '21', 'La consulta de justificantes debe llevar la identidad esperada');
      check(document.body.textContent?.includes('No se admiten nuevas subidas') && !document.querySelector('input[type="file"]') && !byLabel('Enviar justificante'), '2026 no debe permitir subir justificantes de cuota anual');
    } else check(!paths.some(call => call.path.startsWith('/api/member/transfer-proof')), 'Sin cargo no se consultan justificantes');
    check(!paths.some(call => call.path === '/api/member/card/setup') && annualPosts().length === 0, 'En 2026 no se puede iniciar un pago o setup');
    noNavigation();
  } else if (scenario.startsWith('annual-2027-')) {
    check(!annualSection() && !document.querySelector('stripe-buy-button'), 'Una cuota ausente o no elegible no debe ofrecer el formulario anual');
    check(!byLabel('Probar suscripción con Stripe') && annualPosts().length === 0, 'El estado legado real permanece deshabilitado y no hay intención');
    noNavigation();
  } else if (scenario.startsWith('annual-')) {
    const section = annualSection(); check(section, 'Debe existir formulario solo para la cuota 2027 elegible');
    const form = section.querySelector<HTMLFormElement>('form'); check(form, 'Falta el formulario anual');
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]'); check(button && !button.disabled, 'El pago único debe estar preparado sin suscripción');
    if (scenario === 'annual-subscription') {
      const select = form.querySelector('select'); check(select, 'Falta la modalidad');
      await act(async () => { select.value = 'subscription'; select.dispatchEvent(new Event('change', { bubbles: true })); });
      check(button.disabled && !annualPosts().length, 'La suscripción requiere consentimiento expreso antes de enviar');
      check(section.textContent?.includes('Stripe realice un cargo de 20,45 €') && section.textContent?.includes('cada 12 meses'), 'Debe mostrarse el contenido de la autorización');
      const box = section.querySelector<HTMLInputElement>('input[type="checkbox"]'); check(box && !box.checked, 'El consentimiento empieza sin marcar');
      await click(box); check(!button.disabled, 'El consentimiento debe habilitar el envío');
    }
    if (scenario === 'annual-pre-auth-user') session = identityUser;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      if (scenario === 'annual-double-click') form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    if (scenario === 'annual-pre-auth-user') {
      await waitFor(() => !!section.textContent?.includes('La sesión o la familia ha cambiado'), 'Debe completarse la comprobación de identidad previa');
      check(annualPosts().length === 0 && !document.querySelector('stripe-buy-button'), 'Un cambio previo de usuario debe impedir la intención');
      check(section.textContent?.includes('La sesión o la familia ha cambiado'), 'Debe advertirse el cambio de identidad');
      check(localStorage.getItem(annualKey) === null, 'Una identidad previa incorrecta no debe marcar ni enviar un intento');
    } else {
      await waitFor(() => annualPosts().length > 0 || !!section.querySelector('[role="alert"]'), 'Debe completarse el bloqueo y enviarse la intención');
      assertAnnualPost(scenario === 'annual-subscription' ? 'subscription' : 'payment');
      if (['annual-double-click', 'annual-post-auth-user', 'annual-route'].includes(scenario)) {
        const requestId = (annualPosts()[0].options.headers as Record<string, string>)['X-Manual-Request-Id'];
        check(localStorage.getItem(annualKey) === `revision-requerida:${requestId}` && localStorage.getItem(`${annualKey}:owner`) === requestId, 'La petición pendiente debe mantener su marca y dueño');
        check(!!resolveAnnual && !document.querySelector('stripe-buy-button'), 'Mientras la respuesta está pendiente no debe mostrarse el botón');
        if (scenario === 'annual-post-auth-user') session = identityUser;
        if (scenario === 'annual-route') await route('/socios/perfil');
        await act(async () => { resolveAnnual(annualResponse()); }); await flush();
        if (scenario === 'annual-route') {
          await waitForAnnualLockReleased();
          check(!document.querySelector('stripe-buy-button'), 'Una respuesta tras abandonar la vista no debe mostrar el botón');
          await route('/socios/cuotas');
          check(annualSection()?.textContent?.includes('Hay un intento anterior o pendiente de revisión'), 'La vuelta debe conservar la protección del intento');
          check(!annualSection()?.querySelector('form') && annualPosts().length === 1, 'No se debe repetir el intento');
          check(localStorage.getItem(annualKey) === `revision-requerida:${requestId}`, 'Abandonar la vista no debe retirar la marca');
        } else if (scenario === 'annual-post-auth-user') {
          await waitFor(() => !!section.textContent?.includes('No se puede confirmar el resultado'), 'Debe completarse la comprobación posterior de identidad');
          check(!document.querySelector('stripe-buy-button') && section.textContent?.includes('No abras otro enlace'), 'El cambio de usuario posterior debe impedir el botón y advertir de incertidumbre');
          check(localStorage.getItem(annualKey) === `revision-requerida:${requestId}`, 'Un cambio posterior de usuario debe conservar la marca');
        } else {
          await waitFor(() => !!document.querySelector('stripe-buy-button'), 'Debe completarse la preparación tras el doble clic');
          assertAnnualPost('payment');
          assertInertStripeButton();
        }
      } else {
        await waitFor(() => !!document.querySelector('stripe-buy-button'), 'Debe completarse la comprobación posterior y preparar el botón inerte');
        assertAnnualPost(scenario === 'annual-subscription' ? 'subscription' : 'payment');
        assertInertStripeButton();
      }
    }
    await waitForAnnualLockReleased();
    if (scenario !== 'annual-pre-auth-user') assertAnnualPost(scenario === 'annual-subscription' ? 'subscription' : 'payment');
    if (['annual-single', 'annual-subscription', 'annual-double-click'].includes(scenario)) check(localStorage.getItem(annualKey) === 'revision-requerida', 'Un intento preparado debe seguir bloqueado para revisión');
    noNavigation();
  } else throw new Error(`Escenario desconocido: ${scenario}`);
  check(unexpectedNetwork === 0, 'No debe haber operaciones de red externas');
  check(!document.querySelector('script[src*="stripe.com"]'), 'El navegador no debe cargar scripts de Stripe');
  act(() => root.unmount());
  document.getElementById('result')!.textContent = 'OK';
}
void main().catch(error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.stack || error.message : String(error)}`; });
