import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import StripeBuyButton, { type StripeBuyButtonIntent } from './StripeBuyButton';
import './Private.css';

// Mantener literalmente sincronizados con el contrato del servidor.
export const SUBSCRIPTION_CONSENT_VERSION = 'stripe-manual-subscription-v1';
export const SUBSCRIPTION_CONSENT_TEXT = 'Autorizo que, desde 2027, Stripe realice un cargo de 20,45 € al confirmar el pago en la pasarela y renueve el cobro cada 12 meses. Esta autorización no confirma que la suscripción esté configurada ni que se haya efectuado un cargo.';
type Identity = { userId: number; familyId: number };
type Props = { enabled?: boolean; identity: Identity; chargeId: number };
type Mode = 'payment' | 'subscription';
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const warning = 'No abras otro enlace ni repitas el intento. Contacta con administración para revisar la cuota y Stripe.';
const storageKey = (identity: Identity, chargeId: number) => `stripe-manual-annual:v1:${identity.familyId}:${chargeId}`;
const NO_WRITE = 'STRIPE_MANUAL_GATE_NO_WRITE';
// Una respuesta demorada o una comprobación de sesión lenta nunca libera la marca.
const REJECTION_WINDOW_MS = 15_000;

/** Montar solo para una cuota anual pendiente; el servidor vuelve a validar todo. */
export default function ManualAnnualStripe(props: Props) {
  if (props.enabled !== true || !positive(props.identity?.userId) || !positive(props.identity?.familyId) || !positive(props.chargeId)) return null;
  return <AnnualFlow key={`${props.identity.userId}:${props.identity.familyId}:${props.chargeId}`} {...props} />;
}

