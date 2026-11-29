import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CalendarDays, Check, CheckCircle2, ChevronRight, CircleAlert, CreditCard, ExternalLink, HeartHandshake, Home, LoaderCircle, LogOut, Mail, MapPin, Plus, ShieldCheck, Ticket, Trash2, UserRound, Users, WalletCards } from 'lucide-react';
import ManualAnnualStripe from './ManualAnnualStripe';
import './Private.css';

type Entity = Record<string, any>;
type ApiResponse = Record<string, any>;
class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}
async function api(path: string, options: RequestInit = {}): Promise<ApiResponse> {
  let response: Response;
  try {
    response = await fetch(path, { ...options, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  } catch { throw new ApiError('No se ha podido conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.', 0); }
  let data: ApiResponse = {};
  try { data = await response.json(); } catch { throw new ApiError('El servidor ha devuelto una respuesta inesperada.', response.status); }
  if (!response.ok || data.ok === false) throw new ApiError(data.error || `No se ha podido completar la operación (${response.status}).`, response.status);
  return data;
}
const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
type Identity = { userId: number; familyId: number };
const changedSession = 'Tu sesión, cuenta o familia ha cambiado. Recarga la página o inicia sesión de nuevo.';
const uncertainFamilyMutation = 'No se ha podido confirmar el resultado: la operación podría haberse realizado. Recarga o inicia sesión y revisa el perfil, la asistencia o los datos de la familia, según corresponda, antes de repetirla.';
// En el servidor no existe fase de layout; la alternativa también permite renderizado estático.
const useClientLayoutEffect = typeof window === 'undefined' ? useEffect : (useLayoutEffect || useEffect);
function viewIdentity(user: Entity, family: Entity): Identity {
  const userId = Number(user.id), familyId = Number(family.id);
  if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(familyId) || familyId < 1 || Number(user.familyId) !== familyId) throw new ApiError(changedSession, 409);
  return { userId, familyId };
}
function checkIdentity(data: ApiResponse, expected: Identity) {
  if (data.ok !== true || data.identity?.userId !== expected.userId || data.identity?.familyId !== expected.familyId) throw new ApiError(changedSession, 409);
}
async function familyApi(path: string, expected: Identity, options: RequestInit = {}) {
  const data = await api(path, { ...options, cache: 'no-store', headers: { ...(options.headers as Record<string, string> || {}), 'X-Expected-User-Id': String(expected.userId), 'X-Expected-Family-Id': String(expected.familyId) } });
  checkIdentity(data, expected);
  return data;
}
function checkSummary(data: ApiResponse, expected: Identity) {
  if (!data.family || Number(data.family.id) !== expected.familyId || !Array.isArray(data.members) || !Array.isArray(data.charges) || !Array.isArray(data.payments)) throw new ApiError(changedSession, 409);
}
class ViewInvalidated extends Error {}
const value = (item: Entity | null | undefined, ...keys: string[]): any => { for (const key of keys) if (item?.[key] !== undefined && item?.[key] !== null) return item[key]; return undefined; };
const flag = (v: unknown): boolean => v === true || v === 1 || v === '1';
const money = (cents: unknown): string => cents === null || cents === undefined || cents === '' || !Number.isFinite(Number(cents)) ? '—' : new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(Number(cents) / 100);
const date = (raw: unknown, withTime = false): string => {
  if (!raw) return 'Fecha por confirmar';
  const text = String(raw);
  const zoned = /(?:Z|[+-]\d{2}:\d{2})$/i.test(text);
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T12:00:00Z` : `${text.replace(' ', 'T')}${zoned ? '' : 'Z'}`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return text;
  return new Intl.DateTimeFormat('es-ES', { timeZone: zoned ? 'Europe/Madrid' : 'UTC', day: 'numeric', month: 'long', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(parsed);
};
// Las fechas de nacimiento son fechas civiles, no instantes: nunca convertirlas de zona horaria.
const birthDateText = (raw: unknown): string => {
  if (raw === null || raw === undefined || raw === '') return 'No registrada';
  const text = String(raw);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : text;
};
const birthDateInput = (raw: unknown): string => typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '';
const validBirthDateInput = (raw: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(raw);
// Solo orienta la vista: el servidor vuelve a validar fecha, identidad, familia,
// cargo, importe, conflictos y consentimiento bajo bloqueo transaccional.
function eligibleAnnualCharge(charge: Entity, user: Entity, family: Entity): boolean {
  const now = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const year = Number(now.slice(0, 4));
  const due = value(charge, 'due_date', 'dueDate');
  const parsed = typeof due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(due) ? new Date(`${due}T00:00:00Z`) : null;
  return user.role === 'member' && family.status === 'active' && year >= 2027 && charge.kind === 'annual' && charge.status === 'pending' &&
    Number(charge.year) === year && Number(value(charge, 'amount_cents', 'amountCents')) === 2000 &&
    Number(charge.family_id ?? charge.familyId) === Number(family.id) && Number.isSafeInteger(Number(charge.id)) && Number(charge.id) > 0 &&
    !!parsed && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === due && due <= now;
}
const eventHasPassed = (raw: unknown): boolean => {
  if (!raw) return false;
  const text = String(raw);
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) return new Date(text).getTime() <= Date.now();
  const madridNow = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date());
  return text.replace('T', ' ').slice(0, 19).padEnd(19, '0') <= madridNow;
};
const statusText = (s: unknown): string => ({ pending: 'Pendiente', active: 'Activa', inactive: 'Inactiva', paid: 'Pagado', exempt: 'Exento', failed: 'Fallido', refunded: 'Reembolsado', cancelled: 'Cancelado', expired: 'Caducado', needs_review: 'En revisión' }[String(s)] || (s ? String(s) : 'Sin información'));
const paymentPreferenceText = (raw: unknown): string => raw === 'manual' ? 'Transferencia o gestión manual' : raw === 'single_card' ? 'Pago único con tarjeta' : raw === 'subscription' ? 'Suscripción anual con tarjeta' : raw == null || raw === '' ? 'No registrada' : 'No reconocida';
const statusTone = (s: unknown) => ['active', 'paid'].includes(String(s)) ? 'good' : ['pending', 'needs_review'].includes(String(s)) ? 'warn' : 'neutral';
function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: string }) { return <span className={`pv-badge pv-badge--${tone}`}><span className="pv-badge-dot" />{children}</span>; }
function Notice({ children, kind = 'info' }: { children: ReactNode; kind?: 'info' | 'error' | 'success' }) { return <div className={`pv-notice pv-notice--${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{kind === 'success' ? <CheckCircle2 size={18} /> : <CircleAlert size={18} />}<span>{children}</span></div>; }
function Empty({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) { return <div className="pv-empty"><div className="pv-empty-icon">{icon}</div><strong>{title}</strong><p>{children}</p></div>; }
// Solo admitimos una sesión de Checkout identificada inequívocamente como de prueba.
function safeTestCheckout(url: unknown) {
  if (typeof url !== 'string') throw new Error('El servidor no ha proporcionado una dirección de prueba.');
  let target: URL;
  try { target = new URL(url); } catch { throw new Error('La dirección de prueba recibida no es válida.'); }
  if (target.protocol !== 'https:' || target.hostname !== 'checkout.stripe.com' || !/^\/c\/pay\/cs_test_[a-zA-Z0-9]+$/.test(target.pathname)) throw new Error('La dirección recibida no identifica una sesión segura de Stripe en modo de prueba.');
  window.location.assign(target.href);
}
function initials(name: unknown) { return String(name || 'S').trim().split(/\s+/).slice(0, 2).map(part => part[0]?.toUpperCase()).join(''); }
const memberLabel = (member: Entity): string => {
  if (member.name != null && String(member.name).trim()) return String(member.name);
  const fallback = member.relationship === 'Hijo/a' ? 'Hijo/a (nombre no indicado)' : 'Nombre no indicado';
  return member.id == null || member.id === '' ? fallback : `${fallback} · ID ${member.id}`;
};

const navigation = [
  { path: '/socios', label: 'Resumen', icon: Home },
  { path: '/socios/familia', label: 'Mi familia', icon: Users },
  { path: '/socios/cuotas', label: 'Cuotas y pagos', icon: WalletCards },
  { path: '/socios/eventos', label: 'Eventos', icon: CalendarDays },
  { path: '/socios/perfil', label: 'Mi perfil', icon: UserRound },
];
function Shell({ user, children, onLogout }: { user: Entity; children: ReactNode; onLogout: () => void }) {
  const location = useLocation();
  return <div className="pv-app">
    <aside className="pv-sidebar">
      <Link to="/" className="pv-logo" aria-label="Vega de San Juan, ir al inicio"><img src="/assets/logo-web.png" alt="Vega de San Juan" /></Link>
      <div className="pv-side-label">TU ESPACIO</div>
      <nav className="pv-nav" aria-label="Navegación de socios">{navigation.map(({ path, label, icon: Icon }) => <Link key={path} to={path} className={`pv-nav-link ${location.pathname.replace(/\/$/, '') === path ? 'is-active' : ''}`}><Icon size={19} strokeWidth={1.8} /><span>{label}</span>{location.pathname.replace(/\/$/, '') === path && <ChevronRight className="pv-nav-arrow" size={16} />}</Link>)}</nav>
      <div className="pv-sidebar-bottom"><div className="pv-side-card"><HeartHandshake size={21} /><strong>Juntos hacemos barrio.</strong><span>Gracias por formar parte de nuestra comunidad.</span></div><Link className="pv-back-link" to="/"><ArrowLeft size={16} /> Volver a la web</Link></div>
    </aside>
    <div className="pv-main"><header className="pv-topbar"><span className="pv-top-label"><span className="pv-top-dot" /> ÁREA DE SOCIOS</span><div className="pv-user"><div className="pv-avatar">{initials(user.name)}</div><span className="pv-user-name">{user.name || 'Socio'}</span><button type="button" className="pv-icon-button" onClick={onLogout} aria-label="Cerrar sesión" title="Cerrar sesión"><LogOut size={18} /></button></div></header><main className="pv-content">{children}<footer className="pv-footer"><span>Vega de San Juan · San Juan de Aznalfarache</span><Link to="/contacto">¿Necesitas ayuda?</Link></footer></main></div>
  </div>;
}
function Gate({ status, error, retry, requireReload = false }: { status: number; error: string; retry: () => void; requireReload?: boolean }) {
  return <div className="pv-gate"><Link to="/" className="pv-gate-logo"><img src="/assets/logo-original.png" alt="Vega de San Juan" /></Link><div className="pv-gate-card"><div className="pv-gate-icon"><ShieldCheck size={28} /></div><div className="pv-eyebrow">ÁREA PRIVADA</div><h1>{status === 401 ? 'Tu espacio te espera' : status === 403 ? 'Acceso restringido' : 'No podemos cargar tu espacio'}</h1><p>{error || 'Inicia sesión para acceder a los datos de tu vivienda y de la asociación.'}</p><div className="pv-actions">{status === 401 ? <Link className="pv-btn pv-btn--primary" to="/acceso">Ir a iniciar sesión <ArrowRight size={17} /></Link> : requireReload ? <><button className="pv-btn pv-btn--primary" onClick={() => window.location.reload()}>Recargar y revisar</button><Link className="pv-btn pv-btn--secondary" to="/acceso">Iniciar sesión</Link></> : <button className="pv-btn pv-btn--primary" onClick={retry}>Volver a intentarlo</button>}<Link className="pv-btn pv-btn--secondary" to="/">Ir al inicio</Link></div></div></div>;
}
function Heading({ eyebrow, title, description, aside }: { eyebrow: string; title: ReactNode; description: string; aside?: ReactNode }) { return <div className="pv-heading"><div><div className="pv-eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{aside}</div>; }

type AttendanceDetails = { adultQty: number; childQty: number; guestQty: number };
type Attendance = { memberLimit: number; rsvps: Record<string, { attending: boolean; details: AttendanceDetails | null }> };
function parseAttendance(data: ApiResponse): Attendance {
  const validQty = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 4294967295;
  if (!validQty(data.memberLimit) || !Array.isArray(data.rsvps)) throw new Error('La respuesta de asistencia está incompleta.');
  const rsvps: Attendance['rsvps'] = {};
  for (const row of data.rsvps) {
    const d = row?.details;
    if (!Number.isSafeInteger(row?.eventId) || row.eventId < 1 || typeof row.attending !== 'boolean' ||
        Object.hasOwn(rsvps, String(row.eventId)) ||
        (d !== null && (!row.attending || !d || !validQty(d.adultQty) || !validQty(d.childQty) || !validQty(d.guestQty)))) {
      throw new Error('La respuesta de asistencia está incompleta.');
    }
    rsvps[String(row.eventId)] = { attending: row.attending, details: d };
  }
  return { memberLimit: data.memberLimit, rsvps };
}
function AttendanceForm({ eventTitle, memberLimit, details, attending, disabled, onSave, onCancel }: {
  eventTitle: string; memberLimit: number; details: AttendanceDetails | null; attending: boolean; disabled: boolean;
  onSave: (details: AttendanceDetails) => void; onCancel: () => void;
}) {
  // Una confirmación anterior sin detalle no permite deducir ninguna cantidad.
  const [adult, setAdult] = useState(details ? String(details.adultQty) : '');
  const [child, setChild] = useState(details ? String(details.childQty) : '');
  const [guest, setGuest] = useState(details ? String(details.guestQty) : '');
  const [error, setError] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const values = [adult, child, guest];
    if (values.some(v => !/^(0|[1-9]\d*)$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) > 4294967295)) {
      setError('Indica cantidades enteras no negativas en los tres campos.'); return;
    }
    const [adultQty, childQty, guestQty] = values.map(Number);
    if (adultQty + childQty + guestQty === 0) { setError('Indica al menos una persona.'); return; }
    if (adultQty + childQty > memberLimit) { setError('Adultos y niños familiares superan las personas registradas en tu familia.'); return; }
    setError(''); onSave({ adultQty, childQty, guestQty });
  };
  return <form className="pv-form" aria-label={`Asistencia para ${eventTitle}`} onSubmit={submit}>
    {attending && !details && <p className="pv-note">Asistencia anterior sin desglose: se desconocen las cantidades. Indícalas para actualizarla.</p>}
    {details && <p className="pv-note">Última declaración: {details.adultQty} adultos, {details.childQty} niños y {details.guestQty} invitados.</p>}
    <p className="pv-note">Adultos y niños son cantidades familiares declaradas, sin deducir edades. Su suma no puede superar las {memberLimit} personas registradas. Indica 0 cuando corresponda.</p>
    <div className="pv-form-grid">
      <label>Adultos familiares<input type="number" min="0" max={memberLimit} step="1" inputMode="numeric" required value={adult} disabled={disabled} onChange={e => setAdult(e.target.value)} /></label>
      <label>Niños familiares<input type="number" min="0" max={memberLimit} step="1" inputMode="numeric" required value={child} disabled={disabled} onChange={e => setChild(e.target.value)} /></label>
      <label>Invitados<input type="number" min="0" max="4294967295" step="1" inputMode="numeric" required value={guest} disabled={disabled} onChange={e => setGuest(e.target.value)} /></label>
    </div>
    {error && <Notice kind="error">{error}</Notice>}
    <p className="pv-note">Esta declaración no reserva una plaza ni acredita ningún pago.</p>
    <div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={disabled}>{attending ? 'Actualizar asistencia' : 'Confirmar asistencia'} <ArrowRight size={16} /></button>{attending && <button type="button" className="pv-btn pv-btn--secondary" disabled={disabled} onClick={onCancel}><Check size={16} /> Cancelar asistencia</button>}</div>
  </form>;
}

type ProofTarget = 'charge' | 'ticket_order';
type Proof = { id: string; original_name: string };
type ProofUncertainty = 'upload' | 'delete' | null;
function ProofUpload({ targetType, targetId, identity, canUpload, onSessionError }: {
  targetType: ProofTarget; targetId: number; identity: Identity; canUpload: boolean; onSessionError: (status: number, text: string) => void;
}) {
  const location = useLocation();
  const [proofs, setProofs] = useState<Proof[] | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<ProofUncertainty>(null);
  const [message, setMessage] = useState('');
  const [deleteAdvisory, setDeleteAdvisory] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [uploadBlocked, setUploadBlocked] = useState(true);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const active = useRef(false), generation = useRef(0), working = useRef(false), input = useRef<HTMLInputElement | null>(null);
  const canUploadRef = useRef(canUpload);
  useClientLayoutEffect(() => {
    canUploadRef.current = canUpload;
    if (!canUpload) { setFile(null); if (input.current) input.current.value = ''; }
  }, [canUpload]);
  const uploadKey = `transfer-proof-upload-pending:v1:${identity.userId}:${identity.familyId}:${targetType}:${targetId}`;
  const headers = { 'X-Expected-User-Id': String(identity.userId), 'X-Expected-Family-Id': String(identity.familyId) };
  const current = (request: number) => active.current && generation.current === request;
  const assertCurrent = (request: number) => { if (!current(request)) throw new ViewInvalidated(); };
  const verifySession = async (request: number) => {
    assertCurrent(request);
    const auth = await api('/api/auth/me', { cache: 'no-store' });
    assertCurrent(request);
    if (!auth.user || !auth.family) throw new ApiError(changedSession, 409);
    const actual = viewIdentity(auth.user, auth.family);
    if (actual.userId !== identity.userId || actual.familyId !== identity.familyId) throw new ApiError(changedSession, 409);
  };
  const readProofs = async (request: number) => {
    await verifySession(request);
    const data = await api(`/api/member/transfer-proof/v3?targetType=${targetType}&targetId=${targetId}`, { cache: 'no-store', headers });
    assertCurrent(request);
    if (data.ok !== true || data.targetType !== targetType || data.targetId !== targetId || !Array.isArray(data.proofs) ||
        data.proofs.some((p: Entity) => typeof p?.id !== 'string' || typeof p?.original_name !== 'string')) throw new Error('Respuesta de justificantes incompleta.');
    await verifySession(request);
    return data.proofs as Proof[];
  };
  const problem = (error: unknown, mutation: 'upload' | 'delete' | null, request: number, proofId?: string) => {
    if (!current(request) || error instanceof ViewInvalidated) return;
    if (error instanceof ApiError && [401, 403, 409].includes(error.status)) {
      const warning = mutation === 'upload' ? ' La subida podría haberse realizado; revisa los justificantes antes de repetirla.' :
        mutation === 'delete' ? ' El borrado podría haberse realizado; consulta con administración antes de repetirlo.' : '';
      onSessionError(error.status, `${error.message}${warning}`); return;
    }
    if (mutation === 'upload') {
      setUncertain('upload'); setProofs(null); setFile(null); if (input.current) input.current.value = '';
      setMessage('No se puede confirmar el resultado. Consulta la lista y revisa si aparece el archivo antes de repetir la subida.');
    } else if (mutation === 'delete') {
      setUncertain('delete'); setConfirmId(null);
      setDeleteAdvisory(`No se puede confirmar el resultado del borrado (referencia: ${proofId}). Consulta los justificantes y contacta con administración antes de repetirlo; la lista no confirma el borrado físico.`);
      setMessage('');
    } else setMessage(error instanceof Error ? error.message : 'No se pueden consultar los justificantes.');
  };
  const reload = async (review: ProofUncertainty = null) => {
    if (working.current || !active.current) return;
    const request = generation.current;
    working.current = true; setBusy(true);
    try {
      const rows = await readProofs(request); assertCurrent(request);
      setProofs(rows); setUncertain(null);
      setMessage(review === 'upload' ? 'Revisa la lista y contacta con administración. Una lista vacía no demuestra que la subida anterior no vaya a completarse.' :
        review === 'delete' ? 'Revisa la lista visible. Esta consulta no confirma si el borrado físico ha finalizado.' : '');
    } catch (error) { problem(error, null, request); }
    finally { if (current(request)) { working.current = false; setBusy(false); } }
  };
  // Invalidar en el commit, incluso si la misma instancia se reutiliza para otro objetivo o navegación.
  useClientLayoutEffect(() => {
    active.current = true; generation.current++; working.current = false;
    setProofs(null); setFile(null); setBusy(false); setUncertain(null); setMessage(''); setDeleteAdvisory(''); setConfirmId(null);
    try { setUploadBlocked(localStorage.getItem(uploadKey) !== null); setStorageUnavailable(false); }
    catch { setUploadBlocked(true); setStorageUnavailable(true); }
    if (input.current) input.current.value = '';
    return () => { active.current = false; generation.current++; working.current = false; };
  }, [targetType, targetId, identity.userId, identity.familyId, location.pathname, location.search, location.hash, location.key, uploadKey]);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      try {
        if (event.storageArea !== localStorage || (event.key !== uploadKey && event.key !== null)) return;
        // Una marca nueva bloquea; una eliminación externa no rehabilita esta vista.
        if (localStorage.getItem(uploadKey) !== null) setUploadBlocked(true);
      } catch { setUploadBlocked(true); setStorageUnavailable(true); }
    };
    window.addEventListener('storage', changed); return () => window.removeEventListener('storage', changed);
  }, [uploadKey]);
  useEffect(() => { void reload(); }, [targetType, targetId, identity.userId, identity.familyId, location.pathname, location.search, location.hash, location.key]);
  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (!canUploadRef.current || working.current || busy || uncertain || confirmId || uploadBlocked || storageUnavailable || !proofs || !file || !active.current) return;
    if (file.size < 1 || file.size > 8 * 1024 * 1024) { setMessage('El archivo debe tener entre 1 byte y 8 MiB.'); return; }
    const request = generation.current;
    working.current = true; setBusy(true); setMessage('');
    let sent = false;
    try {
      await verifySession(request);
      if (!canUploadRef.current) return;
      // Marcar antes del POST también protege si se cierra o recarga con la petición en curso.
      try {
        if (localStorage.getItem(uploadKey) !== null) { setUploadBlocked(true); setMessage('Hay una subida sin confirmar. Contacta con administración antes de volver a subir.'); return; }
        localStorage.setItem(uploadKey, 'pending'); setUploadBlocked(true);
      } catch { setStorageUnavailable(true); setUploadBlocked(true); setMessage('No se puede guardar la protección de la subida. No se ha enviado el archivo; contacta con administración.'); return; }
      sent = true;
      const result = await api('/api/member/transfer-proof/v3', { method: 'POST', cache: 'no-store', body: file,
        headers: { ...headers, 'Content-Type': 'application/octet-stream', 'X-Requested-With': 'XMLHttpRequest',
          'X-File-Name': encodeURIComponent(file.name), 'X-Proof-Target-Type': targetType, 'X-Proof-Target-Id': String(targetId) } });
      assertCurrent(request);
      if (typeof result.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(result.id)) throw new Error('Respuesta de justificante incompleta.');
      const rows = await readProofs(request);
      if (!rows.some(row => row.id === result.id)) throw new Error('No se pudo verificar el justificante.');
      assertCurrent(request);
      try { localStorage.removeItem(uploadKey); setUploadBlocked(false); }
      catch { setStorageUnavailable(true); throw new Error('No se puede confirmar la protección de la subida.'); }
      setProofs(rows); setFile(null); if (input.current) input.current.value = ''; setMessage('Justificante recibido para revisión. Su envío no acredita el pago.');
    } catch (error) { problem(error, sent ? 'upload' : null, request); }
    finally { if (current(request)) { working.current = false; setBusy(false); } }
  };
  const remove = async (proofId: string) => {
    if (working.current || busy || uncertain || !active.current || confirmId !== proofId || !proofs?.some(p => p.id === proofId)) return;
    const request = generation.current;
    working.current = true; setBusy(true); setMessage('');
    let sent = false;
    try {
      await verifySession(request);
      sent = true;
      // Origin es una cabecera restringida: el navegador la envía automáticamente para DELETE del mismo origen.
      let response: Response | null = null, data: ApiResponse | null = null;
      try {
        response = await fetch(`/api/member/transfer-proof/${encodeURIComponent(proofId)}`, { method: 'DELETE', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { ...headers, 'X-Requested-With': 'XMLHttpRequest' } });
        data = await response.json();
      } catch { /* El envío o su respuesta pueden haberse perdido. */ }
      assertCurrent(request);
      await verifySession(request);
      if (response && [401, 403, 409].includes(response.status)) throw new ApiError(typeof data?.error === 'string' ? data.error : changedSession, response.status);
      if (response?.status === 200 && data?.ok === true && data.id === proofId && data.purgePending === false) {
        setProofs(rows => rows?.filter(p => p.id !== proofId) ?? null); setConfirmId(null);
        setMessage('Justificante eliminado. El cargo o pedido y el estado del pago no han cambiado.');
      } else if (response?.status === 202 && data?.ok === true && data.id === proofId && data.purgePending === true) {
        setConfirmId(null); setUncertain('delete');
        setDeleteAdvisory(`La eliminación física aún está pendiente (referencia: ${proofId}). Consulta los justificantes y contacta con administración; la lista no confirma que la purga haya finalizado.`);
      } else {
        throw new Error('Resultado de borrado desconocido.');
      }
    } catch (error) { problem(error, sent ? 'delete' : null, request, proofId); }
    finally { if (current(request)) { working.current = false; setBusy(false); } }
  };
  return <div className="pv-ticket-box" style={{ minWidth: 0 }}>
    <strong>Justificante opcional</strong>{canUpload ? <p className="pv-note">PDF, JPEG o PNG, máximo 8 MiB. El envío no marca el importe como pagado; administración lo comprueba. Para reemplazar un archivo, elimina el anterior y sube el nuevo.</p> : <p className="pv-note">Puedes consultar y eliminar los justificantes existentes. No se admiten nuevas subidas para este cargo o pedido.</p>}
    <p className="pv-note">Las copias de seguridad o réplicas pueden conservar los archivos según su política de retención.</p>
    {proofs && (proofs.length ? <div><p className="pv-note">Justificantes enviados:</p><ul style={{ paddingLeft: '1.2em', minWidth: 0 }}>{proofs.map(p => <li key={p.id} style={{ marginTop: 10, overflowWrap: 'anywhere' }}>
      <span>{p.original_name}</span> <button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy || !!uncertain || !!confirmId} aria-label={`Eliminar justificante ${p.original_name}`} onClick={() => { setConfirmId(p.id); setMessage(''); }}><Trash2 size={15} /> Eliminar</button>
      {confirmId === p.id && <div role="group" aria-label={`Confirmar eliminación de ${p.original_name}`}><p className="pv-note"><strong>¿Eliminar {p.original_name}?</strong> Esta acción es irreversible. No elimina el cargo o pedido ni modifica su pago. Las copias de seguridad pueden conservar el archivo según su retención.</p><div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => void remove(p.id)}>{busy ? 'Eliminando…' : 'Confirmar eliminación'}</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => setConfirmId(null)}>Cancelar</button></div></div>}
    </li>)}</ul></div> : <p className="pv-note">No hay justificantes visibles para este cargo o pedido.</p>)}
    {deleteAdvisory && <p className="pv-note" role="status" style={{ overflowWrap: 'anywhere' }}>{deleteAdvisory}</p>}
    {uploadBlocked && <p className="pv-note" role="status">{storageUnavailable ? 'Este navegador no puede guardar la protección de la subida; no se permite enviar archivos. Contacta con administración.' : 'Hay una subida cuyo resultado no se ha confirmado. No vuelvas a subir desde este ni otro dispositivo; contacta con administración. Una lista vacía no demuestra que la subida anterior no vaya a completarse.'}</p>}
    {message && <p className="pv-note" role="status">{message}</p>}
    {(!proofs || uncertain || uploadBlocked) && <button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => void reload(uncertain)}>{busy ? 'Consultando…' : 'Consultar justificantes'}</button>}
    {canUpload && proofs && !uncertain && <form className="pv-form" onSubmit={upload}><label>Archivo del justificante<input ref={input} type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" disabled={busy || !!confirmId || uploadBlocked} onChange={e => setFile(e.target.files?.[0] || null)} /></label><button className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy || !!confirmId || uploadBlocked || !file}>{busy ? 'Enviando…' : 'Enviar justificante'}</button></form>}
  </div>;
}

