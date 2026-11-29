import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Preparación aislada: NO montar en la aplicación mientras no exista un servidor
 * que autorice y guarde una intención para la identidad y familia autenticadas.
 * Ni estas banderas ni la referencia autentican al cliente, prueban su identidad,
 * acreditan un pago o activan una suscripción. El servidor debe generar la
 * referencia opaca con aleatoriedad criptográfica, sin datos personales, y
 * hacer que administración verifique la operación directamente en Stripe antes
 * de registrarla. La referencia es modificable y no prueba identidad ni pago.
 * El formato y la fecha aportada al navegador no son prueba de esas condiciones.
 * El script y los identificadores son de producción: usar solo tras implementar
 * y revisar la autorización, conciliación manual y consentimiento en servidor.
 */
export type StripeBuyButtonIntent = {
  mode: 'single' | 'subscription';
  clientReferenceId: string;
  familyId: number;
  userId: number;
  /** Declaración del llamador; no es una verificación efectuada aquí. */
  serverVerified: true;
};

export type StripeBuyButtonProps = {
  /** Opt-in explícito, por defecto desactivado. */
  enabled?: boolean;
  intent?: StripeBuyButtonIntent | null;
  /** Solo obligatorio para suscripción; debe ser consentimiento expreso. */
  subscriptionConsent?: boolean;
  /** Declaración explícita del llamador de elegibilidad temporal. */
  eligibilityConfirmed?: boolean;
  /** Fecha suministrada por el llamador; no se usa el reloj implícito. */
  currentDate?: Date;
};

const SCRIPT_URL = 'https://js.stripe.com/v3/buy-button.js';
const PUBLISHABLE_KEY = 'pk_live_51SdgGIGmTonmFElam18y5miLhP7yLT8f7jGSmlRglhd9fNb3L06mOF1R5u4rHWgYEtidZjwmrNA7NRSeicGXrHJ100LAS5eVIB';
const BUTTON_IDS = {
  single: 'buy_btn_1SlgzxGmTonmFElao2Idlcmu',
  subscription: 'buy_btn_1UfNpIGmTonmFElaHvneqMD4',
} as const;

type Candidate = { key: string; mode: 'single' | 'subscription'; reference: string };
type LoadState = 'loading' | 'ready' | 'error';
type SharedLoad = {
  script: HTMLScriptElement;
  owned: boolean;
  registry: CustomElementRegistry;
  deadline: number;
  state: LoadState;
  listeners: Set<(state: LoadState) => void>;
  onLoad: () => void;
  onError: () => void;
  timer: number | null;
};

// Una carga compartida para todas las instancias de este módulo. No se crea
// hasta que hay una instancia con todos los requisitos válidos.
let sharedLoad: SharedLoad | null = null;
// whenDefined no permite cancelar su promesa. Se instala como máximo un
// observador por registro pendiente, que no captura instancias ni intentos.
let watchedRegistry: CustomElementRegistry | null = null;
const ELEMENT_NAME = 'stripe-buy-button';
const LOAD_TIMEOUT_MS = 15000;

function unsubscribeEvents(load: SharedLoad) {
  load.script.removeEventListener('load', load.onLoad);
  load.script.removeEventListener('error', load.onError);
  if (load.timer !== null) window.clearTimeout(load.timer);
  load.timer = null;
}

function finish(load: SharedLoad, state: 'ready' | 'error') {
  if (sharedLoad !== load || load.state !== 'loading') return;
  load.state = state;
  unsubscribeEvents(load);
  if (state === 'error') {
    if (load.owned) load.script.remove();
    sharedLoad = null;
  }
  const listeners = [...load.listeners];
  load.listeners.clear();
  for (const notify of listeners) notify(state);
}

function confirmDefinition(load: SharedLoad) {
  if (sharedLoad !== load || load.state !== 'loading') return;
  try {
    // El plazo es global para el intento, incluso si load se ha emitido antes
    // o el temporizador se retrasa por una tarea larga del hilo principal.
    if (performance.now() >= load.deadline) finish(load, 'error');
    else if (load.registry.get(ELEMENT_NAME)) finish(load, 'ready');
  } catch {
    finish(load, 'error');
  }
}

