import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Download, Eye } from 'lucide-react';
import DeleteReservationControl from './DeleteReservationControl';
import './Private.css';

export type PublicEventOrdersAdminProps = { eventId: number; userId: number; selectedOrderId?: string; onUpdated?: () => void; onBusyChange?: (busy: boolean) => void };

type Order = {
  id: string; event_id: string; status: string; declared_member: boolean;
  adult_qty: number; child_qty: number; guest_qty: number; amount_cents: number;
  full_name: string; email: string; phone: string; urbanization: string; street: string;
  street_number: string; block: string; floor: string; letter: string; comments: string;
  payment_method: string; bizum_destination: string | null; bank_reference: string | null;
  paid_at: string | null; delivered: boolean; delivered_at: string | null;
  created_at: string | null; has_proof: boolean;
  pending_notices: string | null | undefined; confirmed_notices: string | null | undefined;
  locallyUpdated?: boolean;
};
type Page = { orders: Order[]; nextBefore: string | null };
type Action = 'confirm' | 'deliver' | 'cancel' | 'delete';
type Address = Pick<Order, 'urbanization' | 'street' | 'street_number' | 'block' | 'floor' | 'letter'>;
type Message = { kind: 'error' | 'success'; text: string };

const TRANSFER_ACCOUNT = 'ES22 0081 0265 9800 0147 6850';
const lockPrefix = 'vv-public-cartero-order-review-v1:';
const positiveId = (value: unknown): value is number | string =>
  (typeof value === 'number' || typeof value === 'string') && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