type ManualIntent = { requestKey: string; adultQty: number; childQty: number; guestQty: number; expectedMemberPriceCents: number; expectedGuestPriceCents: number };
type ManualOrder = { id: number; eventId: number; requestKey: string; status: string; adultQty: number; childQty: number; guestQty: number; memberPriceCents: number; guestPriceCents: number; amountCents: number };
const validManualOrder = (v: any): v is ManualOrder => !!v && Number.isSafeInteger(v.id) && v.id > 0 && Number.isSafeInteger(v.eventId) && v.eventId > 0 &&
  typeof v.status === 'string' && typeof v.requestKey === 'string' && [v.adultQty, v.childQty, v.guestQty, v.memberPriceCents, v.guestPriceCents, v.amountCents].every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 4294967295);

// Los pedidos propios no dependen de que el evento siga publicado o admita compras.
function MemberOrders({ identity, events, revision, onSessionError }: { identity: Identity; events: Entity[]; revision: number; onSessionError: (status: number, text: string) => void }) {
  const location = useLocation();
  const [orders, setOrders] = useState<ManualOrder[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const request = useRef(0), active = useRef(false);
  useClientLayoutEffect(() => {
    active.current = true; request.current++;
    return () => { active.current = false; request.current++; };
  }, [identity.userId, identity.familyId, location.pathname, location.search, location.hash, location.key]);
  useEffect(() => {
    const token = ++request.current;
    const current = () => active.current && token === request.current;
    setLoading(true); setError('');
    void (async () => {
      try {
        const result = await familyApi('/api/member/events/orders/v3', identity);
        if (!current()) return;
        if (!Array.isArray(result.orders) || result.orders.some((row: unknown) => !validManualOrder(row))) throw new Error('Respuesta de pedidos incompleta.');
        const auth = await api('/api/auth/me', { cache: 'no-store' });
        if (!current()) return;
        if (!auth.user || !auth.family) throw new ApiError(changedSession, 409);
        const actual = viewIdentity(auth.user, auth.family);
        if (actual.userId !== identity.userId || actual.familyId !== identity.familyId) throw new ApiError(changedSession, 409);
        setOrders(result.orders);
      } catch (e) {
        if (!current()) return;
        if (e instanceof ApiError && [401, 403, 409].includes(e.status)) onSessionError(e.status, e.message);
        else setError('No se pueden consultar tus pedidos. Actualiza la lista o contacta con administración.');
      } finally { if (current()) setLoading(false); }
    })();
    return () => { if (request.current === token) request.current++; };
  }, [identity.userId, identity.familyId, location.pathname, location.search, location.hash, location.key, revision, refresh, onSessionError]);
  return <section className="pv-card pv-section-gap" aria-labelledby="member-orders-title">
    <div className="pv-card-head"><div><div className="pv-overline">TUS ENTRADAS</div><h2 id="member-orders-title">Mis pedidos por transferencia</h2></div></div>
    <p className="pv-note">Estos pedidos se muestran aunque el evento ya no esté publicado o no admita nuevas compras. Un pedido pendiente no acredita un pago.</p>
    <button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={loading} onClick={() => setRefresh(n => n + 1)}>{loading ? 'Consultando pedidos…' : 'Actualizar mis pedidos'}</button>
    {error && <p className="pv-note" role="alert">{error}</p>}
    {orders && !orders.length && <p className="pv-note">No hay pedidos por transferencia.</p>}
    {orders?.map(order => {
      const event = events.find(item => Number(item.id) === order.eventId);
      const title = typeof event?.title === 'string' && event.title.trim() ? event.title : `Evento #${order.eventId}`;
      return <div key={order.id} className="pv-payment-choice"><strong>Pedido #{order.id} · {order.status === 'paid' ? 'Pago verificado' : order.status === 'pending' ? 'Pendiente de verificación' : statusText(order.status)}</strong>
        <p>{title} · {order.adultQty} adultos familiares, {order.childQty} niños familiares, {order.guestQty} invitados · {money(order.amountCents)}</p>
        {order.status === 'pending' && <p>Transferencia a ES22 0081 0265 9800 0147 6850. Concepto: pedido #{order.id}, {title} y nombre del titular o dirección. Importe: {money(order.amountCents)}. Administración debe verificarlo.</p>}
        <ProofUpload key={`${identity.userId}:${identity.familyId}:${order.id}`} targetType="ticket_order" targetId={order.id} identity={identity} canUpload={order.status === 'pending'} onSessionError={onSessionError} />
      </div>;
    })}
  </section>;
}
function ManualOrders({ eventId, title, identity, memberLimit, memberBooked, memberPrice, guestPrice, canOrder, onSessionError, onOrdersChanged }: {
  eventId: number; title: string; identity: Identity; memberLimit: number; memberBooked: number; memberPrice: number; guestPrice: number;
  canOrder: boolean; onSessionError: (status: number, text: string) => void; onOrdersChanged: () => void;
}) {
  const [orders, setOrders] = useState<ManualOrder[] | null>(null);
  const [intent, setIntent] = useState<ManualIntent | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [adult, setAdult] = useState(''); const [child, setChild] = useState(''); const [guest, setGuest] = useState('');
  const [accepted, setAccepted] = useState(false); const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  const alive = useRef(true), working = useRef(false);
  const storageKey = `event-manual-order:${identity.userId}:${identity.familyId}:${eventId}`;
  const validNumber = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 4294967295;
  const previewValues = [adult, child, guest];
  const preview = previewValues.every(v => /^(0|[1-9]\d*)$/.test(v) && validNumber(Number(v)))
    ? (Number(adult) + Number(child)) * memberPrice + Number(guest) * guestPrice : null;
  const validIntent = (v: any): v is ManualIntent => !!v && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v.requestKey) &&
    [v.adultQty, v.childQty, v.guestQty, v.expectedMemberPriceCents, v.expectedGuestPriceCents].every(validNumber);
  const readOrders = async () => {
    const data = await familyApi('/api/member/events/orders/v3', identity);
    if (!alive.current) throw new ViewInvalidated();
    if (!Array.isArray(data.orders) || data.orders.some((order: unknown) => !validManualOrder(order))) throw new Error('Respuesta de pedidos incompleta.');
    return (data.orders as ManualOrder[]).filter(order => order.eventId === eventId);
  };
  const matches = (order: ManualOrder, draft: ManualIntent) => order.requestKey === draft.requestKey && order.adultQty === draft.adultQty && order.childQty === draft.childQty && order.guestQty === draft.guestQty &&
    order.memberPriceCents === draft.expectedMemberPriceCents && order.guestPriceCents === draft.expectedGuestPriceCents && order.amountCents === (draft.adultQty + draft.childQty) * draft.expectedMemberPriceCents + draft.guestQty * draft.expectedGuestPriceCents;
  const reload = async () => {
    if (working.current) return;
    working.current = true; setBusy(true);
    try {
      const rows = await readOrders();
      if (!alive.current) return;
      setOrders(rows);
      const stored = sessionStorage.getItem(storageKey);
      if (stored) {
        const draft: unknown = JSON.parse(stored);
        if (!validIntent(draft)) { setStorageError(true); setMessage('Hay un pedido pendiente de reconciliación. Contacta con la asociación antes de crear otro.'); }
        else if (rows.some(order => matches(order, draft))) { sessionStorage.removeItem(storageKey); setIntent(null); setMessage('Pedido anterior localizado. Consulta su estado antes de pagar.'); }
        else { setIntent(draft); setMessage('Hay una solicitud cuyo resultado se desconoce. Solo puedes reintentar exactamente la misma solicitud.'); }
      }
    } catch (error) {
      if (!alive.current || error instanceof ViewInvalidated) return;
      if (error instanceof ApiError && [401, 403, 409].includes(error.status)) onSessionError(error.status, error.message);
      else setMessage('No se pueden consultar los pedidos. No crees otro hasta poder revisar su estado.');
    } finally { working.current = false; if (alive.current) setBusy(false); }
  };
  useEffect(() => { alive.current = true; void reload(); return () => { alive.current = false; }; }, [eventId, identity.userId, identity.familyId]);
  const sendOrder = async (draft: ManualIntent) => {
    if (working.current || !alive.current) return;
    working.current = true; setBusy(true); setMessage('');
    let sent = false;
    try {
      // Guardar ANTES de enviar permite repetir la misma clave después de una respuesta perdida.
      sessionStorage.setItem(storageKey, JSON.stringify(draft)); setIntent(draft);
      sent = true;
      const data = await familyApi(`/api/member/events/${eventId}/orders/manual/v3`, identity, send('POST', draft));
      if (!alive.current) throw new ViewInvalidated();
      if (!validManualOrder(data.order) || data.order.eventId !== eventId || !matches(data.order, draft)) throw new Error('Respuesta de pedido incompleta.');
      const rows = await readOrders();
      if (!rows.some(order => order.id === data.order.id && matches(order, draft))) throw new Error('No se pudo comprobar el pedido.');
      sessionStorage.removeItem(storageKey); setIntent(null); setOrders(rows); setAccepted(false);
      setAdult(''); setChild(''); setGuest(''); setMessage('Pedido registrado y pendiente de verificación. Su registro no acredita un pago.');
    } catch (error) {
      if (!alive.current || error instanceof ViewInvalidated) return;
      if (!sent) { setStorageError(true); setMessage('No se puede guardar la clave de recuperación. No se ha enviado el pedido.'); return; }
      if (error instanceof ApiError && [400, 422].includes(error.status)) {
        try { sessionStorage.removeItem(storageKey); setIntent(null); } catch { setStorageError(true); }
        setMessage(error.message);
      } else if (error instanceof ApiError && [401, 403, 409].includes(error.status)) onSessionError(error.status, `${error.message} El pedido podría existir; revisa su estado antes de repetirlo.`);
      else setMessage('Resultado incierto. Revisa tus pedidos o reintenta únicamente esta misma solicitud. No transfieras hasta comprobarla.');
    } finally { working.current = false; if (alive.current) { setBusy(false); if (sent) onOrdersChanged(); } }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (working.current || busy || intent || storageError || !orders || !canOrder || !accepted) return;
    const raw = [adult, child, guest];
    if (raw.some(v => !/^(0|[1-9]\d*)$/.test(v) || !validNumber(Number(v)))) { setMessage('Indica cantidades enteras no negativas en los tres campos.'); return; }
    const [adultQty, childQty, guestQty] = raw.map(Number);
    if (adultQty + childQty + guestQty < 1 || adultQty + childQty + memberBooked > memberLimit) { setMessage('Indica al menos una entrada y respeta el límite familiar acumulado.'); return; }
    const amount = (adultQty + childQty) * memberPrice + guestQty * guestPrice;
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > 4294967295) { setMessage('El importe no permite un pedido por transferencia; consulta con administración.'); return; }
    if (typeof crypto?.randomUUID !== 'function') { setStorageError(true); setMessage('Este navegador no puede crear una solicitud segura.'); return; }
    void sendOrder({ requestKey: crypto.randomUUID(), adultQty, childQty, guestQty, expectedMemberPriceCents: memberPrice, expectedGuestPriceCents: guestPrice });
  };
  return <div className="pv-ticket-box"><div className="pv-ticket-title"><Ticket size={19} /><strong>Pedido por transferencia</strong></div>
    <p className="pv-note">El pedido pendiente ocupa aforo y no caduca automáticamente. Contacta con administración si necesitas gestionarlo. No es un pago verificado.</p>
    {message && <p className="pv-note" role="status">{message}</p>}
    {!orders && <button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => void reload()}>{busy ? 'Consultando…' : 'Consultar pedidos'}</button>}
    {orders && <button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => { void reload(); onOrdersChanged(); }}>Actualizar pedidos</button>}
    {intent && <button type="button" className="pv-btn pv-btn--secondary" disabled={busy} onClick={() => void sendOrder(intent)}>Reintentar la misma solicitud</button>}
    {orders && !intent && !storageError && canOrder && !orders.some(order => order.status === 'pending') && <form className="pv-form" onSubmit={submit} aria-label={`Pedido para ${title}`}>
      <p className="pv-note">Precio por adulto o niño familiar: {money(memberPrice)}; por invitado: {money(guestPrice)}. No se deducen edades. Disponible para familiares: {Math.max(0, memberLimit - memberBooked)}.</p>
      <div className="pv-form-grid"><label>Adultos familiares<input type="number" min="0" step="1" required value={adult} disabled={busy} onChange={e => setAdult(e.target.value)} /></label><label>Niños familiares<input type="number" min="0" step="1" required value={child} disabled={busy} onChange={e => setChild(e.target.value)} /></label><label>Invitados<input type="number" min="0" step="1" required value={guest} disabled={busy} onChange={e => setGuest(e.target.value)} /></label></div>
      {preview !== null && Number.isSafeInteger(preview) && preview <= 4294967295 && <p className="pv-note">Importe calculado: <strong>{money(preview)}</strong>. El servidor volverá a comprobar precios, límites y aforo.</p>}
      <label className="pv-checkbox"><input type="checkbox" checked={accepted} disabled={busy} onChange={e => setAccepted(e.target.checked)} /><span>Entiendo que el pedido ocupará aforo sin caducidad automática y quedará pendiente de verificación; no realiza ningún pago.</span></label>
      <button className="pv-btn pv-btn--primary" disabled={busy || !accepted}>{busy ? 'Registrando…' : 'Solicitar pedido por transferencia'}</button>
    </form>}
    {orders?.some(order => order.status === 'pending') && <p className="pv-note">Ya tienes un pedido pendiente para este evento. Contacta con administración para gestionarlo.</p>}
  </div>;
}

