import { useEffect, useRef, useState } from 'react';
import './Private.css';

export type AdminEventCardIncidentsProps = {
  userId: number | string;
  /** El padre debe cerrar o proteger el panel al perder acceso. */
  onAccessError?: (status: 401 | 403 | 409) => void;
};
type Reason = 'session_unmatched' | 'session_mismatch' | 'intent_mismatch' | 'identifier_conflict' |
  'terminal_mismatch' | 'terminal_after_review' | 'completion_mismatch' | 'payment_not_proven' |
  'payment_conflict' | 'late_or_conflict' | 'risk_unmatched' | 'risk_mismatch' | 'refund_or_dispute' |
  'environment_mismatch' | 'other';
type Cursor = { createdAt: string; eventId: string };
type Incident = { eventId: string; eventType: string; createdAt: string; reason: Reason | null; orderId: string | null; paymentIntentId: string | null };
type Page = { cursor: Cursor | null; incidents: Incident[]; nextCursor: Cursor | null };
const reasons: Record<Reason, string> = {
  session_unmatched: 'No se pudo asociar la sesión de pago a un pedido.',
  session_mismatch: 'Los datos de la sesión de pago no coinciden con el pedido.',
  intent_mismatch: 'El PaymentIntent no coincide con el registrado.',
  identifier_conflict: 'Hay un conflicto entre identificadores.',
  terminal_mismatch: 'El estado final de la sesión no coincide con el evento.',
  terminal_after_review: 'Llegó un estado final después de una revisión o cambio de estado.',
  completion_mismatch: 'La sesión no consta como completada.',
  payment_not_proven: 'El pago no se pudo comprobar con los datos recibidos.',
  payment_conflict: 'Los datos de pago no coinciden.',
  late_or_conflict: 'El pago puede ser tardío o existe un conflicto en la reserva.',
  risk_unmatched: 'Reembolso o disputa sin pedido asociado; revisa manualmente su origen.',
  risk_mismatch: 'Los datos del reembolso o disputa no coinciden.',
  refund_or_dispute: 'Hay un reembolso o una disputa que requiere revisión.',
  environment_mismatch: 'El entorno de Stripe no coincide con el configurado.',
  other: 'Motivo no reconocido; requiere revisión.',
};
const eventTypes = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed',
  'checkout.session.expired', 'charge.refunded', 'charge.refund.updated', 'charge.dispute.created', 'charge.dispute.updated',
  'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated', 'refund.created', 'refund.updated', 'refund.failed', 'other']);
const MAX_UINT64 = 18446744073709551615n;
const end = '(?![\\s\\S])';
function positiveId(value: number | string): number | null {
  const text = String(value);
  return /^[1-9][0-9]*(?![\s\S])/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}
