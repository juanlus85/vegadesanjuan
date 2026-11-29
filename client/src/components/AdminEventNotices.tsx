import { useEffect, useRef, useState } from 'react';
import './Private.css';

export type AdminEventNoticesProps = {
  eventId: number | string;
  userId: number | string;
  /** Permite que el panel padre cierre la vista o muestre su puerta de acceso. */
  onAccessError?: (status: 401 | 403 | 409) => void;
};

type State = 'queued' | 'sending' | 'accepted' | 'rejected' | 'unknown' | 'needs_review' | 'superseded';
type Reason = 'smtp_not_configured' | 'member_email_missing' | 'creator_unknown' | 'creator_account_changed' | 'organization_missing' | 'smtp_or_recipient_missing' | 'smtp_rejected' | 'smtp_uncertain' | 'abandoned_sending' | 'order_paid' | 'order_state_changed' | 'other';
type Notice = { id: string; orderId: string; kind: 'pending' | 'confirmed'; audience: 'member' | 'organization'; state: State; reason: Reason | null; createdAt: string | null; claimedAt: string | null; completedAt: string | null };
type Page = { cursor: string | null; notices: Notice[]; nextBefore: string | null };
const states: Record<State, string> = {
  queued: 'En cola', sending: 'En proceso de envío', accepted: 'Aceptado por SMTP', rejected: 'Rechazado por SMTP',
  unknown: 'Resultado incierto', needs_review: 'Requiere revisión', superseded: 'Sustituido o descartado antes del envío',
};
const reasons: Record<Reason, string> = {
  smtp_not_configured: 'SMTP no estaba configurado al crear el aviso. Requiere revisión; corregir la configuración no lo enviará automáticamente.',
  member_email_missing: 'Falta una dirección válida para la persona creadora.',
  creator_unknown: 'No se pudo identificar con seguridad a la persona creadora.',
  creator_account_changed: 'La cuenta o dirección de la persona creadora ha cambiado; verifica su identidad.',
  organization_missing: 'Falta un contacto válido de la organización.',
  smtp_or_recipient_missing: 'Falta configuración SMTP o un destinatario válido.',
  smtp_rejected: 'El servidor SMTP rechazó el aviso.',
  smtp_uncertain: 'El resultado SMTP es incierto.',
  abandoned_sending: 'El proceso quedó sin resultado registrado; podría seguir en curso o haber sido aceptado.',
  order_paid: 'El aviso pendiente en cola fue sustituido al confirmarse el pedido.',
  order_state_changed: 'El pedido cambió de estado o caducó antes de iniciar el envío.',
  other: 'Hay un motivo no reconocido; requiere revisión.',
};
const MAX_UINT64 = 18446744073709551615n;
function positiveId(value: number | string): number | null {
  const text = String(value);
  return /^[1-9][0-9]*(?![\s\S])/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}
function rowId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= MAX_UINT64;
}
function dateValue(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?![\s\S])/.test(value));
}
function parsePage(data: unknown, eventId: number, userId: number, cursor: string | null): Page {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid');
  const body = data as Record<string, unknown>;
  const identity = body.identity as Record<string, unknown> | null;
  if (body.ok !== true || !identity || identity.userId !== userId || body.eventId !== eventId || !Array.isArray(body.notices) || body.notices.length > 50) throw new Error('invalid');
  const notices: Notice[] = [];
  let last = cursor;
  for (const entry of body.notices) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid');
    const row = entry as Record<string, unknown>;
    if (!rowId(row.id) || !rowId(row.orderId) || (last !== null && BigInt(row.id) >= BigInt(last)) ||
        (row.kind !== 'pending' && row.kind !== 'confirmed') || (row.audience !== 'member' && row.audience !== 'organization') ||
        typeof row.state !== 'string' || !Object.hasOwn(states, row.state) ||
        !(row.reason === null || (typeof row.reason === 'string' && Object.hasOwn(reasons, row.reason))) ||
        !dateValue(row.createdAt) || !dateValue(row.claimedAt) || !dateValue(row.completedAt)) throw new Error('invalid');
    last = row.id;
    notices.push({ id: row.id, orderId: row.orderId, kind: row.kind, audience: row.audience, state: row.state as State,
      reason: row.reason as Reason | null, createdAt: row.createdAt, claimedAt: row.claimedAt, completedAt: row.completedAt });
  }
  if (body.nextBefore !== null && (!rowId(body.nextBefore) || !notices.length || body.nextBefore !== notices[notices.length - 1].id)) throw new Error('invalid');
  return { cursor, notices, nextBefore: body.nextBefore as string | null };
}
function errorText(status: number) {
  if (status === 401) return 'La sesión no está disponible. Inicia sesión de nuevo para consultar los avisos.';
  if (status === 403) return 'La cuenta ya no tiene permisos de administración para consultar estos avisos.';
  if (status === 409) return 'La sesión o la identidad administradora ha cambiado. Recarga la página o inicia sesión de nuevo.';
  if (status === 404) return 'El evento no existe o ya no está disponible.';
  if (status === 429) return 'Demasiadas consultas. Espera antes de actualizar.';
  if (status === 503) return 'La consulta no está disponible. Comprueba que la migración de comunicaciones esté instalada.';
  return 'No se pudo obtener y verificar una lista válida. Comprueba la conexión o vuelve a cargar.';
}

