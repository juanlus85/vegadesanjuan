import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CalendarDays, CheckCircle2, ChevronRight, CircleAlert, ClipboardList, Download, Eye, FileDown, FileText, Home, LoaderCircle, LogOut, Mail, Pencil, Plus, Settings, ShieldCheck, Ticket, Users, WalletCards, X } from 'lucide-react';
import ManualStripeReview from './ManualStripeReview';
import RegistrationAddress from './RegistrationAddress';
import RegistrationHousehold, { createEmptyRegistrationHousehold, isValidOptionalHouseholdBirthDate, validateRegistrationHousehold } from './RegistrationHousehold';
import FamilyCsvImport from './FamilyCsvImport';
import AdminEventNotices from './AdminEventNotices';
import AdminEventCardIncidents from './AdminEventCardIncidents';
import PublicEventOrdersAdmin from './PublicEventOrdersAdmin';
import EventReservationsOverview from './EventReservationsOverview';
import DeleteReservationControl from './DeleteReservationControl';
import AdminEventImage, { uploadEventImage } from './AdminEventImage';
import AdminAnnouncements from './AdminAnnouncements';
import './Private.css';

declare const __BUILD_INFO__: unknown;
type Entity = Record<string, any>;
class ApiError extends Error { status: number; constructor(message: string, status: number) { super(message); this.status = status; } }
async function api(path: string, options: RequestInit = {}): Promise<Entity> {
  let response: Response;
  try { response = await fetch(path, { ...options, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } }); }
  catch { throw new ApiError('No se ha podido conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.', 0); }
  let data: Entity = {};
  try { data = await response.json(); } catch { throw new ApiError('El servidor ha devuelto una respuesta inesperada.', response.status); }
  if (!response.ok || data.ok === false) throw new ApiError(data.error || `No se ha podido completar la operación (${response.status}).`, response.status);
  return data;
}
const send = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const value = (item: Entity | null | undefined, ...keys: string[]): any => { for (const key of keys) if (item?.[key] !== undefined && item?.[key] !== null) return item[key]; return undefined; };
const flag = (v: unknown): boolean => v === true || v === 1 || v === '1';
const money = (cents: unknown): string => cents === null || cents === undefined || cents === '' || !Number.isFinite(Number(cents)) ? '—' : new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(Number(cents) / 100);
const date = (raw: unknown, withTime = false): string => {
  if (!raw) return 'Sin fecha';
  const text = String(raw); const zoned = /(?:Z|[+-]\d{2}:\d{2})$/i.test(text);
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T12:00:00Z` : `${text.replace(' ', 'T')}${zoned ? '' : 'Z'}`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? text : new Intl.DateTimeFormat('es-ES', { timeZone: zoned ? 'Europe/Madrid' : 'UTC', day: 'numeric', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(parsed);
};
// La fecha de nacimiento es una fecha civil y no debe desplazarse por zona horaria.
const birthDateText = (raw: unknown): string => {
  if (raw === null || raw === undefined || raw === '') return 'No registrada';
  const text = String(raw); const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : text;
};
const statusText = (s: unknown): string => ({ pending: 'Pendiente', active: 'Activa', inactive: 'Inactiva', paid: 'Pagado', exempt: 'Exento', failed: 'Fallido', refunded: 'Reembolsado', expired: 'Caducado', cancelled: 'Cancelado', needs_review: 'En revisión' }[String(s)] || (s ? String(s) : 'Sin información'));
const paymentPreferenceText = (raw: unknown): string => raw === 'manual' ? 'Transferencia o gestión manual' : raw === 'single_card' ? 'Pago único con tarjeta' : raw === 'subscription' ? 'Suscripción anual con tarjeta' : raw == null || raw === '' ? 'No registrada' : 'No reconocida';
const statusTone = (s: unknown) => ['active', 'paid'].includes(String(s)) ? 'good' : ['pending', 'needs_review'].includes(String(s)) ? 'warn' : 'neutral';
const initials = (name: unknown) => String(name || 'A').trim().split(/\s+/).slice(0, 2).map(part => part[0]?.toUpperCase()).join('');
const memberLabel = (member: Entity): string => {
  if (member.name != null && String(member.name).trim()) return String(member.name);
  const fallback = member.relationship === 'Hijo/a' ? 'Hijo/a (nombre no indicado)' : 'Nombre no indicado';
  return member.id == null || member.id === '' ? fallback : `${fallback} · ID ${member.id}`;
};
const toDatetimeLocal = (raw: unknown) => {
  if (!raw) return '';
  const text = String(raw).replace(' ', 'T');
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) return text.slice(0, 16);
  const parsed = new Date(text); if (Number.isNaN(parsed.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(parsed);
  const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const centsToInput = (raw: unknown) => raw === undefined || raw === null || raw === '' ? '' : (Number(raw) / 100).toFixed(2);
function eurosToCents(input: string): number | null { const normalized = input.trim().replace(',', '.'); if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null; const [whole, fraction = ''] = normalized.split('.'); const n = Number(whole) * 100 + Number(fraction.padEnd(2, '0')); return Number.isSafeInteger(n) ? n : null; }
function buildInfo(): string {
  if (typeof __BUILD_INFO__ === 'undefined' || !__BUILD_INFO__) return 'Versión v1.0.0. Fecha de compilación no disponible.';
  if (typeof __BUILD_INFO__ === 'string') return `Versión v1.0.0. ${__BUILD_INFO__}`;
  if (typeof __BUILD_INFO__ === 'object') {
    const info = __BUILD_INFO__ as Entity;
    const raw = info.builtAt || info.timestamp || info.buildTime || info.date || info.buildDate;
    const parsed = raw ? new Date(raw) : null;
    const label = parsed && !Number.isNaN(parsed.getTime()) ? new Intl.DateTimeFormat('es-ES', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(parsed) : 'Fecha de compilación no disponible';
    return `Versión ${info.version || 'v1.0.0'}. ${label}`;
  }
  return 'Versión v1.0.0. Fecha de compilación no disponible.';
}
function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: string }) { return <span className={`pv-badge pv-badge--${tone}`}><span className="pv-badge-dot" />{children}</span>; }
function Notice({ children, kind = 'info' }: { children: ReactNode; kind?: 'info' | 'error' | 'success' }) { return <div className={`pv-notice pv-notice--${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{kind === 'success' ? <CheckCircle2 size={18} /> : <CircleAlert size={18} />}<span>{children}</span></div>; }
function Empty({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) { return <div className="pv-empty"><div className="pv-empty-icon">{icon}</div><strong>{title}</strong><p>{children}</p></div>; }
function Heading({ eyebrow, title, description, aside }: { eyebrow: string; title: ReactNode; description: string; aside?: ReactNode }) { return <div className="pv-heading"><div><div className="pv-eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{aside}</div>; }
function Gate({ status, error, retry }: { status: number; error: string; retry: () => void }) { return <div className="pv-gate"><Link to="/" className="pv-gate-logo"><img src="/assets/logo-original.png" alt="Vega de San Juan" /></Link><div className="pv-gate-card"><div className="pv-gate-icon"><ShieldCheck size={28} /></div><div className="pv-eyebrow">ADMINISTRACIÓN</div><h1>{status === 401 ? 'Acceso a administración' : status === 403 ? 'Acceso restringido' : 'No podemos cargar el panel'}</h1><p>{status === 401 ? 'Inicia sesión con una cuenta de administración para continuar.' : status === 403 ? 'Tu cuenta no tiene permisos de administración. Si crees que es un error, contacta con la asociación.' : error}</p><div className="pv-actions">{status === 401 ? <Link className="pv-btn pv-btn--primary" to="/acceso">Ir a iniciar sesión <ArrowRight size={17} /></Link> : status === 403 ? <Link className="pv-btn pv-btn--primary" to="/contacto">Contactar</Link> : <button className="pv-btn pv-btn--primary" onClick={retry}>Volver a intentarlo</button>}<Link className="pv-btn pv-btn--secondary" to="/">Ir al inicio</Link></div></div></div>; }
const navigation = [ { path: '/admin', label: 'Resumen', icon: Home }, { path: '/admin/socios', label: 'Familias', icon: Users }, { path: '/admin/cuotas', label: 'Cuotas y pagos', icon: WalletCards }, { path: '/admin/eventos', label: 'Eventos', icon: CalendarDays }, { path: '/admin/noticias', label: 'Noticias y comunicados', icon: FileText }, { path: '/admin/configuracion', label: 'Configuración', icon: Settings } ];
function Shell({ user, children, onLogout }: { user: Entity; children: ReactNode; onLogout: () => void }) {
  const location = useLocation(); const path = location.pathname.replace(/\/$/, '');
  return <div className="pv-app"><aside className="pv-sidebar"><Link to="/" className="pv-logo" aria-label="Vega de San Juan, ir al inicio"><img src="/assets/logo-original.png" alt="Vega de San Juan" /></Link><div className="pv-side-label">GESTIÓN DE LA ASOCIACIÓN</div><nav className="pv-nav" aria-label="Navegación de administración">{navigation.map(({ path: href, label, icon: Icon }) => <Link key={href} to={href} className={`pv-nav-link ${path === href ? 'is-active' : ''}`}><Icon size={19} strokeWidth={1.8} /><span>{label}</span>{path === href && <ChevronRight className="pv-nav-arrow" size={16} />}</Link>)}</nav><div className="pv-sidebar-bottom"><div className="pv-side-card"><ShieldCheck size={21} /><strong>Un barrio, en buenas manos.</strong><span>Gracias por cuidar de nuestra comunidad.</span></div><Link className="pv-back-link" to="/"><ArrowLeft size={16} /> Volver a la web</Link></div></aside><div className="pv-main"><header className="pv-topbar"><span className="pv-top-label"><span className="pv-top-dot" /> ADMINISTRACIÓN</span><div className="pv-user"><div className="pv-avatar">{initials(user.name)}</div><span className="pv-user-name">{user.name || 'Administración'}</span><button type="button" className="pv-icon-button" onClick={onLogout} aria-label="Cerrar sesión" title="Cerrar sesión"><LogOut size={18} /></button></div></header><main className="pv-content">{children}<footer className="pv-footer"><span>Vega de San Juan · Panel de administración</span><Link to="/">Ir a la web</Link></footer></main></div></div>;
}
type EventForm = { title: string; slug: string; originalSlug: string; mapsUrl: string; originalMapsUrl: string; description: string; startsAt: string; location: string; capacity: string; ticketsEnabled: boolean; memberPrice: string; guestPrice: string; priceConfirmed: boolean; published: boolean; transferAllowed: boolean; bizumAllowed: boolean; bizumDestination: string; publicCartero: boolean };
const blankEvent = (): EventForm => ({ title: '', slug: '', originalSlug: '', mapsUrl: '', originalMapsUrl: '', description: '', startsAt: '', location: '', capacity: '', ticketsEnabled: false, memberPrice: '', guestPrice: '', priceConfirmed: false, published: false, transferAllowed: true, bizumAllowed: false, bizumDestination: '', publicCartero: false });
const validEventSlug = (slug: string): boolean => {
  if (slug === '') return true;
  const match = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(slug);
  return slug.length <= 60 && !!match && match[0] === slug && !/^\d+$/.test(slug);
};
const eventSlugHelp = 'Usa hasta 60 caracteres: letras minúsculas sin tildes (a-z), números y guiones individuales entre caracteres. No puede contener solo números. Déjalo vacío para usar la ruta numérica.';
function EventSlugField({ slug, onChange, error, inputRef, eventId, savedEvent }: { slug: string; onChange: (slug: string) => void; error: string; inputRef: React.RefObject<HTMLInputElement>; eventId: number | string | null; savedEvent: Entity | undefined }) {
  const savedPath = savedEvent && flag(savedEvent.published) && positiveSafeId(savedEvent.id)
    ? `/eventos/${encodeURIComponent(savedEvent.slug || String(savedEvent.id))}` : null;
  return <div className="pv-span-two pv-slug-field">
    <label htmlFor="event-slug">Nombre de la URL del evento (opcional)</label>
    <div className="pv-slug-input"><span aria-hidden="true">/eventos/</span><input id="event-slug" ref={inputRef} type="text" value={slug} onChange={e => onChange(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="carteroreal" aria-describedby={`event-slug-help${error ? ' event-slug-error' : ''}`} aria-invalid={error ? true : undefined} /></div>
    <small id="event-slug-help" className="pv-slug-help">La dirección empieza por /eventos/. {eventSlugHelp}</small>
    {error && <div id="event-slug-error" className="pv-slug-error" role="alert">{error}</div>}
    {eventId !== null && (savedPath ? <p className="pv-note">Enlace público actual guardado: <a className="pv-text-link" href={savedPath} target="_blank" rel="noopener noreferrer">{savedPath}</a>. Los cambios se aplican al guardar.</p> : savedEvent ? <p className="pv-note">Este evento no está publicado. Su enlace estará disponible al activar «Publicar evento» y guardar.</p> : <p className="pv-note">Actualiza la lista de eventos para consultar el enlace público guardado.</p>)}
  </div>;
}
const settingKeys = ['associationName', 'contactEmail', 'contactPhone', 'smtpHost', 'smtpPort', 'smtpSecure', 'smtpUser', 'smtpFrom', 'contactRecipients'] as const;
const linkDataWarning = 'Los datos del alta v2, incluidos comentarios, contacto del segundo asociado, hijos y fechas de nacimiento, así como los demás miembros, la preferencia de pago y los justificantes, permanecen en la familia provisional inactiva. No se trasladan ni se fusionan automáticamente con la familia histórica. Revisa manualmente ambas familias y gestiona las diferencias por separado.';

type RegistrationDetails = { registrationVersion: null; comments: null; secondAssociate: null } | {
  registrationVersion: 2; comments: string;
  secondAssociate: { enabled: boolean; memberId: number | null; name: string | null; surname: string | null; phone: string | null; email: string | null; birthDate: string | null };
};
function registrationDetails(data: Entity): RegistrationDetails {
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

const smtpDiagnosticText: Record<string, string> = {
  success: 'Conexión, TLS y autenticación SMTP comprobados. Esto no garantiza la entrega ni valida el remitente o los destinatarios.',
  configuration: 'Falta configuración SMTP válida o la contraseña SMTP_PASSWORD del proceso. Guarda los ajustes y revisa el entorno de Plesk.',
  dns: 'No se pudo resolver el servidor SMTP. Revisa el servidor y el DNS con el proveedor.',
  network: 'No se pudo establecer o mantener la conexión SMTP. Revisa el puerto, la red y el cortafuegos con el proveedor.',
  tls: 'No se pudo establecer una conexión TLS válida. Revisa el modo TLS, el puerto y el certificado con el proveedor.',
  auth: 'La autenticación SMTP no se ha podido completar. Revisa las credenciales y SMTP_PASSWORD en Plesk.',
  timeout: 'La conexión SMTP agotó el tiempo de espera. Revisa la red, el puerto y el proveedor.',
  other: 'No se pudo comprobar la conexión SMTP. Revisa la configuración y consulta al proveedor.',
};
function SmtpDiagnostics({ userId, active, disabled }: { userId: number; active: boolean; disabled: boolean }) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current++;
    setChecking(false); setResult(null);
    return () => { generation.current++; request.current?.abort(); request.current = null; };
  }, [userId, active]);
  const check = async () => {
    if (!active || disabled || request.current || !Number.isSafeInteger(userId) || userId < 1) return;
    const controller = new AbortController(); request.current = controller;
    const currentGeneration = generation.current;
    const current = () => generation.current === currentGeneration && !controller.signal.aborted;
    setChecking(true); setResult(null);
    try {
      const response = await fetch('/api/admin/settings/smtp-diagnostics', { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId) }, body: '{}' });
      if (!current()) return;
      if ([401, 403, 409].includes(response.status)) throw new Error('La sesión puede haber cambiado o ya hay una comprobación en curso. Recarga la página antes de continuar.');
      if (response.status === 429) throw new Error('Demasiadas comprobaciones. Espera antes de volver a intentarlo.');
      if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('No se pudo obtener un resultado válido. No se ha reintentado la comprobación.');
      const data: unknown = await response.json();
      if (!current()) return;
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('No se pudo obtener un resultado válido. No se ha reintentado la comprobación.');
      const diagnostic = data as Entity;
      if (diagnostic.ok !== true || diagnostic.identity?.userId !== userId || typeof diagnostic.verified !== 'boolean' || typeof diagnostic.category !== 'string' || !Object.hasOwn(smtpDiagnosticText, diagnostic.category) || diagnostic.verified !== (diagnostic.category === 'success')) throw new Error('La sesión o el resultado no se pudieron confirmar. Recarga la página.');
      // Another tab may have replaced the browser session while verify was running.
      const auth = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!current()) return;
      if (!auth.ok || !/^application\/json(?:\s*;|$)/i.test(auth.headers.get('content-type') || '')) throw new Error('La sesión no se pudo confirmar. Recarga la página.');
      const profile: unknown = await auth.json();
      if (!current()) return;
      if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (profile as Entity).ok !== true || (profile as Entity).user?.id !== userId || (profile as Entity).user?.role !== 'admin') throw new Error('La sesión ha cambiado. Recarga la página o inicia sesión de nuevo.');
      setResult({ kind: diagnostic.verified ? 'success' : 'error', text: smtpDiagnosticText[diagnostic.category] });
    } catch (error) {
      if (current()) setResult({ kind: 'error', text: error instanceof Error && error.message.startsWith('La sesión') ? error.message : error instanceof Error && (error.message.startsWith('Demasiadas') || error.message.startsWith('No se pudo obtener')) ? error.message : 'No se pudo completar la comprobación. No se ha reintentado; revisa la conexión o la sesión.' });
    } finally {
      if (request.current === controller) request.current = null;
      if (current()) setChecking(false);
    }
  };
  return <div>
    <p className="pv-note">Se usan los ajustes guardados y la variable SMTP_PASSWORD del proceso de Plesk; guarda primero cualquier cambio. Solo se comprueban conexión, TLS y autenticación, sin enviar correos. La comprobación no garantiza la entrega ni valida el remitente o los destinatarios.</p>
    <p className="pv-note">Puerto 465: selecciona TLS directo. Puerto 587: selecciona STARTTLS (TLS directo desmarcado); se exige TLS. La verificación de certificados permanece activada.</p>
    <button type="button" className="pv-btn pv-btn--secondary" disabled={!active || disabled || checking} onClick={() => void check()}>{checking ? 'Comprobando…' : 'Comprobar conexión SMTP'}</button>
    {result && <Notice kind={result.kind}>{result.text}</Notice>}
  </div>;
}

