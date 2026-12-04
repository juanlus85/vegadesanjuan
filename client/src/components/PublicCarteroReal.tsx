import { useEffect, useRef, useState, type FormEvent } from 'react';
import { STREETS, URBANIZATIONS } from './RegistrationAddress';
import './PublicCarteroReal.css';

type EventInfo = { id: number; title: string; location: string; startsAt: string; transferAllowed: boolean; bizumAllowed: boolean; transferDestination: string | null; bizumDestination: string | null };
type Order = { id: number; eventId: number; status: string; amountCents: number; paymentMethod: 'transfer' | 'bizum'; iban: string | null; bizumDestination: string | null; replay: boolean };
type FormFields = { declaredMember: '' | 'yes' | 'no'; adultQty: number; childQty: number; guestQty: number; name: string; email: string; phone: string; urbanization: string; street: string; number: string; block: string; floor: string; letter: string; comments: string; paymentMethod: '' | 'transfer' | 'bizum' };
type Payload = Omit<FormFields, 'declaredMember' | 'paymentMethod'> & { requestKey: string; eventId: number; expectedStartsAt: string; expectedPaymentDestination: string; declaredMember: boolean; paymentMethod: 'transfer' | 'bizum' };
type Saved = { token: string; body: Payload; order?: Order; postAttempted?: boolean; proofAttempted?: boolean; proofMessage?: string };
type StatusCheck = 'checking' | 'verified' | 'unavailable';
const STORAGE_KEY = 'public-cartero-real-intent-v1';
const blank: FormFields = { declaredMember: '', adultQty: 0, childQty: 0, guestQty: 0, name: '', email: '', phone: '', urbanization: '', street: '', number: '', block: '', floor: '', letter: '', comments: '', paymentMethod: '' };
const associationIban = 'ES22 0081 0265 9800 0147 6850';
const otherOption = '__otra__';
const price = (cents: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(cents / 100);
const eventDate = (value: string) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.slice(0,10).split('-').reverse().join('/')}${value.slice(11) === '00:00:00' ? ' · hora pendiente de confirmar' : ` · ${value.slice(11,16)}`}` : 'Fecha pendiente de confirmar';
function savedIntent(): Saved | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY); if (!raw) return null;
    const item = JSON.parse(raw) as Saved;
    if (!item || !/^[a-f0-9]{64}$/.test(item.token) || typeof item.body?.requestKey !== 'string') return null;
    return item;
  } catch { return null; }
}
function store(item: Saved) { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(item)); }
function secret() {
  const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
type ApiResponse = { ok?: boolean; error?: string; event?: EventInfo; order?: Order; message?: string };
async function readJson(response: Response): Promise<ApiResponse> {
  let data: ApiResponse;
  try { data = await response.json(); } catch { throw new Error('No se pudo comprobar la respuesta del servidor.'); }
  if (!response.ok || !data || data.ok !== true) throw new Error(data?.error || 'La solicitud no se pudo completar.');
  return data;
}
function validOrder(order: Order | undefined): order is Order {
  return !!order && Number.isSafeInteger(order.id) && order.id > 0 && Number.isSafeInteger(order.eventId) && order.eventId > 0 &&
    typeof order.status === 'string' && Number.isSafeInteger(order.amountCents) && order.amountCents >= 0 &&
    (order.paymentMethod === 'transfer' || order.paymentMethod === 'bizum') &&
    (order.iban === null || typeof order.iban === 'string') && (order.bizumDestination === null || typeof order.bizumDestination === 'string') && typeof order.replay === 'boolean';
}
function compatibleBody(body: Payload): boolean {
  return Number.isSafeInteger(body.eventId) && body.eventId > 0 && typeof body.expectedStartsAt === 'string' &&
    typeof body.expectedPaymentDestination === 'string' && body.expectedPaymentDestination.length > 0;
}
// Solo se acepta el contrato exacto y específico de esta clave, nunca un error
// genérico, HTML, una respuesta incompleta ni un código de transporte incierto.
function verifiedRejection(response: Response, data: unknown, requestKey: string): data is {ok:false; publicCarteroVersion:1; rejectedBeforeWrite:true; requestKey:string; error:string} {
  if (![400, 409].includes(response.status) || (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase() !== 'application/json' || !data || typeof data !== 'object' || Array.isArray(data)) return false;
  const d = data as Record<string, unknown>;
  const keys = Object.keys(d).sort().join(',');
  return keys === 'error,ok,publicCarteroVersion,rejectedBeforeWrite,requestKey' && d.ok === false && d.publicCarteroVersion === 1 &&
    d.rejectedBeforeWrite === true && d.requestKey === requestKey && typeof d.error === 'string' && d.error.trim().length > 0;
}
function formFromBody(body: Payload): FormFields {
  const { requestKey: _key, eventId: _event, expectedStartsAt: _starts, expectedPaymentDestination: _destination, declaredMember, ...rest } = body;
  return { ...rest, declaredMember: declaredMember ? 'yes' : 'no' };
}

/** No depende de react-router. Montar en la página pública /cartero-real. */
export default function PublicCarteroReal() {
  const [event, setEvent] = useState<EventInfo | null>(null);
  const [eventError, setEventError] = useState('');
  const [loading, setLoading] = useState(true);
  const [fields, setFields] = useState<FormFields>(blank);
  const [otherUrbanizationSelected, setOtherUrbanizationSelected] = useState(false);
  const [otherStreetSelected, setOtherStreetSelected] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(() => savedIntent());
  const [statusCheck, setStatusCheck] = useState<StatusCheck>('checking');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [finished, setFinished] = useState(false);
  const statusGeneration = useRef(0);
  const operationInFlight = useRef(false);

  async function loadEvent(signal?: AbortSignal) {
    setLoading(true); setEventError('');
    try {
      const data = await readJson(await fetch('/api/public/cartero/event', { credentials: 'same-origin', cache: 'no-store', signal }));
      if (!data.event || !Number.isSafeInteger(data.event.id) || typeof data.event.startsAt !== 'string') throw new Error('El evento no está disponible.');
      if (!signal?.aborted) {
        setEvent(data.event);
        if (data.event.transferAllowed) {
          setFields(previous => previous.paymentMethod ? previous : { ...previous, paymentMethod: 'transfer' });
        }
      }
    } catch (e) { if (!signal?.aborted) { setEvent(null); setEventError(e instanceof Error ? e.message : 'No se pudo cargar el evento.'); } }
    finally { if (!signal?.aborted) setLoading(false); }
  }
  async function refreshStatus(item: Saved, signal?: AbortSignal) {
    const generation = ++statusGeneration.current;
    setStatusCheck('checking');
    try {
      const data = await readJson(await fetch(`/api/public/cartero/orders/${encodeURIComponent(item.body.requestKey)}`, {
        credentials: 'same-origin', cache: 'no-store', signal, headers: { 'X-Cartero-Token': item.token },
      }));
      if (!validOrder(data.order) || (item.order && item.order.id !== data.order.id)) throw new Error('Respuesta de estado no válida.');
      if (signal?.aborted || generation !== statusGeneration.current) return;
      const next = { ...item, order: data.order };
      // Si no se puede persistir el estado actualizado, se conserva el intento
      // anterior; la verificación en memoria sigue siendo útil para esta pestaña.
      try { store(next); } catch { /* se conserva la clave anterior */ }
      setSaved(next); setStatusCheck('verified');
    } catch {
      if (!signal?.aborted && generation === statusGeneration.current) setStatusCheck('unavailable');
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    void loadEvent(controller.signal);
    const item = savedIntent();
    if (item) void refreshStatus(item, controller.signal);
    return () => { controller.abort(); statusGeneration.current++; };
  }, []);
  const set = <K extends keyof FormFields>(key: K, value: FormFields[K]) => setFields(previous => ({ ...previous, [key]: value }));
  const otherUrbanization = otherUrbanizationSelected || (!!fields.urbanization && !(URBANIZATIONS as readonly string[]).includes(fields.urbanization));
  const otherStreet = otherStreetSelected || (!!fields.street && !(STREETS as readonly string[]).includes(fields.street));
  const guestQty = fields.declaredMember === 'yes' ? fields.guestQty : 0;
  const estimated = (fields.adultQty + fields.childQty) * (fields.declaredMember === 'yes' ? 250 : 400) + guestQty * 400;

  async function reserve(item: Saved) {
    if (operationInFlight.current) return;
    if (!compatibleBody(item.body)) { setError('Esta solicitud antigua necesita revisión. Conserva la clave y consulta con administración; no crees otra reserva.'); return; }
    operationInFlight.current = true;
    const firstAttempt = item.postAttempted === false;
    const attempted = { ...item, postAttempted: true };
    try { store(attempted); setSaved(attempted); } catch { operationInFlight.current = false; setError('No se puede guardar la intención. No se ha enviado la solicitud.'); return; }
    setBusy(true); setError(''); setMessage(''); setStatusCheck('checking');
    try {
      const response = await fetch('/api/public/cartero/orders', { method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Cartero-Token': item.token }, body: JSON.stringify(item.body) });
      let data: unknown;
      try { data = await response.json(); } catch { throw new Error('No se pudo comprobar la respuesta del servidor.'); }
      if (verifiedRejection(response, data, item.body.requestKey) && firstAttempt) {
        // Un rechazo de un intento posterior no demuestra qué ocurrió con un
        // envío anterior incierto, incluso si ese rechazo es válido.
        try { sessionStorage.removeItem(STORAGE_KEY); } catch { throw new Error('No se pudo guardar la corrección con seguridad.'); }
        statusGeneration.current++;
        setFields(formFromBody(item.body)); setSaved(null); setEvent(null); setStatusCheck('unavailable');
        setError(`${data.error} No se ha creado esta solicitud; puedes corregirla y volver a revisarla.`);
        void loadEvent();
        return;
      }
      const answer = data as ApiResponse | null;
      if (!response.ok || !answer || answer.ok !== true || !validOrder(answer.order)) throw new Error(answer?.error || 'No se pudo verificar la solicitud.');
      const next = { ...attempted, order: answer.order };
      store(next); setSaved(next);
      setMessage(answer.order.replay ? 'Se ha recuperado la misma solicitud; no se ha creado otra.' : 'Solicitud registrada. Se está comprobando su estado actual.');
      // La respuesta del POST o un pedido en sessionStorage no autorizan a pagar.
      await refreshStatus(next);
    } catch (e) {
      setStatusCheck('unavailable');
      setError((e instanceof Error ? e.message : 'No se pudo comprobar la solicitud.') + ' Conserva esta pestaña y recupera la misma solicitud; no crees otra a ciegas. No pagues sin consultar el estado.');
    } finally { operationInFlight.current = false; setBusy(false); }
  }
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || operationInFlight.current || saved || !event) return;
    const count = fields.adultQty + fields.childQty + guestQty;
    if (!fields.declaredMember || !fields.paymentMethod || count < 1) { setError('Indica si declaras ser socio, al menos una persona y un método de pago.'); return; }
    if (![fields.adultQty, fields.childQty, guestQty].every(n => Number.isInteger(n) && n >= 0 && n <= 20) || count > 20) { setError('Puedes solicitar como máximo 20 entradas en total.'); return; }
    if (!fields.street.trim()) { setError('Indica el nombre de la calle.'); return; }
    const destination = fields.paymentMethod === 'transfer' ? event.transferDestination : event.bizumDestination;
    if (!destination || (fields.paymentMethod === 'transfer' ? !event.transferAllowed : !event.bizumAllowed)) { setError('El destino no está disponible; actualiza el evento.'); return; }
    try {
      if (!window.isSecureContext || !crypto.randomUUID || !crypto.getRandomValues) throw new Error('Se necesita una conexión segura y un navegador compatible.');
      const body: Payload = { ...fields, urbanization: otherUrbanization && !fields.urbanization.trim() ? 'Otra' : fields.urbanization, guestQty, requestKey: crypto.randomUUID(), eventId: event.id, expectedStartsAt: event.startsAt,
        expectedPaymentDestination: destination, declaredMember: fields.declaredMember === 'yes', paymentMethod: fields.paymentMethod };
      const item: Saved = { token: secret(), body, postAttempted: false };
      // Guardar antes de red; reserve marca el intento antes de llamar a fetch.
      store(item); setSaved(item); void reserve(item);
    } catch (err) { setError(err instanceof Error ? err.message : 'No se pudo preparar la solicitud.'); }
  }
  async function uploadProof() {
    if (!saved?.order || statusCheck !== 'verified' || !['pending','needs_review'].includes(saved.order.status) || saved.proofAttempted || !file || busy || operationInFlight.current) return;
    if (file.size < 1 || file.size > 8 * 1024 * 1024) { setError('El archivo debe ocupar como máximo 8 MiB.'); return; }
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.type)) { setError('Selecciona un PDF, JPEG o PNG.'); return; }
    operationInFlight.current = true;
    const attempted: Saved = { ...saved, proofAttempted: true, proofMessage: 'Resultado de la subida pendiente de comprobación. No repitas la subida sin consultar con administración.' };
    try { store(attempted); setSaved(attempted); } catch { operationInFlight.current = false; setError('No se puede guardar el estado de la subida; no se ha iniciado.'); return; }
    setBusy(true); setError('');
    try {
      const data = await readJson(await fetch(`/api/public/cartero/orders/${encodeURIComponent(saved.body.requestKey)}/proof`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Requested-With': 'XMLHttpRequest', 'X-Cartero-Token': saved.token }, body: file,
      }));
      const next = { ...attempted, proofMessage: data.message || 'Archivo recibido. Su recepción no confirma el pago.' };
      store(next); setSaved(next); setFile(null);
    } catch (e) {
      const next = { ...attempted, proofMessage: `No se pudo confirmar la subida: ${e instanceof Error ? e.message : 'resultado desconocido'}. La reserva es independiente; no la repitas ni reenvíes el archivo sin consultar con administración.` };
      try { store(next); } catch { /* la marca de intento anterior ya estaba guardada */ }
      setSaved(next);
    } finally { operationInFlight.current = false; setBusy(false); }
  }
  const order = saved?.order;
  const confirmedPayable = !!order && statusCheck === 'verified' && order.status === 'pending';
  const canUpload = !!order && statusCheck === 'verified' && ['pending', 'needs_review'].includes(order.status);
  const orderDestination = order?.paymentMethod === 'transfer' ? order.iban : order?.bizumDestination;
  const destinationMatches = !!orderDestination && orderDestination === saved?.body.expectedPaymentDestination;
  const reservationName = saved ? (typeof saved.body.name === 'string' ? saved.body.name.trim() : '') : fields.name.trim();
  const paymentConcept = reservationName || 'Nombre de la reserva';

  return <div className="cartero-page">
    <div className="cartero-shell">
      <p className="cartero-eyebrow">VEGA DE SAN JUAN · ENCUENTRO VECINAL</p>
      <h1>Cartero Real</h1>
      <p className="cartero-lead">Solicita tus entradas sin crear una cuenta. La organización revisará el pago antes de confirmarlas.</p>
      {loading && <p role="status">Consultando el evento…</p>}
      {eventError && <p className="cartero-alert" role="alert">{eventError}</p>}
      {event && <section className="cartero-event" aria-label="Datos del evento"><h2>{event.title}</h2><p>{eventDate(event.startsAt)}{event.location ? ` · ${event.location}` : ''}</p></section>}
      <section className="cartero-prices"><h2>Precios</h2><p>Si declaras ser socio: adultos y niños a 2,50 € por persona; invitados a 4 €. Si no, todas las personas a 4 € cada una.</p></section>
      {error && <p className="cartero-alert" role="alert">{error}</p>}{message && <p className="cartero-success" role="status">{message}</p>}
      {saved && !order && <section className="cartero-card" aria-labelledby="recovery-title"><h2 id="recovery-title">Recuperar una solicitud</h2><p>Esta pestaña conserva la clave de tu solicitud. Si se perdió la respuesta, recupera la misma operación sin generar otra. No abras una nueva reserva a ciegas ni pagues sin confirmar el estado.</p><p>{statusCheck === 'checking' ? 'Consultando el estado…' : 'No se ha podido confirmar un pedido. Una consulta sin resultado no demuestra que no se haya creado.'}</p><button className="cartero-button" disabled={busy || statusCheck === 'checking'} onClick={() => void reserve(saved)}>{busy ? 'Consultando…' : 'Recuperar la misma solicitud'}</button><button type="button" className="cartero-button cartero-button-secondary" disabled={busy || statusCheck === 'checking'} onClick={() => void refreshStatus(saved)}>Consultar estado</button></section>}
      {saved && order && <section className="cartero-card" aria-labelledby="order-title">
        <h2 id="order-title">Solicitud nº {order.id}</h2>
        {statusCheck === 'checking' && <p role="status">Consultando el estado actual. No pagues mientras no se confirme.</p>}
        {statusCheck === 'unavailable' && <p className="cartero-alert" role="alert">No se puede consultar el estado actual. No pagues ni utilices instrucciones anteriores; recarga la página o contacta con administración.</p>}
        {statusCheck === 'verified' && <p>Estado confirmado en la última consulta: <strong>{order.status === 'pending' ? 'pendiente de comprobación' : order.status === 'paid' ? 'pago confirmado' : order.status === 'needs_review' ? 'en revisión' : order.status === 'cancelled' ? 'cancelada' : 'estado no habilitado para pago'}</strong>. Importe calculado por el servidor: <strong>{price(order.amountCents)}</strong>.</p>}
        {statusCheck === 'verified' && !confirmedPayable && <p className="cartero-alert" role="alert">No pagues: la solicitud está cancelada, ya pagada o en un estado que no admite pago. Consulta con administración si tienes dudas.</p>}
        {confirmedPayable && !destinationMatches && <p className="cartero-alert" role="alert">No pagues: no se puede verificar que el destino coincida con el mostrado al solicitar la reserva. Consulta con administración.</p>}
        {confirmedPayable && destinationMatches && <>{order.paymentMethod === 'transfer' ? <p>Transferencia al IBAN <strong>{order.iban}</strong>.{order.iban === associationIban && <> Titular: <strong>ASOC DE VECINOS VEGA DE SAN JUAN</strong>.</>}</p> : <p>Bizum al destino del evento: <strong>{order.bizumDestination}</strong>.</p>}<p>Concepto: <strong>{paymentConcept}</strong>.</p></>}
        {canUpload && <div className="cartero-alert cartero-proof-notice"><strong>Para confirmar las entradas es imprescindible aportar el comprobante de pago.</strong><p>Adjúntalo aquí o, si no puedes hacerlo en este momento, envíalo a <a href="mailto:info@vegadesanjuan.es">info@vegadesanjuan.es</a> indicando tu nombre y el número de reserva. La asociación lo comprobará y después confirmará la reserva. <strong>Hasta entonces, los tickets no están garantizados.</strong></p></div>}
        {!saved.proofAttempted && canUpload && <div className="cartero-upload"><h3>Adjuntar comprobante de pago</h3><label>Archivo PDF, JPEG o PNG (máximo 8 MiB)<input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] || null)} /></label><button type="button" className="cartero-button cartero-button-secondary" disabled={!file || busy} onClick={() => void uploadProof()}>{busy ? 'Enviando…' : 'Enviar justificante'}</button></div>}
        {saved.proofMessage && <p role="status" className="cartero-note">{saved.proofMessage}</p>}
        <button type="button" className="cartero-button cartero-button-secondary" disabled={busy || statusCheck !== 'verified'} onClick={() => {
          try { statusGeneration.current++; sessionStorage.removeItem(STORAGE_KEY); setSaved(null); setFields(blank); setFile(null); setError(''); setMessage(order.status === 'paid' ? 'Gracias por su reserva. El pago está confirmado. Nos vemos en el evento.' : order.status === 'pending' || order.status === 'needs_review' ? 'Gracias por su solicitud. La reserva queda pendiente de comprobación. Las entradas no están garantizadas hasta su confirmación.' : 'Gracias. La solicitud no está confirmada. Contacte con la asociación si tiene dudas.'); setFinished(true); }
          catch { setError('No se han podido borrar los datos temporales de esta pestaña.'); }
        }}>Finalizar y borrar datos de esta pestaña</button>
      </section>}
      {!finished && !saved && event && <form className="cartero-card cartero-form" onSubmit={onSubmit}>
        <h2>Datos de la solicitud</h2>
        <fieldset>
          <legend>¿Declaras ser socio?</legend>
          <label className="cartero-radio"><input required type="radio" name="member" checked={fields.declaredMember === 'yes'} onChange={() => set('declaredMember','yes')} /> Sí, lo declaro</label>
          <label className="cartero-radio"><input required type="radio" name="member" checked={fields.declaredMember === 'no'} onChange={() => setFields(previous => ({ ...previous, declaredMember: 'no', guestQty: 0 }))} /> No</label>
          <p className="cartero-small">La asociación comprobará si la información facilitada es correcta antes de la entrega de los tickets.</p>
        </fieldset>
        <div className={`cartero-grid cartero-quantities${fields.declaredMember === 'yes' ? ' cartero-quantities--member' : ''}`}>
          <label>{fields.declaredMember === 'yes' ? 'Adultos Socios' : 'Adultos'}<input type="number" min="0" max="20" step="1" required value={fields.adultQty} onChange={e => set('adultQty', Number(e.target.value))} /></label>
          <label>{fields.declaredMember === 'yes' ? 'Niños Socios' : 'Niños'}<input type="number" min="0" max="20" step="1" required value={fields.childQty} onChange={e => set('childQty', Number(e.target.value))} /></label>
          {fields.declaredMember === 'yes' && <label>Invitados<input type="number" min="0" max="20" step="1" required value={fields.guestQty} onChange={e => set('guestQty', Number(e.target.value))} /></label>}
        </div>
        <p className="cartero-total"><span>Importe provisional:</span> <strong>{price(estimated)}</strong></p>
        <div className="cartero-grid">
          <label>Nombre y apellidos<input required maxLength={160} autoComplete="name" value={fields.name} onChange={e => set('name',e.target.value)} /></label>
          <label>Correo electrónico<input required type="email" maxLength={254} autoComplete="email" value={fields.email} onChange={e => set('email',e.target.value)} /></label>
          <label>Teléfono<input required type="tel" maxLength={40} autoComplete="tel" value={fields.phone} onChange={e => set('phone',e.target.value)} /></label>
          <div className="cartero-address-field"><label>Urbanización<select required value={otherUrbanization ? otherOption : fields.urbanization} onChange={e => { const other = e.target.value === otherOption; setOtherUrbanizationSelected(other); set('urbanization', other ? '' : e.target.value); }}><option value="">Selecciona una urbanización</option>{URBANIZATIONS.map(option => <option key={option} value={option}>{option}</option>)}<option value={otherOption}>Otra</option></select></label>{otherUrbanization && <label>Nombre de la urbanización (opcional)<input maxLength={160} value={fields.urbanization} onChange={e => set('urbanization',e.target.value)} /></label>}</div>
          <div className="cartero-address-field"><label>Calle<select required value={otherStreet ? otherOption : fields.street} onChange={e => { const other = e.target.value === otherOption; setOtherStreetSelected(other); set('street', other ? '' : e.target.value); }}><option value="">Selecciona una calle</option>{STREETS.map(option => <option key={option} value={option}>{option}</option>)}<option value={otherOption}>Otra calle</option></select></label>{otherStreet && <label>Nombre de la calle<input required maxLength={160} value={fields.street} onChange={e => set('street',e.target.value)} /></label>}</div>
          <label>Número<input required maxLength={40} value={fields.number} onChange={e => set('number',e.target.value)} /></label>
          <label>Bloque (opcional)<input maxLength={40} value={fields.block} onChange={e => set('block',e.target.value)} /></label>
          <label>Piso (opcional)<input maxLength={40} value={fields.floor} onChange={e => set('floor',e.target.value)} /></label>
          <label>Letra (opcional)<input maxLength={40} value={fields.letter} onChange={e => set('letter',e.target.value)} /></label>
        </div>
        <label>Comentarios (opcional)<textarea rows={4} maxLength={4000} value={fields.comments} onChange={e => set('comments',e.target.value)} /></label>
        <fieldset><legend>Método de pago</legend>{event.transferAllowed && <label className="cartero-radio"><input type="radio" required name="payment" checked={fields.paymentMethod === 'transfer'} onChange={() => set('paymentMethod','transfer')} /> Transferencia (Preferentemente)</label>}{event.bizumAllowed && <label className="cartero-radio"><input type="radio" required name="payment" checked={fields.paymentMethod === 'bizum'} onChange={() => set('paymentMethod','bizum')} /> Bizum del evento</label>}</fieldset>
        {fields.paymentMethod === 'transfer' && <p>Destino previsto: <strong>{event.transferDestination}</strong>.{event.transferDestination === associationIban && <> Titular: <strong>ASOC DE VECINOS VEGA DE SAN JUAN</strong>.</>} Concepto: <strong>{paymentConcept}</strong>. En el siguiente paso podrás adjuntar el comprobante de la transferencia.</p>}
        {fields.paymentMethod === 'bizum' && <p>Destino previsto: <strong>{event.bizumDestination}</strong>. Concepto: <strong>{paymentConcept}</strong>. En el siguiente paso podrás adjuntar el comprobante de Bizum.</p>}
        <p className="cartero-small">La Asociación de Vecinos Vega de San Juan utiliza estos datos para gestionar la reserva, comprobar el pago y contactar contigo sobre el evento. Puedes solicitar información sobre el tratamiento o ejercer tus derechos escribiendo a la asociación.</p>
        <button className="cartero-button" type="submit" disabled={busy}>{busy ? 'Registrando…' : 'Registrar solicitud'}</button>
      </form>}
    </div>
  </div>;
}