const integer = (value: unknown): number | null => {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const bool = (value: unknown): boolean | null => {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return null;
};
const text = (value: unknown): string => typeof value === 'string' && value.trim() ? value : 'No indicado';
const money = (cents: number): string => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(cents / 100);
const date = (value: string | null): string => {
  if (!value) return 'No registrada';
  const normalized = value.replace(' ', 'T');
  const parsed = new Date(/(?:Z|[+-]\d\d:\d\d)$/i.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(parsed.getTime()) ? value : new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(parsed);
};
const statusLabel = (status: string): string => ({ pending: 'Pendiente de pago', paid: 'Pago confirmado', needs_review: 'Necesita revisión', cancelled: 'Cancelado' } as Record<string, string>)[status] || `Estado desconocido: ${status}`;
const noticeText = (notices: string | null | undefined): string => {
  if (notices === undefined) return 'Información no disponible o pendiente de actualizar.';
  if (notices === null) return 'Sin avisos registrados en esta consulta.';
  return notices.split(',').map(part => {
    const [role, state, ...extra] = part.trim().split(':');
    if (!role || !state || extra.length) return 'Estado no reconocido: requiere revisión manual';
    const recipient = ({ applicant: 'Solicitante', organization: 'Organización' } as Record<string, string>)[role] || role;
    const result = ({ queued: 'en cola', sending: 'en envío', accepted: 'aceptado por SMTP', unknown: 'resultado desconocido: revisión manual', rejected: 'rechazado: revisión manual', needs_review: 'requiere revisión manual' } as Record<string, string>)[state] || `${state}: estado no reconocido, revisión manual`;
    return `${recipient}: ${result}`;
  }).join(' · ');
};
const eurosToCents = (input: string): number | null => {
  const normalized = input.trim().replace(',', '.');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [whole, fraction = ''] = normalized.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
};
const validReference = (value: string): boolean => {
  const reference = value.trim();
  return reference.length > 0 && reference.length <= 255 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(reference) && /[\p{L}\p{N}]/u.test(reference.normalize('NFKC'));
};
const addressOf = (order: Order): Address => ({ urbanization: order.urbanization, street: order.street, street_number: order.street_number, block: order.block, floor: order.floor, letter: order.letter });
const validAddress = (address: Address): boolean =>
  (Object.keys(address) as (keyof Address)[]).every(key => address[key].length <= (key === 'urbanization' || key === 'street' ? 160 : 40) &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(address[key]) && (!['urbanization', 'street', 'street_number'].includes(key) || !!address[key].trim()));
const lockKey = (eventId: number, orderId: string) => `${lockPrefix}${eventId}:${orderId}`;
// El bloqueo no guarda datos personales y es solo una protección local de este navegador.
function readLock(eventId: number, orderId: string): string | null {
  try { return localStorage.getItem(lockKey(eventId, orderId)); } catch { return 'storage-unavailable'; }
}
function writeLock(eventId: number, orderId: string, action: Action | 'address') {
  localStorage.setItem(lockKey(eventId, orderId), action);
  if (localStorage.getItem(lockKey(eventId, orderId)) !== action) throw new Error('storage');
}
function removeLock(eventId: number, orderId: string) {
  localStorage.removeItem(lockKey(eventId, orderId));
  if (localStorage.getItem(lockKey(eventId, orderId)) !== null) throw new Error('storage');
}
class SessionError extends Error {
  constructor(message: string, public readonly responseStatus?: number, public readonly serverMessage?: string) { super(message); }
}
class ControlledResponseError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
class UncertainResponseError extends Error {
  constructor(public readonly status: number) { super('Respuesta no verificable'); }
}

async function assertAdminSession(userId: number, signal: AbortSignal) {
  try {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error();
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    const profile = data as { ok?: unknown; user?: { id?: unknown; role?: unknown } };
    if (profile.ok !== true || profile.user?.id !== userId || profile.user?.role !== 'admin') throw new Error();
  } catch {
    if (signal.aborted) throw new Error('abort');
    throw new SessionError('No se pudo confirmar la sesión de administración. Recarga la página o inicia sesión de nuevo.');
  }
}
async function parseActionResponse(response: Response, userId: number, signal: AbortSignal): Promise<Record<string, unknown>> {
  const isJson = /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '');
  if (response.status === 401 || response.status === 403) {
    let serverMessage: string | undefined;
    if (isJson) {
      try {
        const data: unknown = await response.json();
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const result = data as Record<string, unknown>;
          if (result.ok === false && typeof result.error === 'string' && result.error.trim()) serverMessage = result.error;
        }
      } catch { /* Una respuesta malformada sigue siendo un fallo de sesión incierto. */ }
    }
    throw new SessionError('La sesión de administración ya no es válida.', response.status, serverMessage);
  }
  if (!isJson || (!response.ok && (response.status < 400 || response.status >= 500))) throw new UncertainResponseError(response.status);
  let data: unknown;
  try { data = await response.json(); } catch { throw new UncertainResponseError(response.status); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UncertainResponseError(response.status);
  const result = data as Record<string, unknown>;
  if (!response.ok) {
    if (result.ok !== false || typeof result.error !== 'string' || !result.error.trim()) throw new UncertainResponseError(response.status);
    // Un error controlado solo se muestra como tal si la sesión sigue siendo la esperada.
    try { await assertAdminSession(userId, signal); }
    catch (error) {
      if (error instanceof SessionError) throw new SessionError(error.message, response.status, result.error);
      throw error;
    }
    throw new ControlledResponseError(response.status, result.error);
  }
  return result;
}
function parsePage(data: unknown, eventId: number, before: string | null): Page {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('page');
  const body = data as Record<string, unknown>;
  if (body.ok !== true || !Array.isArray(body.orders) || body.orders.length > 100) throw new Error('page');
  const orders: Order[] = [];
  let last = before === null ? Infinity : Number(before);
  for (const item of body.orders) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('order');
    const row = item as Record<string, unknown>;
    const adult = integer(row.adult_qty), child = integer(row.child_qty), guest = integer(row.guest_qty), amount = integer(row.amount_cents);
    const member = bool(row.declared_member), delivered = bool(row.delivered), proof = bool(row.has_proof);
    const requiredStrings = ['status', 'full_name', 'email', 'phone', 'urbanization', 'street', 'street_number', 'block', 'floor', 'letter', 'comments', 'payment_method'];
    const nullableStrings = ['bank_reference', 'paid_at', 'delivered_at', 'created_at'];
    if (!positiveId(row.id) || !positiveId(row.event_id) || Number(row.event_id) !== eventId || Number(row.id) >= last ||
      adult === null || child === null || guest === null || amount === null || member === null || delivered === null || proof === null ||
      requiredStrings.some(key => typeof row[key] !== 'string') || nullableStrings.some(key => row[key] !== null && typeof row[key] !== 'string') ||
      !(row.bizum_destination === undefined || row.bizum_destination === null || typeof row.bizum_destination === 'string') ||
      ['pending_notices', 'confirmed_notices'].some(key => row[key] !== undefined && row[key] !== null && typeof row[key] !== 'string')) throw new Error('order');
    last = Number(row.id);
    orders.push({
      id: String(row.id), event_id: String(row.event_id), status: row.status as string, declared_member: member,
      adult_qty: adult, child_qty: child, guest_qty: guest, amount_cents: amount,
      full_name: row.full_name as string, email: row.email as string, phone: row.phone as string,
      urbanization: row.urbanization as string, street: row.street as string, street_number: row.street_number as string,
      block: row.block as string, floor: row.floor as string, letter: row.letter as string, comments: row.comments as string,
      payment_method: row.payment_method as string, bizum_destination: typeof row.bizum_destination === 'string' ? row.bizum_destination : null,
      bank_reference: row.bank_reference as string | null, paid_at: row.paid_at as string | null,
      delivered, delivered_at: row.delivered_at as string | null, created_at: row.created_at as string | null, has_proof: proof,
      pending_notices: row.pending_notices as string | null | undefined, confirmed_notices: row.confirmed_notices as string | null | undefined,
    });
  }
  if (body.nextBefore !== null && (!positiveId(body.nextBefore) || !orders.length || String(body.nextBefore) !== orders[orders.length - 1].id)) throw new Error('cursor');
  return { orders, nextBefore: body.nextBefore === null ? null : String(body.nextBefore) };
}

/** Integrar dentro de administración con el evento y el usuario de sesión actuales. */
export default function PublicEventOrdersAdmin({ eventId, userId, selectedOrderId, onUpdated, onBusyChange }: PublicEventOrdersAdminProps) {
  if (!positiveId(eventId) || !positiveId(userId) || (selectedOrderId !== undefined && !positiveId(selectedOrderId))) return <section className="pv-card" role="alert">Evento, reserva o identidad de administración no válidos.</section>;
  // Una identidad o evento distintos no deben reutilizar datos ni formularios anteriores.
  return <OrdersView key={`${eventId}:${userId}:${selectedOrderId || 'all'}`} eventId={eventId} userId={userId} selectedOrderId={selectedOrderId} onUpdated={onUpdated} onBusyChange={onBusyChange} />;
}

