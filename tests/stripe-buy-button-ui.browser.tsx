import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import StripeBuyButton, { type StripeBuyButtonProps } from '../client/src/components/StripeBuyButton';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const URL_STRIPE = 'https://js.stripe.com/v3/buy-button.js';
const KEY = 'pk_live_51SdgGIGmTonmFElam18y5miLhP7yLT8f7jGSmlRglhd9fNb3L06mOF1R5u4rHWgYEtidZjwmrNA7NRSeicGXrHJ100LAS5eVIB';
const REF = 'A1_-'.repeat(12);
const scripts: HTMLScriptElement[] = [];
let unexpectedNetwork = 0;
let rejectInsertion = false;
let whenDefinedCalls = 0;
const registry = window.customElements;
const nativeWhenDefined = registry.whenDefined.bind(registry);
Object.defineProperty(registry, 'whenDefined', { configurable: true, value: (name: string) => {
  whenDefinedCalls++;
  return nativeWhenDefined(name);
} });
const eventListeners = new WeakMap<HTMLScriptElement, Map<string, Set<EventListenerOrEventListenerObject>>>();
const addEvent = EventTarget.prototype.addEventListener;
const removeEvent = EventTarget.prototype.removeEventListener;
EventTarget.prototype.addEventListener = function(type, listener, options) {
  if (this instanceof HTMLScriptElement && listener && (type === 'load' || type === 'error')) {
    const events = eventListeners.get(this) ?? new Map();
    const listeners = events.get(type) ?? new Set();
    listeners.add(listener); events.set(type, listeners); eventListeners.set(this, events);
  }
  return addEvent.call(this, type, listener, options);
};
EventTarget.prototype.removeEventListener = function(type, listener, options) {
  if (this instanceof HTMLScriptElement && listener) eventListeners.get(this)?.get(type)?.delete(listener);
  return removeEvent.call(this, type, listener, options);
};
function listenerCount(script: HTMLScriptElement) {
  return [...(eventListeners.get(script)?.values() ?? [])].reduce((sum, set) => sum + set.size, 0);
}

// El src se elimina ANTES de insertar el nodo: ningún script remoto se solicita
// ni se ejecuta. Los eventos se emiten a mano; el elemento Stripe es sintético.
const append = Node.prototype.appendChild;
Node.prototype.appendChild = function<T extends Node>(node: T): T {
  if (node instanceof HTMLScriptElement && node.src) {
    if (node.src !== URL_STRIPE) unexpectedNetwork++;
    scripts.push(node);
    node.dataset.syntheticSrc = node.src;
    node.removeAttribute('src');
    // Mantiene observable la URL para detectar scripts preexistentes, sin src real.
    Object.defineProperty(node, 'src', { configurable: true, get: () => node.dataset.syntheticSrc ?? '' });
    if (rejectInsertion) throw new Error('Inserción denegada de prueba');
  }
  return append.call(this, node) as T;
};
const queryAll = document.querySelectorAll.bind(document);
document.querySelectorAll = ((selector: string) => queryAll(selector === 'script[src]' ? 'script[src],script[data-synthetic-src]' : selector)) as typeof document.querySelectorAll;
window.fetch = (() => { unexpectedNetwork++; return Promise.reject(new Error('Red bloqueada')); }) as typeof fetch;
XMLHttpRequest.prototype.open = function() { unexpectedNetwork++; throw new Error('Red bloqueada'); } as typeof XMLHttpRequest.prototype.open;
Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => { unexpectedNetwork++; return false; } });