function watchDefinition(registry: CustomElementRegistry) {
  if (watchedRegistry === registry) return;
  const pending = registry.whenDefined(ELEMENT_NAME);
  watchedRegistry = registry;
  Promise.resolve(pending).then(() => {
    if (watchedRegistry !== registry) return;
    watchedRegistry = null;
    const load = sharedLoad;
    if (load?.registry !== registry || load.state !== 'loading') return;
    confirmDefinition(load);
    // Una resolución sin registro es incompatible con la API: fallar cerrado.
    if (sharedLoad === load && load.state === 'loading') finish(load, 'error');
  }, () => {
    if (watchedRegistry !== registry) return;
    watchedRegistry = null;
    if (sharedLoad?.registry === registry) finish(sharedLoad, 'error');
  });
}

function subscribeToScript(listener: (state: LoadState) => void): () => void {
  let created: SharedLoad | null = null;
  try {
    if (!sharedLoad) {
      const registry = window.customElements;
      if (!registry || typeof registry.get !== 'function') throw new Error('Custom Elements no disponible');
      if (registry.get(ELEMENT_NAME)) {
        listener('ready');
        return () => {};
      }
      if (typeof registry.whenDefined !== 'function') throw new Error('whenDefined no disponible');
      // No duplicar un script de otro llamador. Si no es asíncrono, fallar de
      // forma segura en lugar de modificarlo o inyectar otro.
      const existing = Array.from(document.querySelectorAll('script[src]'))
        .find(script => (script as HTMLScriptElement).src === SCRIPT_URL) as HTMLScriptElement | undefined;
      if (existing && !existing.async) {
        listener('error');
        return () => {};
      }
      const script = existing ?? document.createElement('script');
      if (!existing) {
        script.async = true;
        script.src = SCRIPT_URL;
      }
      const now = performance.now();
      if (!Number.isFinite(now)) throw new Error('Reloj monotónico no disponible');
      const load: SharedLoad = {
        script, owned: !existing, registry, deadline: now + LOAD_TIMEOUT_MS,
        state: 'loading', listeners: new Set(),
        onLoad: () => confirmDefinition(load),
        onError: () => finish(load, 'error'),
        timer: null,
      };
      created = load;
      sharedLoad = load;
      load.listeners.add(listener);
      script.addEventListener('load', load.onLoad);
      script.addEventListener('error', load.onError);
      load.timer = window.setTimeout(() => finish(load, 'error'), LOAD_TIMEOUT_MS);
      listener('loading');
      watchDefinition(registry);
      // Cubre una definición entre la primera consulta y la suscripción.
      confirmDefinition(load);
      if (!existing) {
        if (sharedLoad === load && load.state === 'loading') {
          try { document.head.appendChild(script); } catch { finish(load, 'error'); }
        }
      }
    } else {
      const load = sharedLoad;
      if (load.state === 'loading') load.listeners.add(listener);
      listener(load.state);
      if (load.state === 'loading') confirmDefinition(load);
    }
    const subscribed = sharedLoad;
    // En un error sincrónico ya se ha informado y no queda una carga activa.
    if (!subscribed) return () => {};
    return () => {
      subscribed.listeners.delete(listener);
      if (subscribed.state === 'loading' && subscribed.listeners.size === 0) {
        // Permite que un montaje inmediato (p. ej. StrictMode) reutilice la
        // carga; si nadie la necesita, se abandona y se ignoran sus eventos.
        queueMicrotask(() => {
          if (sharedLoad !== subscribed || subscribed.state !== 'loading' || subscribed.listeners.size) return;
          unsubscribeEvents(subscribed);
          if (subscribed.owned) subscribed.script.remove();
          sharedLoad = null;
        });
      }
    };
  } catch {
    // DOM/CSP incompatibles no deben detener el resto de la aplicación.
    if (created && sharedLoad === created) {
      try { unsubscribeEvents(created); if (created.owned) created.script.remove(); } catch { /* fallo del DOM */ }
      sharedLoad = null;
    }
    listener('error');
    return () => {};
  }
}