function OrdersView({ eventId, userId, selectedOrderId, onUpdated, onBusyChange }: PublicEventOrdersAdminProps) {
  // El cursor existente devuelve primero el pedido seleccionado sin recorrer todas las páginas.
  const [cursor, setCursor] = useState<string | null>(() => selectedOrderId && Number(selectedOrderId) < Number.MAX_SAFE_INTEGER ? String(Number(selectedOrderId) + 1) : null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<Message | null>(null);
  const [orderFailures, setOrderFailures] = useState<Record<string, string>>({});
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [foreground, setForeground] = useState(() => document.visibilityState !== 'hidden' && document.hasFocus());
  const [reviewable, setReviewable] = useState<Record<string, boolean>>({});
  const [locksVersion, setLocksVersion] = useState(0);
  const active = useRef(document.visibilityState !== 'hidden' && document.hasFocus());
  const alive = useRef(false);
  const busyRef = useRef(false);
  const epoch = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const base = `/api/admin/events/${encodeURIComponent(String(eventId))}/public-orders`;
  useLayoutEffect(() => { onBusyChange?.(!!busy); return () => onBusyChange?.(false); }, [busy, onBusyChange]);
  // El GET directo de justificantes exige al servidor cotejar adminId con la
  // sesión administrativa y aplicar los controles de seguridad. El ID no es una credencial.
  // Contrato: POST {base}/:orderId/address recibe solo {urbanization, street,
  // street_number, block, floor, letter}, todos strings recortados. Urbanización y calle
  // son obligatorias (máx. 160); número obligatorio y bloque, piso y letra opcionales
  // (máx. 40 cada uno). Sin caracteres Cc/Cf/Cs. El servidor valida también estos datos,
  // sesión admin y X-Expected-User-Id, origen, X-Requested-With y pertenencia al evento;
  // audita y actualiza exclusivamente domicilio, sin cambiar otros campos. Debe devolver
  // JSON {ok:true, orderId} con ID positivo (número o string decimal) idéntico al pedido.
  void locksVersion;

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controllers.current.forEach(controller => controller.abort());
      controllers.current.clear();
    };
  }, []);
  useEffect(() => {
    const pause = () => {
      active.current = false;
      epoch.current++;
      controllers.current.forEach(controller => controller.abort());
      setPage(null); setReviewable({}); setForeground(false); setBusy(''); busyRef.current = false;
    };
    const resume = () => {
      if (document.visibilityState === 'hidden' || !document.hasFocus()) return;
      active.current = true; setPage(null); setForeground(true); setRevision(value => value + 1);
    };
    const visibility = () => document.visibilityState === 'hidden' ? pause() : resume();
    const storage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith(lockPrefix)) {
        setLocksVersion(value => value + 1); setReviewable({});
        const eventLockPrefix = `${lockPrefix}${eventId}:`;
        if (!event.key) setOrderFailures({});
        else if (event.key.startsWith(eventLockPrefix)) {
          const orderId = event.key.slice(eventLockPrefix.length);
          setOrderFailures(current => {
            if (!(orderId in current)) return current;
            const next = { ...current }; delete next[orderId]; return next;
          });
        }
      }
    };
    window.addEventListener('blur', pause); window.addEventListener('focus', resume);
    window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', visibility); window.addEventListener('storage', storage);
    return () => {
      window.removeEventListener('blur', pause); window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', visibility); window.removeEventListener('storage', storage);
    };
  }, [eventId]);

  useEffect(() => {
    if (!foreground || accessBlocked) { setPage(null); setLoading(false); return; }
    const controller = new AbortController(); controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), 30000);
    let current = true;
    const valid = () => current && alive.current && active.current && !controller.signal.aborted;
    setLoading(true); setPage(null); setReviewable({}); setMessage(null);
    const run = async () => {
      try {
        await assertAdminSession(userId, controller.signal);
        const query = cursor ? `?before=${encodeURIComponent(cursor)}` : '';
        const response = await fetch(`${base}${query}`, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal, headers: { 'X-Expected-User-Id': String(userId) } });
        if (response.status === 401 || response.status === 403) throw new SessionError('La sesión de administración ya no es válida.');
        if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('page');
        const result = parsePage(await response.json(), eventId, cursor);
        await assertAdminSession(userId, controller.signal);
        if (!valid()) return;
        setPage(result);
        setReviewable(Object.fromEntries(result.orders.filter(order => readLock(eventId, order.id) && readLock(eventId, order.id) !== 'storage-unavailable').map(order => [order.id, true])));
      } catch (error) {
        if (!current || !alive.current || !active.current) return;
        setPage(null);
        if (error instanceof SessionError) { setAccessBlocked(true); setMessage({ kind: 'error', text: error.message }); }
        else setMessage({ kind: 'error', text: 'No se pudo cargar o verificar esta página. Actualiza antes de gestionar los pedidos.' });
      } finally {
        window.clearTimeout(timer); controllers.current.delete(controller);
        if (current && alive.current && active.current) setLoading(false);
      }
    };
    void run();
    return () => { current = false; window.clearTimeout(timer); controller.abort(); controllers.current.delete(controller); };
  }, [base, cursor, eventId, foreground, revision, userId, accessBlocked]);

  function controllerForAction() {
    const controller = new AbortController(); controllers.current.add(controller);
    const startedAt = epoch.current;
    const timer = window.setTimeout(() => controller.abort(), 30000);
    return { controller, startedAt, finish: () => { window.clearTimeout(timer); controllers.current.delete(controller); } };
  }
  function isOwner(startedAt: number) { return alive.current && active.current && epoch.current === startedAt; }
  function isCurrent(controller: AbortController, startedAt: number) { return isOwner(startedAt) && !controller.signal.aborted; }
  function begin() {
    if (busyRef.current || loading || !page || !foreground || accessBlocked) return false;
    busyRef.current = true; return true;
  }
  function end(startedAt: number) {
    if (isOwner(startedAt)) { busyRef.current = false; setBusy(''); }
  }
  function refresh() { if (busyRef.current || loading) return; setPage(null); setRevision(value => value + 1); }
  function clearOrderFailure(orderId: string) {
    setOrderFailures(current => {
      if (!(orderId in current)) return current;
      const next = { ...current }; delete next[orderId]; return next;
    });
  }
  function showOrderFailure(orderId: string, failure: string) {
    setOrderFailures(current => ({ ...current, [orderId]: failure }));
    setMessage({ kind: 'error', text: failure });
  }
  function controlledFailure(orderId: string, error: ControlledResponseError) {
    return `Respuesta del servidor para el pedido #${orderId} (HTTP ${error.status}): ${error.message} Actualiza la reserva, revisa el estado y el extracto y consulta con administración antes de actuar. El bloqueo local se mantiene; no repitas la operación.`;
  }
  function uncertainFailure(failure: string, error: unknown) {
    if (error instanceof UncertainResponseError) return `${failure} Respuesta no verificable del servidor (HTTP ${error.status}).`;
    return error instanceof SessionError && error.serverMessage ? `${failure} Respuesta del servidor (HTTP ${error.responseStatus}): ${error.serverMessage} Actualiza la reserva y revisa su estado antes de actuar.` : failure;
  }

  async function mutate(order: Order, action: Action, payload: Record<string, unknown>) {
    if (readLock(eventId, order.id) || !begin()) return;
    const { controller, startedAt, finish } = controllerForAction(); setBusy(order.id); setMessage(null); clearOrderFailure(order.id);
    let sent = false;
    try {
      await assertAdminSession(userId, controller.signal);
      if (!isCurrent(controller, startedAt)) return;
      if (readLock(eventId, order.id)) throw new Error('locked');
      // Se persiste antes del POST: cerrar, recargar o perder la respuesta no habilita otro envío.
      writeLock(eventId, order.id, action); setLocksVersion(value => value + 1);
      setReviewable(previousValue => ({ ...previousValue, [order.id]: false }));
      sent = true;
      // Origin lo añade el navegador automáticamente a POST de mismo origen; es una cabecera prohibida para JavaScript.
      const response = await fetch(`${base}/${encodeURIComponent(order.id)}/${action}`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify(payload),
      });
      const result = await parseActionResponse(response, userId, controller.signal);
      if (result.ok !== true || (action === 'confirm' && (result.status !== 'paid' || typeof result.replay !== 'boolean')) ||
        (action === 'deliver' && (result.delivered !== true || typeof result.replay !== 'boolean')) ||
        (action === 'cancel' && (result.status !== 'cancelled' || typeof result.replay !== 'boolean')) ||
        (action === 'delete' && (result.deleted !== true || String(result.orderId) !== order.id))) throw new Error('result');
      await assertAdminSession(userId, controller.signal);
      if (!isCurrent(controller, startedAt)) return;
      setPage(currentPage => currentPage && ({ ...currentPage, orders: action === 'delete' ? currentPage.orders.filter(item => item.id !== order.id) : currentPage.orders.map(item => item.id !== order.id ? item : action === 'confirm' ?
        { ...item, status: 'paid', bank_reference: String(payload.reference), paid_at: null, confirmed_notices: undefined, locallyUpdated: true } : action === 'deliver' ?
        { ...item, delivered: true, delivered_at: null, locallyUpdated: true } : { ...item, status: 'cancelled', locallyUpdated: true }) }));
      removeLock(eventId, order.id); setLocksVersion(value => value + 1);
      setMessage({ kind: 'success', text: action === 'delete' ? `Reserva #${order.id} eliminada. No se ha realizado ninguna devolución.` : action === 'confirm' ? `Pago manual del pedido #${order.id} confirmado. Una referencia distinta no garantiza que sea otro ingreso: comprueba el movimiento.` : action === 'deliver' ? `Entrega del pedido #${order.id} registrada; esta acción no envía entradas.` : `Pedido #${order.id} cancelado. Un pago tardío requiere revisión y posible reembolso; la plaza ya no está garantizada.` });
      onUpdated?.();
    } catch (error) {
      if (!isOwner(startedAt)) return;
      if (sent) {
        if (action === 'delete' && error instanceof ControlledResponseError) {
          try {
            removeLock(eventId, order.id); setLocksVersion(value => value + 1);
            showOrderFailure(order.id, `No se ha eliminado la reserva: ${error.message}`);
            return;
          } catch { /* Mantener la advertencia de bloqueo si no se puede actualizar el almacenamiento. */ }
        }
        if (error instanceof SessionError) { setPage(null); setAccessBlocked(true); }
        showOrderFailure(order.id, error instanceof ControlledResponseError ? controlledFailure(order.id, error) : uncertainFailure(`Resultado incierto para el pedido #${order.id}: la operación podría haberse realizado. No la repitas. Consulta el pedido, el extracto y a administración antes de actuar. Si la sesión ha cambiado, inicia sesión de nuevo.`, error));
      }
      else if (error instanceof SessionError) { setPage(null); setAccessBlocked(true); setMessage({ kind: 'error', text: error.message }); }
      else showOrderFailure(order.id, 'No se pudo preparar el envío de forma segura. No se ha enviado ninguna operación; comprueba el bloqueo y el almacenamiento local.');
    } finally { finish(); end(startedAt); }
  }
  async function updateAddress(order: Order, address: Address): Promise<boolean> {
    if (!validAddress(address) || readLock(eventId, order.id) || !begin()) return false;
    const { controller, startedAt, finish } = controllerForAction(); setBusy(order.id); setMessage(null); clearOrderFailure(order.id);
    let sent = false;
    try {
      await assertAdminSession(userId, controller.signal);
      if (!isCurrent(controller, startedAt)) return false;
      if (readLock(eventId, order.id)) throw new Error('locked');
      // El bloqueo persiste antes del envío y no se retira ante un resultado incierto.
      writeLock(eventId, order.id, 'address'); setLocksVersion(value => value + 1);
      setReviewable(previousValue => ({ ...previousValue, [order.id]: false }));
      sent = true;
      const response = await fetch(`${base}/${encodeURIComponent(order.id)}/address`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify(address),
      });
      const result = await parseActionResponse(response, userId, controller.signal);
      if (result.ok !== true || !positiveId(result.orderId) || String(result.orderId) !== order.id) throw new Error('result');
      await assertAdminSession(userId, controller.signal);
      if (!isCurrent(controller, startedAt)) return false;
      removeLock(eventId, order.id); setLocksVersion(value => value + 1);
      setPage(currentPage => currentPage && ({ ...currentPage, orders: currentPage.orders.map(item => item.id === order.id ? { ...item, ...address } : item) }));
      setMessage({ kind: 'success', text: `Dirección del pedido #${order.id} guardada.` });
      try { onUpdated?.(); } catch { setMessage({ kind: 'error', text: `Dirección del pedido #${order.id} guardada, pero no se pudo actualizar el resumen. Actualiza la tabla.` }); }
      return true;
    } catch (error) {
      if (!isOwner(startedAt)) return false;
      if (sent) {
        if (error instanceof SessionError) { setPage(null); setAccessBlocked(true); }
        showOrderFailure(order.id, error instanceof ControlledResponseError ? controlledFailure(order.id, error) : uncertainFailure(`Resultado incierto para la dirección del pedido #${order.id}: podría haberse actualizado. No repitas el envío. Actualiza la página, revisa el domicilio y consulta con administración antes de actuar. Si la sesión ha cambiado, inicia sesión de nuevo.`, error));
      } else if (error instanceof SessionError) { setPage(null); setAccessBlocked(true); setMessage({ kind: 'error', text: error.message }); }
      else showOrderFailure(order.id, 'No se pudo preparar el envío de forma segura. No se ha enviado ninguna operación; comprueba el bloqueo y el almacenamiento local.');
      return false;
    } finally { finish(); end(startedAt); }
  }
  function unlock(order: Order) {
    if (!reviewable[order.id] || busyRef.current || loading) return;
    if (!window.confirm(readLock(eventId, order.id) === 'address' ? `¿Has actualizado y comprobado el domicilio del pedido #${order.id}, el extracto y la entrega, y consultado con administración que no hay ninguna operación en curso? Retirar el bloqueo local no confirma el resultado.` : `¿Has actualizado y comprobado el pedido #${order.id}, el extracto y la entrega, y consultado con administración que no hay ninguna operación en curso? Retirar el bloqueo local no confirma el resultado.`)) return;
    try { removeLock(eventId, order.id); setLocksVersion(value => value + 1); setReviewable(current => ({ ...current, [order.id]: false })); clearOrderFailure(order.id); setMessage({ kind: 'error', text: `Bloqueo local del pedido #${order.id} retirado tras tu revisión. Comprueba de nuevo el estado antes de actuar.` }); }
    catch { showOrderFailure(order.id, 'No se pudo retirar el bloqueo local. No repitas la operación.'); }
  }

  const visible = foreground && !accessBlocked && !loading ? page : null;
  return <section className="pv-card pv-section-gap" aria-label="Reservas públicas del Cartero Real">
    <div className="pv-overline">CARTERO REAL · ADMINISTRACIÓN</div>
    <h2>Reservas públicas</h2>
    <p className="pv-note">Pedidos del evento #{eventId}. La condición de socio es únicamente declarada, no verificada.</p>
    <div className="pv-notice" role="note"><span>Un justificante no acredita que se haya recibido el ingreso. Comprueba el movimiento en el extracto y su correspondencia con el pedido. Antes de entregar, revisa que el pedido esté pagado y que las entradas no se hayan entregado ya.</span></div>
    {message && <div className={`pv-notice pv-notice--${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}
    {!foreground && <p className="pv-note">La información está oculta hasta volver a comprobar la sesión.</p>}
    {loading && foreground && <p className="pv-note" role="status">Cargando reservas…</p>}
    {!accessBlocked && <div className="pv-actions"><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" onClick={refresh} disabled={loading || !!busy || !foreground}>Actualizar esta página</button></div>}
    {visible && <>
      {visible.orders.filter(order => !selectedOrderId || order.id === selectedOrderId).length === 0 ? <p className="pv-note">{selectedOrderId ? 'No se encontró esta reserva. Actualiza el resumen antes de continuar.' : 'No hay reservas públicas en esta página.'}</p> : <div className="pv-stack" style={{ marginTop: 18 }}>
        {visible.orders.filter(order => !selectedOrderId || order.id === selectedOrderId).map(order => <OrderCard key={order.id} order={order} selected={!!selectedOrderId} proofUrl={`${base}/${encodeURIComponent(order.id)}/proof?adminId=${encodeURIComponent(String(userId))}`} busy={!!busy} locked={!!readLock(eventId, order.id)} addressLocked={readLock(eventId, order.id) === 'address'} storageUnavailable={readLock(eventId, order.id) === 'storage-unavailable'} reviewable={!!reviewable[order.id]} failure={orderFailures[order.id]} onMutate={mutate} onUpdateAddress={updateAddress} onRefresh={refresh} onUnlock={unlock} />)}
      </div>}
      {!selectedOrderId && <><div className="pv-actions" style={{ marginTop: 18 }}>
        <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!previous.length || !!busy} onClick={() => { setPage(null); setCursor(previous[previous.length - 1]); setPrevious(current => current.slice(0, -1)); }}>Página anterior</button>
        <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!visible.nextBefore || !!busy} onClick={() => { if (!visible.nextBefore) return; setPage(null); setPrevious(current => [...current, cursor]); setCursor(visible.nextBefore); }}>Pedidos anteriores</button>
      </div>
      <p className="pv-note">Orden por identificador descendente, hasta 100 por página. Vuelve a la primera página y actualiza para consultar pedidos nuevos.</p></>}
    </>}
  </section>;
}

type CardProps = {
  order: Order; selected: boolean; proofUrl: string; busy: boolean; locked: boolean; addressLocked: boolean; storageUnavailable: boolean; reviewable: boolean;
  failure?: string;
  onMutate: (order: Order, action: Action, payload: Record<string, unknown>) => Promise<void>;
  onUpdateAddress: (order: Order, address: Address) => Promise<boolean>;
  onRefresh: () => void;
  onUnlock: (order: Order) => void;
};
function OrderCard({ order, selected, proofUrl, busy, locked, addressLocked, storageUnavailable, reviewable, failure, onMutate, onUpdateAddress, onRefresh, onUnlock }: CardProps) {
  const [mode, setMode] = useState<'confirm' | 'cancel' | 'address' | null>(null);
  const [address, setAddress] = useState<Address>(() => addressOf(order));
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [reason, setReason] = useState('');
  const [noPayment, setNoPayment] = useState(false);
  const [proofNoPayment, setProofNoPayment] = useState(false);
  const [formError, setFormError] = useState('');
  const total = order.adult_qty + order.child_qty + order.guest_qty;
  const allowed = !busy && !locked;
  const destination = order.payment_method === 'transfer' ? `Cuenta indicada en esta versión del panel: ${TRANSFER_ACCOUNT}. Titular: ASOC DE VECINOS VEGA DE SAN JUAN. Confirma el destino real del pedido.` : order.payment_method === 'bizum' ? (order.bizum_destination?.trim() ? `Destino registrado: ${order.bizum_destination}` : 'Destino Bizum del pedido no disponible en este listado; compruébalo por otra vía fiable.') : 'Destino no disponible; requiere revisión.';
  const submitAddress = (event: FormEvent) => {
    event.preventDefault(); setFormError('');
    if (!allowed) return;
    if (!validAddress(address)) { setFormError('Indica urbanización, calle y número válidos; los campos no pueden contener caracteres de control y deben respetar su longitud máxima.'); return; }
    const cleanAddress: Address = { urbanization: address.urbanization.trim(), street: address.street.trim(), street_number: address.street_number.trim(), block: address.block.trim(), floor: address.floor.trim(), letter: address.letter.trim() };
    void onUpdateAddress(order, cleanAddress).then(saved => { if (saved) setMode(null); });
  };
  const submit = (event: FormEvent, action: 'confirm' | 'cancel') => {
    event.preventDefault(); setFormError('');
    if (!allowed) return;
    if (action === 'confirm') {
      const amountCents = eurosToCents(amount);
      if (!['pending', 'needs_review'].includes(order.status) || amountCents !== order.amount_cents || !validReference(reference) || !reviewed) { setFormError('Comprueba el extracto e indica el importe exacto, una referencia bancaria válida y la revisión del ingreso.'); return; }
      void onMutate(order, 'confirm', { amountCents, reference: reference.trim() });
    } else {
      const reasonText = reason.trim();
      if (order.status !== 'pending' || !reasonText || reasonText.length > 255 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(reasonText) || !noPayment || (order.has_proof && !proofNoPayment)) { setFormError('Indica un motivo y confirma que has revisado el extracto y los justificantes que existan.'); return; }
      if (!window.confirm(`¿Cancelar el pedido pendiente #${order.id}? La plaza se libera; un ingreso tardío requiere revisión y posible reembolso.`)) return;
      void onMutate(order, 'cancel', { reason: reasonText, confirmNoPayment: true, confirmProofNoPayment: proofNoPayment });
    }
  };
  const deliver = () => {
    if (!allowed || order.status !== 'paid' || order.delivered) return;
    if (!window.confirm(`¿Has comprobado que el pedido #${order.id} está pagado y que sus entradas no se han entregado ya? Se registrará la entrega; no se envían entradas.`)) return;
    void onMutate(order, 'deliver', { delivered: true });
  };
  return <article className="pv-ticket-box" style={{ marginTop: 0, minWidth: 0, overflowWrap: 'anywhere' }} aria-label={`Pedido público ${order.id}`}>
    <h3>Pedido #{order.id} · {text(order.full_name)}</h3>
    <p><span className={`pv-badge pv-badge--${order.status === 'paid' ? 'good' : ['pending', 'needs_review'].includes(order.status) ? 'warn' : 'neutral'}`}>{statusLabel(order.status)}</span>{' '}<span className={`pv-badge pv-badge--${order.delivered ? 'good' : 'neutral'}`}>{order.delivered ? 'Entradas marcadas como entregadas' : 'Entradas no marcadas como entregadas'}</span></p>
    <p className="pv-note"><strong>Socio declarado:</strong> {order.declared_member ? 'Sí, SIN verificar' : 'No declarado como socio; SIN verificar'}.</p>
    <p className="pv-note"><strong>Cantidades:</strong> {order.adult_qty} adultos · {order.child_qty} niños · {order.guest_qty} invitados · {total} en total. <strong>Importe:</strong> {money(order.amount_cents)}.</p>
    <p className="pv-note"><strong>Método:</strong> {order.payment_method === 'transfer' ? 'Transferencia' : order.payment_method === 'bizum' ? 'Bizum' : 'No reconocido'}. <strong>Destino:</strong> {destination}</p>
    <p className="pv-note"><strong>Contacto:</strong> {text(order.email)} · {text(order.phone)}</p>
    <p className="pv-note"><strong>Domicilio:</strong> urbanización {text(order.urbanization)} · calle {text(order.street)} · número {text(order.street_number)} · bloque {text(order.block)} · piso {text(order.floor)} · letra {text(order.letter)}</p>
    <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!allowed} onClick={() => { setAddress(addressOf(order)); setMode(mode === 'address' ? null : 'address'); setFormError(''); }}>Editar dirección</button>
    {mode === 'address' && <form className="pv-form" onSubmit={submitAddress}>
      <div className="pv-form-grid">
        <label>Urbanización<input required maxLength={160} value={address.urbanization} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, urbanization: event.target.value }))} /></label>
        <label>Calle<input required maxLength={160} value={address.street} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, street: event.target.value }))} /></label>
        <label>Número<input required maxLength={40} value={address.street_number} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, street_number: event.target.value }))} /></label>
        <label>Bloque (opcional)<input maxLength={40} value={address.block} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, block: event.target.value }))} /></label>
        <label>Piso (opcional)<input maxLength={40} value={address.floor} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, floor: event.target.value }))} /></label>
        <label>Letra (opcional)<input maxLength={40} value={address.letter} disabled={!allowed} onChange={event => setAddress(current => ({ ...current, letter: event.target.value }))} /></label>
      </div>
      {formError && <div className="pv-notice pv-notice--error" role="alert">{formError}</div>}
      <div className="pv-actions"><button type="submit" className="pv-btn pv-btn--primary" disabled={!allowed}>Guardar dirección</button><button type="button" className="pv-btn pv-btn--secondary" disabled={!allowed} onClick={() => { setMode(null); setFormError(''); }}>Cancelar edición</button></div>
    </form>}
    <p className="pv-note" style={{ whiteSpace: 'pre-wrap' }}><strong>Comentarios:</strong> {text(order.comments)}</p>
    <p className="pv-note"><strong>Creado:</strong> {date(order.created_at)} · <strong>Pago confirmado:</strong> {order.locallyUpdated && order.status === 'paid' && !order.paid_at ? 'Actualiza para ver la fecha' : date(order.paid_at)} · <strong>Referencia bancaria:</strong> {text(order.bank_reference)} · <strong>Entrega registrada:</strong> {order.locallyUpdated && order.delivered && !order.delivered_at ? 'Actualiza para ver la fecha' : date(order.delivered_at)}.</p>
    <h3 style={{ marginTop: 18 }}>Estado de los avisos</h3>
    <p className="pv-note"><strong>Aviso de reserva pendiente:</strong> {noticeText(order.pending_notices)}</p>
    <p className="pv-note"><strong>Aviso de pago confirmado:</strong> {noticeText(order.confirmed_notices)}</p>
    <p className="pv-note">«Aceptado por SMTP» no garantiza la entrega. Los estados desconocido, rechazado o que requieren revisión deben investigarse manualmente; no se reenvían automáticamente desde este panel. Este es un resumen agregado que podría estar incompleto; actualiza para consultar cambios.</p>
    <h3 style={{ marginTop: 18 }}>Justificante privado</h3>
    {order.has_proof ? busy ? <p className="pv-note">Justificante disponible cuando termine la operación en curso.</p> : <div className="pv-actions"><a className="pv-btn pv-btn--small pv-btn--secondary" href={`${proofUrl}&disposition=inline`} target="_blank" rel="noopener noreferrer" aria-label={`Ver justificante del pedido ${order.id} en una pestaña nueva`}><Eye size={15} /> Ver</a><a className="pv-btn pv-btn--small pv-btn--secondary" href={proofUrl} download rel="noopener noreferrer" aria-label={`Descargar justificante del pedido ${order.id}`}><Download size={15} /> Descargar</a></div> : <p className="pv-note">No consta justificante en este pedido.</p>}
    <p className="pv-note">El comprobante no acredita el ingreso; revisa el extracto.</p>
    {locked && <>
      <div className="pv-notice pv-notice--error" role="alert" style={{ marginTop: 15 }}>
        <div>{storageUnavailable ? 'El almacenamiento local no está disponible; las operaciones están bloqueadas.' : 'Este pedido tiene un resultado incierto o pendiente de revisión. No repitas la solicitud. Actualiza la reserva, revisa el estado y el extracto y consulta con administración. El bloqueo es local a este navegador.'}</div>
        {failure && <div style={{ marginTop: 8 }}>{failure}</div>}
        <div style={{ marginTop: 8 }}>Actualizar no quita el bloqueo ni confirma el pago.</div>
      </div>
      <div className="pv-actions" style={{ marginTop: 8 }}><button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={busy} onClick={onRefresh}>Actualizar esta reserva</button></div>
    </>}
    {addressLocked && <p className="pv-note">Comprueba también el domicilio actualizado antes de retirar el bloqueo.</p>}
    {locked && !storageUnavailable && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!reviewable || busy} onClick={() => onUnlock(order)}>He consultado y revisado; retirar bloqueo local</button>}
    <div className="pv-actions" style={{ marginTop: 15 }}>
      {['pending', 'needs_review'].includes(order.status) && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!allowed} onClick={() => { setMode(mode === 'confirm' ? null : 'confirm'); setFormError(''); }}>Confirmar pago tras revisión</button>}
      {order.status === 'pending' && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!allowed} onClick={() => { setMode(mode === 'cancel' ? null : 'cancel'); setFormError(''); }}>Cancelar pedido pendiente</button>}
      {order.status === 'paid' && !order.delivered && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!allowed} onClick={deliver}>Marcar entradas entregadas</button>}
    </div>
    {order.status !== 'paid' && <p className="pv-note">Solo se pueden marcar como entregadas las entradas de pedidos pagados.</p>}
    {mode === 'confirm' && ['pending', 'needs_review'].includes(order.status) && <form className="pv-form" onSubmit={event => submit(event, 'confirm')}>
      <p className="pv-note">Revisa el extracto y usa el identificador de la operación bancaria, no el nombre ni el concepto. «BIZUM» es un método de pago, no un identificador único del movimiento. Referencias diferentes pueden describir el mismo movimiento. Si un pago cubre varios pedidos, solicita revisión especial.</p>
      <label>Importe realmente ingresado (€)<input required inputMode="decimal" value={amount} disabled={!allowed} onChange={event => { setAmount(event.target.value); setReviewed(false); }} /></label>
      <label>Referencia bancaria identificadora<input required maxLength={255} value={reference} disabled={!allowed} onChange={event => { setReference(event.target.value); setReviewed(false); }} /></label>
      <label className="pv-checkbox"><input type="checkbox" checked={reviewed} disabled={!allowed} onChange={event => setReviewed(event.target.checked)} /><span>He revisado el extracto y comprobado que el ingreso y el importe corresponden a este pedido.</span></label>
      {formError && <div className="pv-notice pv-notice--error" role="alert">{formError}</div>}
      <button type="submit" className="pv-btn pv-btn--primary" disabled={!allowed || !reviewed}>Confirmar ingreso recibido</button>
    </form>}
    {mode === 'cancel' && order.status === 'pending' && <form className="pv-form" onSubmit={event => submit(event, 'cancel')}>
      <div className="pv-notice" role="note">La cancelación libera la plaza. Si llega un pago tardío, la plaza no está garantizada y el ingreso requiere revisión y posible reembolso.</div>
      <label>Motivo de cancelación<input required maxLength={255} value={reason} disabled={!allowed} onChange={event => setReason(event.target.value)} /></label>
      <label className="pv-checkbox"><input type="checkbox" checked={noPayment} disabled={!allowed} onChange={event => setNoPayment(event.target.checked)} /><span>He comprobado el extracto y confirmo que no se ha recibido un ingreso para este pedido.</span></label>
      {order.has_proof && <label className="pv-checkbox"><input type="checkbox" checked={proofNoPayment} disabled={!allowed} onChange={event => setProofNoPayment(event.target.checked)} /><span>He revisado el justificante disponible y he comprobado en el extracto que no se ha recibido el ingreso.</span></label>}
      {formError && <div className="pv-notice pv-notice--error" role="alert">{formError}</div>}
      <button type="submit" className="pv-btn pv-btn--primary" disabled={!allowed || !noPayment || (order.has_proof && !proofNoPayment)}>Confirmar cancelación</button>
    </form>}
    {selected && <DeleteReservationControl orderId={order.id} disabled={!allowed} hasPayment={order.status === 'paid' || !!order.bank_reference} onDelete={() => void onMutate(order, 'delete', { confirmDelete: true, confirmDeleteAgain: true })} />}
  </article>;
}