type RegistrationDetails = { registrationVersion: null; comments: null; secondAssociate: null } | {
  registrationVersion: 2; comments: string;
  secondAssociate: { enabled: boolean; memberId: number | null; name: string | null; surname: string | null; phone: string | null; email: string | null; birthDate: string | null };
};
function registrationDetails(data: ApiResponse): RegistrationDetails {
  if (data.ok !== true) throw new Error('La respuesta de datos del alta está incompleta.');
  if (data.registrationVersion === null && data.comments === null && data.secondAssociate === null) return data as RegistrationDetails;
  const second = data.secondAssociate;
  const fields = ['name', 'surname', 'phone', 'email'];
  const valid = data.registrationVersion === 2 && typeof data.comments === 'string' && second && typeof second === 'object' && typeof second.enabled === 'boolean' &&
    ((!second.enabled && second.memberId === null && fields.every(key => second[key] === '') && second.birthDate === null) ||
     (second.enabled && second.memberId === null && fields.every(key => second[key] === null) && second.birthDate === null) ||
     (second.enabled && Number.isSafeInteger(second.memberId) && second.memberId > 0 && fields.every(key => typeof second[key] === 'string') && (typeof second.birthDate === 'string' || second.birthDate === null)));
  if (!valid) throw new Error('La respuesta de datos del alta está incompleta.');
  return data as RegistrationDetails;
}
function RegistrationDetailsView({ details }: { details: RegistrationDetails }) {
  if (details.registrationVersion === null) return <p className="pv-card-copy">Alta anterior: no hay datos de alta v2 registrados. Se desconoce si se indicaron comentarios o un segundo asociado.</p>;
  const second = details.secondAssociate;
  return <div>
    <h3>Comentarios del alta</h3>
    {details.comments === '' ? <p className="pv-note">No se indicaron comentarios.</p> : <p className="pv-card-copy" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{details.comments}</p>}
    <h3>Segundo asociado</h3>
    {!second.enabled ? <p className="pv-note">En el alta se indicó que no había segundo asociado.</p> : second.memberId === null ? <p className="pv-note">Se declaró un segundo asociado, pero su miembro fue eliminado. Los datos de contacto ya no están disponibles.</p> : <>
      <p className="pv-note">Datos de contacto declarados en el alta. La fecha de nacimiento corresponde al dato actual del miembro.</p>
      <div className="pv-list">
        <div className="pv-list-row"><div><strong>Nombre</strong><small>{second.name?.trim() ? second.name : 'No indicado'}</small></div></div>
        <div className="pv-list-row"><div><strong>Apellidos</strong><small>{second.surname?.trim() ? second.surname : 'No indicados'}</small></div></div>
        <div className="pv-list-row"><div><strong>Teléfono</strong><small>{second.phone?.trim() ? second.phone : 'No indicado'}</small></div></div>
        <div className="pv-list-row"><div><strong>Correo electrónico</strong><small>{second.email?.trim() ? second.email : 'No indicado'}</small></div></div>
        <div className="pv-list-row"><div><strong>Fecha de nacimiento</strong><small>{birthDateText(second.birthDate)}</small></div></div>
      </div>
    </>}
  </div>;
}


