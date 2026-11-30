import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import ManualAnnualStripe, { SUBSCRIPTION_CONSENT_TEXT, SUBSCRIPTION_CONSENT_VERSION } from '../client/src/components/ManualAnnualStripe';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const RealDate = Date;
class Clock extends RealDate {
  constructor(value?: string | number) { super(value === undefined ? '2027-06-01T12:00:00Z' : value); }
  static now() { return new RealDate('2027-06-01T12:00:00Z').getTime(); }
}
(globalThis as any).Date = Clock;
customElements.define('stripe-buy-button', class extends HTMLElement {});
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let posts = 0, sessions = 0, postBody: any = null;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const key = 'stripe-manual-annual:v1:2:3';
const ref = 'A'.repeat(43);
(window as any).fetch = async (path: string, options: RequestInit = {}) => {
  if (path === '/api/auth/me') {
    sessions++;
    if (scenario === 'safe-session-network' && sessions > 1) throw new Error('red');
    if (scenario === 'safe-slow-session' && sessions > 1) await sleep(16_000);
    const changed = scenario === 'pre-session-changed' || (['session-changed', 'safe-session-changed'].includes(scenario) && sessions > 1);
    return new Response(JSON.stringify({ ok: true, user: { id: changed ? 9 : 1, familyId: 2, role: 'member' }, family: { id: 2 } }), { status: 200 });
  }
  if (path === '/api/member/stripe-manual/intents/v2') {
    posts++; postBody = JSON.parse(String(options.body));
    check(localStorage.getItem(key) !== null, 'se debe marcar antes del POST');
    if (scenario === 'unsafe-network') throw new Error('red');
    if (scenario === 'unsafe-generic' || scenario === 'unsafe-commit') return new Response(JSON.stringify({ ok: false, error: 'resultado incierto' }), { status: 503 });
    if (scenario === 'unsafe-malformed') return new Response('{', { status: 503 });
    if (scenario.startsWith('safe-') || scenario.startsWith('unsafe-')) {
      if (scenario === 'unsafe-late') await sleep(16_000);
      if (scenario === 'unsafe-unmounted') await sleep(300);
      const requestId = new Headers(options.headers).get('X-Manual-Request-Id');
      const result: any = { ok: false, code: 'STRIPE_MANUAL_GATE_NO_WRITE', requestId, identity: { userId: 1, familyId: 2 }, chargeId: 3, mode: postBody.mode, error: 'No disponible' };
      if (scenario === 'unsafe-identity') result.identity.userId = 9;
      if (scenario === 'unsafe-family') result.identity.familyId = 9;
      if (scenario === 'unsafe-request') result.requestId = '0'.repeat(32);
      if (scenario === 'unsafe-charge') result.chargeId = 4;
      if (scenario === 'unsafe-mode') result.mode = 'subscription';
      if (scenario === 'unsafe-ok') result.ok = true;
      if (scenario === 'unsafe-replaced') localStorage.setItem(key, 'otra-marca');
      if (scenario === 'unsafe-owner-replaced') localStorage.setItem(`${key}:owner`, 'otro-propietario');
      if (scenario === 'unsafe-owner-deleted') localStorage.removeItem(`${key}:owner`);
      if (scenario === 'unsafe-remove-error') {
        const original = Storage.prototype.removeItem;
        Storage.prototype.removeItem = function (name: string) { if (name === key) throw new Error('almacenamiento no disponible'); return original.call(this, name); };
      }
      if (scenario === 'unsafe-interference') window.dispatchEvent(new StorageEvent('storage', { key, oldValue: localStorage.getItem(key), newValue: localStorage.getItem(key) }));
      return new Response(JSON.stringify(result), { status: scenario === 'unsafe-status' ? 409 : 503 });
    }
    return new Response(JSON.stringify({ ok: true, identity: { userId: 1, familyId: 2 }, intent: { id: 4, chargeId: 3, reference: ref, mode: postBody.mode } }), { status: 201 });
  }
  throw new Error(`Red no permitida: ${path}`);
};
XMLHttpRequest.prototype.open = (() => { throw new Error('Red no permitida'); }) as typeof XMLHttpRequest.prototype.open;
const node = document.getElementById('root')!;
const root = createRoot(node);
const check = (value: unknown, text: string) => { if (!value) throw new Error(text); };
const render = () => root.render(<ManualAnnualStripe enabled identity={{ userId: 1, familyId: 2 }} chargeId={3} />);
async function waitFor(predicate: () => unknown, message: string) {
  for (let i = 0; i < 5000 && !predicate(); i++) await act(async () => { await sleep(10); });
  check(predicate(), `${message}; posts=${posts} sesiones=${sessions}; ${node.textContent}`);
}
async function run() {
  if (scenario === 'preexisting') localStorage.setItem(key, 'revision-requerida');
  if (scenario === 'unsupported-lock') Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  await act(async () => render());
  check(node.textContent?.includes('Desde 2027, cada cuota anual puede pagarse a partir del 1 de enero de su año'), 'falta información sobre la cuota anual');
  check(!/2026[^.]*exent|exent[^.]*2026/i.test(node.textContent || ''), 'no debe mostrarse la exención');
  if (scenario === 'preexisting') {
    check(!node.querySelector('form') && localStorage.getItem(key) !== null && posts === 0, 'la marca histórica debe bloquear');
    await act(async () => root.render(null)); await act(async () => render());
    check(!node.querySelector('form') && localStorage.getItem(key) !== null, 'la marca histórica debe sobrevivir a recarga');
    return;
  }
  const form = node.querySelector('form')!;
  const button = form.querySelector('button')!;
  if (scenario === 'unsupported-lock' || scenario === 'pre-session-changed') {
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await waitFor(() => node.textContent?.includes(scenario === 'unsupported-lock' ? 'no permite proteger' : 'sesión o la familia ha cambiado'), 'no se rechazó de forma segura');
    check(posts === 0 && localStorage.getItem(key) === null, 'no debe enviar ni marcar antes de verificar las garantías');
    return;
  }
  if (scenario === 'subscription') {
    const select = form.querySelector('select')!;
    await act(async () => { select.value = 'subscription'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    check(button.disabled, 'debe requerir consentimiento');
    check(node.textContent?.includes(SUBSCRIPTION_CONSENT_TEXT), 'texto no visible');
    const checkbox = node.querySelector('input[type=checkbox]') as HTMLInputElement;
    await act(async () => checkbox.click());
  }
  if (scenario === 'cross-tab-lock') {
    let release!: () => void, acquired = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    const frame = document.createElement('iframe'); document.body.appendChild(frame);
    const otherWindow = frame.contentWindow!;
    let storageObserved = false;
    window.addEventListener('storage', event => { if (event.key === key) storageObserved = true; });
    const other = otherWindow.navigator.locks.request(key, async () => { acquired = true; await held; });
    await waitFor(() => acquired, 'el bloqueo de otra pestaña no se adquirió');
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await waitFor(() => !node.querySelector('form'), 'el bloqueo no se reflejó en la vista');
    check(posts === 0 && !node.querySelector('form'), 'otra pestaña debe impedir el POST');
    otherWindow.localStorage.setItem(key, 'marca-de-otra-pestaña');
    await waitFor(() => storageObserved, 'no llegó el evento de almacenamiento del otro contexto');
    release(); await other;
    await act(async () => root.render(null));
    await act(async () => render());
    check(!node.querySelector('form') && localStorage.getItem(key) !== null, 'la marca de otra pestaña debe sobrevivir a recarga');
    storageObserved = false; otherWindow.localStorage.removeItem(key);
    await waitFor(() => storageObserved, 'no llegó el evento de borrado del otro contexto');
    check(!node.querySelector('form'), 'un evento de borrado no debe desbloquear la vista');
    frame.remove();
    return;
  }
  if (scenario === 'unsafe-unmounted') {
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await waitFor(() => posts === 1, 'no comenzó el POST');
    await act(async () => root.render(null));
    await act(async () => { await sleep(400); render(); });
    check(posts === 1 && localStorage.getItem(key) !== null && !node.querySelector('form'), 'respuesta tras desmontar no debe borrar');
    return;
  }
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  await waitFor(() => posts === 1, 'no comenzó el POST');
  if (['unsafe-late', 'safe-slow-session'].includes(scenario)) await act(async () => { await sleep(16_200); });
  await waitFor(() => node.querySelector('stripe-buy-button') || node.textContent?.includes('No se preparó ningún intento') || node.textContent?.includes('No se puede confirmar el resultado.'), 'no terminó el flujo');
  check(posts === 1, 'se esperaba un único POST');
  if (scenario === 'subscription') {
    check(postBody.mode === 'subscription' && postBody.consent === true && postBody.consentVersion === SUBSCRIPTION_CONSENT_VERSION, 'consentimiento incorrecto');
  } else check(postBody.mode === 'payment' && postBody.consent === false, 'modalidad incorrecta');
  const safe = ['safe-disabled', 'safe-busy'].includes(scenario);
  const uncertain = scenario === 'session-changed' || scenario.startsWith('unsafe-') || (scenario.startsWith('safe-') && !safe);
  if (safe) {
    check(localStorage.getItem(key) === null && node.querySelector('form'), 'rechazo inequívoco debe permitir reintento');
    check(node.textContent?.includes('No se preparó ningún intento'), 'falta explicación del rechazo');
  } else if (uncertain) {
    check(!node.querySelector('stripe-buy-button'), 'no debe abrir botón ante incertidumbre');
    check(localStorage.getItem(key) !== null && node.textContent?.includes('No abras otro enlace'), 'debe conservar marca y advertencia');
  } else {
    const stripe = node.querySelector('stripe-buy-button');
    check(stripe?.getAttribute('client-reference-id') === ref, `referencia incorrecta: ${node.innerHTML}`);
    check(node.textContent?.includes('La aplicación no confirma ni concilia el pago automáticamente'), 'falta advertencia');
    check(localStorage.getItem(key) !== null, 'éxito conserva la marca');
  }
  await act(async () => root.render(null));
  await act(async () => render());
  if (safe) {
    check(node.querySelector('form'), 'recarga tras rechazo inequívoco debe poder reintentar');
    await act(async () => { node.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await waitFor(() => posts === 2 && !!node.querySelector('form') && localStorage.getItem(key) === null, 'no terminó el reintento');
    check(posts === 2 && localStorage.getItem(key) === null, 'debe poder reintentar sin conservar marca');
  } else check(posts === 1 && !node.querySelector('form') && localStorage.getItem(key) !== null, 'bloqueo debe sobrevivir a recarga');
}
run().then(() => { document.getElementById('result')!.textContent = 'OK'; }, error => { document.getElementById('result')!.textContent = `ERROR: ${error.message}`; });