const base: StripeBuyButtonProps = {
  enabled: true,
  intent: { mode: 'single', clientReferenceId: REF, familyId: 413, userId: 867, serverVerified: true },
  eligibilityConfirmed: true,
  currentDate: new Date('2027-01-02T12:00:00Z'),
};
const mount = document.getElementById('root')!;
let root: Root = createRoot(mount);
function check(value: unknown, message: string): void {
  if (!value) throw new Error(message);
}
function render(props: any) { act(() => root.render(<StripeBuyButton {...props} />)); }
function buttons() { return [...document.querySelectorAll('stripe-buy-button')]; }
function load(index: number, event: 'load' | 'error') {
  check(!!scripts[index], `No existe el script sintético ${index}`);
  act(() => { scripts[index].dispatchEvent(new Event(event)); });
}
async function defineElement() {
  await act(async () => {
    registry.define('stripe-buy-button', class SyntheticStripeBuyButton extends HTMLElement {});
    await Promise.resolve();
  });
}
async function defineAndLoad(index: number) {
  await defineElement();
  load(index, 'load');
}
function existingScript(async: boolean) {
  const script = document.createElement('script');
  script.async = async;
  script.src = URL_STRIPE;
  document.head.appendChild(script);
  return script;
}
// Reloj monotónico y temporizador controlables, también con la cola de timers
// detenida para probar que una definición tardía no elude el plazo.
function fakeClock() {
  let now = 0;
  let next = 700000;
  const timers = new Map<number, { deadline: number; callback: () => void }>();
  const originalSetTimeout = window.setTimeout.bind(window);
  const originalClearTimeout = window.clearTimeout.bind(window);
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
    if (delay === 15000 && typeof handler === 'function') {
      const id = next++;
      timers.set(id, { deadline: now + delay, callback: () => handler(...args) });
      return id;
    }
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => { if (id !== undefined && id >= 700000) timers.delete(id); else originalClearTimeout(id); }) as typeof window.clearTimeout;
  return {
    advance(ms: number, run = true) {
      now += ms;
      if (run) for (const [id, timer] of [...timers]) if (timer.deadline <= now) { timers.delete(id); act(timer.callback); }
    },
    count: () => timers.size,
  };
}
function verifyButton(index: number, id: string, reference = REF) {
  const button = buttons()[index];
  check(!!button, 'Falta el elemento sintético');
  check(button.getAttribute('buy-button-id') === id, 'ID de Buy Button incorrecto');
  check(button.getAttribute('publishable-key') === KEY, 'Clave publicable incorrecta');
  check(button.getAttribute('client-reference-id') === reference, 'Referencia incorrecta');
  check(button.getAttributeNames().sort().join(',') === 'buy-button-id,client-reference-id,publishable-key', 'Se enviaron atributos adicionales');
  check(!mount.innerHTML.includes('413') && !mount.innerHTML.includes('867'), 'Se expusieron identificadores internos');
  check(mount.textContent?.includes('asociación debe comprobar manualmente el pago'), 'Falta el aviso de comprobación manual');
  check(mount.textContent?.includes('no acredita ningún pago ni autoriza al cliente'), 'Falta el aviso de límites');
}
function verifyScript(index: number) {
  check(scripts[index]?.dataset.syntheticSrc === URL_STRIPE && scripts[index]?.async, 'El único script permitido debe ser asíncrono');
}