function candidateFrom(props: StripeBuyButtonProps): Candidate | null {
  try {
    const { enabled, intent, eligibilityConfirmed, subscriptionConsent, currentDate } = props;
    if (enabled !== true || eligibilityConfirmed !== true || !intent) return null;
    const { mode, clientReferenceId, familyId, userId, serverVerified } = intent;
    if (serverVerified !== true || (mode !== 'single' && mode !== 'subscription') ||
        (mode === 'subscription' && subscriptionConsent !== true) ||
        !Number.isSafeInteger(familyId) || familyId <= 0 ||
        !Number.isSafeInteger(userId) || userId <= 0 ||
        typeof clientReferenceId !== 'string' || clientReferenceId.length < 32 ||
        clientReferenceId.length > 200 || /[^A-Za-z0-9_-]/.test(clientReferenceId) ||
        !(currentDate instanceof Date) || !Number.isFinite(currentDate.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Madrid', year: 'numeric', era: 'short' })
      .formatToParts(currentDate);
    const year = parts.find(part => part.type === 'year')?.value;
    if (parts.find(part => part.type === 'era')?.value !== 'AD' || !year || Number(year) < 2027) return null;
    return {
      key: JSON.stringify([mode, clientReferenceId, familyId, userId]),
      mode,
      reference: clientReferenceId,
    };
  } catch {
    // Entradas malformadas (incluidos accesores que fallan): no hacer red.
    return null;
  }
}

const useClientLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export default function StripeBuyButton(props: StripeBuyButtonProps) {
  const candidate = candidateFrom(props);
  const boundKey = useRef<string | null>(null);
  const permanentlyBlocked = useRef(false);
  const [blocked, setBlocked] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<{ key: string; state: LoadState } | null>(null);
  const changed = boundKey.current !== null && (!candidate || candidate.key !== boundKey.current);

  useClientLayoutEffect(() => {
    if (permanentlyBlocked.current) return;
    if (boundKey.current !== null && (!candidate || candidate.key !== boundKey.current)) {
      permanentlyBlocked.current = true;
      setBlocked(true);
      return;
    }
    if (!candidate) return;
    if (boundKey.current === null) boundKey.current = candidate.key;
    let active = true;
    const key = candidate.key;
    const unsubscribe = subscribeToScript(state => {
      if (active) setLoad({ key, state });
    });
    return () => {
      active = false;
      unsubscribe();
    };
    // Las comprobaciones se repiten al renderizar; la clave incluye modo,
    // referencia e identidad. Cambiar de intento exige desmontar y empezar de nuevo.
  }, [candidate?.key, !!candidate, attempt]);

  if (blocked || permanentlyBlocked.current || changed) {
    return <p role="status">La intención o sus requisitos han cambiado. Vuelve a iniciar el proceso de forma segura.</p>;
  }
  if (!candidate) return null;

  const state = load?.key === candidate.key ? load.state : 'loading';
  return (
    <section aria-label="Preparación de pago">
      <p>Este botón no acredita ningún pago ni autoriza al cliente. La asociación debe comprobar manualmente el pago de forma independiente.</p>
      {state === 'error' ? (
        <div role="alert">
          <p>No se ha podido confirmar la carga del botón. El resto de la aplicación sigue disponible.</p>
          <button type="button" onClick={() => setAttempt(value => value + 1)}>Reintentar carga</button>
        </div>
      ) : state === 'loading' ? (
        <p role="status">Preparando el botón…</p>
      ) : (
        // React pasa estos atributos al elemento personalizado de Stripe.
        // Solo la referencia opaca sale hacia Stripe; nunca se pasan IDs internos.
        <stripe-buy-button
          buy-button-id={BUTTON_IDS[candidate.mode]}
          publishable-key={PUBLISHABLE_KEY}
          client-reference-id={candidate.reference}
        />
      )}
    </section>
  );
}

declare global {
  namespace JSX {
    interface IntrinsicElements {
      'stripe-buy-button': React.DetailedHTMLProps<React.HTMLAttributes<HTMLElement>, HTMLElement> & {
        'buy-button-id': string;
        'publishable-key': string;
        'client-reference-id': string;
      };
    }
  }
}
