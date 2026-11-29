import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import './Private.css';

/** Preparación aislada: no monta rutas, no consulta Stripe y no verifica identidades. */
export type ManualStripeReviewProps = { enabled?: boolean };
type Mode = 'payment' | 'subscription';
type Consent = { version: string | null; text: string | null; date: string | null };
type Intent = {
  id: string; reference: string; family_id: string; family_address: string | null;
  user_name: string | null; charge_id: string; mode: Mode; state: 'open' | 'needs_review';
  consent: Consent | null;
};
type Draft = { paymentIntentId: string; subscriptionId: string; amountCents: string; currency: string; confirmed: boolean; consentReviewed: boolean };
type Notice = { kind: 'error' | 'success'; text: string };
type Lock = 'pending' | 'uncertain' | 'completed';

// Defensa adicional durante la vida de este módulo, incluso al desmontar o
// deshabilitar. No sobrevive a una recarga ni coordina otros navegadores.
const locks = new Map<string, Lock>();
const lockKeys = (intent: Intent) => [`intent:${intent.id}`, `family:${intent.family_id}`, `charge:${intent.charge_id}`];
const locked = (intent: Intent) => lockKeys(intent).some(key => locks.has(key));
const lockIntent = (intent: Intent, state: Lock) => lockKeys(intent).forEach(key => locks.set(key, state));
const emptyDraft = (): Draft => ({ paymentIntentId: '', subscriptionId: '', amountCents: '', currency: '', confirmed: false, consentReviewed: false });
const validId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= 18446744073709551615n;
const stripeId = (value: string, prefix: 'pi' | 'sub') => value.length <= 255 && new RegExp(`^${prefix}_[A-Za-z0-9]+(?![\\s\\S])`).test(value);
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const evidenceString = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : null;
const nonBlank = (value: string | null) => value !== null && /[^\s\u200B-\u200D\u2060\uFEFF]/u.test(value);
function validUtcDateTime(value: string | null) {
  if (value === null || !/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}(?![\s\S])/.test(value)) return false;
  const date = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value;
}
const completeConsent = (intent: Intent) => intent.mode !== 'subscription' || !!(intent.consent &&
  nonBlank(intent.consent.version) && nonBlank(intent.consent.text) && validUtcDateTime(intent.consent.date));
const sameIntent = (a: Intent, b: Intent) => a.id === b.id && a.reference === b.reference && a.family_id === b.family_id && a.family_address === b.family_address && a.user_name === b.user_name && a.charge_id === b.charge_id && a.mode === b.mode && a.state === b.state &&
  a.consent?.version === b.consent?.version && a.consent?.text === b.consent?.text && a.consent?.date === b.consent?.date;

function parseIntents(data: unknown): Intent[] {
  if (!data || typeof data !== 'object') throw new Error('Respuesta incompleta');
  const body = data as { ok?: unknown; intents?: unknown };
  if (body.ok !== true || !Array.isArray(body.intents)) throw new Error('Respuesta incompleta');
  const ids = new Set<string>();
  const result: Intent[] = [];
  for (const item of body.intents) {
    if (!item || typeof item !== 'object') throw new Error('Intención incompleta');
    const row = item as Record<string, unknown>;
    if (!validId(row.id) || ids.has(row.id) || !validId(row.family_id) || !validId(row.charge_id) ||
        typeof row.reference !== 'string' || !/^[A-Za-z0-9_-]{43}(?![\s\S])/.test(row.reference) ||
        !nullableString(row.family_address) || !nullableString(row.user_name) ||
        (row.mode !== 'payment' && row.mode !== 'subscription') || typeof row.state !== 'string') throw new Error('Intención incompleta');
    ids.add(row.id);
    if (row.state === 'open' || row.state === 'needs_review') result.push({ id: row.id, reference: row.reference, family_id: row.family_id,
      family_address: row.family_address, user_name: row.user_name, charge_id: row.charge_id, mode: row.mode, state: row.state,
      consent: row.mode === 'subscription' ? { version: evidenceString(row.consent_version, 64),
        text: evidenceString(row.consent_text, 1024), date: evidenceString(row.consented_at_utc, 19) } : null });
  }
  return result;
}