function TransferDetails() {
  return <section className="pv-payment-choice" aria-labelledby="member-transfer-title">
    <h3 id="member-transfer-title">Pago manual por transferencia</h3>
    <p style={{ color: '#3d5b4e' }}>2026 está exento: no hay cuota que pagar por ese año. La cuota es de 20 € por familia y año desde el 1 de enero de 2027. Antes de transferir, comprueba tus cargos y, si tienes dudas, contacta con la asociación.</p>
    <dl className="pv-list" style={{ margin: '12px 0' }}>
      <div className="pv-list-row" style={{ display: 'block' }}><dt><strong>IBAN</strong></dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>ES22 0081 0265 9800 0147 6850</dd></div>
      <div className="pv-list-row" style={{ display: 'block' }}><dt><strong>Titular</strong></dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>Asociación de Vecinos Vega de San Juan</dd></div>
      <div className="pv-list-row" style={{ display: 'block' }}><dt><strong>Concepto</strong></dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>Nombre del titular o dirección de la vivienda</dd></div>
      <div className="pv-list-row" style={{ display: 'block' }}><dt><strong>Importe</strong></dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>20 € por familia y año desde el 1 de enero de 2027</dd></div>
    </dl>
    <p style={{ color: '#3d5b4e' }}>La transferencia no se marca como pagada automáticamente: administración la verifica y la registra.</p>
    <p style={{ color: '#3d5b4e' }}>Para solicitar el cambio a pago manual o resolver dudas, contacta con la asociación.</p>
    <Link className="pv-text-link" to="/contacto">Contactar <ArrowRight size={15} /></Link>
  </section>;
}