function AnnualFlow({ identity, chargeId }: Props) {
  const [mode, setMode] = useState<Mode>('payment');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [message, setMessage] = useState('');
  const [intent, setIntent] = useState<StripeBuyButtonIntent | null>(null);
  const alive = useRef(false), sending = useRef(false);
  const ownsMarker = useRef(false), interference = useRef(false);
  const key = storageKey(identity, chargeId);
  const ownerKey = `${key}:owner`;
  useLayoutEffect(() => {
    alive.current = true;
    try { setBlocked(localStorage.getItem(key) !== null); }
    catch { setBlocked(true); setMessage('Este navegador no puede guardar la protección del intento. Consulta con administración.'); }
    const changed = (event: StorageEvent) => {
      if (event.key === key || event.key === ownerKey || event.key === null) {
        if (ownsMarker.current) interference.current = true;
        // Otra pestaña ha podido abrir el enlace. Nunca desbloquear esta vista.
        try { if (localStorage.getItem(key) !== null) setBlocked(true); } catch { setBlocked(true); }
      }
    };
    window.addEventListener('storage', changed);
    return () => { alive.current = false; window.removeEventListener('storage', changed); };
  }, [key, ownerKey]);
  const sessionMatches = async () => {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!response.ok) return false;
    const data = await response.json();
    return data?.ok === true && data.user?.role === 'member' && Number(data.user?.id) === identity.userId &&
      Number(data.user?.familyId ?? data.user?.family_id) === identity.familyId && Number(data.family?.id) === identity.familyId;
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (sending.current || busy || blocked || intent || (mode === 'subscription' && !consent)) return;
    sending.current = true; setBusy(true); setMessage('');
    let marked = false;
    try {
      // El check/set y la retirada se serializan entre pestañas cooperantes. Sin
      // Web Locks no existe compare-and-delete atómico en localStorage: fallar cerrado.
      if (!navigator.locks?.request) throw new Error('Este navegador no permite proteger el intento entre pestañas. Consulta con administración.');
      await navigator.locks.request(key, { ifAvailable: true }, async lock => {
        if (!lock) { if (alive.current) setBlocked(true); throw new Error(warning); }
        if (!(await sessionMatches()) || !alive.current) throw new Error('La sesión o la familia ha cambiado.');
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        const requestId = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        const marker = `revision-requerida:${requestId}`;
        try {
          if (localStorage.getItem(key) !== null) { if (alive.current) setBlocked(true); throw new Error(warning); }
          // También la marca principal identifica al dueño mientras se espera:
          // una pestaña antigua que la sobrescriba invalida la retirada.
          localStorage.setItem(key, marker); marked = true;
          localStorage.setItem(ownerKey, requestId);
        } catch (error) { if (alive.current) setBlocked(true); throw error; }
        ownsMarker.current = true; interference.current = false; setBlocked(true);
        const startWall = Date.now(), startMono = performance.now();
        const fresh = () => {
          const wall = Date.now() - startWall, mono = performance.now() - startMono;
          return wall >= 0 && wall <= REJECTION_WINDOW_MS && mono >= 0 && mono <= REJECTION_WINDOW_MS;
        };
        const response = await fetch('/api/member/stripe-manual/intents/v2', {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
          headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(identity.userId), 'X-Expected-Family-Id': String(identity.familyId), 'X-Manual-Request-Id': requestId },
          body: JSON.stringify(mode === 'subscription' ? { chargeId, mode, consent: true, consentVersion: SUBSCRIPTION_CONSENT_VERSION } : { chargeId, mode, consent: false }),
        });
        const data = await response.json();
        if (response.status === 503 && data?.ok === false && data.code === NO_WRITE && data.requestId === requestId &&
            data.identity?.userId === identity.userId && data.identity?.familyId === identity.familyId &&
            data.chargeId === chargeId && data.mode === mode && alive.current && fresh()) {
          if (!(await sessionMatches()) || !alive.current || !fresh() || interference.current ||
              localStorage.getItem(key) !== marker || localStorage.getItem(ownerKey) !== requestId) throw new Error(warning);
          // Primero retirar el dueño: si falla la segunda operación o se cierra la
          // página, la marca principal seguirá bloqueando después de la recarga.
          localStorage.removeItem(ownerKey);
          localStorage.removeItem(key);
          marked = false; ownsMarker.current = false; setBlocked(false);
          setMessage('No se preparó ningún intento. Stripe provisional no está disponible ahora; puedes volver a intentarlo más tarde.');
          return;
        }
        if (!response.ok || data?.ok !== true || data.identity?.userId !== identity.userId || data.identity?.familyId !== identity.familyId ||
            !positive(data.intent?.id) || data.intent?.chargeId !== chargeId || data.intent?.mode !== mode ||
            typeof data.intent?.reference !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.intent.reference)) throw new Error(warning);
        if (!(await sessionMatches()) || !alive.current) throw new Error(warning);
        if (interference.current || localStorage.getItem(key) !== marker || localStorage.getItem(ownerKey) !== requestId) throw new Error(warning);
        // Tras éxito la marca ya no se liberará; mantener el valor histórico.
        localStorage.setItem(key, 'revision-requerida');
        setIntent({ mode: mode === 'payment' ? 'single' : 'subscription', clientReferenceId: data.intent.reference,
          userId: identity.userId, familyId: identity.familyId, serverVerified: true });
      });
    } catch (error) {
      if (alive.current) setMessage(marked ? `No se puede confirmar el resultado. ${warning}` : error instanceof Error ? error.message : 'No se puede comprobar la sesión.');
    } finally { ownsMarker.current = false; sending.current = false; if (alive.current) setBusy(false); }
  };
  return <section className="pv-payment-choice" aria-label="Pago con tarjeta de cuota anual">
    <strong>Cuota anual con tarjeta: 20,45 €</strong>
    <p>Desde 2027, cada cuota anual puede pagarse a partir del 1 de enero de su año. La asociación revisará manualmente el pago; preparar el botón no es pagar.</p>
    {!intent && !blocked && <form className="pv-form" onSubmit={event => void submit(event)}>
      <label>Modalidad<select value={mode} disabled={busy} onChange={event => { setMode(event.target.value as Mode); setConsent(false); }}>
        <option value="payment">Pago único de esta cuota</option><option value="subscription">Suscripción anual voluntaria</option>
      </select></label>
      {mode === 'subscription' && <><p>Si eliges suscripción, el cobro inicial es inmediato al completar el pago y Stripe podrá cobrar cada 12 meses. Las renovaciones y la cancelación no se gestionan automáticamente en esta aplicación; contacta con la asociación.</p>
        <label className="pv-checkbox"><input type="checkbox" checked={consent} disabled={busy} onChange={event => setConsent(event.target.checked)} /><span>{SUBSCRIPTION_CONSENT_TEXT}</span></label></>}
      <button type="submit" className="pv-btn pv-btn--primary" disabled={busy || (mode === 'subscription' && !consent)}>{busy ? 'Preparando…' : 'Preparar pago seguro'}</button>
    </form>}
    {blocked && !intent && <p role="alert">Hay un intento anterior o pendiente de revisión. {warning}</p>}
    {message && <p role="alert">{message}</p>}
    {intent && <><p role="note">Pulsa el botón una sola vez. No vuelvas a pagar ni uses otro método mientras administración revisa el resultado. El enlace de Stripe podría permitir más de un pago; evita duplicados.</p>
      <StripeBuyButton enabled intent={intent} subscriptionConsent={intent.mode === 'subscription' && consent} eligibilityConfirmed currentDate={new Date()} />
      <p>Si cierras o recargas esta página, consulta con administración antes de volver a pagar. La aplicación no confirma ni concilia el pago automáticamente.</p></>}
  </section>;
}