function loadError(status: number): string {
  if (status === 401) return 'La sesión ha caducado o no has iniciado sesión. Inicia sesión antes de volver a cargar.';
  if (status === 403) return 'La cuenta no tiene permisos de administración para consultar estas intenciones.';
  if (status === 409) return 'Conflicto al consultar las intenciones. Revisa el estado antes de continuar.';
  if (status === 503) return 'La revisión manual no está disponible. Comprueba la configuración antes de continuar.';
  if (status === 0) return 'No se ha podido conectar con el servidor. Esta consulta no envía confirmaciones; revisa por separado cualquier envío anterior.';
  return 'No se ha podido cargar una lista válida. Revisa el estado antes de continuar.';
}
function postError(status: number): string {
  const prefix = status === 401 ? 'La sesión no está autorizada (401).' : status === 403 ? 'La cuenta no tiene permisos (403).' :
    status === 409 ? 'Hay un conflicto de conciliación (409).' : status === 503 ? 'La conciliación no está disponible (503).' :
    status === 0 ? 'Se perdió la conexión o se agotó la espera.' : 'La respuesta no confirma el registro.';
  return `${prefix} El resultado puede ser incierto. No repitas el envío: revisa manualmente el estado en la aplicación y en Stripe antes de actuar. Los datos introducidos se conservan en esta vista.`;
}

export default function ManualStripeReview({ enabled }: ManualStripeReviewProps) {
  // No se monta siquiera el hijo que contiene efectos y formularios si no es true estricto.
  return enabled === true ? <EnabledManualStripeReview /> : null;
}