function madridToday(): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
type AdminMemberDraft = { name: string; relationship: string; birthDate: string };
type AdminCreatePhase = 'idle' | 'sending' | 'uncertain';
function AdminFamilyCreate({ userId, phase, setPhase, inFlight, onRefresh, onClose, onCreated }: { userId: number; phase: AdminCreatePhase; setPhase: (phase: AdminCreatePhase) => void; inFlight: { current: boolean }; onRefresh: () => void; onClose: () => void; onCreated: (id: number) => void }) {
  const [holder, setHolder] = useState({ name: '', contactEmail: '', phone: '', address: '', birthDate: '', paymentPreference: 'manual' });
  const [household, setHousehold] = useState(createEmptyRegistrationHousehold);
  const [members, setMembers] = useState<AdminMemberDraft[]>([]);
  const [error, setError] = useState('');
  const sending = phase === 'sending', uncertain = phase === 'uncertain';
  const today = madridToday();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlight.current || uncertain) return;
    const now = madridToday();
    const householdError = validateRegistrationHousehold(household, now);
    if (!holder.name.trim() || !holder.contactEmail.trim() || !holder.address || !holder.birthDate ||
        !isValidOptionalHouseholdBirthDate(holder.birthDate, now) || householdError ||
        members.some(member => !member.name.trim() || !member.relationship.trim() || !isValidOptionalHouseholdBirthDate(member.birthDate, now)) ||
        1 + Number(household.secondAssociate.enabled) + household.children.length + members.length > 100) {
      setError(householdError || 'Revisa los datos, las fechas de nacimiento no futuras y el máximo de 100 personas.'); return;
    }
    const payload = { ...holder, name: holder.name.trim(), contactEmail: holder.contactEmail.trim(), phone: holder.phone.trim(),
      members: members.map(member => ({ name: member.name.trim(), relationship: member.relationship.trim(), birthDate: member.birthDate })), ...household };
    inFlight.current = true; setPhase('sending'); setError('');
    try {
      const response = await fetch('/api/admin/families/v2', { method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId) }, body: JSON.stringify(payload) });
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('Respuesta no verificable');
      const data: unknown = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Respuesta no verificable');
      const result = data as Entity;
      const rejectionKeys = ['ok', 'familyCreateVersion', 'familyCreateRejected', 'error'];
      if (response.status === 400 && result.ok === false && result.familyCreateVersion === 2 && result.familyCreateRejected === true &&
          Object.keys(result).length === rejectionKeys.length && Object.keys(result).every(key => rejectionKeys.includes(key)) &&
          typeof result.error === 'string' && result.error.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(result.error)) {
        setPhase('idle'); setError(result.error); return;
      }
      if (response.status !== 201 || result.ok !== true || result.familyCreateVersion !== 2 ||
          !Number.isSafeInteger(result.id) || result.id <= 0 || result.identity?.userId !== userId ||
          result.error !== undefined || result.familyCreateRejected !== undefined) throw new Error('Resultado no verificable');
      setPhase('idle'); onCreated(result.id);
    } catch {
      setPhase('uncertain');
    } finally { inFlight.current = false; }
  };
  return <section className="pv-card pv-edit-panel" aria-labelledby="new-family-v2-title">
    <div className="pv-card-head"><div><div className="pv-overline">ALTA ADMINISTRATIVA</div><h2 id="new-family-v2-title">Registrar nueva familia</h2></div><button type="button" className="pv-icon-button" disabled={sending || uncertain} onClick={onClose} aria-label="Cerrar alta nueva"><X size={19} /></button></div>
    <Notice>Se creará pendiente, sin cuenta ni contraseña y sin registrar consentimiento del titular. El correo es solo de contacto y no proporciona acceso. El alta no activa ningún cobro.</Notice>
    {error && <Notice kind="error">{error}</Notice>}
    {uncertain && <><Notice kind="error">No se pudo confirmar el resultado. La familia podría haberse creado. No vuelvas a enviar: comprueba primero la lista de familias.</Notice><div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary" onClick={onRefresh}>Actualizar lista de familias</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => { if (window.confirm('¿Has comprobado la lista de familias y verificado si este registro se creó? No repitas un alta existente.')) { setPhase('idle'); setError(''); } }}>He comprobado el resultado</button></div></>}
    <form className="pv-form" onSubmit={submit}>
      <fieldset disabled={sending || uncertain} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'grid', gap: 17 }}>
        <div className="pv-form-grid">
          <label>Nombre del titular *<input required maxLength={160} value={holder.name} onChange={e => setHolder({ ...holder, name: e.target.value })} /></label>
          <label>Fecha de nacimiento del titular *<input required type="date" min="1000-01-01" max={today} value={holder.birthDate} onChange={e => setHolder({ ...holder, birthDate: e.target.value })} /></label>
          <label>Correo de contacto del titular *<input required type="email" maxLength={254} value={holder.contactEmail} onChange={e => setHolder({ ...holder, contactEmail: e.target.value })} /><small>No es una cuenta de acceso.</small></label>
          <label>Teléfono del titular (opcional)<input type="tel" maxLength={40} value={holder.phone} onChange={e => setHolder({ ...holder, phone: e.target.value })} /></label>
        </div>
        <RegistrationAddress onChange={address => setHolder(previous => ({ ...previous, address }))} />
        <RegistrationHousehold value={household} onChange={setHousehold} maxBirthDate={today} />
        <div><strong>Otras personas de la familia</strong><p className="pv-note">No repitas al titular, al segundo asociado ni a los hijos.</p></div>
        {members.map((member, index) => <div className="pv-form-grid" key={index}>
          <label>Nombre de otra persona *<input required maxLength={160} value={member.name} onChange={e => setMembers(previous => previous.map((item, i) => i === index ? { ...item, name: e.target.value } : item))} /></label>
          <label>Relación *<input required maxLength={80} value={member.relationship} onChange={e => setMembers(previous => previous.map((item, i) => i === index ? { ...item, relationship: e.target.value } : item))} /></label>
          <label>Fecha de nacimiento (opcional)<input type="date" min="1000-01-01" max={today} value={member.birthDate} onChange={e => setMembers(previous => previous.map((item, i) => i === index ? { ...item, birthDate: e.target.value } : item))} /></label>
          <button type="button" className="pv-link-button" onClick={() => setMembers(previous => previous.filter((_, i) => i !== index))}>Eliminar persona {index + 1}</button>
        </div>)}
        <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={1 + Number(household.secondAssociate.enabled) + household.children.length + members.length >= 100} onClick={() => setMembers(previous => [...previous, { name: '', relationship: '', birthDate: '' }])}><Plus size={15} /> Añadir otra persona</button>
        <div className="pv-actions"><button type="submit" className="pv-btn pv-btn--primary">{sending ? 'Guardando…' : 'Registrar familia pendiente'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={onClose}>Cancelar</button></div>
      </fieldset>
    </form>
  </section>;
}
function AdminFamilyContact({ familyId, userId }: { familyId: number; userId: number }) {
  const [result, setResult] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState(''); const [loading, setLoading] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const show = async () => {
    setLoading(true); setError('');
    try {
      const data = await api(`/api/admin/families/${encodeURIComponent(String(familyId))}/admin-contact/v2`, { cache: 'no-store', headers: { 'X-Expected-User-Id': String(userId) } });
      if (data.ok !== true || data.identity?.userId !== userId || !(typeof data.contactEmail === 'string' || data.contactEmail === null)) throw new Error('La respuesta de contacto está incompleta.');
      if (alive.current) setResult(data.contactEmail);
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : 'No se pudo consultar el contacto.'); }
    finally { if (alive.current) setLoading(false); }
  };
  return <div><h3>Correo de contacto administrativo</h3><p className="pv-note">Es independiente del correo de acceso, incluso si después se vincula una cuenta.</p>
    {result === undefined ? <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={loading} onClick={() => void show()}>{loading ? 'Consultando…' : 'Ver correo de contacto'}</button> : <p className="pv-card-copy">{result === null ? 'No consta un contacto administrativo para esta familia.' : result || 'No indicado'}</p>}
    {error && <Notice kind="error">{error}</Notice>}
  </div>;
}
function EventBreakdown({ item }: { item: Entity }) {
  const quantities: [string, unknown][] = [['Adultos', value(item, 'adultQty', 'adult_qty')], ['Niños', value(item, 'childQty', 'child_qty')], ['Invitados', value(item, 'guestQty', 'guest_qty')]];
  const available = quantities.filter(([, quantity]) => quantity !== undefined && quantity !== '' && Number.isSafeInteger(Number(quantity)) && Number(quantity) >= 0);
  // Guest-only legacy orders already display their guest quantity; do not invent age breakdowns.
  if (!available.some(([label]) => label === 'Adultos' || label === 'Niños')) return null;
  return <small>Desglose: {available.map(([label, quantity]) => `${label}: ${quantity}`).join(' · ')}</small>;
}


// La comprobación de sesión reduce cambios accidentales de cuenta entre pestañas;
// los endpoints actuales siguen siendo la autoridad y deben validar la sesión.
async function assertAdminSession(userId: number) {
  const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
  if (!response.ok) throw new ApiError('No se pudo confirmar la sesión de administración.', response.status);
  const data = await response.json();
  if (data?.ok !== true || data.user?.id !== userId || data.user?.role !== 'admin') throw new ApiError('La sesión de administración ha cambiado. Recarga la página.', 403);
}
const adminRequestOptions = (userId: number): RequestInit => ({ credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'X-Expected-User-Id': String(userId) } });
const positiveSafeId = (id: unknown): boolean => (typeof id === 'number' || typeof id === 'string') && /^[1-9]\d*$/.test(String(id)) && Number.isSafeInteger(Number(id));
const proofTarget = (proof: Entity) => {
  const charge = proof.charge_id, order = proof.ticket_order_id;
  if (charge != null && order != null) return 'Destino incoherente: requiere revisión';
  if (positiveSafeId(order)) return `Pedido de entradas #${order}`;
  if (positiveSafeId(charge)) return `Cargo #${charge}`;
  return charge == null && order == null ? 'Histórico sin vincular' : 'Destino no válido: requiere revisión';
};
const proofName = (proof: Entity) => String(proof.original_name || 'Justificante').replace(/\\/g, '/').split('/').pop() || 'Justificante';
const proofActions = (proof: Entity) => <div className="pv-actions"><a className="pv-btn pv-btn--small pv-btn--secondary" href={`/api/admin/transfer-proofs/${encodeURIComponent(String(proof.id))}/view`} target="_blank" rel="noopener noreferrer" aria-label={`Ver justificante ${proofName(proof)} en una pestaña nueva`}><Eye size={15} /> Ver</a><a className="pv-btn pv-btn--small pv-btn--secondary" href={`/api/admin/transfer-proofs/${encodeURIComponent(String(proof.id))}/download`} download aria-label={`Descargar justificante ${proofName(proof)}`}><Download size={15} /> Descargar</a></div>;
const validBankReference = (reference: string) => { const text = reference.trim(); return text.length > 0 && text.length <= 255 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text) && /[\p{L}\p{N}]/u.test(text.normalize('NFKC')); };
// Algunas instalaciones antiguas pueden listar pedidos sin disponer todavía del registro de entregas.
const attendeeOrders = (data: Entity): Entity[] => data.orders.map((order: Entity) => ({
  ...(data.deliveryTrackingAvailable === true
    ? { ...order, deliveryTrackingAvailable: true }
    : { ...order, ticketsDelivered: null, deliveredAt: null, deliveryTrackingAvailable: false }),
  cardAttemptTrackingAvailable: data.cardAttemptTrackingAvailable === true,
}));
const orderLockKey = (eventId: unknown, orderId: unknown) => `vv-admin-manual-order-v1:${eventId}:${orderId}`;
function orderLocked(eventId: unknown, orderId: unknown): boolean {
  try { return localStorage.getItem(orderLockKey(eventId, orderId)) !== null; } catch { return true; }
}
function setOrderLock(eventId: unknown, orderId: unknown, locked: boolean) {
  const key = orderLockKey(eventId, orderId);
  if (locked) localStorage.setItem(key, 'revision-requerida'); else localStorage.removeItem(key);
}