/** El cambio de identidad o evento desmonta inmediatamente todos los datos previos. */
export default function AdminEventNotices(props: AdminEventNoticesProps) {
  const eventId = positiveId(props.eventId), userId = positiveId(props.userId);
  if (!eventId || !userId) return <section aria-label="Avisos de eventos"><p role="alert">Evento o identidad administradora no válidos.</p></section>;
  return <NoticesView key={`${eventId}:${userId}`} eventId={eventId} userId={userId} onAccessError={props.onAccessError} />;
}
function NoticesView({ eventId, userId, onAccessError }: { eventId: number; userId: number; onAccessError?: AdminEventNoticesProps['onAccessError'] }) {
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [foreground, setForeground] = useState(() => document.visibilityState !== 'hidden');
  const callback = useRef(onAccessError); callback.current = onAccessError;

  useEffect(() => {
    // La cookie puede cambiar en otra pestaña. No conservar el listado visible
    // al volver: se vuelve a consultar y a verificar /auth/me antes de mostrarlo.
    const pause = () => { setPage(null); setForeground(false); };
    const resume = () => {
      if (document.visibilityState === 'hidden') return;
      setPage(null); setForeground(true); setRevision(n => n + 1);
    };
    const visibility = () => { if (document.visibilityState === 'hidden') pause(); else resume(); };
    window.addEventListener('blur', pause); window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume); document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', pause); window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume); document.removeEventListener('visibilitychange', visibility);
    };
  }, []);

  useEffect(() => {
    if (!foreground || accessBlocked) { setPage(null); setLoading(false); return; }
    const controller = new AbortController(); let current = true;
    const timer = window.setTimeout(() => controller.abort(), 20000);
    setPage(null); setError(''); setLoading(true);
    const checkCurrent = () => {
      if (!current) return false;
      if (controller.signal.aborted) throw { status: 0 };
      return true;
    };
    const run = async () => {
      try {
        const query = new URLSearchParams({ limit: '50' }); if (cursor) query.set('before', cursor);
        const response = await fetch(`/api/admin/events/${eventId}/notices?${query}`, {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
          headers: { 'X-Expected-User-Id': String(userId) },
        });
        if (!checkCurrent()) return;
        if (!response.ok) throw { status: response.status };
        const data: unknown = await response.json();
        if (!checkCurrent()) return;
        const next = parsePage(data, eventId, userId, cursor);
        // Otra pestaña puede reemplazar la cookie mientras está en vuelo la consulta.
        const auth = await fetch('/api/auth/me', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
        if (!checkCurrent()) return;
        if (!auth.ok) throw { status: auth.status };
        const profile: unknown = await auth.json();
        if (!checkCurrent()) return;
        if (!profile || typeof profile !== 'object' || Array.isArray(profile) || (profile as any).ok !== true) throw { status: 0 };
        const user = (profile as any).user;
        if (!user) throw { status: 401 };
        if (user.role !== 'admin') throw { status: 403 };
        if (user.id !== userId) throw { status: 409 };
        setPage(next);
      } catch (failure) {
        if (!current) return;
        const status = typeof failure === 'object' && failure !== null && 'status' in failure && typeof failure.status === 'number' ? failure.status : 0;
        setPage(null); setError(errorText(status));
        if (status === 401 || status === 403 || status === 409) {
          setAccessBlocked(true); callback.current?.(status);
        }
      } finally {
        window.clearTimeout(timer);
        if (current) setLoading(false);
      }
    };
    void run();
    return () => { current = false; window.clearTimeout(timer); controller.abort(); };
  }, [cursor, eventId, userId, revision, foreground, accessBlocked]);

  const visible = foreground && !loading && page?.cursor === cursor && !accessBlocked ? page : null;
  const counts = Object.keys(states).map(key => ({ state: key as State, count: visible?.notices.filter(notice => notice.state === key).length || 0 })).filter(item => item.count > 0);
  const goNext = () => { if (visible?.nextBefore) { setPage(null); setPrevious(p => [...p, cursor]); setCursor(visible.nextBefore); } };
  const goBack = () => { if (previous.length) { setPage(null); setCursor(previous[previous.length - 1]); setPrevious(p => p.slice(0, -1)); } };
  const refresh = () => { setPage(null); setRevision(n => n + 1); };
  return <section className="pv-card" aria-label="Avisos de eventos">
    <div className="pv-overline">ADMINISTRACIÓN · EVENTO {eventId}</div>
    <h2>Avisos de reserva y confirmación</h2>
    <p className="pv-note">La aceptación por SMTP <strong>no garantiza la entrega</strong>. Un resultado incierto no confirma que el aviso no se enviara: pudo ser aceptado o seguir en curso. Revisa manualmente antes de actuar; esta vista no reenvía avisos.</p>
    <p className="pv-note">Los avisos que requieren revisión no se envían automáticamente al corregir la configuración. Los avisos ya reclamados pueden llegar fuera de orden. El estado mostrado puede cambiar.</p>
    {error && <p className="pv-notice pv-notice--error" role="alert">{error}</p>}
    {loading && <p role="status">Cargando avisos…</p>}
    {!foreground && <p className="pv-note">La lista está oculta hasta volver a comprobar la sesión.</p>}
    {!accessBlocked && <div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary" disabled={loading || !foreground} onClick={refresh}>Actualizar esta página</button></div>}
    {visible && <>
      <p className="pv-note">Resumen de esta página ({visible.notices.length} avisos; no es el total del evento): {counts.length ? counts.map(item => `${states[item.state]}: ${item.count}`).join(' · ') : 'sin filas'}.</p>
      {visible.notices.length === 0 ? <p>No hay avisos registrados en esta página. La ausencia de filas no demuestra que se haya enviado o entregado un correo.</p> :
        <div className="pv-list" aria-label="Estado de los avisos">{visible.notices.map(notice => <div className="pv-list-row" key={notice.id}>
          <div><strong>Pedido #{notice.orderId} · {notice.kind === 'pending' ? 'Reserva pendiente' : 'Confirmación'}</strong>
            <small>Aviso #{notice.id}</small>
            <small>Audiencia: {notice.audience === 'member' ? 'Persona creadora' : 'Organización'} · {states[notice.state]}</small>
            <small>Motivo: {notice.reason ? reasons[notice.reason] : 'Sin motivo registrado'}</small>
            <small>Creado (hora de la base de datos, zona no verificada): {notice.createdAt || 'No disponible'}</small>
            {notice.claimedAt && <small>Reclamado por el proceso (UTC): {notice.claimedAt}</small>}
            {notice.completedAt && <small>Resultado registrado (UTC): {notice.completedAt}</small>}
          </div>
        </div>)}</div>}
      <div className="pv-actions">
        <button type="button" className="pv-btn pv-btn--secondary" disabled={!previous.length || loading} onClick={goBack}>Página anterior</button>
        <button type="button" className="pv-btn pv-btn--secondary" disabled={!visible.nextBefore || loading} onClick={goNext}>Avisos anteriores</button>
      </div>
      <p className="pv-note">La lista está ordenada por identificador descendente. Actualiza la primera página para ver avisos nuevos; los estados pueden cambiar entre páginas.</p>
    </>}
  </section>;
}