function EnabledManualStripeReview() {
  const [intents, setIntents] = useState<Intent[]>([]);
  const [listValid, setListValid] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(false);
  const generation = useRef(0);
  const getController = useRef<AbortController | null>(null);
  const postController = useRef<AbortController | null>(null);
  const posting = useRef<Intent | null>(null);
  const draftsRef = useRef<Record<string, Draft>>({});
  const intentsRef = useRef<Intent[]>([]);
  const selectedRef = useRef('');
  const validRef = useRef(false);
  const loadingRef = useRef(false);
  const selected = intents.find(intent => intent.id === selectedId);
  const draft = drafts[selectedId] || emptyDraft();

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
      getController.current?.abort();
      getController.current = null;
      loadingRef.current = false;
      validRef.current = false;
      if (posting.current) lockIntent(posting.current, 'uncertain');
      postController.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    if (!alive.current || posting.current || loadingRef.current) return;
    loadingRef.current = true;
    const current = ++generation.current;
    const controller = new AbortController();
    getController.current = controller;
    const timer = window.setTimeout(() => controller.abort(), 20000);
    const isCurrent = () => alive.current && generation.current === current;
    setLoading(true); setListValid(false); validRef.current = false; setNotice(null);
    try {
      let response: Response;
      try { response = await fetch('/api/admin/stripe-manual/intents', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal }); }
      catch { throw { status: 0 }; }
      if (!isCurrent()) return;
      if (controller.signal.aborted) throw { status: 0 };
      if (!response.ok) throw { status: response.status };
      let data: unknown;
      try { data = await response.json(); } catch { throw { status: -1 }; }
      if (!isCurrent()) return;
      if (controller.signal.aborted) throw { status: 0 };
      let next: Intent[];
      try { next = parseIntents(data); } catch { throw { status: -1 }; }
      const old = intentsRef.current.find(i => i.id === selectedRef.current);
      const fresh = next.find(i => i.id === selectedRef.current);
      let discardedDraft = false;
      const remaining: Record<string, Draft> = {};
      for (const [id, value] of Object.entries(draftsRef.current)) {
        const previous = intentsRef.current.find(i => i.id === id);
        const updated = next.find(i => i.id === id);
        if (previous && updated && sameIntent(previous, updated)) remaining[id] = { ...value, confirmed: false, consentReviewed: false };
        else discardedDraft = true;
      }
      if (old && (!fresh || !sameIntent(old, fresh))) {
        selectedRef.current = ''; setSelectedId('');
      }
      if (discardedDraft || (old && (!fresh || !sameIntent(old, fresh)))) {
        setNotice({ kind: 'error', text: 'Una intención con borrador ha cambiado o ya no está abierta. Se ha descartado su borrador para evitar usar datos obsoletos; revísala de nuevo.' });
      }
      // Una recarga siempre exige una nueva declaración explícita.
      draftsRef.current = remaining;
      setDrafts(draftsRef.current);
      intentsRef.current = next; setIntents(next); validRef.current = true; setListValid(true);
    } catch (error) {
      if (isCurrent()) setNotice({ kind: 'error', text: loadError(typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : -1) });
    } finally {
      window.clearTimeout(timer);
      if (isCurrent()) { getController.current = null; loadingRef.current = false; setLoading(false); }
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const select = (id: string) => {
    if (posting.current || loadingRef.current || !validRef.current) return;
    if (id && !intentsRef.current.some(intent => intent.id === id)) return;
    selectedRef.current = id; setSelectedId(id); setNotice(null);
    if (id) {
      draftsRef.current = { ...draftsRef.current, [id]: { ...(draftsRef.current[id] || emptyDraft()), confirmed: false, consentReviewed: false } };
      setDrafts(draftsRef.current);
    }
  };
  const update = (field: keyof Draft, value: string | boolean) => {
    if (!selectedRef.current || posting.current) return;
    const id = selectedRef.current;
    draftsRef.current = { ...draftsRef.current, [id]: { ...(draftsRef.current[id] || emptyDraft()), [field]: value,
      ...(['confirmed', 'consentReviewed'].includes(field) ? {} : { confirmed: false, consentReviewed: false }) } };
    setDrafts(draftsRef.current);
  };
  const validFields = !!selected && stripeId(draft.paymentIntentId, 'pi') &&
    (selected.mode !== 'subscription' || stripeId(draft.subscriptionId, 'sub')) &&
    draft.amountCents === '2045' && draft.currency === 'eur' && completeConsent(selected);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const intent = intentsRef.current.find(i => i.id === selectedRef.current);
    const currentDraft = draftsRef.current[selectedRef.current] || emptyDraft();
    const currentFieldsValid = !!intent && stripeId(currentDraft.paymentIntentId, 'pi') &&
      (intent.mode !== 'subscription' || stripeId(currentDraft.subscriptionId, 'sub')) &&
      currentDraft.amountCents === '2045' && currentDraft.currency === 'eur' && completeConsent(intent);
    if (!alive.current || posting.current || loadingRef.current || !validRef.current || !intent || intent.state !== 'open' || !selected ||
        !sameIntent(intent, selected) || locked(intent) || !currentFieldsValid || currentDraft.confirmed !== true ||
        (intent.mode === 'subscription' && currentDraft.consentReviewed !== true)) return;
    // Se bloquea sin esperar a un render; un doble evento no puede enviar dos POST.
    posting.current = intent; lockIntent(intent, 'pending');
    const controller = new AbortController(); postController.current = controller;
    const current = ++generation.current;
    const isCurrent = () => alive.current && generation.current === current && posting.current === intent;
    const timer = window.setTimeout(() => controller.abort(), 30000);
    setBusy(true); setNotice(null);
    const body = { paymentIntentId: currentDraft.paymentIntentId,
      ...(intent.mode === 'subscription' ? { subscriptionId: currentDraft.subscriptionId } : {}),
      currency: currentDraft.currency, amountCents: Number(currentDraft.amountCents), confirmedInStripe: true };
    try {
      let response: Response;
      try { response = await fetch(`/api/admin/stripe-manual/intents/${encodeURIComponent(intent.id)}/confirm`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal,
      }); } catch { throw { status: 0 }; }
      if (!isCurrent()) return;
      if (controller.signal.aborted) throw { status: 0 };
      if (!response.ok) throw { status: response.status };
      let data: unknown;
      try { data = await response.json(); } catch { throw { status: -1 }; }
      if (!isCurrent()) return;
      if (controller.signal.aborted) throw { status: 0 };
      if (!data || typeof data !== 'object' || (data as { ok?: unknown }).ok !== true) throw { status: -1 };
      lockIntent(intent, 'completed');
      setNotice({ kind: 'success', text: 'El servidor ha registrado la conciliación según tu confirmación manual. La aplicación no ha consultado Stripe; revisa los cambios posteriores por separado.' });
    } catch (error) {
      if (isCurrent()) {
        lockIntent(intent, 'uncertain');
        draftsRef.current = { ...draftsRef.current, [intent.id]: { ...(draftsRef.current[intent.id] || emptyDraft()), confirmed: false, consentReviewed: false } };
        setDrafts(draftsRef.current);
        setNotice({ kind: 'error', text: postError(typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : -1) });
      }
    } finally {
      window.clearTimeout(timer);
      if (isCurrent()) { postController.current = null; posting.current = null; setBusy(false); }
    }
  };

  return <section className="pv-card" aria-label="Revisión manual de Stripe">
    <div className="pv-overline">ADMINISTRACIÓN · REVISIÓN MANUAL</div>
    <h2>Conciliación manual</h2>
    <div className="pv-notice pv-notice--error" role="note"><span>
      La aplicación <strong>NO consulta Stripe</strong> y esta pantalla no prueba identidad ni acredita por sí misma un pago. Antes de confirmar, comprueba directamente en Stripe la familia, referencia, cargo, estado del pago, importe, moneda y duplicados. Para suscripciones comprueba también consentimiento, identificador y condiciones de recurrencia. Ante un resultado incierto, revisa el estado y no repitas la operación.
    </span></div>
    <p className="pv-note">El bloqueo adicional de esta vista es solo en memoria. La reserva de la intención permanece en la base de datos, pero no impide que Stripe acepte pagos duplicados desde un enlace abierto; la revisión y coordinación manual siguen siendo necesarias.</p>
    <p className="pv-note">La fecha real del pago no se registra: consulta Stripe. Renovaciones, cancelaciones, reembolsos y disputas requieren gestión manual; no se sincronizan automáticamente.</p>
    {notice && <div className={`pv-notice pv-notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
    <div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary" disabled={loading || busy} onClick={() => void load()}>{loading ? 'Cargando…' : 'Actualizar lista'}</button></div>
    {loading && <p role="status">Cargando intenciones…</p>}
    {!loading && listValid && intents.length === 0 && <p className="pv-note">No hay intenciones abiertas disponibles.</p>}
    {intents.length > 0 && <div className="pv-form"><label>Intención abierta
      <select value={selectedId} disabled={loading || busy || !listValid} onChange={event => select(event.target.value)}>
        <option value="">Selecciona una intención</option>
        {intents.map(intent => <option key={intent.id} value={intent.id}>#{intent.id} · Familia #{intent.family_id} · Cargo #{intent.charge_id} · {intent.mode === 'payment' ? 'Pago único' : 'Suscripción'}{intent.state === 'needs_review' ? ' · reserva incierta' : ''}</option>)}
      </select>
    </label></div>}
    {selected && <>
      <div className="pv-list" aria-label="Datos registrados de la intención">
        <div className="pv-list-row"><div><strong>Familia #{selected.family_id}</strong><small>Domicilio: {selected.family_address || 'No indicado'} · Nombre registrado: {selected.user_name || 'No indicado'}</small></div></div>
        <div className="pv-list-row"><div><strong>Cargo #{selected.charge_id}</strong><small>Modalidad: {selected.mode === 'payment' ? 'Pago único' : 'Suscripción'}</small></div></div>
        <div className="pv-list-row"><div><strong>Referencia opaca</strong><small>{selected.reference}</small></div></div>
      </div>
      {selected.mode === 'subscription' && <section aria-label="Consentimiento registrado">
        <h3>Consentimiento registrado</h3>
        <p className="pv-note">Este registro de la aplicación no es prueba independiente de qué texto vio o aceptó la persona, ni de que la suscripción esté configurada. Comprueba también las condiciones reales de Stripe.</p>
        <p className="pv-note">Esta vista comprueba que la evidencia esté completa y la fecha sea válida; el servidor también compara el texto y la versión con los admitidos al registrar.</p>
        <dl>
          <dt>Texto registrado</dt><dd style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{nonBlank(selected.consent?.text ?? null) ? selected.consent?.text : 'No disponible o vacío'}</dd>
          <dt>Versión registrada</dt><dd style={{ overflowWrap: 'anywhere' }}>{nonBlank(selected.consent?.version ?? null) ? selected.consent?.version : 'No disponible o vacía'}</dd>
          <dt>Fecha registrada (UTC)</dt><dd>{selected.consent?.date || 'No disponible'}{selected.consent?.date && !validUtcDateTime(selected.consent.date) ? ' (fecha no válida)' : ''}</dd>
        </dl>
        {!completeConsent(selected) && <p className="pv-notice pv-notice--error" role="alert">La evidencia registrada está incompleta o tiene una fecha no válida. No se puede confirmar esta suscripción; solicita revisión.</p>}
      </section>}
      {locked(selected) && <p className="pv-notice pv-notice--error" role="alert">Esta intención, familia o cargo tiene un envío previo en esta sesión. No repitas: revisa el resultado y coordina la gestión manualmente.</p>}
      {selected.state === 'needs_review' ? <p className="pv-notice pv-notice--error" role="alert">Reserva pendiente o incierta: no se puede confirmar aquí. Consulta el estado en Stripe y en la base de datos; no borres la reserva ni autorices otro pago sin resolver la revisión.</p> : <><p className="pv-note">Introduce únicamente los datos que has comprobado realmente en Stripe. La ruta preparatoria admite solo 2045 céntimos y divisa eur; no alteres lo comprobado para que coincida.</p>
      <form className="pv-form" onSubmit={event => void submit(event)} noValidate autoComplete="off">
        <label>PaymentIntent ID comprobado<input name="paymentIntentId" value={draft.paymentIntentId} onChange={event => update('paymentIntentId', event.target.value)} disabled={busy} maxLength={255} autoComplete="off" /></label>
        {selected.mode === 'subscription' && <label>Subscription ID comprobado<input name="subscriptionId" value={draft.subscriptionId} onChange={event => update('subscriptionId', event.target.value)} disabled={busy} maxLength={255} autoComplete="off" /></label>}
        <label>Importe comprobado en céntimos<input name="amountCents" type="text" inputMode="numeric" value={draft.amountCents} onChange={event => update('amountCents', event.target.value)} disabled={busy} autoComplete="off" /></label>
        <label>Divisa comprobada<input name="currency" value={draft.currency} onChange={event => update('currency', event.target.value)} disabled={busy} autoComplete="off" /></label>
        <label className="pv-checkbox"><input name="confirmedInStripe" type="checkbox" checked={draft.confirmed} onChange={event => update('confirmed', event.target.checked)} disabled={busy || locked(selected)} /><span>Confirmo que he comprobado personalmente en Stripe estos datos y todas las condiciones indicadas arriba.</span></label>
        {selected.mode === 'subscription' && <label className="pv-checkbox"><input name="consentReviewed" type="checkbox" checked={draft.consentReviewed} onChange={event => update('consentReviewed', event.target.checked)} disabled={busy || locked(selected) || !completeConsent(selected)} /><span>Confirmo que he revisado el texto, la versión y la fecha del consentimiento registrado arriba.</span></label>}
        <button type="submit" className="pv-btn pv-btn--primary" disabled={busy || loading || !listValid || locked(selected) || !validFields || !draft.confirmed || (selected.mode === 'subscription' && !draft.consentReviewed)}>{busy ? 'Registrando…' : 'Registrar conciliación manual'}</button>
      </form></>}
    </>}
  </section>;
}