function AdminEventMessages({ eventId, userId, onSessionError }: { eventId: number | string; userId: number; onSessionError: (error: unknown) => void }) {
  const [texts, setTexts] = useState<{ pendingText: string; confirmedText: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  type MessageField = 'pendingText' | 'confirmedText';
  type Selection = { start: number; end: number; direction: HTMLTextAreaElement['selectionDirection'] };
  const textareas = useRef<Record<MessageField, HTMLTextAreaElement | null>>({ pendingText: null, confirmedText: null });
  const selections = useRef<Partial<Record<MessageField, Selection>>>({});
  const selectionToRestore = useRef<{ field: MessageField; selection: Selection } | null>(null);
  const pointerSelection = useRef<{ field: MessageField; selection: Selection } | null>(null);
  const [formatMessage, setFormatMessage] = useState('');
  const alive = useRef(true); const inFlight = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useLayoutEffect(() => {
    const pending = selectionToRestore.current;
    if (!pending) return;
    selectionToRestore.current = null;
    textareas.current[pending.field]?.setSelectionRange(pending.selection.start, pending.selection.end, pending.selection.direction);
    selections.current[pending.field] = pending.selection;
  }, [texts]);
  const endpoint = `/api/admin/events/${encodeURIComponent(String(eventId))}/notification-settings`;
  const readTexts = useCallback(async () => {
    await assertAdminSession(userId);
    const data = await api(endpoint, adminRequestOptions(userId));
    await assertAdminSession(userId);
    if (data.ok !== true || typeof data.pendingText !== 'string' || typeof data.confirmedText !== 'string') throw new Error('Respuesta incompleta');
    return { pendingText: data.pendingText, confirmedText: data.confirmedText };
  }, [endpoint, userId]);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setMessage(null);
    try { const result = await readTexts(); if (alive.current) setTexts(result); }
    catch (error) {
      if (!alive.current) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) onSessionError(error);
      else setMessage({ kind: 'error', text: 'No se pudieron cargar los mensajes. Vuelve a intentarlo antes de editarlos.' });
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  }, [readTexts, onSessionError]);
  useEffect(() => { void load(); }, [load]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!texts || inFlight.current || !positiveSafeId(eventId) || !positiveSafeId(userId)) return;
    inFlight.current = true; setBusy(true); setMessage(null); let sent = false;
    try {
      await assertAdminSession(userId);
      if (!alive.current) return;
      sent = true;
      const result = await api(endpoint, { ...adminRequestOptions(userId), method: 'PUT', body: JSON.stringify(texts) });
      if (result.ok !== true) throw new Error('Respuesta incompleta');
      const saved = await readTexts();
      if (!alive.current) return;
      setTexts(saved);
      setMessage(saved.pendingText === texts.pendingText && saved.confirmedText === texts.confirmedText
        ? { kind: 'success', text: 'Mensajes guardados.' }
        : { kind: 'error', text: 'Los mensajes guardados difieren de los enviados. Revisa los textos mostrados antes de continuar.' });
    } catch (error) {
      if (!alive.current) return;
      if (!sent && error instanceof ApiError && [401, 403].includes(error.status)) onSessionError(error);
      else if (sent && error instanceof ApiError && error.status === 400) setMessage({ kind: 'error', text: error.message });
      else {
        if (sent) setTexts(null);
        setMessage({ kind: 'error', text: sent ? 'No se pudo confirmar el resultado. Los mensajes podrían haberse guardado; vuelve a cargarlos antes de editar o guardar de nuevo.' : 'No se pudo confirmar la sesión. No se han enviado cambios.' });
      }
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const rememberSelection = (field: MessageField, input: HTMLTextAreaElement) => {
    selections.current[field] = { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection };
  };
  const capturePointerSelection = (field: MessageField) => {
    const input = textareas.current[field];
    if (input && document.activeElement === input) {
      rememberSelection(field, input);
      pointerSelection.current = { field, selection: selections.current[field]! };
    } else pointerSelection.current = null;
  };
  const applyFormat = (field: MessageField, format: 'bold' | 'italic' | 'bullet') => {
    const input = textareas.current[field];
    if (!input || !texts || busy) return;
    const captured = pointerSelection.current?.field === field ? pointerSelection.current.selection : null;
    pointerSelection.current = null;
    if (!captured && document.activeElement === input) rememberSelection(field, input);
    const text = texts[field];
    const previous = captured || selections.current[field] || { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection };
    const start = Math.min(previous.start, text.length), end = Math.min(previous.end, text.length);
    let nextText: string; let nextStart: number; let nextEnd: number;
    if (format === 'bullet') {
      const lineStart = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
      const lastSelected = end > start && text[end - 1] === '\n' ? end - 1 : end;
      const nextBreak = text.indexOf('\n', lastSelected);
      const lineEnd = nextBreak === -1 ? text.length : nextBreak;
      let offset = lineStart;
      const insertions: number[] = [];
      const lines = text.slice(lineStart, lineEnd).split('\n').map(line => {
        if (!line.startsWith('- ')) insertions.push(offset);
        offset += line.length + 1;
        return line.startsWith('- ') ? line : `- ${line}`;
      });
      nextText = text.slice(0, lineStart) + lines.join('\n') + text.slice(lineEnd);
      const shifted = (position: number) => position + 2 * insertions.filter(insertion => insertion <= position).length;
      nextStart = shifted(start); nextEnd = shifted(end);
    } else {
      const marker = format === 'bold' ? '**' : '*';
      const selected = text.slice(start, end);
      if (!selected) {
        nextText = text.slice(0, start) + marker + marker + text.slice(end);
        nextStart = nextEnd = start + marker.length;
      } else {
        let offset = start;
        const parts = selected.split('\n').map(part => {
          // Conservar el prefijo de una viñeta fuera del formato mantiene la lista válida.
          const prefix = (offset === 0 || text[offset - 1] === '\n') && part.startsWith('- ') ? '- ' : '';
          const body = part.slice(prefix.length);
          offset += part.length + 1;
          return { prefix, body, formatted: body ? `${prefix}${marker}${body}${marker}` : part };
        });
        const replacement = parts.map(part => part.formatted).join('\n');
        nextText = text.slice(0, start) + replacement + text.slice(end);
        nextStart = start + (parts[0].body ? parts[0].prefix.length + marker.length : 0);
        nextEnd = start + replacement.length - (parts[parts.length - 1].body ? marker.length : 0);
      }
    }
    // En móviles el foco se recupera durante el gesto, antes de actualizar React.
    input.focus({ preventScroll: true });
    if (nextText.length > 4000) {
      input.setSelectionRange(start, end, previous.direction);
      selections.current[field] = { start, end, direction: previous.direction };
      setFormatMessage('No se puede aplicar el formato: superaría los 4000 caracteres.');
      return;
    }
    const selection = { start: nextStart, end: nextEnd, direction: previous.direction };
    selectionToRestore.current = { field, selection };
    setFormatMessage('');
    setTexts({ ...texts, [field]: nextText });
  };
  const messageField = (field: MessageField, label: string, id: string) => <div style={{ display: 'grid', gap: 7 }}>
    <label htmlFor={id}>{label}</label>
    <div className="pv-actions" role="group" aria-label={`Formato: ${label}`}>
      {([['bold', 'Negrita'], ['italic', 'Cursiva'], ['bullet', 'Viñeta']] as const).map(([format, title]) => <button
        key={format} type="button" className="pv-btn pv-btn--small pv-btn--secondary" style={{ minHeight: 44, minWidth: 44 }}
        disabled={busy} aria-label={`${title}: ${label}`}
        onPointerDown={e => { capturePointerSelection(field); e.preventDefault(); }}
        onPointerCancel={() => { pointerSelection.current = null; }}
        onTouchStart={() => { const input = textareas.current[field]; if (input && document.activeElement === input) capturePointerSelection(field); }}
        onTouchCancel={() => { pointerSelection.current = null; }} onKeyDown={() => { pointerSelection.current = null; }}
        onMouseDown={e => e.preventDefault()}
        onClick={() => applyFormat(field, format)}
      >{title}</button>)}
    </div>
    <textarea id={id} ref={input => { textareas.current[field] = input; }} rows={4} maxLength={4000} value={texts?.[field] || ''} disabled={busy}
      aria-describedby="event-messages-help" onSelect={e => rememberSelection(field, e.currentTarget)} onBlur={e => rememberSelection(field, e.currentTarget)}
      onChange={e => { if (texts) { rememberSelection(field, e.currentTarget); setTexts({ ...texts, [field]: e.target.value }); setFormatMessage(''); } }} />
  </div>;
  return <section aria-labelledby="event-messages-title" style={{ marginTop: 24 }}>
    <h3 id="event-messages-title">Mensajes de correo</h3>
    <p id="event-messages-help" className="pv-note">Se añaden al correo del pedido (máximo 4000 caracteres cada uno). Selecciona texto o coloca el cursor y usa los botones. También puedes escribir **negrita**, *cursiva* o «- » al inicio de una línea. Se respetan los saltos de línea; no uses HTML. Esto no garantiza la entrega.</p>
    {message && <Notice kind={message.kind}>{message.text}</Notice>}
    {texts === null ? <>{busy ? <p className="pv-note" role="status">Cargando mensajes…</p> : <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" onClick={() => void load()}>Cargar mensajes</button>}</> : <form className="pv-form" onSubmit={save}>
      {messageField('pendingText', 'Mensaje para pedido pendiente', 'event-message-pending')}
      {messageField('confirmedText', 'Mensaje para pedido confirmado', 'event-message-confirmed')}
      {formatMessage && <p className="pv-note" role="status">{formatMessage}</p>}
      <button type="submit" className="pv-btn pv-btn--secondary" disabled={busy}>{busy ? 'Guardando mensajes…' : 'Guardar mensajes de correo'}</button>
    </form>}
  </section>;
}

type OrderDraft = { amount: string; reference: string; reviewed: boolean; reason: string; noPayment: boolean; proofReviewed: boolean };
const emptyOrderDraft = (): OrderDraft => ({ amount: '', reference: '', reviewed: false, reason: '', noPayment: false, proofReviewed: false });
function AdminEventAttendees({ event, initialRsvps, initialOrders, userId, onClose, onSessionError }: { event: Entity; initialRsvps: Entity[]; initialOrders: Entity[]; userId: number; onClose: () => void; onSessionError: (error: unknown) => void }) {
  const [rsvps, setRsvps] = useState(initialRsvps); const [orders, setOrders] = useState(initialOrders);
  const [selectedOrder, setSelectedOrder] = useState<{ source: 'public' | 'member'; id: string } | null>(null);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [publicDetailRevision, setPublicDetailRevision] = useState(0);
  const detailRef = useRef<HTMLDialogElement>(null);
  const detailCloseRef = useRef<HTMLButtonElement>(null);
  const detailOriginRef = useRef<HTMLElement | null>(null);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => { sectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, []);
  const [proofs, setProofs] = useState<Entity[] | null>(null); const [proofError, setProofError] = useState('');
  const [drafts, setDrafts] = useState<Record<string, OrderDraft>>({});
  const [action, setAction] = useState<Record<string, 'verify' | 'cancel' | undefined>>({});
  const [locksVersion, setLocksVersion] = useState(0); const [notice, setNotice] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [loading, setLoading] = useState(false); const [sending, setSending] = useState('');
  const [reviewable, setReviewable] = useState<Record<string, boolean>>({});
  const [deliveryUncertain, setDeliveryUncertain] = useState<Record<string, boolean>>({});
  const [publicBusy, setPublicBusy] = useState(false);
  const [publicDetailBusy, setPublicDetailBusy] = useState(false);
  const inFlight = useRef(false); const alive = useRef(true); const proofGeneration = useRef(0);
  useLayoutEffect(() => {
    if (!selectedOrder || !detailRef.current) return;
    const dialog = detailRef.current;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.showModal();
    detailCloseRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
      document.body.style.overflow = previousOverflow;
    };
  }, [selectedOrder]);
  const closeDetail = () => {
    if (publicBusy || publicDetailBusy || sending || loading) return;
    detailRef.current?.close();
    if (!detailOriginRef.current?.isConnected || document.activeElement !== detailOriginRef.current) {
      const table = sectionRef.current?.querySelector<HTMLElement>('.pv-reservations__scroll');
      const fallback = table && getComputedStyle(table).visibility !== 'hidden' ? table : sectionRef.current?.querySelector<HTMLElement>('#attendees-title');
      fallback?.focus({ preventScroll: true });
    }
    setSelectedOrder(null);
  };
  const openDetail = (source: 'public' | 'member', id: string) => {
    detailOriginRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelectedOrder({ source, id });
  };
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; proofGeneration.current++; }; }, []);
  useEffect(() => { const update = () => setLocksVersion(v => v + 1); window.addEventListener('storage', update); return () => window.removeEventListener('storage', update); }, []);
  const loadProofs = useCallback(async () => {
    const generation = ++proofGeneration.current;
    setProofs(null); setProofError('');
    try {
      await assertAdminSession(userId);
      const data = await api('/api/admin/transfer-proofs', adminRequestOptions(userId));
      await assertAdminSession(userId);
      if (data.ok !== true || !Array.isArray(data.proofs)) throw new Error('Respuesta incompleta');
      if (alive.current && generation === proofGeneration.current) setProofs(data.proofs);
    } catch (error) {
      if (!alive.current || generation !== proofGeneration.current) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) { onSessionError(error); return; }
      setProofError('No se pudo consultar la lista de justificantes. Actualízala antes de gestionar pedidos.');
    }
  }, [userId, onSessionError]);
  useEffect(() => { void loadProofs(); }, [loadProofs]);
  const readAttendees = async () => {
    await assertAdminSession(userId);
    const data = await api(`/api/admin/events/${encodeURIComponent(String(event.id))}/attendees`, adminRequestOptions(userId));
    await assertAdminSession(userId);
    if (data.ok !== true || !Array.isArray(data.orders) || !Array.isArray(data.rsvps)) throw new Error('Respuesta incompleta');
    return data;
  };
  const refresh = async () => {
    if (inFlight.current || publicBusy) return;
    inFlight.current = true; setLoading(true); setNotice(null);
    try {
      const data = await readAttendees();
      if (alive.current) { setOrders(attendeeOrders(data)); setRsvps(data.rsvps); setOverviewRevision(v => v + 1); setAction({}); setDeliveryUncertain({}); setReviewable(Object.fromEntries(data.orders.filter((item: Entity) => orderLocked(event.id, item.id)).map((item: Entity) => [String(item.id), true]))); setNotice({ kind: 'success', text: 'Lista actualizada. Revisa el pedido y el extracto; la actualización no repite ninguna operación.' }); }
    } catch (error) {
      if (!alive.current) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) onSessionError(error);
      else setNotice({ kind: 'error', text: 'No se pudo actualizar el pedido. Mantén el bloqueo y consulta su estado antes de actuar.' });
    } finally { inFlight.current = false; if (alive.current) setLoading(false); }
  };
  const deliver = async (order: Entity, delivered = true) => {
    const id = String(order.id);
    if (inFlight.current || publicBusy || loading || deliveryUncertain[id] || !positiveSafeId(event.id) || !positiveSafeId(id) || !positiveSafeId(userId) || (delivered && order.status !== 'paid') || order.deliveryTrackingAvailable !== true || order.cardAttemptTrackingAvailable !== true || (delivered ? ![false, null].includes(order.ticketsDelivered) : order.ticketsDelivered !== true)) return;
    const stripe = value(order, 'orderMethod', 'order_method') === 'card' || !!value(order, 'stripe_session_id', 'stripeSessionId');
    const historicalWarning = order.ticketsDelivered === null ? ' No existe un registro anterior: comprueba si las entradas ya se entregaron fuera de la aplicación antes de proceder.' : '';
    const stripeWarning = delivered && stripe ? ' ¿Has comprobado ahora en el Dashboard de Stripe que el pago corresponde a este pedido y su estado, incluidos reembolsos y disputas, permite entregar?' : '';
    if (!window.confirm(delivered ? `¿Marcar las entradas del pedido pagado #${id} como entregadas?${historicalWarning}${stripeWarning} Esta acción registra la entrega; no modifica el pago ni envía entradas.` : `¿Confirmas corregir el pedido familiar #${id} a NO entregado? Esto solo cambia el registro y no puede deshacer una entrega física. Comprueba antes lo sucedido.`)) return;
    if (delivered && stripe && !window.confirm('¿Declaras haber consultado las incidencias Stripe sin asociar disponibles en tu revisión y haberlas contrastado con este pedido en el Dashboard y que, según tu comprobación, no impiden entregarlo? Pueden aparecer incidencias nuevas entre tu revisión y la entrega o después, incluso por webhooks retrasados. Esta declaración no identifica ni acredita la revisión de eventos concretos. Un evento sin asociar no se atribuye automáticamente a entradas. Si no puedes comprobarlo, cancela y solicita revisión.')) return;
    inFlight.current = true; setSending(id); setNotice(null); let sent = false;
    try {
      await assertAdminSession(userId);
      if (!alive.current) return;
      sent = true;
      const result = await api(`/api/admin/events/${encodeURIComponent(String(event.id))}/orders/${encodeURIComponent(id)}/delivery/v1`, {
        ...adminRequestOptions(userId), method: 'POST', headers: { 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ delivered, ...(delivered && stripe ? { confirmStripeDashboard: true, confirmStripeUnmatchedRisks: true } : {}) }),
      });
      if (result.ok !== true || String(result.orderId) !== id || result.delivered !== delivered || typeof result.replay !== 'boolean') throw new Error('Respuesta incompleta');
      const data = await readAttendees();
      if (!alive.current) return;
      const updatedOrders = attendeeOrders(data);
      setOrders(updatedOrders); setRsvps(data.rsvps);
      const updated = updatedOrders.find((item: Entity) => String(item.id) === id);
      if (updated?.deliveryTrackingAvailable === true && updated?.ticketsDelivered === delivered) setNotice({ kind: 'success', text: `Registro de entrega del pedido familiar #${id} actualizado a ${delivered ? 'entregado' : 'no entregado'}. La lista de asistentes y pedidos se ha actualizado.` });
      else {
        setDeliveryUncertain(previous => ({ ...previous, [id]: true }));
        setNotice({ kind: 'error', text: `No se pudo confirmar el registro de entrega del pedido #${id} en la lista actualizada. Revisa su estado antes de volver a actuar.` });
      }
    } catch (error) {
      if (!alive.current) return;
      if (!sent && error instanceof ApiError && [401, 403].includes(error.status)) { onSessionError(error); return; }
      if (sent) setDeliveryUncertain(previous => ({ ...previous, [id]: true }));
      setNotice({ kind: 'error', text: sent && error instanceof ApiError && error.status === 409
        ? `${error.message} Actualiza asistentes y revisa el pedido antes de volver a actuar.`
        : sent ? `No se pudo confirmar el resultado para el pedido #${id}: el registro podría haber cambiado. Actualiza asistentes y comprueba su estado antes de volver a actuar.` : 'No se pudo confirmar la sesión. No se ha enviado la entrega.' });
    } finally { inFlight.current = false; if (alive.current) setSending(''); }
  };
  const deleteOrder = async (order: Entity) => {
    const id = String(order.id);
    if (inFlight.current || publicBusy || loading || orderLocked(event.id, id) || !positiveSafeId(event.id) || !positiveSafeId(id)) return;
    inFlight.current = true; setSending(id); setNotice(null);
    let sent = false;
    try {
      await assertAdminSession(userId);
      if (!alive.current) return;
      if (orderLocked(event.id, id)) throw new Error('Pedido bloqueado');
      setOrderLock(event.id, id, true); setLocksVersion(v => v + 1);
      sent = true;
      const result = await api(`/api/admin/events/${encodeURIComponent(String(event.id))}/orders/${encodeURIComponent(id)}/delete/v1`, {
        ...adminRequestOptions(userId), method: 'POST', headers: { 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ confirmDelete: true, confirmDeleteAgain: true }),
      });
      if (result.ok !== true || String(result.orderId) !== id || result.deleted !== true) throw new Error('Respuesta incompleta');
      await assertAdminSession(userId);
      if (!alive.current) return;
      setOrderLock(event.id, id, false); setLocksVersion(v => v + 1);
      setOrders(previous => previous.filter(item => String(item.id) !== id));
      setOverviewRevision(v => v + 1); setSelectedOrder(null);
      setNotice({ kind: 'success', text: `Reserva #${id} eliminada. No se ha realizado ninguna devolución.` });
      void loadProofs();
    } catch (error) {
      if (!alive.current) return;
      if (!sent && error instanceof ApiError && [401, 403].includes(error.status)) { onSessionError(error); return; }
      if (sent && error instanceof ApiError && error.status >= 400 && error.status < 500) {
        try { setOrderLock(event.id, id, false); setLocksVersion(v => v + 1); } catch { /* Mantener el bloqueo si no se puede retirar. */ }
      }
      setNotice({ kind: 'error', text: sent && error instanceof ApiError && error.status >= 400 && error.status < 500
        ? `No se ha eliminado la reserva: ${error.message}`
        : sent && error instanceof ApiError && error.status === 202 ? `${error.message} Actualiza la reserva antes de continuar.`
        : sent ? `No se pudo confirmar el resultado para la reserva #${id}. Actualiza la lista y comprueba su estado antes de volver a actuar.` : 'No se pudo confirmar la sesión. No se ha enviado la eliminación.' });
    } finally { inFlight.current = false; if (alive.current) setSending(''); }
  };
  const updateDraft = (id: string, patch: Partial<OrderDraft>) => setDrafts(previous => ({ ...previous, [id]: { ...(previous[id] || emptyOrderDraft()), ...patch } }));
  const submit = async (e: FormEvent, order: Entity, mode: 'verify' | 'cancel', proofReviewRequired: boolean) => {
    e.preventDefault();
    const id = String(order.id), draft = drafts[id] || emptyOrderDraft();
    if (inFlight.current || publicBusy || loading || orderLocked(event.id, id) || !positiveSafeId(event.id) || !positiveSafeId(id) || order.status !== 'pending' || value(order, 'orderMethod', 'order_method') !== 'manual' || order.cardAttemptTrackingAvailable !== true || proofs === null) return;
    const amountCents = eurosToCents(draft.amount);
    const expected = Number(value(order, 'amountCents', 'amount_cents'));
    if (mode === 'verify' && (!Number.isSafeInteger(expected) || expected <= 0 || expected > 4294967295 || amountCents !== expected || !validBankReference(draft.reference) || !draft.reviewed)) { setNotice({ kind: 'error', text: 'Comprueba el extracto e indica referencia bancaria y el importe exacto del pedido.' }); return; }
    if (mode === 'cancel' && (!draft.noPayment || !draft.reason.trim() || draft.reason.trim().length > 255 || (proofReviewRequired && !draft.proofReviewed))) { setNotice({ kind: 'error', text: 'Indica el motivo y confirma la ausencia de ingreso; si hay justificantes, revísalos expresamente.' }); return; }
    inFlight.current = true; setSending(id); setNotice(null);
    let posted = false;
    try {
      await assertAdminSession(userId);
      if (!alive.current) return;
      // Se persiste antes de enviar: incluso cerrar o recargar obliga a revisar.
      if (orderLocked(event.id, id)) throw new Error('La operación ya requiere revisión.');
      setOrderLock(event.id, id, true); setReviewable(previous => ({ ...previous, [id]: false })); setLocksVersion(v => v + 1);
      posted = true;
      const response = await fetch(`/api/admin/events/${encodeURIComponent(String(event.id))}/orders/${encodeURIComponent(id)}/${mode === 'verify' ? 'verify' : 'cancel'}-manual/v1`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Expected-User-Id': String(userId) },
        body: JSON.stringify(mode === 'verify' ? { amountCents, reference: draft.reference.trim() } : { confirmNoPayment: true, reason: draft.reason.trim(), ...(draft.proofReviewed ? { confirmProofNoPayment: true } : {}) }),
      });
      const data = await response.json();
      if (!response.ok || data?.ok !== true || String(data.orderId) !== id || data.status !== (mode === 'verify' ? 'paid' : 'cancelled') || typeof data.replay !== 'boolean') throw new Error('Respuesta no verificable');
      await assertAdminSession(userId);
      if (!alive.current) return;
      setOrders(previous => previous.map(item => String(item.id) === id ? { ...item, status: data.status, occupies: data.status === 'paid' ? 1 : 0 } : item));
      setOrderLock(event.id, id, false); setLocksVersion(v => v + 1);
      setAction(previous => ({ ...previous, [id]: undefined }));
      setNotice({ kind: 'success', text: mode === 'verify' ? `El servidor ha registrado el pago manual del pedido #${id} tras tu revisión.` : `La reserva del pedido #${id} se ha cancelado. Un ingreso tardío no garantiza plaza y requiere revisión y posible reembolso.` });
    } catch (error) {
      if (!alive.current) return;
      if (!posted && error instanceof ApiError && [401, 403].includes(error.status)) { onSessionError(error); return; }
      setNotice({ kind: 'error', text: posted ? `Resultado incierto para el pedido #${id}: podría haberse procesado. No repitas el envío. Actualiza el pedido y revisa manualmente su estado y el extracto antes de actuar.` : 'No se pudo preparar el envío de forma segura o confirmar la sesión. No se ha enviado ninguna operación.' });
    } finally { inFlight.current = false; if (alive.current) setSending(''); }
  };
  // Incluye la dependencia para que los cambios del almacenamiento reflejen el bloqueo al renderizar.
  void locksVersion;
  return <section ref={sectionRef} className="pv-card pv-section-gap" aria-labelledby="attendees-title">
    <div className="pv-card-head"><div><div className="pv-overline">EVENTOS · RESERVAS</div><h2 id="attendees-title" tabIndex={-1}>{event.title}</h2></div><button type="button" className="pv-icon-button" disabled={publicBusy || !!sending || loading} onClick={onClose} aria-label="Cerrar reservas"><X size={19} /></button></div>
    <Notice>Un justificante no confirma un pago. Comprueba el ingreso en el extracto bancario y concilia usando el ID del pedido.</Notice>
    {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
    <div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={loading || !!sending || publicBusy} onClick={() => void refresh()}>{loading ? 'Actualizando…' : 'Actualizar asistentes y pedidos'}</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!sending || publicBusy} onClick={() => void loadProofs()}>Actualizar justificantes</button></div>
    {proofError && <Notice kind="error">{proofError}</Notice>}
    {proofs === null && !proofError && <p className="pv-note" role="status">Consultando justificantes…</p>}
    {positiveSafeId(event.id) && <EventReservationsOverview key={`${event.id}:${userId}`} eventId={Number(event.id)} userId={userId} refreshToken={overviewRevision} memberOrders={orders}
      memberBusy={loading || !!sending} memberUncertain={deliveryUncertain} onPublicBusyChange={setPublicBusy} onPublicUpdated={() => setPublicDetailRevision(v => v + 1)}
      onMemberDelivery={(id, delivered) => { const order = orders.find(item => String(item.id) === id); if (order) void deliver(order, delivered); }}
      onOpenPublic={id => openDetail('public', id)} onOpenMember={id => openDetail('member', id)} />}
    {selectedOrder && <dialog ref={detailRef} className="pv-reservation-modal" aria-labelledby="reservation-modal-title" onCancel={event => { event.preventDefault(); closeDetail(); }}>
      <header className="pv-reservation-modal__header"><h2 id="reservation-modal-title">Reserva {selectedOrder.source === 'public' ? 'pública' : 'de socio'} #{selectedOrder.id}</h2><button ref={detailCloseRef} type="button" disabled={publicBusy || publicDetailBusy || !!sending || loading} onClick={closeDetail} aria-label="Cerrar detalle de la reserva">Cerrar</button></header>
      <div className="pv-reservation-modal__body">
      {selectedOrder.source === 'member' && notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {selectedOrder.source === 'member' && proofError && <Notice kind="error">{proofError}</Notice>}
      {selectedOrder.source === 'public' ? <fieldset disabled={publicBusy || !!sending || loading} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}><PublicEventOrdersAdmin key={`${selectedOrder.id}:${publicDetailRevision}`} eventId={Number(event.id)} userId={userId} selectedOrderId={selectedOrder.id} onUpdated={() => setOverviewRevision(v => v + 1)} onBusyChange={setPublicDetailBusy} /></fieldset> :
      <fieldset disabled={publicBusy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}><div style={{ minWidth: 0 }}><h3>Detalle del pedido de socio #{selectedOrder.id}</h3>{orders.some(order => String(order.id) === selectedOrder.id) ? <div className="pv-stack">{orders.filter(order => String(order.id) === selectedOrder.id).map((order, index) => {
      const id = String(order.id), draft = drafts[id] || emptyOrderDraft(), method = value(order, 'orderMethod', 'order_method'), manual = method === 'manual';
      const paymentMethod = value(order, 'paymentMethod', 'payment_method'), paymentDestination = value(order, 'paymentDestination', 'payment_destination');
      const associated = (proofs || []).filter(proof => positiveSafeId(proof.ticket_order_id) && String(proof.ticket_order_id) === id && proof.charge_id == null);
      const familyId = value(order, 'familyId', 'family_id');
      const historical = (proofs || []).filter(proof => positiveSafeId(familyId) && String(proof.family_id) === String(familyId) && proof.charge_id == null && proof.ticket_order_id == null);
      const proofReviewRequired = associated.length > 0 || historical.length > 0;
      const locked = orderLocked(event.id, id), selectedAction = action[id];
      return <article className="pv-ticket-box" style={{ marginTop: 0, minWidth: 0, overflowWrap: 'anywhere' }} key={id || index} aria-label={`Pedido ${id}`}>
        <strong>Pedido #{id}</strong><p className="pv-note">{value(order, 'name', 'familyName', 'family_name', 'family_users', 'address', 'family_address') || `Familia #${value(order, 'familyId', 'family_id') || '—'}`}</p>
        <p className="pv-note">Familiares: {value(order, 'memberQty', 'member_qty') ?? '—'} · Invitados: {value(order, 'guestQty', 'guest_qty') ?? '—'} · Importe: <strong>{money(value(order, 'amountCents', 'amount_cents'))}</strong></p>
        <EventBreakdown item={order} /><p className="pv-note">Método: {manual ? paymentMethod === 'bizum' ? 'Bizum' : paymentMethod === 'transfer' ? 'Transferencia' : 'Manual (método no registrado)' : method === 'card' || (!method && value(order, 'stripe_session_id', 'stripeSessionId')) ? 'Tarjeta (Stripe)' : 'No indicado'} · Estado del pedido: <Badge tone={statusTone(order.status)}>{statusText(order.status)}</Badge></p>
        {manual && <p className="pv-note">Destino registrado en el pedido: {typeof paymentDestination === 'string' && paymentDestination.trim() ? paymentDestination : 'No consta'}. Los cambios posteriores en el evento no modifican este destino.</p>}
        {order.cardAttemptState != null && <p className="pv-note">Estado del intento de tarjeta: <Badge tone={statusTone(order.cardAttemptState)}>{({ created: 'Creado', open: 'Abierto' } as Record<string, string>)[String(order.cardAttemptState)] || statusText(order.cardAttemptState)}</Badge> · Motivo: {order.cardAttemptReason || 'Sin motivo registrado'}</p>}
        {order.cardAttemptMismatch && <Notice kind="error">Los datos de método, evento, familia o cantidades del intento de tarjeta son contradictorios. Solicita revisión; no lo gestiones como transferencia.</Notice>}
        {order.cardAttemptTrackingAvailable === false && <p className="pv-note">No se puede comprobar el registro de intentos de tarjeta. La gestión manual y la entrega están deshabilitadas hasta que esté disponible.</p>}
        {(method === 'card' || (!method && value(order, 'stripe_session_id', 'stripeSessionId'))) && order.status === 'paid' && <Notice kind="error">Antes de entregar, comprueba en el Dashboard de Stripe el pago de este pedido, sus reembolsos y disputas. Consulta también las incidencias Stripe sin asociar: no se asignan automáticamente a entradas. Pueden aparecer incidencias nuevas entre tu revisión y la entrega o después; la declaración no identifica ni acredita la revisión de eventos concretos. Si no puedes comprobarlo, no entregues y solicita revisión.</Notice>}
        <p className="pv-note">Entrega de entradas: <Badge tone={order.ticketsDelivered === true ? 'good' : 'neutral'}>{order.ticketsDelivered === true ? 'Entregadas' : order.ticketsDelivered === false ? 'Sin marcar como entregadas' : order.deliveryTrackingAvailable ? 'Sin registro histórico' : 'Estado no disponible'}</Badge>{order.ticketsDelivered === true && order.deliveredAt ? ` · Registrada: ${date(order.deliveredAt, true)}` : ''}</p>
        {order.ticketsDelivered === null && order.deliveryTrackingAvailable === true && <p className="pv-note">Comprueba si las entradas ya se entregaron antes de registrar la entrega; no hay constancia anterior en la aplicación.</p>}
        {order.status === 'paid' ? <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={publicBusy || order.deliveryTrackingAvailable !== true || order.cardAttemptTrackingAvailable !== true || ![false, null].includes(order.ticketsDelivered) || !positiveSafeId(event.id) || !positiveSafeId(id) || !!sending || loading || !!deliveryUncertain[id]} onClick={() => void deliver(order)} aria-label={`Marcar entradas entregadas del pedido ${id}`}>{sending === id ? 'Registrando…' : 'Marcar entradas entregadas'}</button> : <p className="pv-note">La entrega solo se puede marcar para pedidos pagados. El pago y la entrega son estados distintos.</p>}
        <h3 style={{ marginTop: 15 }}>Justificantes del pedido #{id}</h3>
        {proofs === null ? <p className="pv-note">Lista de justificantes no disponible; no se puede concluir que no existan.</p> : associated.length ? <div className="pv-stack">{associated.map(proof => <div key={proof.id}><small style={{ display: 'block', overflowWrap: 'anywhere' }}>{proofName(proof)} · Recibido: {date(proof.created_at, true)}</small>{proofActions(proof)}</div>)}</div> : <p className="pv-note">No hay justificantes vinculados visibles para este pedido. Los históricos sin vincular no se asignan automáticamente.</p>}
        {historical.length > 0 && <><h3 style={{ marginTop: 15 }}>Justificantes históricos sin vincular de esta familia</h3><p className="pv-note">Podrían corresponder a este pedido, pero no se asignan automáticamente.</p><div className="pv-stack">{historical.map(proof => <div key={proof.id}><small style={{ display: 'block', overflowWrap: 'anywhere' }}>{proofName(proof)} · Recibido: {date(proof.created_at, true)}</small>{proofActions(proof)}</div>)}</div></>}
        {locked && <Notice kind="error">Este pedido tiene un resultado no confirmado o pendiente de revisión. No repitas el envío. Actualiza la lista, revisa el extracto y coordina la revisión con administración; el bloqueo solo es local a este navegador.</Notice>}
        {locked && <div className="pv-actions"><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!sending || loading} onClick={() => void refresh()}>Actualizar reserva</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!sending || loading || !reviewable[id]} onClick={() => { if (window.confirm(`¿Has actualizado y revisado manualmente el pedido #${id}, los pagos y el extracto, y coordinado que no existe una operación en curso? Quitar el bloqueo no confirma ningún resultado.`)) { try { setOrderLock(event.id, id, false); setLocksVersion(v => v + 1); setNotice({ kind: 'error', text: `Bloqueo local retirado para el pedido #${id}. Comprueba de nuevo el extracto antes de cualquier operación.` }); } catch { setNotice({ kind: 'error', text: 'No se pudo retirar el bloqueo local.' }); } } }}>He revisado el resultado; retirar bloqueo local</button></div>}
        {manual && order.cardAttemptTrackingAvailable === true && order.status === 'pending' && positiveSafeId(event.id) && positiveSafeId(id) && <>
          <div className="pv-actions" style={{ marginTop: 15 }}><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={locked || !!sending || loading || proofs === null} onClick={() => setAction(previous => ({ ...previous, [id]: selectedAction === 'verify' ? undefined : 'verify' }))}>Registrar ingreso manual</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={locked || !!sending || loading || proofs === null} onClick={() => setAction(previous => ({ ...previous, [id]: selectedAction === 'cancel' ? undefined : 'cancel' }))}>Cancelar reserva pendiente</button></div>
          {selectedAction === 'verify' && <form className="pv-form" aria-label={`Registrar ingreso del pedido ${id}`} onSubmit={e => void submit(e, order, 'verify', proofReviewRequired)}>
            <p className="pv-note">Revisa personalmente el extracto bancario y usa el identificador único de la operación bancaria, no el nombre ni el concepto. Referencias distintas pueden corresponder al mismo ingreso; compruébalo manualmente. Si un ingreso cubre varios cargos, solicita revisión especial. El archivo adjunto no demuestra que se haya recibido el ingreso.</p>
            <label>Importe ingresado (€)<input required inputMode="decimal" value={draft.amount} onChange={e => updateDraft(id, { amount: e.target.value, reviewed: false })} /></label>
            <label>Referencia bancaria identificadora<input required maxLength={255} value={draft.reference} onChange={e => updateDraft(id, { reference: e.target.value, reviewed: false })} /></label>
            <label className="pv-checkbox"><input type="checkbox" checked={draft.reviewed} onChange={e => updateDraft(id, { reviewed: e.target.checked })} /><span>Confirmo que he revisado el extracto y que el ingreso corresponde a este pedido.</span></label>
            <button type="submit" className="pv-btn pv-btn--primary" disabled={locked || !!sending || loading || !draft.reviewed}>{sending === id ? 'Registrando…' : 'Confirmar ingreso recibido'}</button>
          </form>}
          {selectedAction === 'cancel' && <form className="pv-form" aria-label={`Cancelar reserva del pedido ${id}`} onSubmit={e => void submit(e, order, 'cancel', proofReviewRequired)}>
            <Notice>La cancelación libera la reserva. Si llega un ingreso tardío, no se garantiza plaza: requiere revisión y posible reembolso.</Notice>
            <p className="pv-note">Los justificantes con borrado físico pendiente no aparecen en la lista; el servidor puede exigir confirmación adicional. Si no puedes revisar la documentación necesaria, solicita revisión administrativa.</p>
            <label>Motivo de cancelación<textarea required maxLength={255} rows={2} value={draft.reason} onChange={e => updateDraft(id, { reason: e.target.value })} /></label>
            <label className="pv-checkbox"><input type="checkbox" checked={draft.noPayment} onChange={e => updateDraft(id, { noPayment: e.target.checked })} /><span>Confirmo expresamente que he revisado el extracto y no se ha recibido ningún ingreso para este pedido.</span></label>
            <label className="pv-checkbox"><input type="checkbox" checked={draft.proofReviewed} onChange={e => updateDraft(id, { proofReviewed: e.target.checked })} /><span>Confirmo que, pese a cualquier justificante vinculado o histórico de la familia, he revisado los documentos disponibles y comprobado en el extracto que no se recibió el ingreso. {proofReviewRequired ? 'Confirmación obligatoria por los justificantes visibles.' : 'Solo márcala si necesitas confirmar también los justificantes no visibles.'}</span></label>
            <button type="submit" className="pv-btn pv-btn--primary" disabled={locked || !!sending || loading || !draft.noPayment || (proofReviewRequired && !draft.proofReviewed)}>{sending === id ? 'Cancelando…' : 'Confirmar cancelación de reserva'}</button>
          </form>}
        </>}
        <DeleteReservationControl orderId={id} disabled={locked || !!sending || loading || publicBusy} onDelete={() => void deleteOrder(order)} />
      </article>;
    })}</div> : <p className="pv-note">No se encontró este pedido. Actualiza la lista.</p>}<p className="pv-note">Solo los pedidos con estado «Pagado» representan pagos confirmados.</p></div></fieldset>}
      </div>
    </dialog>}
    <details style={{ marginTop: 24 }}><summary>Confirmaciones de asistencia ({rsvps.length})</summary><p className="pv-note">Las confirmaciones de asistencia no son pedidos ni se suman al resumen de entradas.</p>{rsvps.length ? <div className="pv-list">{rsvps.map((r, index) => <div className="pv-list-row" key={r.id || index}><div><strong>{value(r, 'name', 'familyName', 'family_name', 'family_users', 'address', 'family_address') || `Familia #${value(r, 'familyId', 'family_id') || '—'}`}</strong><small>{value(r, 'email', 'phone') || ''}</small><EventBreakdown item={r} /></div><Badge tone={flag(r.attending) ? 'good' : 'neutral'}>{flag(r.attending) ? 'Asistirá' : 'No asistirá'}</Badge></div>)}</div> : <p className="pv-note">Todavía no hay confirmaciones de asistencia.</p>}</details>
    <details style={{ marginTop: 16 }}><summary>Estado de avisos de familias</summary><AdminEventNotices eventId={event.id} userId={userId} onAccessError={status => {
      onClose();
      onSessionError(new ApiError('La sesión de administración ha cambiado. Inicia sesión de nuevo.', status === 409 ? 401 : status));
    }} /></details>
  </section>;
}