export default function MemberArea() {
  const location = useLocation();
  const [user, setUser] = useState<Entity | null>(null);
  const [summary, setSummary] = useState<Entity | null>(null);
  const [events, setEvents] = useState<Entity[]>([]);
  const [eventsError, setEventsError] = useState('');
  const [loading, setLoading] = useState(true);
  const [gate, setGate] = useState<{ status: number; message: string; requireReload?: boolean } | null>(null);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [memberName, setMemberName] = useState('');
  const [relationship, setRelationship] = useState('');
  const [memberBirthDate, setMemberBirthDate] = useState('');
  const [birthDateEdit, setBirthDateEdit] = useState<{ id: string; name: string; birthDate: string } | null>(null);
  const [profile, setProfile] = useState({ name: '', email: '', phone: '', address: '' });
  const [consent, setConsent] = useState(false);
  const [testCardStatus, setTestCardStatus] = useState<{ consentText: string; consentVersion: string } | null>(null);
  const [registration, setRegistration] = useState<{ key: string; details: RegistrationDetails | null; error: string } | null>(null);
  const [registrationRefresh, setRegistrationRefresh] = useState(0);
  const [attendance, setAttendance] = useState<Attendance | null>(null);
  const [attendanceError, setAttendanceError] = useState('');
  const [ordersRevision, setOrdersRevision] = useState(0);
  const attendanceRequest = useRef(0);
  const rsvpSubmitting = useRef(false);
  const registrationRequest = useRef(0);
  const viewRequest = useRef(0);
  const pendingFamilyMutations = useRef(0);
  const cardRequest = useRef(0);
  const cardReady = useRef<{ request: number; view: number; identity: Identity } | null>(null);
  const viewActive = useRef(Boolean(user && summary?.family && !gate && !loading));
  const registrationKey = `${String(user?.id ?? '')}:${String(summary?.family?.id ?? '')}`;

  const invalidateView = useCallback((status: number, text: string) => {
    viewActive.current = false;
    viewRequest.current++; registrationRequest.current++; cardRequest.current++; attendanceRequest.current++; cardReady.current = null;
    setTestCardStatus(null); setConsent(false);
    setRegistration(null); setSummary(null); setUser(null); setEvents([]); setAttendance(null); setAttendanceError(''); setBirthDateEdit(null);
    setMemberName(''); setRelationship(''); setMemberBirthDate(''); setMessage(null); setBusy('');
    setProfile({ name: '', email: '', phone: '', address: '' });
    setLoading(false);
    const warning = pendingFamilyMutations.current && !text.includes(uncertainFamilyMutation) ? ` ${uncertainFamilyMutation}` : '';
    setGate({ status, message: text + warning, requireReload: status !== 401 });
  }, []);
  const handleError = useCallback((error: unknown) => {
    const err = error instanceof Error ? error : new Error('Se ha producido un error inesperado.');
    if (error instanceof ApiError && [401, 403, 409].includes(error.status)) invalidateView(error.status, err.message || changedSession);
    else setMessage({ kind: 'error', text: err.message });
  }, [invalidateView]);
  const load = useCallback(async () => {
    const request = ++viewRequest.current;
    viewActive.current = false;
    cardRequest.current++; cardReady.current = null; setTestCardStatus(null); setConsent(false);
    registrationRequest.current++; setRegistration(null); setUser(null); setSummary(null); setEvents([]); setLoading(true); setGate(null); setEventsError('');
    try {
      const auth = await api('/api/auth/me');
      if (!auth.user) throw new ApiError('Inicia sesión para continuar.', 401);
      if (!auth.family) throw new ApiError(changedSession, 409);
      const identity = viewIdentity(auth.user, auth.family);
      const result = await familyApi('/api/member/summary/v2', identity);
      checkSummary(result, identity);
      if (viewRequest.current !== request) return;
      viewActive.current = true;
      setUser(auth.user); setSummary(result);
      setProfile({ name: String(value(auth.user, 'name') || ''), email: String(value(auth.user, 'email') || ''), phone: String(value(result.family, 'phone') || ''), address: String(value(result.family, 'address') || '') });
      try { const eventResult = await familyApi('/api/member/events/v2', identity); if (!Array.isArray(eventResult.events)) throw new ApiError('La respuesta de eventos está incompleta.', 0); if (viewRequest.current === request) setEvents(eventResult.events); }
      catch (e) { if (e instanceof ApiError && [401, 403, 409].includes(e.status)) throw e; if (viewRequest.current === request) setEventsError(e instanceof Error ? e.message : 'No se han podido cargar los eventos.'); }
    } catch (e) {
      if (viewRequest.current === request) {
        const err = e instanceof Error ? e : new Error('No se ha podido cargar el área de socios.');
        const status = e instanceof ApiError ? e.status : 0;
        invalidateView(status, err.message);
      }
    } finally { if (viewRequest.current === request) setLoading(false); }
  }, [invalidateView]);
  useEffect(() => { void load(); return () => { viewActive.current = false; viewRequest.current++; registrationRequest.current++; cardRequest.current++; cardReady.current = null; }; }, [load]);
  useEffect(() => { setMessage(null); setBirthDateEdit(null); }, [location.pathname]);
  useEffect(() => {
    const request = ++attendanceRequest.current, view = viewRequest.current;
    setAttendance(null); setAttendanceError('');
    if (location.pathname.replace(/\/$/, '') === '/socios/eventos' && !loading && !gate && user && summary?.family && viewActive.current) {
      let identity: Identity;
      try { identity = viewIdentity(user, summary.family); }
      catch (error) { handleError(error); return; }
      void familyApi('/api/member/events/rsvps/v3', identity).then(data => {
        const parsed = parseAttendance(data);
        if (attendanceRequest.current === request && viewRequest.current === view) setAttendance(parsed);
      }).catch(error => {
        if (attendanceRequest.current !== request || viewRequest.current !== view) return;
        if (error instanceof ApiError && [401, 403, 409].includes(error.status)) handleError(error);
        else setAttendanceError(error instanceof Error ? error.message : 'No se han podido cargar los detalles de asistencia.');
      });
    }
    return () => { if (attendanceRequest.current === request) attendanceRequest.current++; };
  }, [location.pathname, loading, gate, user?.id, user?.familyId, summary?.family?.id, handleError]);
  // Invalidar en el commit, antes de que una respuesta pueda navegar desde la vista anterior.
  useClientLayoutEffect(() => {
    cardRequest.current++; cardReady.current = null;
    setTestCardStatus(null); setConsent(false);
    setBusy(previous => previous === 'setup' ? '' : previous);
    return () => { cardRequest.current++; cardReady.current = null; };
  }, [location.pathname, location.search, location.hash, location.key, loading, gate, user?.id, user?.familyId, summary?.family?.id]);
  const assertCardView = (request: number, view: number) => {
    if (!viewActive.current || cardRequest.current !== request || viewRequest.current !== view) throw new ViewInvalidated();
  };
  const checkCardSession = async (identity: Identity, request: number, view: number) => {
    assertCardView(request, view);
    const auth = await api('/api/auth/me', { cache: 'no-store' });
    assertCardView(request, view);
    if (!auth.user || !auth.family) throw new ApiError(changedSession, 409);
    const actual = viewIdentity(auth.user, auth.family);
    if (actual.userId !== identity.userId || actual.familyId !== identity.familyId) throw new ApiError(changedSession, 409);
  };
  useEffect(() => {
    if (location.pathname.replace(/\/$/, '') !== '/socios/cuotas' || loading || gate || !user || !summary?.family || !viewActive.current) return;
    const request = cardRequest.current, view = viewRequest.current;
    let identity: Identity;
    try { identity = viewIdentity(user, summary.family); }
    catch (error) { handleError(error); return; }
    void (async () => {
      try {
        await checkCardSession(identity, request, view);
        const result = await api('/api/member/card/status', { cache: 'no-store' });
        assertCardView(request, view);
        // El endpoint heredado no devuelve identidad: contrastar también al recibirlo.
        await checkCardSession(identity, request, view);
        if (result.enabledTest === true && typeof result.consentText === 'string' && result.consentText.trim() && typeof result.consentVersion === 'string' && result.consentVersion.trim()) {
          cardReady.current = { request, view, identity };
          setTestCardStatus({ consentText: result.consentText, consentVersion: result.consentVersion });
        }
      } catch (error) {
        if (cardRequest.current !== request || viewRequest.current !== view || !viewActive.current || error instanceof ViewInvalidated) return;
        if (error instanceof ApiError && [401, 403, 409].includes(error.status)) handleError(error);
        // Estado opcional: cualquier otro fallo mantiene la prueba deshabilitada.
      }
    })();
  }, [location.pathname, location.search, location.hash, location.key, loading, gate, user?.id, user?.familyId, summary?.family?.id, handleError]);
  useEffect(() => {
    const request = ++registrationRequest.current;
    setRegistration(null);
    if (location.pathname.replace(/\/$/, '') === '/socios/familia' && !loading && !gate && user && summary?.family) {
      setRegistration({ key: registrationKey, details: null, error: '' });
      let identity: Identity;
      try { identity = viewIdentity(user, summary.family); }
      catch (error) { handleError(error); return; }
      void familyApi('/api/member/registration-details/v2', identity).then(data => {
        const details = registrationDetails(data);
        if (registrationRequest.current === request) setRegistration({ key: registrationKey, details, error: '' });
      }).catch(error => {
        if (registrationRequest.current !== request) return;
        if (error instanceof ApiError && [401, 403, 409].includes(error.status)) handleError(error);
        else setRegistration({ key: registrationKey, details: null, error: error instanceof Error ? error.message : 'No se han podido cargar los datos del alta.' });
      });
    }
    return () => { if (registrationRequest.current === request) registrationRequest.current++; };
  }, [location.pathname, loading, gate, user?.id, user?.familyId, summary?.family?.id, registrationRefresh, handleError]);
  const invalidateRegistration = () => { registrationRequest.current++; setRegistration(null); };
  const refreshRegistration = () => setRegistrationRefresh(previous => previous + 1);
  const refreshSummary = async () => {
    if (!user || !summary?.family) throw new ApiError(changedSession, 409);
    const identity = viewIdentity(user, summary.family), request = viewRequest.current;
    const data = await familyApi('/api/member/summary/v2', identity);
    checkSummary(data, identity);
    if (viewRequest.current !== request) throw new ViewInvalidated();
    setSummary(data); return data;
  };
  const refreshEvents = async () => {
    if (!user || !summary?.family) throw new ApiError(changedSession, 409);
    const request = viewRequest.current, attendanceRead = ++attendanceRequest.current, identity = viewIdentity(user, summary.family);
    const data = await familyApi('/api/member/events/v2', identity);
    if (viewRequest.current !== request || attendanceRequest.current !== attendanceRead || !viewActive.current) throw new ViewInvalidated();
    if (!Array.isArray(data.events)) throw new Error('La respuesta de eventos está incompleta.');
    const details = parseAttendance(await familyApi('/api/member/events/rsvps/v3', identity));
    if (viewRequest.current !== request) throw new ViewInvalidated();
    if (attendanceRequest.current !== attendanceRead) throw new ViewInvalidated();
    setEvents(data.events); setEventsError(''); setAttendance(details); setAttendanceError('');
    return { events: data.events as Entity[], attendance: details };
  };
  const run = async (key: string, action: () => Promise<unknown>, success?: string) => {
    const request = viewRequest.current;
    setBusy(key); setMessage(null);
    try { await action(); if (viewRequest.current === request && success) setMessage({ kind: 'success', text: success }); }
    catch (e) { if (viewRequest.current === request && !(e instanceof ViewInvalidated)) handleError(e); }
    finally { if (viewRequest.current === request) setBusy(''); }
  };
  const mutateMember = async (path: string, options: RequestInit, confirm: (result: ApiResponse, identity: Identity) => Promise<void>) => {
    if (!viewActive.current) throw new ViewInvalidated();
    const request = viewRequest.current;
    pendingFamilyMutations.current++;
    try {
      if (!user || !summary?.family) throw new ApiError(changedSession, 409);
      const identity = viewIdentity(user, summary.family);
      const result = await familyApi(path, identity, options);
      if (viewRequest.current !== request) throw new ViewInvalidated();
      await confirm(result, identity);
      if (viewRequest.current !== request) throw new ViewInvalidated();
    } catch (error) {
      if (error instanceof ViewInvalidated || viewRequest.current !== request) throw new ViewInvalidated();
      if (error instanceof ApiError && [401, 403, 409].includes(error.status)) invalidateView(error.status, `${error.message} ${uncertainFamilyMutation}`);
      else invalidateView(0, uncertainFamilyMutation);
      throw new ViewInvalidated();
    } finally { pendingFamilyMutations.current--; }
  };
  const mutateFamily = async (path: string, options: RequestInit, confirm?: (result: ApiResponse, fresh: ApiResponse) => void) => {
    invalidateRegistration();
    await mutateMember(path, options, async result => {
      const fresh = await refreshSummary();
      confirm?.(result, fresh);
      setBirthDateEdit(null);
      refreshRegistration();
    });
  };
  const family: Entity = summary?.family || {};
  const members: Entity[] = Array.isArray(summary?.members) ? summary!.members : [];
  const charges: Entity[] = Array.isArray(summary?.charges) ? summary!.charges : [];
  const payments: Entity[] = Array.isArray(summary?.payments) ? summary!.payments : [];
  const historicalStanding: Entity[] = Array.isArray(summary?.historicalStanding) ? summary!.historicalStanding : [];
  const showHistorical2025 = historicalStanding.some(entry => Number(entry.year) === 2025 && entry.status === 'current') && !charges.some(charge => Number(charge.year) === 2025);
  const pendingCharges = charges.filter(c => c.status === 'pending');
  const currentYear = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric' }).format(new Date()));
  const missingCurrentAnnual = family.status === 'active' && currentYear >= 2027 && !charges.some(charge => Number(charge.year) === currentYear && charge.kind === 'annual');
  const overall = missingCurrentAnnual ? (pendingCharges.length ? 'Cargos pendientes · cuota anual pendiente de comprobar' : 'Pendiente de comprobar') : pendingCharges.length ? 'Tienes cargos pendientes' : charges.length === 0 ? 'Sin cargos registrados' : charges.every(c => ['paid', 'exempt'].includes(c.status)) ? 'Al corriente según tus cargos' : 'Consulta tus cargos';
  const path = location.pathname.replace(/\/$/, '') || '/socios';
  const nextEvent = useMemo(() => events.find(event => !eventHasPassed(value(event, 'startsAt', 'starts_at'))), [events]);
  const logout = () => { invalidateView(401, 'Inicia sesión para continuar.'); void run('logout', async () => { await api('/api/auth/logout', send('POST')); }); };
  if (loading) return <div className="pv-loading" role="status"><LoaderCircle className="pv-spin" size={27} /><span>Preparando tu espacio…</span></div>;
  if (gate || !user) return <Gate status={gate?.status || 0} error={gate?.message || 'No se ha podido cargar tu espacio.'} retry={load} requireReload={gate?.requireReload} />;

  const addMember = (e: FormEvent) => {
    e.preventDefault();
    if (memberBirthDate && !validBirthDateInput(memberBirthDate)) { setMessage({ kind: 'error', text: 'Introduce una fecha de nacimiento válida (AAAA-MM-DD).' }); return; }
    void run('add-member', async () => {
      await mutateFamily('/api/member/members/v2', send('POST', { name: memberName.trim(), relationship: relationship.trim(), ...(memberBirthDate ? { birthDate: memberBirthDate } : {}) }), (result, data) => {
        const added = result.member?.id == null ? undefined : data.members.find((member: Entity) => String(member.id) === String(result.member.id));
        if (!added || (memberBirthDate && added.birth_date !== memberBirthDate)) throw new Error('No se pudo confirmar el alta.');
      });
      setMemberName(''); setRelationship(''); setMemberBirthDate('');
    }, 'Persona añadida a tu unidad familiar.');
  };
  const updateBirthDate = (id: string, birthDate: string | null) => void run(`birth-date-${id}`, async () => {
    await mutateFamily(`/api/member/members/${encodeURIComponent(id)}/birth-date/v2`, send('PUT', { birthDate }), (_result, data) => {
      const updated = data.members.find((member: Entity) => String(member.id) === id);
      if (!updated || !Object.prototype.hasOwnProperty.call(updated, 'birth_date') || updated.birth_date !== birthDate) throw new Error('La solicitud se ha realizado, pero no se ha podido confirmar la fecha. Revisa la lista antes de repetirla.');
    });
  }, birthDate === null ? 'Fecha de nacimiento eliminada.' : 'Fecha de nacimiento actualizada.');
  const saveBirthDate = (e: FormEvent) => {
    e.preventDefault();
    if (!birthDateEdit) return;
    if (!validBirthDateInput(birthDateEdit.birthDate)) { setMessage({ kind: 'error', text: 'Introduce una fecha de nacimiento válida (AAAA-MM-DD).' }); return; }
    updateBirthDate(birthDateEdit.id, birthDateEdit.birthDate);
  };
  const saveProfile = (e: FormEvent) => {
    e.preventDefault();
    const submitted = { ...profile };
    void run('profile', async () => {
      await mutateMember('/api/member/profile/v2', send('PUT', submitted), async (result, identity) => {
        const updated = result.user;
        if (!updated || updated.id !== identity.userId || updated.familyId !== identity.familyId ||
            typeof updated.role !== 'string' || updated.name !== submitted.name.trim() || updated.email !== submitted.email.trim().toLowerCase()) throw new Error('No se pudo confirmar el perfil.');
        const fresh = await refreshSummary();
        if (fresh.family.phone !== submitted.phone.trim() || fresh.family.address !== submitted.address.trim()) throw new Error('No se pudieron confirmar los datos de la vivienda.');
        setUser(updated);
        setProfile({ name: updated.name, email: updated.email, phone: fresh.family.phone, address: fresh.family.address });
      });
    }, 'Tus datos se han actualizado.');
  };
  const updateRsvp = (id: string, details: AttendanceDetails | null) => {
    if (rsvpSubmitting.current || !viewActive.current) return;
    rsvpSubmitting.current = true;
    void run(`rsvp-${id}`, async () => {
      const request = viewRequest.current;
      pendingFamilyMutations.current++;
      try {
        const identity = viewIdentity(user, family), attending = details !== null;
        const result = await familyApi(`/api/member/events/${encodeURIComponent(id)}/rsvp/v3`, identity, send('POST', attending ? { attending, ...details } : { attending }));
        if (viewRequest.current !== request) throw new ViewInvalidated();
        if (result.attending !== attending || JSON.stringify(result.details) !== JSON.stringify(details)) throw new Error('No se pudo confirmar la declaración.');
        const fresh = await refreshEvents();
        const row = fresh.attendance.rsvps[id];
        if (fresh.events.filter(event => String(event.id) === id).length !== 1 || !row || row.attending !== attending || JSON.stringify(row.details) !== JSON.stringify(details)) throw new Error('No se pudo confirmar la declaración.');
      } catch (error) {
        if (error instanceof ViewInvalidated || viewRequest.current !== request) throw new ViewInvalidated();
        // 400/422 son rechazos explícitos antes de escribir; otros fallos podrían
        // haber sucedido después del COMMIT o durante la lectura de confirmación.
        if (error instanceof ApiError && [400, 422].includes(error.status)) throw error;
        if (error instanceof ApiError && [401, 403, 409].includes(error.status)) invalidateView(error.status, `${error.message} ${uncertainFamilyMutation}`);
        else invalidateView(0, uncertainFamilyMutation);
        throw new ViewInvalidated();
      } finally { pendingFamilyMutations.current--; }
    }, details ? 'Declaración de asistencia guardada. No reserva plaza ni acredita un pago.' : 'Declaración de asistencia cancelada.').finally(() => { rsvpSubmitting.current = false; });
  };
  const startTestSetup = () => {
    if (!consent || !testCardStatus || family.status !== 'active') return;
    const request = cardRequest.current, view = viewRequest.current, ready = cardReady.current;
    let identity: Identity;
    try { identity = viewIdentity(user, family); }
    catch (error) { handleError(error); return; }
    if (!ready || ready.request !== request || ready.view !== view || ready.identity.userId !== identity.userId || ready.identity.familyId !== identity.familyId || !viewActive.current) return;
    setBusy('setup'); setMessage(null);
    void (async () => {
      try {
        await checkCardSession(identity, request, view);
        const result = await api('/api/member/card/setup', send('POST', { consent: true, consentVersion: testCardStatus.consentVersion }));
        assertCardView(request, view);
        await checkCardSession(identity, request, view);
        assertCardView(request, view);
        safeTestCheckout(result.url);
      } catch (error) {
        if (cardRequest.current === request && viewRequest.current === view && viewActive.current && !(error instanceof ViewInvalidated)) handleError(error);
      } finally {
        if (cardRequest.current === request && viewRequest.current === view && viewActive.current) setBusy(previous => previous === 'setup' ? '' : previous);
      }
    })();
  };

  return <Shell user={user} onLogout={logout}>
    {message && <Notice kind={message.kind}>{message.text}</Notice>}
    {new URLSearchParams(location.search).get('checkout') === 'return' && <Notice>Volver de Stripe no acredita el resultado del pago. Revisa el estado y consulta con la asociación antes de volver a intentarlo.</Notice>}
    {new URLSearchParams(location.search).get('checkout') === 'cancel' && <Notice>Volver de Stripe no acredita si el pago se completó o no. Revisa el estado y consulta con la asociación antes de volver a intentarlo.</Notice>}
    {path === '/socios' && <>
      <Heading eyebrow="TU COMUNIDAD, MÁS CERCA" title={<>Hola, {String(user.name || 'vecino').split(' ')[0]}<span className="pv-heading-accent">.</span></>} description="Este es tu espacio en Vega de San Juan. Todo lo importante de tu vivienda, en un mismo lugar." aside={<div className="pv-date-chip"><CalendarDays size={17} /> {new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date())}</div>} />
      <div className="pv-hero"><div><div className="pv-hero-label"><span /> TU HOGAR EN LA ASOCIACIÓN</div><h2>Un barrio mejor<br />se construye juntos.</h2><p>Desde aquí puedes gestionar tu familia y mantenerte al día de todo lo que compartimos.</p><Link className="pv-btn pv-btn--light" to="/socios/familia">Ver mi familia <ArrowRight size={17} /></Link></div><div className="pv-hero-art" aria-hidden="true"><div className="pv-hero-ring pv-hero-ring--one" /><div className="pv-hero-ring pv-hero-ring--two" /><div className="pv-hero-house"><Home size={66} strokeWidth={1.1} /></div></div></div>
      <div className="pv-metrics"><div className="pv-metric"><div className="pv-metric-icon pv-icon-blue"><Home size={20} /></div><div><span>ESTADO DE LA VIVIENDA</span><strong>{statusText(family.status)}</strong><small>{family.status === 'pending' ? 'Pendiente de aprobación' : family.address || 'Tu unidad familiar'}</small></div></div><div className="pv-metric"><div className="pv-metric-icon pv-icon-green"><Users size={20} /></div><div><span>UNIDAD FAMILIAR</span><strong>{members.length} {members.length === 1 ? 'persona' : 'personas'}</strong><small>Miembros registrados</small></div></div><div className="pv-metric"><div className="pv-metric-icon pv-icon-peach"><WalletCards size={20} /></div><div><span>CUOTAS</span><strong>{overall}</strong><small>Cuota familiar: 20 €/año</small></div></div></div>
      {family.status === 'pending' && <Notice>Tu alta está pendiente de aprobación. Cuando tu familia esté activa podrás confirmar asistencia; la compra de entradas todavía no está disponible.</Notice>}
      <div className="pv-grid pv-grid--two"><section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">TU VIVIENDA</div><h2>Tu familia</h2></div><Link className="pv-text-link" to="/socios/familia">Gestionar <ArrowRight size={16} /></Link></div>{members.length ? <div className="pv-people">{members.slice(0, 4).map(m => <div className="pv-person" key={m.id}><span className="pv-person-avatar" aria-hidden="true">{initials(memberLabel(m))}</span><span><strong>{memberLabel(m)}</strong><small>{m.relationship || 'Miembro de la unidad familiar'}</small></span></div>)}</div> : <Empty icon={<Users size={23} />} title="Tu familia, aquí">Aún no hay miembros registrados.</Empty>}</section>
      <section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">NOS VEMOS PRONTO</div><h2>Próximo evento</h2></div><Link className="pv-text-link" to="/socios/eventos">Ver todos <ArrowRight size={16} /></Link></div>{eventsError ? <Notice kind="error">{eventsError}</Notice> : nextEvent ? <div className="pv-upcoming"><div className="pv-upcoming-icon"><CalendarDays size={25} /></div><div><strong>{nextEvent.title}</strong><p>{date(value(nextEvent, 'startsAt', 'starts_at'), true)}</p>{nextEvent.location && <small><MapPin size={14} /> {nextEvent.location}</small>}</div></div> : <Empty icon={<CalendarDays size={23} />} title="Sin próximos eventos">Cuando haya novedades, las encontrarás aquí.</Empty>}</section></div>
    </>}
    {path === '/socios/familia' && <>
      <Heading eyebrow="TU VIVIENDA" title="Mi familia" description="Las personas que forman parte de tu unidad familiar, reunidas en un solo lugar." />
      <div className="pv-section-intro"><div><Badge tone={statusTone(family.status)}>{statusText(family.status)}</Badge><p>{family.address || 'Dirección no indicada'}</p></div><span className="pv-count"><Users size={17} /> {members.length} {members.length === 1 ? 'miembro' : 'miembros'}</span></div>
      <div className="pv-grid pv-grid--two-thirds">
        <section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">PERSONAS REGISTRADAS</div><h2>Unidad familiar</h2></div></div>
          {members.length ? <div className="pv-list">{members.map(m => <div className="pv-list-row" key={m.id}>
            <div className="pv-row-primary"><span className="pv-person-avatar" aria-hidden="true">{initials(memberLabel(m))}</span><span><strong>{memberLabel(m)}</strong><small>{m.relationship || 'Miembro de la unidad familiar'}</small><small>Fecha de nacimiento: {birthDateText(m.birth_date)}</small></span></div>
            <div className="pv-row-actions">
              <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!busy} aria-label={`${m.birth_date ? 'Editar' : 'Añadir'} fecha de nacimiento de ${memberLabel(m)}`} onClick={() => setBirthDateEdit({ id: String(m.id), name: memberLabel(m), birthDate: birthDateInput(m.birth_date) })}>{m.birth_date ? 'Editar fecha' : 'Añadir fecha'}</button>
              {m.birth_date != null && m.birth_date !== '' && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!busy} aria-label={`Eliminar fecha de nacimiento de ${memberLabel(m)}`} onClick={() => { if (window.confirm(`¿Eliminar la fecha de nacimiento de ${memberLabel(m)}?`)) updateBirthDate(String(m.id), null); }}>Eliminar fecha</button>}
              <button type="button" className="pv-icon-button pv-danger-icon" aria-label={`Eliminar a ${memberLabel(m)}`} title={m.relationship === 'Titular' ? 'No se puede eliminar al titular' : 'Eliminar miembro'} disabled={!!busy || m.relationship === 'Titular'} onClick={() => { if (window.confirm(`¿Eliminar a ${memberLabel(m)} de la unidad familiar?`)) void run(`delete-${m.id}`, async () => { await mutateFamily(`/api/member/members/${encodeURIComponent(m.id)}/v2`, send('DELETE'), (_result, data) => { if (data.members.some((member: Entity) => String(member.id) === String(m.id))) throw new Error('No se pudo confirmar la eliminación.'); }); }, 'Miembro eliminado.'); }}><Trash2 size={18} /></button>
            </div>
          </div>)}</div> : <Empty icon={<Users size={24} />} title="Todavía no hay miembros">Añade las personas de tu unidad familiar desde el formulario.</Empty>}
          {birthDateEdit && <form className="pv-form" onSubmit={saveBirthDate} aria-label={`Editar fecha de nacimiento de ${birthDateEdit.name}`}><label>Fecha de nacimiento de {birthDateEdit.name}<input type="date" required value={birthDateEdit.birthDate} onChange={e => setBirthDateEdit({ ...birthDateEdit, birthDate: e.target.value })} /></label><div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={!!busy}>{busy === `birth-date-${birthDateEdit.id}` ? 'Guardando…' : 'Guardar fecha'}</button><button type="button" className="pv-btn pv-btn--secondary" disabled={!!busy} onClick={() => setBirthDateEdit(null)}>Cancelar</button></div></form>}
        </section>
        <section className="pv-card"><div className="pv-overline">SUMAR A ALGUIEN</div><h2>Añadir miembro</h2><p className="pv-card-copy">Las personas registradas determinan el límite de entradas familiares de los eventos.</p><form className="pv-form" onSubmit={addMember}><label>Nombre completo<input value={memberName} onChange={e => setMemberName(e.target.value)} maxLength={160} required placeholder="Nombre y apellidos" /></label><label><span>Relación <span className="pv-optional">(opcional)</span></span><input value={relationship} onChange={e => setRelationship(e.target.value)} maxLength={80} placeholder="Por ejemplo, hijo o pareja" /></label><label><span>Fecha de nacimiento <span className="pv-optional">(opcional)</span></span><input type="date" value={memberBirthDate} onChange={e => setMemberBirthDate(e.target.value)} /></label><button className="pv-btn pv-btn--primary pv-btn--full" disabled={!!busy}><Plus size={17} /> {busy === 'add-member' ? 'Añadiendo…' : 'Añadir a mi familia'}</button></form></section>
      </div>
      <section className="pv-card pv-section-gap" aria-labelledby="member-registration-title"><div className="pv-overline">INFORMACIÓN DECLARADA</div><h2 id="member-registration-title">Datos del alta</h2>
        {registration?.key === registrationKey && registration.error ? <Notice kind="error">{registration.error} <button type="button" className="pv-link-button" onClick={() => { invalidateRegistration(); refreshRegistration(); }}>Reintentar</button></Notice> : registration?.key === registrationKey && registration.details ? <RegistrationDetailsView details={registration.details} /> : <p className="pv-card-copy" role="status">Cargando datos del alta…</p>}
      </section>
    </>}
    {path === '/socios/perfil' && <><Heading eyebrow="TUS DATOS" title="Mi perfil" description="Mantén actualizados tus datos de contacto y los de tu vivienda." /><div className="pv-grid pv-grid--two-thirds"><section className="pv-card"><div className="pv-overline">INFORMACIÓN DE CONTACTO</div><h2>Datos personales</h2><p className="pv-card-copy">Utilizaremos estos datos para mantenernos en contacto contigo.</p><form className="pv-form" onSubmit={saveProfile}><div className="pv-form-grid"><label>Nombre completo<input required maxLength={160} value={profile.name} onChange={e => setProfile({ ...profile, name: e.target.value })} /></label><label>Correo electrónico<input required type="email" maxLength={255} value={profile.email} onChange={e => setProfile({ ...profile, email: e.target.value })} /></label><label>Teléfono<input type="tel" maxLength={40} value={profile.phone} onChange={e => setProfile({ ...profile, phone: e.target.value })} /></label><label>Dirección de la vivienda<input required maxLength={255} value={profile.address} onChange={e => setProfile({ ...profile, address: e.target.value })} /></label></div><button className="pv-btn pv-btn--primary" disabled={!!busy}>{busy === 'profile' ? 'Guardando…' : 'Guardar cambios'} <ArrowRight size={17} /></button></form></section><aside className="pv-card pv-help-card"><div className="pv-metric-icon pv-icon-blue"><Mail size={21} /></div><h2>¿Necesitas ayuda?</h2><p>Si necesitas modificar otros datos o tienes alguna duda, estamos aquí para ayudarte.</p><Link className="pv-text-link" to="/contacto">Contactar con la asociación <ArrowRight size={16} /></Link></aside></div></>}
    {path === '/socios/cuotas' && <><Heading eyebrow="TU CONTRIBUCIÓN" title="Cuotas y pagos" description="Consulta tus cargos y el historial de pagos de tu vivienda." /><div className="pv-fee-banner"><div><div className="pv-overline">CUOTA DE LA ASOCIACIÓN</div><strong>20 € <span>/ año por vivienda</span></strong><p>2026 es un año exento. Desde 2027 las cuotas anuales se generan a partir del 1 de enero.</p></div><Badge tone={pendingCharges.length || missingCurrentAnnual ? 'warn' : 'neutral'}>{overall}</Badge></div><div className="pv-grid pv-grid--two-thirds"><div className="pv-stack"><section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">DETALLE DE LA VIVIENDA</div><h2>Cuotas y cargos</h2></div></div>{charges.length || showHistorical2025 ? <div className="pv-list">{charges.map(c => <div key={c.id}><div className="pv-list-row pv-charge-row"><div><strong>{c.description || (c.year ? `Cuota ${c.year}` : 'Cargo')}</strong><small>{value(c, 'dueDate', 'due_date') ? `Vencimiento: ${date(value(c, 'dueDate', 'due_date'))}` : 'Sin fecha indicada'}</small><Badge tone={statusTone(c.status)}>{statusText(c.status)}</Badge></div><div className="pv-row-end"><strong>{money(value(c, 'amountCents', 'amount_cents'))}</strong></div></div>{c.status === 'pending' && (c.kind !== 'annual' || (currentYear >= 2027 && Number(c.year) >= 2027)) && Number.isSafeInteger(Number(c.id)) && Number(c.id) > 0 && <p className="pv-note">Para este cargo: {money(value(c, 'amountCents', 'amount_cents'))}. Transferencia a ES22 0081 0265 9800 0147 6850; indica como concepto el nombre del titular o dirección y {c.description || (c.year ? `cuota ${c.year}` : 'el concepto del cargo')}.</p>}{Number.isSafeInteger(Number(c.id)) && Number(c.id) > 0 && <ProofUpload targetType="charge" targetId={Number(c.id)} identity={viewIdentity(user, family)} canUpload={c.status === 'pending' && (c.kind !== 'annual' || (currentYear >= 2027 && Number(c.year) >= 2027))} onSessionError={invalidateView} />}{eligibleAnnualCharge(c, user, family) && <ManualAnnualStripe enabled identity={viewIdentity(user, family)} chargeId={Number(c.id)} />}</div>)}{showHistorical2025 && <div className="pv-list-row pv-charge-row"><div><strong>2025 · Al corriente (importe no registrado)</strong></div></div>}</div> : <Empty icon={<WalletCards size={24} />} title="Sin cargos registrados">Cuando haya cuotas o cargos para tu vivienda aparecerán aquí.</Empty>}<p className="pv-note">Para una cuota anual elegible desde 2027 puedes preparar el pago con tarjeta en su detalle. La asociación revisa el resultado manualmente; preparar el pago no acredita ningún cobro.</p></section><section className="pv-card"><div className="pv-overline">MOVIMIENTOS</div><h2>Historial de pagos</h2>{payments.length ? <div className="pv-list">{payments.map(p => <div className="pv-list-row" key={p.id}><div><strong>{p.provider === 'stripe' ? 'Pago con Stripe' : p.provider === 'manual' ? 'Pago manual' : 'Pago'}</strong><small>{value(p, 'paidAt', 'paid_at') ? date(value(p, 'paidAt', 'paid_at')) : 'Fecha de pago no registrada'}{p.reference ? ` · Ref. ${p.reference}` : ''}</small></div><div className="pv-row-end"><strong>{money(value(p, 'amountCents', 'amount_cents'))}</strong><Badge tone={statusTone(p.status)}>{statusText(p.status)}</Badge></div></div>)}</div> : <Empty icon={<CreditCard size={24} />} title="Sin pagos registrados">Tus pagos confirmados aparecerán en este apartado.</Empty>}</section></div><aside className="pv-card pv-payment-card"><div className="pv-metric-icon pv-icon-green"><CreditCard size={21} /></div><div className="pv-overline">FORMA DE PAGO</div><h2>Elige cómo contribuir</h2><p className="pv-card-copy">Preferencia de pago solicitada: <strong>{paymentPreferenceText(value(family, 'payment_preference', 'paymentPreference'))}</strong>.</p><p className="pv-card-copy">Método operativo registrado: <strong>{value(family, 'payment_method', 'paymentMethod') === 'card' ? 'tarjeta' : value(family, 'payment_method', 'paymentMethod') === 'manual' ? 'manual' : 'no registrado'}</strong>. La preferencia es solo una solicitud y no activa pagos por sí misma.</p><TransferDetails /><div className="pv-payment-choice"><strong>Tarjeta para cuotas anuales</strong>{currentYear >= 2027 && testCardStatus && family.status === 'active' ? <><p>Entorno de pruebas de Stripe: no se realizarán cobros reales. La suscripción real sigue sin estar disponible.</p><label className="pv-checkbox"><input type="checkbox" checked={consent} disabled={!!busy} onChange={e => setConsent(e.target.checked)} /><span>{testCardStatus.consentText}</span></label><button type="button" className="pv-btn pv-btn--secondary pv-btn--full" disabled={!!busy || !consent} onClick={startTestSetup}>{busy === 'setup' ? 'Conectando…' : 'Probar suscripción con Stripe'} <ExternalLink size={15} /></button></> : <><p>2026 está exento. Desde 2027, tras la activación de la familia, utiliza la opción de tarjeta de una cuota anual pendiente y vencida. La preferencia del alta no paga ni configura una suscripción; la asociación debe revisar el resultado.</p>{family.status !== 'active' && <small>La opción de tarjeta requiere una familia activa.</small>}</>}</div></aside></div></>}
    {path === '/socios/eventos' && <><Heading eyebrow="VIDA DE BARRIO" title="Eventos y encuentros" description="Buenos momentos para compartir, conocer a tus vecinos y hacer comunidad." /><MemberOrders key={`${user.id}:${family.id}`} identity={viewIdentity(user, family)} events={events} revision={ordersRevision} onSessionError={invalidateView} />{eventsError ? <Notice kind="error">{eventsError} <button className="pv-link-button" onClick={() => void run('refresh-events', refreshEvents)}>Reintentar</button></Notice> : events.length ? <div className="pv-event-grid">{events.map(event => {
      const id = String(event.id); const declared = attendance?.rsvps[id]; const attending = declared ? declared.attending : flag(event.rsvp);
      const enabled = flag(value(event, 'ticketsEnabled', 'tickets_enabled')); const confirmed = flag(value(event, 'priceConfirmed', 'price_confirmed'));
      const starts = value(event, 'startsAt', 'starts_at'); const isPast = eventHasPassed(starts);
      const limitRaw = value(event, 'memberLimit', 'member_limit'); const bookedRaw = value(event, 'memberBooked', 'member_booked');
      const limit = limitRaw === undefined ? null : Number(limitRaw); const booked = bookedRaw === undefined ? null : Number(bookedRaw); const remaining = limit !== null && booked !== null && Number.isFinite(limit) && Number.isFinite(booked) ? Math.max(0, limit - booked) : null;
      const memberPrice = value(event, 'memberPriceCents', 'member_price_cents'); const guestPrice = value(event, 'guestPriceCents', 'guest_price_cents');
      return <article className="pv-card pv-event-card" key={id}><div className="pv-event-top"><div className="pv-event-icon"><CalendarDays size={23} /></div><Badge tone={attending ? 'good' : 'neutral'}>{attending ? 'Asistencia declarada' : 'Evento'}</Badge></div><h2>{event.title}</h2><div className="pv-event-meta"><span><CalendarDays size={16} /> {date(value(event, 'startsAt', 'starts_at'), true)}</span>{event.location && <span><MapPin size={16} /> {event.location}</span>}</div>{event.description && <p className="pv-event-description">{event.description}</p>}
      {attendanceError ? <Notice kind="error">{attendanceError} <button type="button" className="pv-link-button" onClick={() => void run('refresh-events', refreshEvents)}>Reintentar</button></Notice> : !attendance ? <p className="pv-note" role="status">Cargando detalles de asistencia…</p> : !declared ? <Notice kind="error">El evento ha cambiado. Actualiza la lista antes de confirmar. <button type="button" className="pv-link-button" onClick={() => void run('refresh-events', refreshEvents)}>Actualizar</button></Notice> : <AttendanceForm key={`${id}:${attending}:${JSON.stringify(declared.details)}`} eventTitle={String(event.title)} memberLimit={attendance.memberLimit} details={declared.details} attending={attending} disabled={!!busy || family.status !== 'active' || isPast} onSave={details => updateRsvp(id, details)} onCancel={() => updateRsvp(id, null)} />}
      {(family.status !== 'active' || isPast) && <p className="pv-note">{isPast ? 'Este evento ya ha comenzado.' : 'Para confirmar la asistencia se requiere una familia activa.'}</p>}
      {enabled && <>{!confirmed && <Notice>El precio está pendiente de confirmación. El pedido por transferencia aún no está disponible.</Notice>}<ManualOrders key={`${user.id}:${family.id}:${id}`} eventId={Number(id)} title={String(event.title)} identity={viewIdentity(user, family)} memberLimit={limit ?? 0} memberBooked={booked ?? 0} memberPrice={Number(memberPrice)} guestPrice={Number(guestPrice)} canOrder={confirmed && family.status === 'active' && !isPast && remaining !== null && [memberPrice, guestPrice].every(p => p !== null && p !== undefined && Number.isSafeInteger(Number(p)) && Number(p) >= 0 && Number(p) <= 4294967295)} onSessionError={invalidateView} onOrdersChanged={() => setOrdersRevision(n => n + 1)} /><p className="pv-note">El pago de entradas con tarjeta en línea no está disponible actualmente.</p></>}</article>;
    })}</div> : <div className="pv-card"><Empty icon={<CalendarDays size={27} />} title="Todavía no hay eventos">Cuando la asociación publique un encuentro, aparecerá aquí.</Empty></div>}</>}
    {!['/socios', '/socios/familia', '/socios/cuotas', '/socios/eventos', '/socios/perfil'].includes(path) && <div className="pv-card"><Empty icon={<Home size={25} />} title="No encontramos esta sección"><Link className="pv-text-link" to="/socios">Volver al resumen <ArrowRight size={16} /></Link></Empty></div>}
  </Shell>;
}