async function main() {
  const scenario = new URL(location.href).searchParams.get('scenario');
  if (scenario === 'invalid') {
    const intent = base.intent!;
    const invalid: any[] = [
      {}, { ...base, enabled: undefined }, { ...base, enabled: false }, { ...base, enabled: 'true' },
      { ...base, intent: null }, { ...base, intent: { ...intent, serverVerified: false } },
      { ...base, intent: { ...intent, serverVerified: 'true' } },
      { ...base, intent: { ...intent, mode: 'payment' } },
      { ...base, intent: { ...intent, clientReferenceId: '' } },
      { ...base, intent: { ...intent, clientReferenceId: 'x'.repeat(31) } },
      { ...base, intent: { ...intent, clientReferenceId: 'x'.repeat(201) } },
      { ...base, intent: { ...intent, clientReferenceId: 'x'.repeat(32) + '\n' } },
      { ...base, intent: { ...intent, clientReferenceId: 'x'.repeat(32) + '/' } },
      { ...base, intent: { ...intent, clientReferenceId: 'x'.repeat(32) + 'á' } },
      { ...base, intent: { ...intent, familyId: 0 } }, { ...base, intent: { ...intent, familyId: -1 } },
      { ...base, intent: { ...intent, familyId: 1.5 } }, { ...base, intent: { ...intent, familyId: Number.MAX_SAFE_INTEGER + 1 } },
      { ...base, intent: { ...intent, userId: '1' } }, { ...base, intent: { ...intent, userId: 0 } },
      { ...base, eligibilityConfirmed: undefined }, { ...base, eligibilityConfirmed: 'true' },
      { ...base, currentDate: undefined }, { ...base, currentDate: '2027-01-01' },
      { ...base, currentDate: new Date(NaN) }, { ...base, currentDate: new Date('-002026-01-01T00:00:00Z') },
      { ...base, intent: { ...intent, mode: 'subscription' } },
      { ...base, intent: { ...intent, mode: 'subscription' }, subscriptionConsent: false },
      { ...base, intent: { ...intent, mode: 'subscription' }, subscriptionConsent: 'true' },
    ];
    for (const props of invalid) {
      render(props);
      check(scripts.length === 0 && buttons().length === 0, 'Un requisito inválido inició la carga o mostró el botón');
    }
    const hostile: any = { ...intent };
    Object.defineProperty(hostile, 'clientReferenceId', { get() { throw new Error('entrada malformada'); } });
    render({ ...base, intent: hostile });
    check(scripts.length === 0 && buttons().length === 0, 'Un accesor malformado inició la carga');
  } else if (scenario === 'madrid') {
    render({ ...base, currentDate: new Date('2026-12-31T22:59:59.999Z') });
    check(scripts.length === 0 && buttons().length === 0, 'Antes de medianoche en Madrid no es elegible');
    render({ ...base, currentDate: new Date('2027-01-01T00:00:00+02:00') });
    check(scripts.length === 0 && buttons().length === 0, 'El año debe ser el de Madrid, no el de la cadena');
    render({ ...base, currentDate: new Date('2026-12-31T23:00:00.000Z') });
    check(scripts.length === 1 && buttons().length === 0, 'Medianoche de 2027 en Madrid habilita únicamente la carga');
    verifyScript(0);
    await defineAndLoad(0);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'single') {
    const props = { ...base, intent: { ...base.intent!, clientReferenceId: 'z'.repeat(32) } };
    render(props);
    check(scripts.length === 1 && buttons().length === 0, 'Debe esperar a la carga antes de montar');
    verifyScript(0);
    await defineAndLoad(0);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu', 'z'.repeat(32));
  } else if (scenario === 'subscription') {
    const intent = { ...base.intent!, mode: 'subscription' as const, clientReferenceId: 'Q_'.repeat(100) };
    render({ ...base, intent, subscriptionConsent: false });
    check(scripts.length === 0 && buttons().length === 0, 'Suscripción sin consentimiento explícito');
    render({ ...base, intent, subscriptionConsent: true });
    check(scripts.length === 1 && buttons().length === 0, 'Consentimiento válido debe comenzar una carga');
    verifyScript(0);
    await defineAndLoad(0);
    verifyButton(0, 'buy_btn_1UfNpIGmTonmFElaHvneqMD4', 'Q_'.repeat(100));
    render({ ...base, intent, subscriptionConsent: false });
    check(buttons().length === 0 && mount.textContent?.includes('han cambiado'), 'Retirar consentimiento debe bloquear inmediatamente');
    render({ ...base, intent, subscriptionConsent: true });
    check(buttons().length === 0 && scripts.length === 1, 'El consentimiento retirado no puede reactivar el intento ligado');
  } else if (scenario === 'dedupe-error') {
    function both() {
      return <><div id="resto">Aplicación disponible</div><StripeBuyButton {...base} /><StripeBuyButton {...base} /></>;
    }
    act(() => root.render(both()));
    check(scripts.length === 1 && buttons().length === 0, 'Dos instancias deben compartir el script');
    verifyScript(0);
    load(0, 'error');
    check(!scripts[0].isConnected && buttons().length === 0, 'Error debe retirar el script propio y ocultar el botón');
    check(document.querySelectorAll('[role="alert"]').length === 2 && !!document.getElementById('resto'), 'El error debe ser accesible y no detener la app');
    const retry = [...document.querySelectorAll<HTMLButtonElement>('button')];
    check(retry.length === 2 && retry.every(button => button.textContent === 'Reintentar carga'), 'Debe ofrecer reintento explícito');
    act(() => retry[0].click());
    check(scripts.length === 2 && buttons().length === 0, 'El primer reintento crea una carga nueva');
    verifyScript(1);
    act(() => retry[1].click());
    check(scripts.length === 2, 'El segundo reintento debe reutilizar la carga en curso');
    load(0, 'load');
    check(buttons().length === 0, 'Un evento obsoleto no habilita botones');
    await defineAndLoad(1);
    check(buttons().length === 2, 'Ambas instancias deben completar la carga compartida');
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
    verifyButton(1, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'lifecycle') {
    render(base);
    check(scripts.length === 1, 'Falta la carga inicial');
    render({ ...base, intent: { ...base.intent!, familyId: 414 } });
    check(buttons().length === 0 && scripts.length === 1 && mount.textContent?.includes('han cambiado'), 'Cambiar familia debe bloquear sin nueva red');
    await act(async () => { await Promise.resolve(); });
    check(!scripts[0].isConnected, 'La carga abandonada se retira al dejar de haber suscriptores');
    load(0, 'load');
    render(base);
    check(buttons().length === 0 && scripts.length === 1, 'Volver a la identidad anterior no debe reactivar');
    act(() => root.unmount());
    root = createRoot(mount);
    render(base);
    check(scripts.length === 2, 'Una nueva instancia válida puede comenzar desde cero');
    await defineAndLoad(1);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
    render({ ...base, intent: { ...base.intent!, clientReferenceId: 'b'.repeat(32) } });
    check(buttons().length === 0 && scripts.length === 2, 'Cambiar referencia retira el botón sin cargar de nuevo');
    render(base);
    check(buttons().length === 0 && scripts.length === 2, 'La referencia anterior no elude el bloqueo');
  } else if (scenario === 'identity-gates') {
    const changes: any[] = [
      { ...base, intent: { ...base.intent!, userId: 868 } },
      { ...base, intent: { ...base.intent!, familyId: 414 } },
      { ...base, intent: { ...base.intent!, mode: 'subscription' }, subscriptionConsent: true },
      { ...base, intent: { ...base.intent!, serverVerified: false } },
      { ...base, enabled: false },
      { ...base, eligibilityConfirmed: false },
      { ...base, currentDate: new Date('2026-12-31T22:59:59Z') },
    ];
    for (const change of changes) {
      const before = scripts.length;
      render(base);
      check(scripts.length === before + 1, 'Una intención inicial válida debe iniciar una carga');
      render(change);
      check(scripts.length === before + 1 && buttons().length === 0 && mount.textContent?.includes('han cambiado'), 'El cambio o revocación debe bloquear sin iniciar red');
      render(base);
      check(scripts.length === before + 1 && buttons().length === 0, 'Restaurar las props no debe reactivar la instancia');
      act(() => root.unmount());
      await act(async () => { await Promise.resolve(); });
      check(!scripts[before].isConnected, 'Cada carga abandonada debe retirarse');
      root = createRoot(mount);
    }
  } else if (scenario === 'timeout') {
    const originalSetTimeout = window.setTimeout.bind(window);
    const originalClearTimeout = window.clearTimeout.bind(window);
    let timer: (() => void) | undefined;
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: any[]) => {
      if (delay === 15000 && typeof handler === 'function') {
        timer = () => handler(...args);
        return 987654;
      }
      return originalSetTimeout(handler, delay, ...args);
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => { if (id !== 987654) originalClearTimeout(id); }) as typeof window.clearTimeout;
    render(base);
    check(scripts.length === 1 && !!timer, 'Se debe limitar la espera de carga');
    act(() => timer?.());
    check(buttons().length === 0 && !scripts[0].isConnected && !!document.querySelector('[role="alert"]'), 'Una espera agotada debe fallar de forma accesible');
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    check(scripts.length === 2, 'El reintento tras espera agotada requiere acción explícita');
    await defineAndLoad(1);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'dom-error') {
    rejectInsertion = true;
    act(() => root.render(<><div id="resto">Aplicación disponible</div><StripeBuyButton {...base} /></>));
    check(scripts.length === 1 && buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'Una inserción rechazada debe mostrar un error accesible');
    check(!!document.getElementById('resto'), 'El fallo del DOM no debe detener la aplicación');
    rejectInsertion = false;
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    check(scripts.length === 2, 'El reintento debe crear otro intento asíncrono');
    await defineAndLoad(1);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'unmount') {
    render(base);
    check(scripts.length === 1, 'Falta la carga inicial');
    act(() => root.unmount());
    await act(async () => { await Promise.resolve(); });
    check(!scripts[0].isConnected && buttons().length === 0, 'Desmontar debe retirar el script pendiente y el elemento');
    load(0, 'load');
    check(buttons().length === 0, 'No se actualiza una instancia desmontada');
    root = createRoot(mount);
    render(base);
    check(scripts.length === 2, 'Un montaje nuevo válido puede reintentar');
    await defineAndLoad(1);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
    act(() => root.unmount());
    check(buttons().length === 0, 'Se desmonta también tras carga satisfactoria');
  } else if (scenario === 'strict-mode') {
    act(() => root.render(<React.StrictMode><StripeBuyButton {...base} /></React.StrictMode>));
    await act(async () => { await Promise.resolve(); });
    check(scripts.length === 1, 'StrictMode debe reutilizar la carga temporal');
    await defineAndLoad(0);
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'load-without-definition') {
    const clock = fakeClock();
    render(base);
    check(clock.count() === 1 && listenerCount(scripts[0]) === 2, 'Debe haber un plazo y dos listeners');
    clock.advance(9000);
    load(0, 'load');
    check(buttons().length === 0 && !document.querySelector('[role="alert"]'), 'load no confirma el registro');
    clock.advance(5999);
    check(buttons().length === 0 && clock.count() === 1, 'load no reinicia el plazo total');
    clock.advance(1);
    check(!!document.querySelector('[role="alert"]') && !scripts[0].isConnected && listenerCount(scripts[0]) === 0 && clock.count() === 0, 'Sin definición debe fallar al agotarse el plazo y liberar recursos');
    load(0, 'load');
    await defineElement();
    check(buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'Un evento o registro posterior no reanima el intento agotado');
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    check(scripts.length === 1 && buttons().length === 1, 'Solo un reintento explícito puede usar la definición tardía');
  } else if (scenario === 'delayed-definition') {
    const clock = fakeClock();
    act(() => root.render(<><StripeBuyButton {...base} /><StripeBuyButton {...base} /></>));
    load(0, 'load');
    clock.advance(14999);
    check(scripts.length === 1 && buttons().length === 0 && whenDefinedCalls === 1, 'Las instancias deben compartir espera y plazo');
    await defineElement();
    check(buttons().length === 2 && listenerCount(scripts[0]) === 0 && clock.count() === 0, 'La definición a tiempo habilita ambas y libera recursos');
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
    verifyButton(1, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'deadline-race') {
    const clock = fakeClock();
    render(base);
    load(0, 'load');
    clock.advance(15000, false);
    await defineElement();
    check(buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'El registro en el límite no gana a un timer retrasado');
    check(listenerCount(scripts[0]) === 0 && clock.count() === 0, 'La carrera debe limpiar listeners y timer');
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    check(buttons().length === 1 && scripts.length === 1, 'El reintento explícito puede reutilizar una definición existente');
  } else if (scenario === 'already-defined') {
    await defineElement();
    render(base);
    check(scripts.length === 0 && whenDefinedCalls === 0, 'Una definición existente no debe crear script ni espera');
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'existing-loaded') {
    const existing = existingScript(true);
    load(0, 'load'); // El evento sucedió antes de suscribirnos.
    render(base);
    check(scripts.length === 1 && buttons().length === 0 && existing.isConnected, 'Debe reutilizar el script ajeno sin inferir que está definido');
    await defineElement();
    check(existing.isConnected && listenerCount(existing) === 0, 'La definición tardía libera listeners sin retirar el script ajeno');
    verifyButton(0, 'buy_btn_1SlgzxGmTonmFElao2Idlcmu');
  } else if (scenario === 'existing-timeout-retry') {
    const clock = fakeClock();
    const existing = existingScript(true);
    load(0, 'load');
    render(base);
    clock.advance(15000);
    check(existing.isConnected && listenerCount(existing) === 0 && !!document.querySelector('[role="alert"]'), 'El timeout no elimina el script de otro llamador');
    load(0, 'load');
    check(buttons().length === 0, 'El load tardío no reactiva');
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    check(scripts.length === 1 && whenDefinedCalls === 1 && clock.count() === 1, 'El retry reutiliza el script y el único observador no cancelable');
    await defineElement();
    check(buttons().length === 1 && listenerCount(existing) === 0 && clock.count() === 0, 'Retry se completa con el registro real');
  } else if (scenario === 'existing-sync') {
    const existing = existingScript(false);
    render(base);
    check(existing.isConnected && scripts.length === 1 && buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'Un script ajeno síncrono falla cerrado, sin duplicarlo ni modificarlo');
    check(listenerCount(existing) === 0 && whenDefinedCalls === 0, 'No se dejan observadores innecesarios');
  } else if (scenario === 'identity-after-load') {
    render(base);
    load(0, 'load');
    render({ ...base, intent: { ...base.intent!, userId: 868 } });
    await act(async () => { await Promise.resolve(); });
    check(!scripts[0].isConnected && listenerCount(scripts[0]) === 0 && buttons().length === 0, 'Cambiar identidad durante la espera libera el intento');
    await defineElement();
    render(base);
    check(buttons().length === 0 && mount.textContent?.includes('han cambiado'), 'Ni el registro tardío ni restaurar la identidad reactivan la instancia');
    act(() => root.unmount());
    root = createRoot(mount);
    render(base);
    check(scripts.length === 1 && buttons().length === 1, 'Otra instancia válida puede utilizar la definición ya existente');
  } else if (scenario === 'unmount-after-load') {
    const clock = fakeClock();
    render(base);
    load(0, 'load');
    act(() => root.unmount());
    await act(async () => { await Promise.resolve(); });
    check(!scripts[0].isConnected && listenerCount(scripts[0]) === 0 && clock.count() === 0, 'Desmontar tras load limpia listeners y timer');
    await defineElement();
    check(buttons().length === 0, 'Un registro tardío no modifica la instancia desmontada');
    root = createRoot(mount);
    render(base);
    check(scripts.length === 1 && buttons().length === 1, 'Un nuevo montaje puede usar el registro existente');
  } else if (scenario === 'late-subscriber') {
    const clock = fakeClock();
    act(() => root.render(<StripeBuyButton {...base} />));
    clock.advance(14999);
    act(() => root.render(<><StripeBuyButton {...base} /><StripeBuyButton {...base} /></>));
    check(scripts.length === 1 && clock.count() === 1, 'Una nueva instancia comparte el plazo ya iniciado');
    clock.advance(1);
    check(document.querySelectorAll('[role="alert"]').length === 2 && listenerCount(scripts[0]) === 0, 'Ambas instancias agotan el mismo plazo');
  } else if (scenario === 'retry-observer') {
    render(base);
    for (let i = 0; i < 3; i++) {
      load(i, 'error');
      check(listenerCount(scripts[i]) === 0 && !!document.querySelector('[role="alert"]'), 'Cada error limpia sus listeners');
      act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    }
    check(scripts.length === 4 && whenDefinedCalls === 1, 'Los retries no acumulan manejadores de whenDefined');
    load(0, 'load'); load(1, 'error');
    check(buttons().length === 0, 'Los eventos de intentos anteriores son inertes');
    await defineElement();
    check(buttons().length === 1 && listenerCount(scripts[3]) === 0, 'La definición confirma únicamente el intento activo');
  } else if (scenario === 'registry-reject' || scenario === 'registry-throws' || scenario === 'registry-false-resolution') {
    Object.defineProperty(registry, 'whenDefined', { configurable: true, value: () => {
      if (scenario === 'registry-throws') throw new Error('API sintética indisponible');
      return scenario === 'registry-reject' ? Promise.reject(new Error('fallo sintético')) : Promise.resolve(class extends HTMLElement {});
    } });
    render(base);
    await act(async () => { await Promise.resolve(); });
    check(buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'Un error o resolución falsa del registro falla cerrado');
    check(scripts.length === 0 || (!scripts[0].isConnected && listenerCount(scripts[0]) === 0), 'El fallo del registro no deja script ni listeners');
    Object.defineProperty(registry, 'whenDefined', { configurable: true, value: nativeWhenDefined });
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    await defineElement();
    check(buttons().length === 1, 'Un reintento explícito puede recuperarse tras el fallo del registro');
  } else if (scenario === 'registry-unavailable') {
    Object.defineProperty(registry, 'whenDefined', { configurable: true, value: undefined });
    render(base);
    check(scripts.length === 0 && buttons().length === 0 && !!document.querySelector('[role="alert"]'), 'Sin whenDefined y sin definición se falla cerrado antes de cargar');
    Object.defineProperty(registry, 'whenDefined', { configurable: true, value: nativeWhenDefined });
    act(() => document.querySelector<HTMLButtonElement>('button')!.click());
    await defineElement();
    check(buttons().length === 1, 'Un reintento explícito se recupera si la API vuelve a estar disponible');
  } else if (scenario === 'definition-race') {
    const nativeGet = registry.get.bind(registry);
    let calls = 0;
    Object.defineProperty(registry, 'get', { configurable: true, value: (name: string) => {
      if (++calls === 2) registry.define('stripe-buy-button', class SyntheticRaceButton extends HTMLElement {});
      return nativeGet(name);
    } });
    render(base);
    await act(async () => { await Promise.resolve(); });
    check(buttons().length === 1 && scripts.length === 0, 'La definición entre consulta y observación se detecta sin insertar script');
  } else {
    throw new Error('Escenario desconocido');
  }
  check(unexpectedNetwork === 0, 'Se intentó otra operación de red');
}

main().then(
  () => { document.getElementById('result')!.textContent = 'OK'; },
  error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.message : String(error)}`; },
);