function AdminProofPurges({ userId, onSessionError }: { userId: number; onSessionError: (error: unknown) => void }) {
  const [open, setOpen] = useState(false); const [purges, setPurges] = useState<Entity[] | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'success'; text: string } | null>(null);
  const [busy, setBusy] = useState(false); const inFlight = useRef(false); const alive = useRef(true);
  const [uncertain, setUncertain] = useState<Record<string, boolean>>({});
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setMessage(null);
    try {
      await assertAdminSession(userId);
      const data = await api('/api/admin/transfer-proofs/purges', adminRequestOptions(userId));
      await assertAdminSession(userId);
      if (data.ok !== true || !Array.isArray(data.purges)) throw new Error('Respuesta incompleta');
      if (alive.current) { setPurges(data.purges); setUncertain({}); }
    } catch (error) {
      if (!alive.current) return;
      if (error instanceof ApiError && [401, 403].includes(error.status)) onSessionError(error);
      else setMessage({ kind: 'error', text: 'No se pudo consultar la lista de purgas pendientes.' });
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  const retry = async (entry: Entity) => {
    const id = String(entry.proof_id);
    if (inFlight.current || uncertain[id] || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return;
    if (!window.confirm(`¿Reintentar la purga pendiente del justificante ${id}? El documento ya está oculto; las copias de seguridad pueden conservarlo.`)) return;
    inFlight.current = true; setBusy(true); setMessage(null);
    let posted = false;
    try {
      await assertAdminSession(userId);
      if (!alive.current) return;
      posted = true;
      // El navegador envía Origin en el POST same-origin; Origin no es una cabecera manipulable desde JavaScript.
      const response = await fetch(`/api/admin/transfer-proofs/${encodeURIComponent(id)}/purge`, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-Expected-User-Id': String(userId) }, body: '{}' });
      const result = await response.json();
      if (result?.ok !== true || result.id !== id || typeof result.purgePending !== 'boolean' || !((response.status === 200 && result.purgePending === false) || (response.status === 202 && result.purgePending === true))) throw new Error('Resultado no verificable');
      await assertAdminSession(userId);
      if (!alive.current) return;
      if (!result.purgePending) setPurges(previous => previous?.filter(item => item.proof_id !== id) || []);
      setMessage({ kind: result.purgePending ? 'error' : 'success', text: result.purgePending ? `La purga ${id} continúa pendiente; consulta el almacenamiento y vuelve a intentarlo manualmente si procede.` : `La purga ${id} se ha completado según el servidor. Las copias de seguridad o réplicas pueden conservar el documento.` });
    } catch (error) {
      if (!alive.current) return;
      if (!posted && error instanceof ApiError && [401, 403].includes(error.status)) { onSessionError(error); return; }
      if (posted) setUncertain(previous => ({ ...previous, [id]: true }));
      setMessage({ kind: 'error', text: posted ? `Resultado incierto de la purga ${id}. No se ha reintentado; actualiza la lista y revisa el estado antes de actuar.` : 'No se pudo confirmar la sesión; no se envió la purga.' });
    } finally { inFlight.current = false; if (alive.current) setBusy(false); }
  };
  return <div style={{ marginTop: 20 }}>
    <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" aria-expanded={open} onClick={() => { if (open) setOpen(false); else { setOpen(true); void load(); } }}> {open ? 'Cerrar purgas pendientes' : 'Ver purgas pendientes'}</button>
    {open && <section aria-label="Purgas pendientes" style={{ marginTop: 16 }}>
      <h3>Purgas físicas pendientes</h3><p className="pv-note">El justificante está oculto; el borrado físico puede estar pendiente. Las copias de seguridad o réplicas pueden conservarlo. Se muestran como máximo 100 tareas; la ausencia de una tarea no confirma por sí sola su resultado.</p>
      {message && <Notice kind={message.kind}>{message.text}</Notice>}
      <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={busy} onClick={() => void load()}>{busy ? 'Consultando…' : 'Actualizar purgas'}</button>
      {purges === null ? <p className="pv-note">{busy ? 'Cargando purgas…' : 'Lista no disponible.'}</p> : purges.length === 0 ? <p className="pv-note">No hay purgas pendientes en esta lista.</p> : <div className="pv-stack" style={{ marginTop: 15 }}>{purges.map(entry => <div className="pv-ticket-box" key={String(entry.proof_id)} style={{ marginTop: 0, overflowWrap: 'anywhere' }}><strong>Justificante {String(entry.proof_id)}</strong><p className="pv-note">Familia #{entry.family_id} · Registrada: {date(entry.created_at, true)} · Almacén: {entry.storage === 'filesystem' ? 'archivos' : entry.storage === 'mysql' ? 'base de datos' : 'no reconocido'}</p><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={busy || !!uncertain[String(entry.proof_id)]} onClick={() => void retry(entry)}>Reintentar purga</button></div>)}</div>}
    </section>}
  </div>;
}

export default function AdminArea() {
  const location = useLocation(); const path = location.pathname.replace(/\/$/, '') || '/admin';
  const [user, setUser] = useState<Entity | null>(null); const [counts, setCounts] = useState<Entity>({});
  const [families, setFamilies] = useState<Entity[]>([]); const [charges, setCharges] = useState<Entity[]>([]); const [events, setEvents] = useState<Entity[]>([]); const [settings, setSettings] = useState<Record<string, string>>({}); const [smtpConfigured, setSmtpConfigured] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true); const [gate, setGate] = useState<{ status: number; message: string } | null>(null);
  const [sectionErrors, setSectionErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(''); const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [query, setQuery] = useState(''); const [statusFilter, setStatusFilter] = useState('all');
  const [editFamily, setEditFamily] = useState<Entity | null>(null); const [year, setYear] = useState(String(new Date().getFullYear()));
  const [showFamilyCreate, setShowFamilyCreate] = useState(false);
  const [showNewFamily, setShowNewFamily] = useState(false);
  const [newFamilyPhase, setNewFamilyPhase] = useState<AdminCreatePhase>('idle');
  const newFamilyInFlight = useRef(false);
  const [familyMembers, setFamilyMembers] = useState<{ family: Entity; members: Entity[] | null; error: string } | null>(null);
  const [showProofs, setShowProofs] = useState(false);
  const [proofs, setProofs] = useState<Entity[] | null>(null);
  const [proofsError, setProofsError] = useState('');
  const familyMembersRequest = useRef(0); const proofsRequest = useRef(0);
  const [familyDraft, setFamilyDraft] = useState<{ name: string; address: string; phone: string; source: string; status: string; existingBefore2026: boolean; members: { name: string; relationship: string }[] }>({ name: '', address: '', phone: '', source: '', status: 'pending', existingBefore2026: false, members: [] });
  const [showLink, setShowLink] = useState(false);
  const [linkCandidates, setLinkCandidates] = useState<Entity[] | null>(null);
  const [linkCandidateId, setLinkCandidateId] = useState(''); const [linkFamilyId, setLinkFamilyId] = useState('');
  const [showHistorical, setShowHistorical] = useState(false);
  const [historical, setHistorical] = useState({ familyId: '', amount: '', dueDate: '', reference: '', paidAt: '' });
  const [extra, setExtra] = useState({ familyId: '', description: '', amount: '', dueDate: '' });
  const [eventForm, setEventForm] = useState<EventForm | null>(null); const [eventId, setEventId] = useState<number | string | null>(null);
  const [eventSlugError, setEventSlugError] = useState(''); const eventSlugRef = useRef<HTMLInputElement>(null);
  const [newEventImage, setNewEventImage] = useState<File | null>(null);
  const [eventCreateUncertain, setEventCreateUncertain] = useState(false);
  const [attendees, setAttendees] = useState<{ event: Entity; rsvps: Entity[]; orders: Entity[] } | null>(null);
  const [familyRegistration, setFamilyRegistration] = useState<{ family: Entity; details: RegistrationDetails | null; error: string } | null>(null);
  const [exportingRegistration, setExportingRegistration] = useState('');
  const [registrationExportError, setRegistrationExportError] = useState('');
  const familyRegistrationRequest = useRef(0);
  const registrationExportGeneration = useRef(0);
  const registrationExportController = useRef<AbortController | null>(null);
  const registrationExportUrls = useRef(new Set<{ url: string; timer: number }>());
  const registrationExportView = useRef<{ userId: unknown } | null>(null);
  const logoutPending = useRef(false);
  const cancelRegistrationExport = useCallback(() => {
    registrationExportGeneration.current++;
    registrationExportController.current?.abort();
    registrationExportController.current = null;
  }, []);
  const invalidateRegistrationExport = useCallback(() => {
    cancelRegistrationExport();
    for (const resource of registrationExportUrls.current) { window.clearTimeout(resource.timer); URL.revokeObjectURL(resource.url); }
    registrationExportUrls.current.clear();
  }, [cancelRegistrationExport]);
  const handleError = useCallback((error: unknown) => { const err = error instanceof Error ? error : new Error('Se ha producido un error inesperado.'); if (error instanceof ApiError && (error.status === 401 || error.status === 403)) { invalidateRegistrationExport(); familyRegistrationRequest.current++; setFamilyRegistration(null); setGate({ status: error.status, message: err.message }); } else setMessage({ kind: 'error', text: err.message }); }, [invalidateRegistrationExport]);
  const onAnnouncementsAccessError = useCallback((status: number) => handleError(new ApiError('La sesión de administración ha cambiado. Inicia sesión de nuevo.', status)), [handleError]);
  const loadSection = useCallback(async (section: string) => {
    const paths: Record<string, string> = { families: '/api/admin/families', charges: '/api/admin/charges', events: '/api/admin/events', settings: '/api/admin/settings' };
    try {
      const data = await api(paths[section]);
      if (section === 'families') { if (!Array.isArray(data.families)) throw new Error('La respuesta de familias está incompleta.'); setFamilies(data.families); }
      if (section === 'charges') { if (!Array.isArray(data.charges)) throw new Error('La respuesta de cargos está incompleta.'); setCharges(data.charges); }
      if (section === 'events') { if (!Array.isArray(data.events)) throw new Error('La respuesta de eventos está incompleta.'); setEvents(data.events); }
      if (section === 'settings') { if (!data.settings || typeof data.settings !== 'object') throw new Error('La respuesta de configuración está incompleta.'); const incoming = data.settings; const clean: Record<string, string> = {}; settingKeys.forEach(key => { clean[key] = incoming[key] == null ? '' : String(incoming[key]); }); setSettings(clean); setSmtpConfigured(typeof data.smtpConfigured === 'boolean' ? data.smtpConfigured : null); }
      setSectionErrors(prev => ({ ...prev, [section]: '' }));
    } catch (e) { if (e instanceof ApiError && (e.status === 401 || e.status === 403)) throw e; const text = e instanceof Error ? e.message : 'No se han podido cargar los datos.'; setSectionErrors(prev => ({ ...prev, [section]: text })); throw e; }
  }, []);
  const load = useCallback(async () => {
    logoutPending.current = false; invalidateRegistrationExport(); setExportingRegistration(''); setRegistrationExportError(''); familyRegistrationRequest.current++; setFamilyRegistration(null); setLoading(true); setGate(null);
    try {
      const auth = await api('/api/auth/me'); if (!auth.user) throw new ApiError('Inicia sesión para continuar.', 401);
      const overview = await api('/api/admin/overview'); setUser(auth.user); setCounts(overview.counts || {});
      const results = await Promise.allSettled(['families', 'charges', 'events', 'settings'].map(loadSection));
      const authError = results.find(result => result.status === 'rejected' && result.reason instanceof ApiError && [401, 403].includes(result.reason.status));
      if (authError?.status === 'rejected') throw authError.reason;
    } catch (e) { const err = e instanceof Error ? e : new Error('No se ha podido cargar el panel.'); setGate({ status: e instanceof ApiError ? e.status : 0, message: err.message }); }
    finally { setLoading(false); }
  }, [invalidateRegistrationExport, loadSection]);
  useEffect(() => { void load(); }, [load]);
  // La limpieza de layout invalida antes de que una respuesta tardía pueda usar la nueva vista.
  useLayoutEffect(() => {
    registrationExportView.current = path === '/admin/configuracion' && user && !loading && !gate ? { userId: user.id } : null;
    setExportingRegistration(''); setRegistrationExportError('');
    return () => { registrationExportView.current = null; invalidateRegistrationExport(); };
  }, [location.pathname, location.search, location.hash, location.key, user?.id, loading, gate, invalidateRegistrationExport]);
  useEffect(() => { setMessage(null); setEditFamily(null); setEventForm(null); setAttendees(null); setShowFamilyCreate(false); setShowHistorical(false); setShowLink(false); familyMembersRequest.current++; proofsRequest.current++; familyRegistrationRequest.current++; setFamilyMembers(null); setFamilyRegistration(null); setRegistrationExportError(''); setShowProofs(false); setProofs(null); setProofsError(''); }, [location.pathname]);
  useEffect(() => () => { familyRegistrationRequest.current++; }, []);
  const run = async (key: string, action: () => Promise<void>, success?: string) => { setBusy(key); setMessage(null); try { await action(); if (success) setMessage({ kind: 'success', text: success }); } catch (e) { handleError(e); } finally { setBusy(''); } };
  const refreshCounts = async () => { const data = await api('/api/admin/overview'); setCounts(data.counts || {}); };
  const reload = (section: string) => void run(`reload-${section}`, () => loadSection(section));
  const sectionError = (section: string) => sectionErrors[section] ? <Notice kind="error">{sectionErrors[section]} <button type="button" className="pv-link-button" onClick={() => reload(section)}>Reintentar</button></Notice> : null;
  const logout = () => { logoutPending.current = true; invalidateRegistrationExport(); setExportingRegistration(''); setRegistrationExportError(''); familyRegistrationRequest.current++; setFamilyRegistration(null); void run('logout', async () => { try { await api('/api/auth/logout', send('POST')); setGate({ status: 401, message: '' }); } catch (error) { logoutPending.current = false; throw error; } }); };
  if (loading) return <div className="pv-loading" role="status"><LoaderCircle className="pv-spin" size={27} /><span>Preparando el panel…</span></div>;
  if (gate || !user) return <Gate status={gate?.status || 0} error={gate?.message || 'No se ha podido cargar el panel.'} retry={load} />;
  const pendingFamilies = families.filter(f => f.status === 'pending');
  const visibleCharges = charges.filter(c => !(c.kind === 'annual' && Number(c.year) === 2026 && c.status === 'exempt'));
  const filteredFamilies = families.filter(f => { const needle = query.toLocaleLowerCase('es').trim(); return (statusFilter === 'all' || f.status === statusFilter) && (!needle || [f.id, f.address, f.phone, f.name, f.email, f.userName, f.userEmail].some(v => String(v || '').toLocaleLowerCase('es').includes(needle))); });
  const countValue = (keys: string[], fallback?: number) => { const found = value(counts, ...keys); return found === undefined ? (fallback === undefined ? '—' : fallback) : found; };
  const familyLabel = (f: Entity) => value(f, 'name', 'userName', 'user_name', 'contactName', 'contact_name', 'owner_name') || f.address || `Familia #${f.id}`;
  const selectedCandidate = linkCandidates?.find(candidate => String(candidate.userId) === linkCandidateId);
  const linkTargets = families.filter(f => value(f, 'userId', 'user_id') === undefined && String(f.id) !== String(selectedCandidate?.familyId));
  const selectedLinkFamily = linkTargets.find(f => String(f.id) === linkFamilyId);
  const closeFamilyRegistration = () => { familyRegistrationRequest.current++; setFamilyRegistration(null); };
  const loadFamilyRegistration = (family: Entity) => {
    if (familyMembers && String(familyMembers.family.id) !== String(family.id)) { familyMembersRequest.current++; setFamilyMembers(null); }
    if (editFamily && String(editFamily.id) !== String(family.id)) setEditFamily(null);
    const request = ++familyRegistrationRequest.current;
    setFamilyRegistration({ family, details: null, error: '' });
    void api(`/api/admin/families/${encodeURIComponent(String(family.id))}/registration-details`, { cache: 'no-store' }).then(data => {
      const details = registrationDetails(data);
      if (familyRegistrationRequest.current === request) setFamilyRegistration({ family, details, error: '' });
    }).catch(error => {
      if (familyRegistrationRequest.current === request) setFamilyRegistration({ family, details: null, error: error instanceof Error ? error.message : 'No se han podido cargar los datos del alta.' });
    });
  };
  const downloadRegistrationCsv = async (type: 'registration-comments' | 'member-contacts' | 'admin-family-contacts') => {
    if (logoutPending.current || gate || loading || !user || !registrationExportView.current || registrationExportView.current.userId !== user.id) return;
    cancelRegistrationExport();
    const generation = registrationExportGeneration.current;
    const controller = new AbortController();
    registrationExportController.current = controller;
    const isCurrent = () => generation === registrationExportGeneration.current && !controller.signal.aborted && !logoutPending.current && registrationExportView.current !== null && registrationExportView.current.userId === user.id;
    setExportingRegistration(type); setRegistrationExportError('');
    let objectUrl = '';
    try {
      let response: Response;
      try { response = await fetch(`/api/admin/export/${type}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, ...(type === 'admin-family-contacts' ? { headers: { 'X-Expected-User-Id': String(user.id) } } : {}) }); }
      catch { throw new Error('No se ha podido conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.'); }
      if (!isCurrent()) return;
      if (!response.ok) {
        let error = '';
        try { const data = await response.json(); if (typeof data.error === 'string') error = data.error; } catch { /* La respuesta puede no ser JSON. */ }
        if (!isCurrent()) return;
        throw new Error(error || `No se ha podido descargar el CSV (${response.status}).`);
      }
      if (!/^text\/csv(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('El servidor no ha devuelto un CSV válido.');
      const blob = await response.blob();
      if (!isCurrent()) return;
      objectUrl = URL.createObjectURL(blob);
      if (!isCurrent()) return;
      const link = document.createElement('a');
      try {
        if (!isCurrent()) return;
        link.href = objectUrl; link.download = type === 'registration-comments' ? 'comentarios-alta.csv' : type === 'member-contacts' ? 'contactos-segundo-asociado.csv' : 'contactos-administrativos-familias.csv';
        document.body.appendChild(link);
        if (!isCurrent()) return;
        link.click();
      } finally { link.remove(); }
      if (isCurrent()) {
        const resource = { url: objectUrl, timer: 0 };
        resource.timer = window.setTimeout(() => { URL.revokeObjectURL(resource.url); registrationExportUrls.current.delete(resource); }, 1000);
        registrationExportUrls.current.add(resource);
        objectUrl = '';
      }
    } catch (error) { if (isCurrent()) setRegistrationExportError(error instanceof Error ? error.message : 'No se ha podido descargar el CSV.'); }
    finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (isCurrent()) { registrationExportController.current = null; setExportingRegistration(''); }
    }
  };
  const closeFamilyMembers = () => { familyMembersRequest.current++; setFamilyMembers(null); };
  const loadFamilyMembers = (family: Entity) => {
    if (familyRegistration && String(familyRegistration.family.id) !== String(family.id)) closeFamilyRegistration();
    if (editFamily && String(editFamily.id) !== String(family.id)) setEditFamily(null);
    const request = ++familyMembersRequest.current;
    setFamilyMembers({ family, members: null, error: '' });
    void run('family-members', async () => {
      try {
        const data = await api(`/api/admin/families/${encodeURIComponent(String(family.id))}/members`);
        if (!Array.isArray(data.members)) throw new Error('La respuesta de miembros está incompleta.');
        if (familyMembersRequest.current === request) setFamilyMembers({ family, members: data.members, error: '' });
      } catch (error) {
        if (familyMembersRequest.current !== request) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) throw error;
        setFamilyMembers({ family, members: null, error: error instanceof Error ? error.message : 'No se han podido cargar los miembros.' });
      }
    });
  };
  const closeProofs = () => { proofsRequest.current++; setShowProofs(false); setProofs(null); setProofsError(''); };
  const loadProofs = () => {
    const request = ++proofsRequest.current;
    setShowProofs(true); setProofs(null); setProofsError('');
    void run('transfer-proofs', async () => {
      try {
        const data = await api('/api/admin/transfer-proofs');
        if (!Array.isArray(data.proofs)) throw new Error('La respuesta de justificantes está incompleta.');
        if (proofsRequest.current === request) setProofs(data.proofs);
      } catch (error) {
        if (proofsRequest.current !== request) return;
        if (error instanceof ApiError && [401, 403].includes(error.status)) throw error;
        setProofsError('No se han podido cargar los justificantes.');
      }
    });
  };
  const loadLinkCandidates = async () => {
    const data = await api('/api/admin/link-candidates');
    if (!Array.isArray(data.candidates)) throw new Error('La respuesta de candidatos está incompleta.');
    setLinkCandidates(data.candidates);
  };
  const linkUser = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCandidate || !selectedLinkFamily) { setMessage({ kind: 'error', text: 'Selecciona una cuenta y una familia histórica válidas.' }); return; }
    const userId = Number(selectedCandidate.userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) { setMessage({ kind: 'error', text: 'La cuenta seleccionada no tiene un identificador válido.' }); return; }
    const question = `¿Vincular la cuenta ${selectedCandidate.userName || 'Sin nombre'} (${selectedCandidate.email || 'sin correo'}, solicitud familiar #${selectedCandidate.familyId}, ${selectedCandidate.address || 'sin dirección'}) a la familia histórica #${selectedLinkFamily.id} (${familyLabel(selectedLinkFamily)}, ${selectedLinkFamily.address || 'sin dirección'})?\n\nSe inactivará la solicitud duplicada, no se borrarán datos y se reutilizará el historial de la familia histórica. ${linkDataWarning}`;
    if (!window.confirm(question)) return;
    void run('link-user', async () => {
      await api(`/api/admin/families/${encodeURIComponent(String(selectedLinkFamily.id))}/link-user`, send('POST', { userId }));
      setLinkCandidateId(''); setLinkFamilyId(''); setLinkCandidates(null);
      try { await loadSection('families'); await loadLinkCandidates(); await refreshCounts(); }
      catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) throw error; throw new Error('La cuenta se ha vinculado, pero no se pudieron actualizar todos los datos. Recarga la página antes de repetir la operación.'); }
    }, 'Cuenta vinculada a la familia histórica.');
  };
  const eventFrom = (event: Entity): EventForm => ({ title: String(event.title || ''), slug: event.slug === null ? '' : event.slug, originalSlug: event.slug === null ? '' : event.slug, mapsUrl: typeof event.mapsUrl === 'string' ? event.mapsUrl : '', originalMapsUrl: typeof event.mapsUrl === 'string' ? event.mapsUrl : '', description: String(event.description || ''), startsAt: toDatetimeLocal(value(event, 'startsAt', 'starts_at')), location: String(event.location || ''), capacity: event.capacity == null ? '' : String(event.capacity), ticketsEnabled: flag(value(event, 'ticketsEnabled', 'tickets_enabled')), memberPrice: centsToInput(value(event, 'memberPriceCents', 'member_price_cents')), guestPrice: centsToInput(value(event, 'guestPriceCents', 'guest_price_cents')), priceConfirmed: flag(value(event, 'priceConfirmed', 'price_confirmed')), published: flag(event.published), transferAllowed: flag(value(event, 'transfer_allowed', 'transferAllowed')), bizumAllowed: flag(value(event, 'bizum_allowed', 'bizumAllowed')), bizumDestination: String(value(event, 'bizum_destination', 'bizumDestination') ?? ''), publicCartero: flag(value(event, 'public_cartero', 'publicCartero')) });
  const saveEvent = (e: FormEvent) => { e.preventDefault(); if (!eventForm || (eventId === null && eventCreateUncertain)) return; if (!validEventSlug(eventForm.slug)) { setMessage(null); setEventSlugError(`El nombre de la URL no es válido. ${eventSlugHelp}`); eventSlugRef.current?.focus(); return; } setEventSlugError(''); const capacityText = eventForm.capacity.trim(); const capacity = capacityText === '' ? null : Number(capacityText); if (capacity !== null && (!/^\d+$/.test(capacityText) || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 4294967295)) { setMessage({ kind: 'error', text: 'El aforo debe ser un entero positivo de hasta 4294967295 o quedar vacío para no limitarlo.' }); return; } const memberPriceCents = eurosToCents(eventForm.memberPrice); const guestPriceCents = eurosToCents(eventForm.guestPrice); if (eventForm.ticketsEnabled && (memberPriceCents === null || guestPriceCents === null)) { setMessage({ kind: 'error', text: 'Introduce ambos precios en euros, con hasta dos decimales, antes de activar las entradas.' }); return; } if (eventForm.ticketsEnabled && !eventForm.transferAllowed && !eventForm.bizumAllowed) { setMessage({ kind: 'error', text: 'Habilita al menos transferencia o Bizum para un evento con entradas.' }); return; } if (eventForm.bizumAllowed && !eventForm.bizumDestination.trim()) { setMessage({ kind: 'error', text: 'Indica el destino de Bizum antes de habilitarlo.' }); return; } const slugChanged = eventId !== null && eventForm.slug !== eventForm.originalSlug; const mapsUrl = eventForm.mapsUrl.trim(); const mapsChanged = eventId !== null && mapsUrl !== eventForm.originalMapsUrl; const payload = { title: eventForm.title.trim(), ...(eventId === null ? { slug: eventForm.slug, mapsUrl } : { ...(slugChanged ? { slug: eventForm.slug, previousSlug: eventForm.originalSlug } : {}), ...(mapsChanged ? { mapsUrl, previousMapsUrl: eventForm.originalMapsUrl } : {}) }), description: eventForm.description.trim(), startsAt: eventForm.startsAt, location: eventForm.location.trim(), capacity, ticketsEnabled: eventForm.ticketsEnabled, ...(eventForm.ticketsEnabled ? { memberPriceCents: memberPriceCents!, guestPriceCents: guestPriceCents! } : {}), priceConfirmed: eventForm.priceConfirmed, published: eventForm.published, transferAllowed: eventForm.transferAllowed, bizumAllowed: eventForm.bizumAllowed, bizumDestination: eventForm.bizumDestination, publicCartero: eventForm.publicCartero }; void run('save-event', async () => { let saved: Entity; try { saved = await api(eventId === null ? '/api/admin/events' : `/api/admin/events/${eventId}`, send(eventId === null ? 'POST' : 'PUT', payload)); } catch (error) { if (eventId === null && (!(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status >= 500 || (error.status >= 200 && error.status < 300))) { setEventCreateUncertain(true); throw new Error('No se pudo confirmar si el evento se ha creado. Consulta la lista de eventos antes de volver a intentarlo.'); } if (error instanceof ApiError && error.status === 409) { const knownConflict = /^(?:La dirección personalizada ya está reservada por otro evento\.|No se puede cambiar la fecha mientras haya pagos de tarjeta abiertos o en revisión\.|El aforo es inferior a las plazas pagadas o reservadas\.|Ya hay un evento público habilitado\.)$/i.test(error.message); if (slugChanged && !knownConflict) { const text = `${error.message} La dirección del evento puede haber cambiado desde que empezaste a editar. Recarga la página antes de volver a intentarlo.`; if (/\bslug\b|\burl\b|ruta personalizada|direcci[oó]n personalizada|identificador de (?:la )?ruta/i.test(error.message)) { setEventSlugError(text); eventSlugRef.current?.focus(); } throw new ApiError(text, 409); } if (/\bslug\b|\burl\b|ruta personalizada|direcci[oó]n personalizada|identificador de (?:la )?ruta/i.test(error.message)) { setEventSlugError(error.message); eventSlugRef.current?.focus(); } else if (eventForm.slug && /^No se ha podido completar la operación \(409\)\.$/.test(error.message)) { throw new ApiError(`${error.message} Si el nombre de URL ya está en uso, elige otro.`, 409); } } throw error; } if (eventId === null && newEventImage) { const createdId = Number(saved.id); if (!Number.isSafeInteger(createdId) || createdId < 1) throw new Error('El evento puede haberse creado, pero no se pudo verificar su identificador. Comprueba la lista antes de repetir.'); setEventId(createdId); setEventForm(previous => previous ? { ...previous, originalSlug: eventForm.slug, originalMapsUrl: eventForm.mapsUrl.trim() } : previous); try { await uploadEventImage(createdId, Number(user.id), newEventImage); } catch { throw new Error('El evento se ha creado, pero no se pudo guardar la imagen. Puedes añadirla desde este panel sin volver a crear el evento.'); } } setNewEventImage(null); setEventForm(null); await loadSection('events'); await refreshCounts(); }, eventId === null ? 'Evento creado.' : 'Evento actualizado.'); };
  const saveSettings = (e: FormEvent) => { e.preventDefault(); const safe: Record<string, string> = {}; settingKeys.forEach(key => { safe[key] = settings[key] || ''; }); void run('settings', async () => { await api('/api/admin/settings', send('PUT', safe)); await loadSection('settings'); }, 'Configuración guardada.'); };

  const createHistoricalFamily = (e: FormEvent) => {
    e.preventDefault();
    const payload = { ...familyDraft, name: familyDraft.name.trim(), address: familyDraft.address.trim(), phone: familyDraft.phone.trim(), source: familyDraft.source.trim(), members: familyDraft.members.map(member => ({ name: member.name.trim(), relationship: member.relationship.trim() })) };
    if (!payload.name || !payload.address || !payload.source || payload.members.some(member => !member.name)) { setMessage({ kind: 'error', text: 'Indica el titular, la dirección, la fuente y el nombre de cada miembro añadido.' }); return; }
    void run('create-family', async () => {
      await api('/api/admin/families', send('POST', payload));
      setShowFamilyCreate(false); setFamilyDraft({ name: '', address: '', phone: '', source: '', status: 'pending', existingBefore2026: false, members: [] });
      try { await loadSection('families'); await refreshCounts(); } catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) throw error; throw new Error('La familia se ha creado, pero no se pudo actualizar la lista. Recarga la página antes de repetir la operación.'); }
    }, 'Familia registrada. Este registro no crea una cuenta de acceso.');
  };
  const createHistoricalPayment = (e: FormEvent) => {
    e.preventDefault(); const amountCents = eurosToCents(historical.amount);
    if (amountCents === null || amountCents <= 0 || !historical.dueDate.startsWith('2025-') || !historical.reference.trim()) { setMessage({ kind: 'error', text: 'Indica el importe conocido, una fecha de vencimiento de 2025 y la referencia o fuente del pago.' }); return; }
    void run('historical', async () => {
      await api('/api/admin/charges/historical', send('POST', { familyId: Number(historical.familyId), year: 2025, amountCents, dueDate: historical.dueDate, reference: historical.reference.trim(), ...(historical.paidAt ? { paidAt: historical.paidAt } : {}) }));
      setShowHistorical(false); setHistorical({ familyId: '', amount: '', dueDate: '', reference: '', paidAt: '' });
      try { await loadSection('charges'); await refreshCounts(); } catch (error) { if (error instanceof ApiError && [401, 403].includes(error.status)) throw error; throw new Error('El pago histórico se ha registrado, pero no se pudo actualizar la lista. Recarga antes de repetir la operación.'); }
    }, 'Pago histórico de 2025 registrado.');
  };


  return <Shell user={user} onLogout={logout}>
    {message && <Notice kind={message.kind}>{message.text}</Notice>}
    {path === '/admin' && <><Heading eyebrow="GESTIÓN DE LA ASOCIACIÓN" title={<>El barrio, en buenas manos<span className="pv-heading-accent">.</span></>} description="Una visión general para cuidar de las familias y de todo lo que compartimos." /><div className="pv-admin-welcome"><div><span className="pv-overline">PANEL DE ADMINISTRACIÓN</span><h2>Hola, {String(user.name || 'administrador').split(' ')[0]}.</h2><p>Aquí tienes lo esencial para organizar la vida de nuestra asociación.</p></div><div className="pv-admin-welcome-icon"><ShieldCheck size={48} strokeWidth={1.3} /></div></div><div className="pv-metrics pv-metrics--four"><div className="pv-metric"><div className="pv-metric-icon pv-icon-blue"><Home size={20} /></div><div><span>FAMILIAS</span><strong>{countValue(['families', 'totalFamilies', 'familiesCount'], sectionErrors.families ? undefined : families.length)}</strong><small>Unidades registradas</small></div></div><div className="pv-metric"><div className="pv-metric-icon pv-icon-peach"><Users size={20} /></div><div><span>ALTAS PENDIENTES</span><strong>{countValue(['pendingFamilies', 'pending_families', 'pending'], sectionErrors.families ? undefined : pendingFamilies.length)}</strong><small>Por revisar</small></div></div><div className="pv-metric"><div className="pv-metric-icon pv-icon-green"><WalletCards size={20} /></div><div><span>CARGOS PENDIENTES</span><strong>{countValue(['pendingCharges', 'pending_charges'], sectionErrors.charges ? undefined : charges.filter(c => c.status === 'pending').length)}</strong><small>Por conciliar</small></div></div><div className="pv-metric"><div className="pv-metric-icon pv-icon-lilac"><CalendarDays size={20} /></div><div><span>EVENTOS</span><strong>{countValue(['events', 'totalEvents', 'eventsCount'], sectionErrors.events ? undefined : events.length)}</strong><small>Registrados</small></div></div></div><div className="pv-grid pv-grid--two"><section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">POR REVISAR</div><h2>Altas pendientes</h2></div><Link className="pv-text-link" to="/admin/socios">Ver familias <ArrowRight size={16} /></Link></div>{sectionError('families') || (pendingFamilies.length ? <div className="pv-list">{pendingFamilies.slice(0, 4).map(f => <div className="pv-list-row" key={f.id}><div><strong>{familyLabel(f)}</strong><small>{f.address || `Familia #${f.id}`}</small></div><Badge tone="warn">Pendiente</Badge></div>)}</div> : <Empty icon={<CheckCircle2 size={24} />} title="Todo al día">No hay altas pendientes de aprobación.</Empty>)}</section><section className="pv-card"><div className="pv-overline">ACCESOS RÁPIDOS</div><h2>Lo que necesitas, a mano</h2><div className="pv-quick-links"><Link to="/admin/cuotas"><WalletCards size={19} /><span>Gestionar cuotas y pagos</span><ArrowRight size={16} /></Link><Link to="/admin/eventos"><CalendarDays size={19} /><span>Organizar eventos</span><ArrowRight size={16} /></Link><Link to="/admin/configuracion"><Settings size={19} /><span>Configuración y exportaciones</span><ArrowRight size={16} /></Link></div></section></div></>}
    {path === '/admin/socios' && <><Heading eyebrow="NUESTRA COMUNIDAD" title="Familias" description="Consulta las unidades familiares y revisa las nuevas solicitudes de alta." aside={<div className="pv-actions"><a className="pv-btn pv-btn--secondary" href="/api/admin/export/families" download><Download size={17} /> Exportar altas y pagos</a><a className="pv-btn pv-btn--secondary" href="/api/admin/export/members" download><FileDown size={17} /> Hoja de inscritos</a><button type="button" className="pv-btn pv-btn--secondary" disabled={!!busy} onClick={() => { setShowLink(true); setLinkCandidates(null); setLinkCandidateId(''); setLinkFamilyId(''); void run('link-candidates', loadLinkCandidates); }}>Vincular cuenta existente</button><button type="button" className="pv-btn pv-btn--secondary" disabled={!!busy && !showProofs} aria-expanded={showProofs} aria-controls={showProofs ? "transfer-proofs-panel" : undefined} onClick={() => showProofs ? closeProofs() : loadProofs()}><FileDown size={17} /> {showProofs ? 'Cerrar justificantes' : 'Ver justificantes de transferencia'}</button><button className="pv-btn pv-btn--secondary" onClick={() => { setShowFamilyCreate(true); setShowNewFamily(false); setEditFamily(null); }}>Registrar familia histórica</button><button className="pv-btn pv-btn--primary" onClick={() => { setShowNewFamily(true); setShowFamilyCreate(false); setEditFamily(null); }}><Plus size={17} /> Registrar familia</button></div>} />{sectionError('families')}<section className="pv-card pv-section-gap" aria-label="Importación de familias"><div className="pv-overline">IMPORTACIÓN ADMINISTRATIVA</div><FamilyCsvImport userId={Number(user.id)} /></section>{showNewFamily && <AdminFamilyCreate userId={Number(user.id)} phase={newFamilyPhase} setPhase={setNewFamilyPhase} inFlight={newFamilyInFlight} onClose={() => setShowNewFamily(false)} onRefresh={() => reload('families')} onCreated={id => { setShowNewFamily(false); setMessage({ kind: 'success', text: `Familia #${id} registrada como pendiente, sin cuenta de acceso.` }); void Promise.all([loadSection('families'), refreshCounts()]).catch(() => setMessage({ kind: 'error', text: `Familia #${id} creada, pero no se pudo actualizar la lista. Recarga antes de repetir la operación.` })); }} />}{showFamilyCreate && <section className="pv-card pv-edit-panel" aria-labelledby="create-family-title"><div className="pv-card-head"><div><div className="pv-overline">REGISTRO DOCUMENTADO</div><h2 id="create-family-title">Registrar una familia existente</h2></div><button className="pv-icon-button" onClick={() => setShowFamilyCreate(false)} aria-label="Cerrar formulario"><X size={19} /></button></div><Notice>Este registro administrativo no crea una cuenta ni permite iniciar sesión. Introduce solo datos conocidos y documentados.</Notice><form className="pv-form" onSubmit={createHistoricalFamily}><div className="pv-form-grid"><label>Nombre del titular<input required maxLength={160} value={familyDraft.name} onChange={e => setFamilyDraft({ ...familyDraft, name: e.target.value })} /></label><label><span>Teléfono <span className="pv-optional">(opcional)</span></span><input type="tel" maxLength={40} value={familyDraft.phone} onChange={e => setFamilyDraft({ ...familyDraft, phone: e.target.value })} /></label><label className="pv-span-two">Dirección<input required maxLength={255} value={familyDraft.address} onChange={e => setFamilyDraft({ ...familyDraft, address: e.target.value })} /></label><label>Estado<select value={familyDraft.status} onChange={e => setFamilyDraft({ ...familyDraft, status: e.target.value })}><option value="pending">Pendiente</option><option value="active">Activa</option><option value="inactive">Inactiva</option></select></label><label>Fuente del registro<input required maxLength={255} placeholder="Documento o referencia verificable" value={familyDraft.source} onChange={e => setFamilyDraft({ ...familyDraft, source: e.target.value })} /></label></div><label className="pv-checkbox"><input type="checkbox" checked={familyDraft.existingBefore2026} onChange={e => setFamilyDraft({ ...familyDraft, existingBefore2026: e.target.checked })} /><span>Confirmo que esta familia ya existía antes de 2026 y estaba al corriente en 2025. Se registrará 2025 como al corriente sin importe de pago y la situación de la cuota de 2026, sin registrar ingresos.</span></label><div><strong>Otras personas de la familia</strong><p className="pv-note">El titular ya se incluye automáticamente; añade solo personas conocidas.</p></div>{familyDraft.members.map((member, index) => <div className="pv-form-grid" key={index}><label>Nombre del miembro<input required maxLength={160} value={member.name} onChange={e => setFamilyDraft({ ...familyDraft, members: familyDraft.members.map((item, i) => i === index ? { ...item, name: e.target.value } : item) })} /></label><label><span>Relación <span className="pv-optional">(opcional)</span></span><input maxLength={80} value={member.relationship} onChange={e => setFamilyDraft({ ...familyDraft, members: familyDraft.members.map((item, i) => i === index ? { ...item, relationship: e.target.value } : item) })} /></label><button type="button" className="pv-link-button pv-span-two" onClick={() => setFamilyDraft({ ...familyDraft, members: familyDraft.members.filter((_, i) => i !== index) })}>Eliminar miembro {index + 1}</button></div>)}<button type="button" className="pv-btn pv-btn--secondary pv-btn--small" onClick={() => setFamilyDraft({ ...familyDraft, members: [...familyDraft.members, { name: '', relationship: '' }] })}><Plus size={15} /> Añadir persona</button><p className="pv-note">Al activar una familia, el servidor puede sincronizar sus cuotas anuales elegibles.</p><div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={!!busy}>{busy === 'create-family' ? 'Guardando…' : 'Guardar registro'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => setShowFamilyCreate(false)}>Cancelar</button></div></form></section>}
      {showLink && <section className="pv-card pv-edit-panel" aria-labelledby="link-family-title">
        <div className="pv-card-head"><div><div className="pv-overline">VINCULACIÓN MANUAL</div><h2 id="link-family-title">Vincular una cuenta a una familia histórica</h2></div><button type="button" className="pv-icon-button" onClick={() => setShowLink(false)} aria-label="Cerrar vinculación"><X size={19} /></button></div>
        <Notice>Comprueba que la cuenta y la familia histórica corresponden a la misma vivienda. No hay vinculación automática. La solicitud duplicada se inactivará, no se borrarán datos y se reutilizará el historial de la familia histórica. {linkDataWarning}</Notice>
        {busy === 'link-candidates' ? <p className="pv-card-copy">Cargando cuentas candidatas…</p> : linkCandidates === null ? <button type="button" className="pv-btn pv-btn--secondary" onClick={() => void run('link-candidates', loadLinkCandidates)}>Reintentar carga de candidatos</button> : linkCandidates.length === 0 ? <Empty icon={<Users size={24} />} title="No hay cuentas candidatas">No hay cuentas disponibles para vincular en este momento.</Empty> : <form className="pv-form" onSubmit={linkUser}>
          <div className="pv-form-grid">
            <label className="pv-span-two">Cuenta existente y solicitud actual<select required value={linkCandidateId} onChange={e => { setLinkCandidateId(e.target.value); setLinkFamilyId(''); }}><option value="">Selecciona una cuenta</option>{linkCandidates.map(candidate => <option key={String(candidate.userId)} value={String(candidate.userId)}>{candidate.userName || 'Sin nombre'} · {candidate.email || 'sin correo'} · familia #{candidate.familyId} · {candidate.address || 'dirección no indicada'}</option>)}</select></label>
            <label className="pv-span-two">Familia histórica de destino<select required value={linkFamilyId} onChange={e => setLinkFamilyId(e.target.value)} disabled={!selectedCandidate || !!sectionErrors.families}><option value="">Selecciona una familia sin cuenta</option>{linkTargets.map(f => <option key={f.id} value={String(f.id)}>#{f.id} · {familyLabel(f)} · {f.address || 'dirección no indicada'} · {statusText(f.status)}</option>)}</select><small>Solo se muestran familias sin cuenta. Verifica que el registro elegido es histórico.</small></label>
          </div>
          {selectedCandidate && <p className="pv-note">Cuenta: {selectedCandidate.userName || 'Sin nombre'} · {selectedCandidate.email || 'sin correo'} · solicitud #{selectedCandidate.familyId} · {selectedCandidate.address || 'dirección no indicada'}.</p>}
          {selectedLinkFamily && <p className="pv-note">Destino: familia #{selectedLinkFamily.id} · {familyLabel(selectedLinkFamily)} · {selectedLinkFamily.address || 'dirección no indicada'} · {statusText(selectedLinkFamily.status)}.</p>}
          <div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={!!busy || !selectedCandidate || !selectedLinkFamily || !!sectionErrors.families}>{busy === 'link-user' ? 'Vinculando…' : 'Revisar y vincular'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => setShowLink(false)}>Cancelar</button></div>
        </form>}
      </section>}
      {showProofs && <section id="transfer-proofs-panel" className="pv-card pv-edit-panel" aria-labelledby="transfer-proofs-title">
        <div className="pv-card-head"><div><div className="pv-overline">DOCUMENTACIÓN RECIBIDA</div><h2 id="transfer-proofs-title">Justificantes de transferencia</h2></div><button type="button" className="pv-icon-button" onClick={closeProofs} aria-label="Cerrar justificantes"><X size={19} /></button></div>
        <Notice>La recepción de un archivo no confirma el pago ni lo marca como realizado. Comprueba el ingreso y registra el pago manualmente cuando corresponda.</Notice>
        {proofsError ? <Notice kind="error">{proofsError} <button type="button" className="pv-link-button" disabled={!!busy} onClick={loadProofs}>Reintentar</button></Notice> : proofs === null ? <p className="pv-card-copy" role="status">Cargando justificantes…</p> : proofs.length ? <div className="pv-list">{proofs.map(proof => <div className="pv-list-row" key={proof.id}><div><strong>{proofName(proof)}</strong><small>{proof.name || `Familia #${proof.family_id}`} {proof.address ? `· ${proof.address}` : ''} · Recibido: {date(proof.created_at, true)}</small><small>Destino: {proofTarget(proof)}</small></div>{proofActions(proof)}</div>)}</div> : <p className="pv-note">No hay justificantes de transferencia recibidos.</p>}
        <AdminProofPurges userId={Number(user.id)} onSessionError={handleError} />
      </section>}
      <section className="pv-card"><div className="pv-card-head"><div><div className="pv-overline">REGISTRO DE VIVIENDAS</div><h2>Unidades familiares</h2></div><span className="pv-count">{families.length} en total</span></div><p className="pv-note">Cada tarjeta resume contacto, miembros y pago. «Ver miembros» y «Ver datos del alta» muestran el detalle completo.</p><div className="pv-filters"><label className="pv-search"><span className="pv-sr-only">Buscar familia</span><input placeholder="Buscar por nombre, dirección o correo" value={query} onChange={e => setQuery(e.target.value)} /></label><label><span className="pv-sr-only">Filtrar por estado</span><select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}><option value="all">Todos los estados</option><option value="pending">Pendientes</option><option value="active">Activas</option><option value="inactive">Inactivas</option></select></label></div>{filteredFamilies.length ? <div className="pv-list">{filteredFamilies.map(f => <div className="pv-list-row pv-family-row" key={f.id}><div className="pv-row-primary"><span className="pv-person-avatar">{initials(familyLabel(f))}</span><span><strong>{familyLabel(f)}</strong><small>{f.address || `Familia #${f.id}`}{f.phone ? ` · ${f.phone}` : ''}{value(f, 'email', 'userEmail', 'user_email') ? ` · ${value(f, 'email', 'userEmail', 'user_email')}` : ''}</small><small>Contacto: {value(f, 'email', 'userEmail', 'user_email') || 'No indicado'} · {Number(value(f, 'member_count', 'memberCount') || 0)} miembro(s)</small><small>Pago 2026: {statusText(value(f, 'charge_2026_status', 'charge2026Status'))} · 2027: {statusText(value(f, 'charge_2027_status', 'charge2027Status'))} {value(f, 'charge_2027_status', 'charge2027Status') === 'paid' ? `· ${money(value(f, 'charge_2027_amount_cents', 'charge2027AmountCents'))}` : ''}</small><small>Justificante de pago: {flag(value(f, 'payment_proof_attached', 'paymentProofAttached')) ? 'Adjunto' : 'No adjunto'}</small><small>Preferencia solicitada: {paymentPreferenceText(value(f, 'payment_preference', 'paymentPreference'))}</small></span></div><div className="pv-row-actions"><Badge tone={statusTone(f.status)}>{statusText(f.status)}</Badge><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!busy} aria-expanded={String(familyMembers?.family.id) === String(f.id)} aria-controls={String(familyMembers?.family.id) === String(f.id) ? "family-members-panel" : undefined} aria-label={`Ver miembros de ${familyLabel(f)}, familia ${f.id}`} onClick={() => String(familyMembers?.family.id) === String(f.id) ? closeFamilyMembers() : (closeFamilyRegistration(), setEditFamily(null), loadFamilyMembers(f))}><Eye size={15} /> {String(familyMembers?.family.id) === String(f.id) ? 'Cerrar miembros' : 'Ver miembros'}</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" aria-expanded={String(familyRegistration?.family.id) === String(f.id)} aria-controls={String(familyRegistration?.family.id) === String(f.id) ? "family-registration-panel" : undefined} aria-label={`Ver datos del alta de ${familyLabel(f)}, familia ${f.id}`} onClick={() => String(familyRegistration?.family.id) === String(f.id) ? closeFamilyRegistration() : (closeFamilyMembers(), setEditFamily(null), loadFamilyRegistration(f))}><Eye size={15} /> {String(familyRegistration?.family.id) === String(f.id) ? 'Cerrar datos del alta' : 'Ver datos del alta'}</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" onClick={() => { if (familyRegistration && String(familyRegistration.family.id) !== String(f.id)) closeFamilyRegistration(); if (familyMembers && String(familyMembers.family.id) !== String(f.id)) closeFamilyMembers(); setEditFamily({ ...f, address: f.address || '', phone: f.phone || '', status: f.status || 'pending' }); }}><Pencil size={15} /> Gestionar</button></div></div>)}</div> : <Empty icon={<Users size={24} />} title="No hay familias para mostrar">{sectionErrors.families ? 'No se ha podido cargar el registro.' : 'No hay resultados con estos filtros.'}</Empty>}</section>{familyMembers && <section id="family-members-panel" className="pv-card pv-edit-panel" aria-labelledby="family-members-title">
        <div className="pv-card-head"><div><div className="pv-overline">MIEMBROS DE LA FAMILIA #{familyMembers.family.id}</div><h2 id="family-members-title">{familyLabel(familyMembers.family)}</h2></div><button type="button" className="pv-icon-button" onClick={closeFamilyMembers} aria-label="Cerrar miembros"><X size={19} /></button></div>
        {familyMembers.error ? <Notice kind="error">{familyMembers.error} <button type="button" className="pv-link-button" disabled={!!busy} onClick={() => loadFamilyMembers(familyMembers.family)}>Reintentar</button></Notice> : familyMembers.members === null ? <p className="pv-card-copy" role="status">Cargando miembros…</p> : familyMembers.members.length ? <div className="pv-member-sheet"><div className="pv-member-sheet-head"><span>Nombre</span><span>Relación</span><span>Fecha de nacimiento</span></div>{familyMembers.members.map(member => <div className="pv-member-sheet-row" key={member.id}><strong>{memberLabel(member)}</strong><span>{member.relationship || 'No indicada'}</span><span>{birthDateText(member.birth_date)}</span></div>)}</div> : <p className="pv-note">No hay miembros registrados en esta familia.</p>}
      </section>}{familyRegistration && <section id="family-registration-panel" className="pv-card pv-edit-panel" aria-labelledby="family-registration-title">
        <div className="pv-card-head"><div><div className="pv-overline">DATOS DEL ALTA DE LA FAMILIA #{familyRegistration.family.id}</div><h2 id="family-registration-title">{familyLabel(familyRegistration.family)}</h2></div><button type="button" className="pv-icon-button" onClick={closeFamilyRegistration} aria-label="Cerrar datos del alta"><X size={19} /></button></div>
        {familyRegistration.error ? <Notice kind="error">{familyRegistration.error} <button type="button" className="pv-link-button" onClick={() => loadFamilyRegistration(familyRegistration.family)}>Reintentar</button></Notice> : familyRegistration.details ? <><RegistrationDetailsView details={familyRegistration.details} /><AdminFamilyContact key={String(familyRegistration.family.id)} familyId={Number(familyRegistration.family.id)} userId={Number(user.id)} /></> : <p className="pv-card-copy" role="status">Cargando datos del alta…</p>}
      </section>}{editFamily && <section className="pv-card pv-edit-panel" aria-labelledby="family-edit-title"><div className="pv-card-head"><div><div className="pv-overline">GESTIONAR FAMILIA #{editFamily.id}</div><h2 id="family-edit-title">{familyLabel(editFamily)}</h2></div><button className="pv-icon-button" onClick={() => setEditFamily(null)} aria-label="Cerrar edición"><X size={19} /></button></div><form className="pv-form" onSubmit={e => { e.preventDefault(); void run('family', async () => { await api(`/api/admin/families/${editFamily.id}`, send('PATCH', { status: editFamily.status, address: editFamily.address, phone: editFamily.phone })); setEditFamily(null); await loadSection('families'); await refreshCounts(); }, 'Familia actualizada.'); }}><div className="pv-form-grid"><label>Estado<select value={editFamily.status} onChange={e => setEditFamily({ ...editFamily, status: e.target.value })}><option value="pending">Pendiente de aprobación</option><option value="active">Activa / aprobada</option><option value="inactive">Inactiva</option></select></label><label>Teléfono<input maxLength={40} value={editFamily.phone} onChange={e => setEditFamily({ ...editFamily, phone: e.target.value })} /></label><label className="pv-span-two">Dirección<input required maxLength={255} value={editFamily.address} onChange={e => setEditFamily({ ...editFamily, address: e.target.value })} /></label></div><p className="pv-note">Al seleccionar «Activa / aprobada» y guardar, la familia podrá acceder a las compras habilitadas.</p><div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={!!busy}>{busy === 'family' ? 'Guardando…' : 'Guardar familia'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => setEditFamily(null)}>Cancelar</button></div></form></section>}</>}
    {path === '/admin/cuotas' && <><ManualStripeReview key={String(user.id)} enabled={user.role === 'admin' && busy !== 'logout'} /><Heading eyebrow="GESTIÓN ECONÓMICA" title="Cuotas y pagos" description="Genera cuotas, registra cargos extraordinarios y concilia los pagos manuales." aside={<a className="pv-btn pv-btn--secondary" href="/api/admin/export/charges" download><FileDown size={17} /> Exportar cargos</a>} /><div className="pv-fee-banner"><div><div className="pv-overline">CUOTA ANUAL</div><strong>20 € <span>/ vivienda</span></strong><p>Las cuotas de 2027 y posteriores son exigibles desde el 1 de enero de cada año; el servidor evita duplicados.</p></div><Badge tone="neutral">Por unidad familiar</Badge></div><div className="pv-grid pv-grid--two"><section className="pv-card"><div className="pv-overline">CUOTA ORDINARIA</div><h2>Generar cargos anuales</h2><p className="pv-card-copy">Genera la cuota para el año indicado. El servidor comprueba las fechas, exenciones y cargos existentes.</p><form className="pv-form pv-inline-form" onSubmit={e => { e.preventDefault(); void run('generate', async () => { await api('/api/admin/charges/generate', send('POST', { year: Number(year) })); await loadSection('charges'); await refreshCounts(); }, 'Generación de cargos completada.'); }}><label>Año<input type="number" required min="2026" max="9999" value={year} onChange={e => setYear(e.target.value)} /></label><button className="pv-btn pv-btn--primary" disabled={!!busy}><Plus size={16} /> {busy === 'generate' ? 'Generando…' : 'Generar cuotas'}</button></form></section><section className="pv-card"><div className="pv-overline">CARGO NO ORDINARIO</div><h2>Nuevo cargo extraordinario</h2><form className="pv-form" onSubmit={e => { e.preventDefault(); const amountCents = eurosToCents(extra.amount); if (amountCents === null || amountCents <= 0) { setMessage({ kind: 'error', text: 'Introduce un importe válido mayor que cero, con un máximo de dos decimales.' }); return; } void run('extra', async () => { await api('/api/admin/charges/extra', send('POST', { familyId: Number(extra.familyId), description: extra.description.trim(), amountCents, dueDate: extra.dueDate })); setExtra({ familyId: '', description: '', amount: '', dueDate: '' }); await loadSection('charges'); await refreshCounts(); }, 'Cargo extraordinario creado.'); }}><div className="pv-form-grid"><label className="pv-span-two">Familia<select value={extra.familyId} required onChange={e => setExtra({ ...extra, familyId: e.target.value })}><option value="">Selecciona una familia</option>{families.map(f => <option key={f.id} value={f.id}>#{f.id} · {familyLabel(f)}</option>)}</select></label><label className="pv-span-two">Concepto<input required maxLength={255} value={extra.description} onChange={e => setExtra({ ...extra, description: e.target.value })} /></label><label>Importe (€)<input required inputMode="decimal" placeholder="0,00" value={extra.amount} onChange={e => setExtra({ ...extra, amount: e.target.value })} /></label><label>Vencimiento<input required type="date" value={extra.dueDate} onChange={e => setExtra({ ...extra, dueDate: e.target.value })} /></label></div>{sectionError('families')}<button className="pv-btn pv-btn--secondary" disabled={!!busy || !!sectionErrors.families}><Plus size={16} /> Crear cargo</button></form></section></div><section className="pv-card pv-section-gap"><div className="pv-card-head"><div><div className="pv-overline">REGISTRO DOCUMENTADO</div><h2>Pago histórico de 2025</h2></div><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" onClick={() => setShowHistorical(!showHistorical)}>{showHistorical ? 'Cerrar' : 'Registrar pago histórico'}</button></div><p className="pv-card-copy">Solo registra un pago cuando conozcas su importe y puedas identificar la fuente. No se inventan importes ni fechas.</p>{showHistorical && <form className="pv-form" onSubmit={createHistoricalPayment}><div className="pv-form-grid"><label className="pv-span-two">Familia<select required value={historical.familyId} onChange={e => setHistorical({ ...historical, familyId: e.target.value })}><option value="">Selecciona una familia</option>{families.map(f => <option key={f.id} value={f.id}>#{f.id} · {familyLabel(f)}</option>)}</select></label><label>Importe conocido (€)<input required inputMode="decimal" placeholder="0,00" value={historical.amount} onChange={e => setHistorical({ ...historical, amount: e.target.value })} /></label><label>Vencimiento de 2025<input required type="date" min="2025-01-01" max="2025-12-31" value={historical.dueDate} onChange={e => setHistorical({ ...historical, dueDate: e.target.value })} /></label><label>Referencia o fuente<input required maxLength={255} value={historical.reference} onChange={e => setHistorical({ ...historical, reference: e.target.value })} /></label><label><span>Fecha de pago <span className="pv-optional">(si se conoce)</span></span><input type="date" value={historical.paidAt} onChange={e => setHistorical({ ...historical, paidAt: e.target.value })} /></label></div>{sectionError('families')}<p className="pv-note">El registro quedará como pagado. Si no se conoce la fecha de pago, se dejará sin indicar.</p><button className="pv-btn pv-btn--primary" disabled={!!busy || !!sectionErrors.families}>{busy === 'historical' ? 'Guardando…' : 'Registrar pago de 2025'}</button></form>}</section><section className="pv-card pv-section-gap"><div className="pv-card-head"><div><div className="pv-overline">SEGUIMIENTO Y CONCILIACIÓN</div><h2>Cargos registrados</h2></div><a href="/api/admin/export/payments" download className="pv-text-link">Exportar pagos <Download size={16} /></a></div>{sectionError('charges') || (visibleCharges.length ? <div className="pv-list">{visibleCharges.map(c => <div className="pv-list-row pv-charge-row" key={c.id}><div><strong>{c.description || (c.year ? `Cuota ${c.year}` : 'Cargo')}</strong><small>{value(c, 'familyName', 'family_name', 'address', 'family_address') || `Familia #${value(c, 'familyId', 'family_id') || '—'}`} · {date(value(c, 'dueDate', 'due_date'))}</small><Badge tone={statusTone(c.status)}>{statusText(c.status)}</Badge></div><div className="pv-row-end"><strong>{money(value(c, 'amountCents', 'amount_cents'))}</strong>{c.status === 'pending' && <button className="pv-text-link pv-link-button" disabled={!!busy} onClick={() => { const reference = window.prompt('Referencia del pago manual (transferencia, recibo u otra referencia):'); if (reference === null) return; if (!reference.trim()) { setMessage({ kind: 'error', text: 'Indica una referencia para registrar el pago manual.' }); return; } if (!window.confirm('¿Confirmas que el pago se ha recibido y debe registrarse como pagado?')) return; void run(`paid-${c.id}`, async () => { await api(`/api/admin/charges/${c.id}/mark-paid`, send('POST', { reference: reference.trim() })); await loadSection('charges'); await refreshCounts(); }, 'Pago manual registrado.'); }}>Registrar pago manual <ArrowRight size={15} /></button>}</div></div>)}</div> : <Empty icon={<WalletCards size={24} />} title="No hay cargos para mostrar">Los cargos disponibles aparecerán aquí.</Empty>)}</section></>}
    {path === '/admin/eventos' && <><Heading eyebrow="VIDA DE BARRIO" title="Eventos" description="Organiza los encuentros de la asociación y consulta las inscripciones y entradas." aside={<button className="pv-btn pv-btn--primary" disabled={eventCreateUncertain} onClick={() => { setEventId(null); setNewEventImage(null); setEventSlugError(''); setMessage(null); setEventForm(blankEvent()); setAttendees(null); }}><Plus size={17} /> Crear evento</button>} />{sectionError('events')}{eventCreateUncertain && <div><Notice kind="error">No se pudo confirmar si el evento se ha creado. Consulta la lista de eventos antes de volver a intentarlo.</Notice><button type="button" className="pv-btn pv-btn--secondary" disabled={!!busy} onClick={() => void run('reload-events', async () => { await loadSection('events'); setEventForm(null); setEventCreateUncertain(false); })}>Cerrar y actualizar lista de eventos</button></div>}{busy !== 'logout' && <AdminEventCardIncidents userId={Number(user.id)} onAccessError={status => { setAttendees(null); handleError(new ApiError('La sesión de administración ha cambiado. Inicia sesión de nuevo.', status === 409 ? 401 : status)); }} />}{eventForm && <section className="pv-card pv-edit-panel" aria-labelledby="event-edit-title"><div className="pv-card-head"><div><div className="pv-overline">{eventId === null ? 'NUEVO ENCUENTRO' : `EDITAR EVENTO #${eventId}`}</div><h2 id="event-edit-title">{eventId === null ? 'Crear evento' : 'Editar evento'}</h2></div><button className="pv-icon-button" onClick={() => setEventForm(null)} aria-label="Cerrar edición"><X size={19} /></button></div><form className="pv-form" onSubmit={saveEvent}><div className="pv-form-grid"><label className="pv-span-two">Título<input required maxLength={255} value={eventForm.title} onChange={e => setEventForm({ ...eventForm, title: e.target.value })} /></label><EventSlugField slug={eventForm.slug} onChange={slug => { setEventForm({ ...eventForm, slug }); if (eventSlugError) { setEventSlugError(''); setMessage(null); } }} error={eventSlugError} inputRef={eventSlugRef} eventId={eventId} savedEvent={eventId === null ? undefined : events.find(event => String(event.id) === String(eventId))} /><label>Fecha y hora<input required type="datetime-local" value={eventForm.startsAt} onChange={e => setEventForm({ ...eventForm, startsAt: e.target.value })} /></label><label>Lugar<input maxLength={255} value={eventForm.location} onChange={e => setEventForm({ ...eventForm, location: e.target.value })} /></label><label className="pv-span-two">Enlace de Google Maps (opcional)<input type="url" maxLength={2048} placeholder="https://maps.app.goo.gl/..." value={eventForm.mapsUrl} onChange={e => setEventForm({ ...eventForm, mapsUrl: e.target.value })} /><small>Pega el enlace de Google Maps; se mostrará debajo del lugar. Déjalo vacío si no quieres añadirlo.</small></label><label>Aforo (opcional)<input type="number" min="1" max="4294967295" step="1" value={eventForm.capacity} onChange={e => setEventForm({ ...eventForm, capacity: e.target.value })} /><small>Vacío significa sin límite.</small></label><label className="pv-span-two">Descripción<textarea rows={4} value={eventForm.description} onChange={e => setEventForm({ ...eventForm, description: e.target.value })} /></label>{eventId === null && <label className="pv-span-two">Imagen del evento (opcional)<input type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setNewEventImage(e.target.files?.[0] || null)} /><small>JPEG, PNG o WebP, hasta 5 MB. Será pública cuando el evento esté publicado.</small></label>}</div><div className="pv-form-divider" /><label className="pv-checkbox"><input type="checkbox" checked={eventForm.published} onChange={e => setEventForm({ ...eventForm, published: e.target.checked })} /><span><strong>Publicar evento</strong><small>Será visible en la web pública y en el área de socios.</small></span></label><label className="pv-checkbox"><input type="checkbox" checked={eventForm.ticketsEnabled} onChange={e => setEventForm({ ...eventForm, ticketsEnabled: e.target.checked })} /><span><strong>Habilitar entradas</strong><small>La compra solo estará disponible cuando se hayan confirmado los precios.</small></span></label>{eventForm.ticketsEnabled && <div className="pv-ticket-box"><div className="pv-form-grid"><label>Precio familiar (€)<input inputMode="decimal" required placeholder="0,00" value={eventForm.memberPrice} onChange={e => setEventForm({ ...eventForm, memberPrice: e.target.value, priceConfirmed: false })} /></label><label>Precio de invitado (€)<input inputMode="decimal" required placeholder="0,00" value={eventForm.guestPrice} onChange={e => setEventForm({ ...eventForm, guestPrice: e.target.value, priceConfirmed: false })} /></label></div><label className="pv-checkbox"><input type="checkbox" checked={eventForm.priceConfirmed} onChange={e => setEventForm({ ...eventForm, priceConfirmed: e.target.checked })} /><span>Confirmo que ambos precios son definitivos y autorizo habilitar el cobro de entradas.</span></label><p className="pv-note">No actives cobros con precios provisionales. Si modificas un precio, tendrás que confirmarlo de nuevo.</p></div>}<div className="pv-form-divider" /><label className="pv-checkbox"><input type="checkbox" checked={eventForm.publicCartero} onChange={e => setEventForm({ ...eventForm, publicCartero: e.target.checked })} /><span><strong>Cartero Real con reserva pública</strong><small>Identifica este evento como el Cartero Real con reserva pública.</small></span></label><div className="pv-ticket-box"><strong>Métodos de pago de entradas</strong><label className="pv-checkbox"><input type="checkbox" checked={eventForm.transferAllowed} onChange={e => setEventForm({ ...eventForm, transferAllowed: e.target.checked })} /><span>Permitir transferencia</span></label><label className="pv-checkbox"><input type="checkbox" checked={eventForm.bizumAllowed} onChange={e => setEventForm({ ...eventForm, bizumAllowed: e.target.checked })} /><span>Permitir Bizum</span></label>{eventForm.bizumAllowed && <label>Destino de Bizum *<input required maxLength={100} value={eventForm.bizumDestination} onChange={e => setEventForm({ ...eventForm, bizumDestination: e.target.value })} /></label>}<p className="pv-note">Si hay entradas, debe estar habilitado al menos un método. Cambiar el destino de Bizum solo afecta a pedidos nuevos: los pedidos anteriores conservan su destino registrado. Deshabilitar Bizum no modifica esos pedidos.</p></div><div className="pv-actions"><button className="pv-btn pv-btn--primary" disabled={!!busy || (eventId === null && eventCreateUncertain)}>{busy === 'save-event' ? 'Guardando…' : 'Guardar evento'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => setEventForm(null)}>Cancelar</button></div></form>{eventId !== null && <AdminEventImage key={String(eventId)} eventId={eventId} userId={Number(user.id)} />}{eventId === null ? <section aria-labelledby="event-messages-title" style={{ marginTop: 24 }}><h3 id="event-messages-title">Mensajes de correo</h3><p className="pv-note">Guarda primero el evento para configurar los mensajes de correo.</p></section> : <AdminEventMessages key={String(eventId)} eventId={eventId} userId={Number(user.id)} onSessionError={handleError} />}</section>}<div className="pv-event-grid">{events.length ? events.map(event => <article className="pv-card pv-event-card" key={event.id}><div className="pv-event-top"><div className="pv-event-icon"><CalendarDays size={23} /></div><Badge tone={flag(event.published) ? 'good' : 'neutral'}>{flag(event.published) ? 'Publicado' : 'Borrador'}</Badge></div><h2>{event.title}</h2><p className="pv-event-description">{date(value(event, 'startsAt', 'starts_at'), true)}{event.location ? ` · ${event.location}` : ''}</p>{event.description && <p className="pv-event-description">{event.description}</p>}<div className="pv-event-admin-status"><span><Ticket size={16} /> {flag(value(event, 'ticketsEnabled', 'tickets_enabled')) ? 'Con entradas' : 'Sin entradas'}</span>{flag(value(event, 'ticketsEnabled', 'tickets_enabled')) && <Badge tone={flag(value(event, 'priceConfirmed', 'price_confirmed')) ? 'good' : 'warn'}>{flag(value(event, 'priceConfirmed', 'price_confirmed')) ? 'Precio confirmado' : 'Precio sin confirmar'}</Badge>}</div>{flag(value(event, 'ticketsEnabled', 'tickets_enabled')) && <p className="pv-note">Familiar: {money(value(event, 'memberPriceCents', 'member_price_cents'))} · Invitado: {money(value(event, 'guestPriceCents', 'guest_price_cents'))}</p>}<div className="pv-actions"><button className="pv-btn pv-btn--secondary pv-btn--small" onClick={() => { const rawFlags = [value(event, 'transfer_allowed', 'transferAllowed'), value(event, 'bizum_allowed', 'bizumAllowed'), value(event, 'public_cartero', 'publicCartero')]; const destination = value(event, 'bizum_destination', 'bizumDestination'); if (rawFlags.some(v => ![true, false, 0, 1, '0', '1'].includes(v)) || typeof destination !== 'string') { setMessage({ kind: 'error', text: 'Falta la configuración de pagos o de reserva pública del evento. Actualiza la lista antes de editar para no sobrescribir datos.' }); return; } if (event.slug !== null && typeof event.slug !== 'string') { setMessage({ kind: 'error', text: 'Falta el nombre de la URL del evento. Actualiza la lista antes de editar para no sobrescribirlo.' }); return; } setMessage(null); setEventSlugError(''); setEventId(event.id); setEventForm(eventFrom(event)); setAttendees(null); window.scrollTo({ top: 0, behavior: 'smooth' }); }}><Pencil size={15} /> Editar</button><button className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy} onClick={() => void run(`attendees-${event.id}`, async () => { await assertAdminSession(Number(user.id)); const data = await api(`/api/admin/events/${encodeURIComponent(String(event.id))}/attendees`, adminRequestOptions(Number(user.id))); await assertAdminSession(Number(user.id)); if (data.ok !== true || !Array.isArray(data.rsvps) || !Array.isArray(data.orders)) throw new Error('La respuesta de asistentes está incompleta.'); setAttendees({ event, rsvps: data.rsvps, orders: attendeeOrders(data) }); setEventForm(null); })}><Eye size={15} /> Reservas y asistentes</button></div></article>) : !sectionErrors.events && <div className="pv-card"><Empty icon={<CalendarDays size={24} />} title="Aún no hay eventos">Crea el primer encuentro cuando tengas los detalles.</Empty></div>}</div>{attendees && <AdminEventAttendees key={String(attendees.event.id)} event={attendees.event} initialRsvps={attendees.rsvps} initialOrders={attendees.orders} userId={Number(user.id)} onClose={() => setAttendees(null)} onSessionError={handleError} />}</>}
    {path === '/admin/noticias' && <AdminAnnouncements key={String(user.id)} userId={Number(user.id)} onAccessError={onAnnouncementsAccessError} />}
    {path === '/admin/configuracion' && <><Heading eyebrow="ADMINISTRACIÓN" title="Configuración" description="Ajusta los datos de contacto y el correo de la asociación, y descarga tus registros." />{sectionError('settings')}<div className="pv-grid pv-grid--two-thirds"><section className="pv-card"><div className="pv-overline">COMUNICACIONES</div><h2>Contacto y correo SMTP</h2><p className="pv-card-copy">Configura los datos no sensibles. La contraseña SMTP se gestiona únicamente mediante la variable de entorno protegida <code>SMTP_PASSWORD</code>.</p><form className="pv-form" onSubmit={saveSettings}><div className="pv-form-grid"><label>Nombre de la asociación<input maxLength={160} value={settings.associationName || ''} onChange={e => setSettings({ ...settings, associationName: e.target.value })} /></label><label>Teléfono de contacto<input type="tel" maxLength={40} value={settings.contactPhone || ''} onChange={e => setSettings({ ...settings, contactPhone: e.target.value })} /></label><label className="pv-span-two">Correo de contacto público<input type="email" maxLength={255} value={settings.contactEmail || ''} onChange={e => setSettings({ ...settings, contactEmail: e.target.value })} /></label><label>Servidor SMTP<input maxLength={255} placeholder="smtp.ejemplo.es" value={settings.smtpHost || ''} onChange={e => setSettings({ ...settings, smtpHost: e.target.value })} /></label><label>Puerto SMTP<input type="number" min="1" max="65535" value={settings.smtpPort || ''} onChange={e => setSettings({ ...settings, smtpPort: e.target.value })} /></label><label>Usuario SMTP<input maxLength={255} autoComplete="off" value={settings.smtpUser || ''} onChange={e => setSettings({ ...settings, smtpUser: e.target.value })} /></label><label>Seguridad de conexión<select value={settings.smtpSecure || ''} onChange={e => setSettings({ ...settings, smtpSecure: e.target.value })}><option value="">Sin especificar</option><option value="true">TLS directo</option><option value="false">STARTTLS</option></select></label><label>Correo remitente<input type="email" maxLength={255} value={settings.smtpFrom || ''} onChange={e => setSettings({ ...settings, smtpFrom: e.target.value })} /></label><label>Destinatarios de contacto<input maxLength={520} placeholder="uno@ejemplo.es, dos@ejemplo.es" value={settings.contactRecipients || ''} onChange={e => setSettings({ ...settings, contactRecipients: e.target.value })} /><small>Una o dos direcciones, separadas por comas.</small></label></div><Notice>{smtpConfigured === true ? 'El servidor indica que la configuración necesaria está presente; esto no verifica el envío de correo.' : smtpConfigured === false ? 'El servidor indica que la configuración SMTP está incompleta. SMTP también requiere su contraseña en el entorno del servidor.' : 'Guardar estos datos no verifica el envío de correo. SMTP también requiere su contraseña en el entorno del servidor.'}</Notice><button className="pv-btn pv-btn--primary" disabled={!!busy || !!sectionErrors.settings}>{busy === 'settings' ? 'Guardando…' : 'Guardar configuración'} <ArrowRight size={16} /></button></form><SmtpDiagnostics userId={Number(user.id)} active={busy !== 'logout'} disabled={!!busy || !!sectionErrors.settings} /></section><aside className="pv-stack"><section className="pv-card"><div className="pv-metric-icon pv-icon-green"><Download size={21} /></div><div className="pv-overline">TUS DATOS</div><h2>Exportar a CSV</h2><p className="pv-card-copy">Descarga los registros de la asociación para su custodia y gestión.</p><div className="pv-download-list">{[['families', 'Familias'], ['members', 'Miembros'], ['charges', 'Cargos'], ['payments', 'Pagos']].map(([type, label]) => <a key={type} href={`/api/admin/export/${type}`} download><span>{label}</span><Download size={16} /></a>)}</div><p className="pv-note">Los siguientes CSV contienen datos personales. Restringe su acceso y conservación.</p><div className="pv-actions"><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!exportingRegistration || busy === 'logout'} onClick={() => void downloadRegistrationCsv('registration-comments')}><Download size={16} /> {exportingRegistration === 'registration-comments' ? 'Descargando…' : 'Comentarios del alta'}</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!exportingRegistration || busy === 'logout'} onClick={() => void downloadRegistrationCsv('member-contacts')}><Download size={16} /> {exportingRegistration === 'member-contacts' ? 'Descargando…' : 'Contactos del segundo asociado'}</button><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!exportingRegistration || busy === 'logout'} onClick={() => void downloadRegistrationCsv('admin-family-contacts')}><Download size={16} /> {exportingRegistration === 'admin-family-contacts' ? 'Descargando…' : 'Correos de contacto administrativos'}</button></div>{registrationExportError && <Notice kind="error">{registrationExportError}</Notice>}</section><section className="pv-card pv-help-card"><div className="pv-metric-icon pv-icon-blue"><Mail size={21} /></div><h2>Seguridad y versión</h2><p>Las contraseñas y claves de Stripe se configuran en el servidor y nunca se muestran aquí.</p><p className="pv-version">{buildInfo()}</p></section></aside></div></>}
    {!['/admin', '/admin/socios', '/admin/cuotas', '/admin/eventos', '/admin/noticias', '/admin/configuracion'].includes(path) && <div className="pv-card"><Empty icon={<ClipboardList size={25} />} title="No encontramos esta sección"><Link className="pv-text-link" to="/admin">Volver al resumen <ArrowRight size={16} /></Link></Empty></div>}
  </Shell>;
}