function uint64(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= MAX_UINT64;
}
function stripeId(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.length <= 255 && value.startsWith(prefix) && value.length > prefix.length &&
    new RegExp(`^[A-Za-z0-9_]+${end}`).test(value.slice(prefix.length));
}
function dateValue(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?![\s\S])/.test(value) || value < '1000-01-01 00:00:00') return false;
  const date = new Date(value.replace(' ', 'T') + 'Z');
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19).replace('T', ' ') === value;
}
function parsePage(data: unknown, userId: number, cursor: Cursor | null): Page {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid');
  const body = data as Record<string, unknown>;
  const identity = body.identity as Record<string, unknown> | null;
  if (body.ok !== true || !identity || typeof identity !== 'object' || Array.isArray(identity)) throw new Error('invalid');
  if (Number.isSafeInteger(identity.userId) && identity.userId !== userId) throw { status: 409 };
  if (identity.userId !== userId || !Array.isArray(body.incidents) || body.incidents.length > 50) throw new Error('invalid');
  let last = cursor; const incidents: Incident[] = [];
  for (const entry of body.incidents) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid');
    const row = entry as Record<string, unknown>;
    if (!stripeId(row.eventId, 'evt_') || !dateValue(row.createdAt) ||
        (last !== null && (row.createdAt > last.createdAt || (row.createdAt === last.createdAt && row.eventId >= last.eventId))) ||
        typeof row.eventType !== 'string' || !eventTypes.has(row.eventType) ||
        !(row.reason === null || (typeof row.reason === 'string' && Object.hasOwn(reasons, row.reason))) ||
        !(row.orderId === null || uint64(row.orderId)) || !(row.paymentIntentId === null || stripeId(row.paymentIntentId, 'pi_'))) throw new Error('invalid');
    last = { createdAt: row.createdAt, eventId: row.eventId };
    incidents.push({ eventId: row.eventId, eventType: row.eventType, createdAt: row.createdAt,
      reason: row.reason as Reason | null, orderId: row.orderId, paymentIntentId: row.paymentIntentId });
  }
  let nextCursor: Cursor | null = null;
  if (body.nextCursor !== null) {
    const next = body.nextCursor as Record<string, unknown> | null;
    if (!next || typeof next !== 'object' || Array.isArray(next) || !last || !incidents.length ||
        next.createdAt !== last.createdAt || next.eventId !== last.eventId) throw new Error('invalid');
    nextCursor = { createdAt: last.createdAt, eventId: last.eventId };
  }
  return { cursor, incidents, nextCursor };
}
function errorText(status: number) {
  if (status === 401) return 'La sesión no está disponible. Inicia sesión de nuevo.';
  if (status === 403) return 'La cuenta ya no tiene permisos de administración.';
  if (status === 409) return 'La sesión o la identidad administradora ha cambiado. Inicia sesión de nuevo o recarga.';
  if (status === 429) return 'Demasiadas consultas. Espera antes de actualizar.';
  if (status === 503) return 'La consulta no está disponible. Comprueba la migración de tarjeta y el almacén de sesiones.';
  return 'No se pudo obtener y verificar el listado. Comprueba la conexión o vuelve a cargar.';
}
function sameCursor(a: Cursor | null, b: Cursor | null) {
  return a === null ? b === null : b !== null && a.createdAt === b.createdAt && a.eventId === b.eventId;
}
/** Al cambiar userId, el árbol anterior y sus datos se desmontan inmediatamente. */
export default function AdminEventCardIncidents(props: AdminEventCardIncidentsProps) {
  const userId = positiveId(props.userId);
  if (!userId) return <section aria-label="Incidencias de tarjeta"><p role="alert">Identidad administradora no válida.</p></section>;
  return <IncidentsView key={userId} userId={userId} onAccessError={props.onAccessError} />;
}
function IncidentsView({ userId, onAccessError }: { userId: number; onAccessError?: AdminEventCardIncidentsProps['onAccessError'] }) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [previous, setPrevious] = useState<(Cursor | null)[]>([]);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [foreground, setForeground] = useState(() => document.visibilityState !== 'hidden');
  const active = useRef(document.visibilityState !== 'hidden');
  const callback = useRef(onAccessError); callback.current = onAccessError;
  useEffect(() => {
    active.current = document.visibilityState !== 'hidden';
    const pause = () => { active.current = false; setPage(null); setForeground(false); };
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      active.current = true; setPage(null); setForeground(true); setRevision(n => n + 1);
    };
    const visibility = () => { if (document.visibilityState === 'hidden') pause(); else resume(); };
    window.addEventListener('blur', pause); window.addEventListener('focus', resume);
    window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      active.current = false;
      window.removeEventListener('blur', pause); window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);
  useEffect(() => {
    if (!foreground || accessBlocked) { setPage(null); setLoading(false); return; }
    const controller = new AbortController(); let current = true;
    const timer = window.setTimeout(() => controller.abort(), 20000);
    setPage(null); setError(''); setLoading(true);
    const valid = () => {
      if (!current || !active.current) return false;
      if (controller.signal.aborted) throw { status: 0 };
      return true;
    };
    const run = async () => {
      try {
        const query = new URLSearchParams({ limit: '50' });
        if (cursor) { query.set('beforeDate', cursor.createdAt); query.set('beforeEvent', cursor.eventId); }
        const response = await fetch(`/api/admin/event-card/incidents?${query}`, { method: 'GET', credentials: 'same-origin',
          cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { 'X-Expected-User-Id': String(userId) } });
        if (!valid()) return;
        if (!response.ok) throw { status: response.status };
        const data: unknown = await response.json(); if (!valid()) return;
        const next = parsePage(data, userId, cursor);
        // La cookie puede haber cambiado después de empezar la consulta.
        const auth = await fetch('/api/auth/me', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
        if (!valid()) return;
        if (!auth.ok) throw { status: auth.status };
        const profile: unknown = await auth.json(); if (!valid()) return;
        if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (profile as any).ok !== true) throw { status: 0 };
        const user = (profile as any).user;
        if (!user) throw { status: 401 };
        if (user.role !== 'admin') throw { status: 403 };
        if (user.id !== userId) throw { status: 409 };
        setPage(next);
      } catch (failure) {
        if (!current || !active.current) return;
        const status = typeof failure === 'object' && failure !== null && 'status' in failure && typeof failure.status === 'number' ? failure.status : 0;
        setPage(null); setError(errorText(status));
        if (status === 401 || status === 403 || status === 409) { setAccessBlocked(true); callback.current?.(status); }
      } finally { window.clearTimeout(timer); if (current && active.current) setLoading(false); }
    };
    void run();
    return () => { current = false; window.clearTimeout(timer); controller.abort(); };
  }, [cursor, userId, revision, foreground, accessBlocked]);
  const visible = foreground && !loading && !accessBlocked && page && sameCursor(page.cursor, cursor) ? page : null;
  const goNext = () => { if (visible?.nextCursor) { setPage(null); setPrevious(p => [...p, cursor]); setCursor(visible.nextCursor); } };
  const goBack = () => { if (previous.length) { setPage(null); setCursor(previous[previous.length - 1]); setPrevious(p => p.slice(0, -1)); } };
  const refresh = () => { setPage(null); setRevision(n => n + 1); };
  return <section className="pv-card" aria-label="Incidencias de tarjeta">
    <div className="pv-overline">ADMINISTRACIÓN · SOLO LECTURA</div>
    <h2>Incidencias de eventos Stripe para entradas</h2>
    <p className="pv-note">Consulta manualmente Stripe para investigar cada incidencia. Aún falta un proceso de resolución: esta vista no modifica ni reenvía eventos.</p>
    <p className="pv-note">El listado no permite concluir si el pago está confirmado ni si hay aforo disponible. Un evento sin pedido puede no pertenecer a esta aplicación.</p>
    <p className="pv-note">Solo muestra eventos registrados como pendientes de revisión; su ausencia no garantiza que no existan incidencias ni que todos los eventos se hayan recibido.</p>
    {error && <p className="pv-notice pv-notice--error" role="alert">{error}</p>}
    {loading && foreground && <p role="status">Cargando incidencias…</p>}
    {!foreground && <p className="pv-note">La lista está oculta hasta volver a comprobar la sesión.</p>}
    {!accessBlocked && <div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary" disabled={loading || !foreground} onClick={refresh}>Actualizar esta página</button></div>}
    {visible && <>
      {visible.incidents.length === 0 ? <p>No hay incidencias registradas en esta página. Esto no garantiza la ausencia de problemas.</p> :
        <div className="pv-list" aria-label="Incidencias pendientes de revisión">{visible.incidents.map(incident => <div className="pv-list-row" key={incident.eventId}>
          <div><strong>Evento Stripe: {incident.eventId}</strong>
            <small>Tipo: {incident.eventType === 'other' ? 'No reconocido' : incident.eventType}</small>
            <small>Registrado (UTC): {incident.createdAt}</small>
            <small>Motivo: {incident.reason ? reasons[incident.reason] : 'Sin motivo registrado'}</small>
            <small>Pedido: {incident.orderId ? `#${incident.orderId}` : 'No asociado o desconocido'}</small>
            <small>PaymentIntent: {incident.paymentIntentId || 'No conocido'}</small>
          </div>
        </div>)}</div>}
      <div className="pv-actions">
        <button type="button" className="pv-btn pv-btn--secondary" disabled={!previous.length || loading} onClick={goBack}>Página anterior</button>
        <button type="button" className="pv-btn pv-btn--secondary" disabled={!visible.nextCursor || loading} onClick={goNext}>Incidencias anteriores</button>
      </div>
      <p className="pv-note">Orden por fecha de registro y evento descendentes. Actualiza la primera página para ver nuevos registros; pueden cambiar entre consultas.</p>
    </>}
  </section>;
}
