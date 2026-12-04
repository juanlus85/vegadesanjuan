import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './Private.css';
import './EventReservationsOverview.css';

export type EventReservationsOverviewProps = {
  eventId: number;
  userId: number;
  refreshToken: number;
  memberOrders: Record<string, any>[];
  memberBusy: boolean;
  memberUncertain: Record<string, boolean>;
  onPublicBusyChange: (busy: boolean) => void;
  onPublicUpdated: () => void;
  onMemberDelivery: (id: string, delivered: boolean) => void;
  onOpenPublic: (id: string) => void;
  onOpenMember: (id: string) => void;
};

type Status = 'pending' | 'paid' | 'needs_review' | 'cancelled' | 'expired' | 'refunded';
type Delivery = 'delivered' | 'unmarked' | 'no-record' | 'unavailable';
type Row = {
  id: string;
  origin: 'member' | 'public';
  name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  addressParts: { urbanization: string; street: string; number: string; block: string; floor: string; letter: string } | null;
  deliveryTrackingReady: boolean;
  condition: 'account' | 'declared-member' | 'declared-nonmember';
  status: Status;
  occupies: boolean;
  memberQty: number;
  adultQty: number | null;
  childQty: number | null;
  guestQty: number;
  totalQty: number;
  amountCents: number;
  delivery: Delivery;
  proof: boolean | null;
  method: string;
  breakdownReview: boolean;
};
type Summary = {
  orders: number;
  accountOrders: number;
  declaredMemberOrders: number;
  declaredNonmemberOrders: number;
  account: number;
  declaredMember: number;
  declaredNonmember: number;
  tickets: number;
  memberAdults: number;
  memberChildren: number;
  accountAdults: number;
  accountChildren: number;
  declaredAdults: number;
  declaredChildren: number;
  nonmemberAdults: number;
  nonmemberChildren: number;
  guests: number;
  unknownMemberTickets: number;
  unknownMemberOrders: number;
};

const statuses: Status[] = ['pending', 'paid', 'needs_review', 'cancelled', 'expired', 'refunded'];
const statusLabels: Record<Status, string> = {
  pending: 'Pendiente', paid: 'Pagado', needs_review: 'Necesita revisión',
  cancelled: 'Cancelado', expired: 'Caducado', refunded: 'Reembolsado',
};
const deliveryLabels: Record<Delivery, string> = {
  delivered: 'Marcada como entregada',
  unmarked: 'Sin marcar como entregada',
  'no-record': 'Sin registro histórico',
  unavailable: 'No disponible',
};
const conditionLabels: Record<Row['condition'], string> = {
  account: 'Socios con cuenta',
  'declared-member': 'Socios declarados (sin verificar)',
  'declared-nonmember': 'No socios declarados (sin verificar)',
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('format');
  return value as Record<string, unknown>;
}
function positiveId(value: unknown): string | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^[1-9]\d*$/.test(String(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}
function integer(value: unknown): number | null {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)))) return null;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}
function flag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return null;
}
function statusOf(value: unknown): Status {
  if (typeof value !== 'string' || !statuses.includes(value as Status)) throw new Error('status');
  return value as Status;
}
function add(...values: number[]): number {
  let sum = 0;
  for (const value of values) {
    sum += value;
    if (!Number.isSafeInteger(sum)) throw new Error('overflow');
  }
  return sum;
}
function quantity(value: unknown): number {
  const result = integer(value);
  if (result === null) throw new Error('quantity');
  return result;
}
function optionalQuantity(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return quantity(value);
}
function optionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error('text');
  return value;
}
function expectedEvent(value: unknown, eventId: number) {
  if (positiveId(value) !== String(eventId)) throw new Error('event');
}
function publicAddress(row: Record<string, unknown>): string | null {
  const fields = ['urbanization', 'street', 'street_number', 'block', 'floor', 'letter'].map(key => optionalText(row[key])?.trim() || '');
  if (!fields.some(Boolean)) return null;
  const [urbanization, street, number, block, floor, letter] = fields;
  return [`Urbanización: ${urbanization || 'no disponible o no indicada'}`, `Calle: ${street || 'no disponible o no indicada'}`, `Número: ${number || 'no disponible o no indicado'}`,
    ...(block ? [`Bloque: ${block}`] : []), ...(floor ? [`Piso: ${floor}`] : []), ...(letter ? [`Letra: ${letter}`] : [])].join(' · ');
}
function parsePublic(data: unknown, eventId: number): Row[] {
  const body = record(data);
  if (body.ok !== true || !Array.isArray(body.orders)) throw new Error('format');
  const seen = new Set<string>();
  return body.orders.map((item: unknown): Row => {
    const row = record(item);
    const id = positiveId(row.id);
    expectedEvent(row.event_id, eventId);
    const status = statusOf(row.status);
    if (!['pending', 'paid', 'needs_review', 'cancelled'].includes(status)) throw new Error('status');
    const member = flag(row.declared_member), delivered = flag(row.delivered), proof = flag(row.has_proof);
    const adult = quantity(row.adult_qty), child = quantity(row.child_qty), guest = quantity(row.guest_qty);
    const amount = quantity(row.amount_cents);
    if (!id || seen.has(id) || member === null || (row.delivered != null && delivered === null) || proof === null ||
      typeof row.full_name !== 'string' || typeof row.email !== 'string' || typeof row.phone !== 'string' ||
      (row.created_at !== null && typeof row.created_at !== 'string') ||
      (row.payment_method !== 'transfer' && row.payment_method !== 'bizum')) throw new Error('order');
    seen.add(id);
    const categoryQty = add(adult, child);
    return {
      id, origin: 'public', name: row.full_name.trim() || 'Nombre no indicado', phone: row.phone.trim() || null, email: row.email.trim() || null,
      address: publicAddress(row),
      addressParts: { urbanization: optionalText(row.urbanization)?.trim() || '', street: optionalText(row.street)?.trim() || '', number: optionalText(row.street_number)?.trim() || '', block: optionalText(row.block)?.trim() || '', floor: optionalText(row.floor)?.trim() || '', letter: optionalText(row.letter)?.trim() || '' },
      deliveryTrackingReady: delivered !== null,
      condition: member ? 'declared-member' : 'declared-nonmember', status,
      occupies: status === 'pending' || status === 'paid' || status === 'needs_review',
      memberQty: categoryQty, adultQty: adult, childQty: child, guestQty: guest,
      totalQty: add(categoryQty, guest), amountCents: amount,
      delivery: delivered === null ? 'no-record' : delivered ? 'delivered' : 'unmarked', proof,
      method: row.payment_method === 'transfer' ? 'Transferencia' : 'Bizum', breakdownReview: false,
    };
  });
}
function parseMembers(data: unknown, eventId: number): Row[] {
  if (!Array.isArray(data)) throw new Error('format');
  const seen = new Set<string>();
  return data.map((item: unknown): Row => {
    const row = record(item);
    const id = positiveId(row.id), familyId = positiveId(row.family_id);
    if (!id || !familyId || seen.has(id)) throw new Error('id');
    if (row.event_id !== undefined) expectedEvent(row.event_id, eventId);
    seen.add(id);
    const status = statusOf(row.status), occupies = flag(row.occupies);
    if (occupies === null || ((status === 'paid' || status === 'needs_review') && !occupies) ||
      (['cancelled', 'expired', 'refunded'].includes(status) && occupies)) throw new Error('occupancy');
    const members = quantity(row.member_qty), guest = quantity(row.guest_qty), amount = quantity(row.amount_cents);
    const adult = optionalQuantity(row.adultQty), child = optionalQuantity(row.childQty);
    const detailedGuest = optionalQuantity(row.guestQty);
    const name = optionalText(row.family_users);
    const phone = optionalText(row.phone);
    const address = optionalText(row.address);
    if (row.orderMethod !== undefined && row.orderMethod !== null && row.orderMethod !== 'manual' && row.orderMethod !== 'card') throw new Error('method');
    if (row.paymentMethod !== undefined && row.paymentMethod !== null && row.paymentMethod !== 'transfer' && row.paymentMethod !== 'bizum') throw new Error('method');
    const mismatch = row.cardAttemptMismatch === undefined || row.cardAttemptMismatch === null ? null : flag(row.cardAttemptMismatch);
    if (row.cardAttemptMismatch != null && mismatch === null) throw new Error('mismatch');
    const tracking = row.deliveryTrackingAvailable === undefined || row.deliveryTrackingAvailable === null ? null : flag(row.deliveryTrackingAvailable);
    if (row.deliveryTrackingAvailable != null && tracking === null) throw new Error('delivery');
    const delivered = row.ticketsDelivered === undefined || row.ticketsDelivered === null ? null : flag(row.ticketsDelivered);
    if (row.ticketsDelivered != null && delivered === null) throw new Error('delivery');
    const delivery: Delivery = tracking !== true ? 'unavailable' : delivered === null ? 'no-record' : delivered ? 'delivered' : 'unmarked';
    const coherent = adult !== null && child !== null && add(adult, child) === members &&
      (detailedGuest === null || detailedGuest === guest) && mismatch === false;
    const method = mismatch === true ? 'Requiere revisión' : row.orderMethod === 'card' ? 'Tarjeta' :
      row.orderMethod === 'manual' ? row.paymentMethod === 'transfer' ? 'Transferencia' : row.paymentMethod === 'bizum' ? 'Bizum' : 'Manual (método desconocido)' : 'No disponible';
    return {
      id, origin: 'member', name: name?.trim() || `Familia #${familyId}`, phone: phone?.trim() || null, email: null,
      address: address?.trim() || null, addressParts: null, deliveryTrackingReady: tracking === true && row.cardAttemptTrackingAvailable === true && mismatch === false,
      condition: 'account', status, occupies,
      memberQty: members, adultQty: coherent ? adult : null, childQty: coherent ? child : null,
      guestQty: guest, totalQty: add(members, guest), amountCents: amount, delivery, proof: null, method,
      breakdownReview: mismatch === true || (adult !== null && child !== null && add(adult, child) !== members) || (detailedGuest !== null && detailedGuest !== guest),
    };
  });
}
function summarize(rows: Row[]): Summary {
  const result: Summary = { orders: 0, accountOrders: 0, declaredMemberOrders: 0, declaredNonmemberOrders: 0, account: 0, declaredMember: 0, declaredNonmember: 0, tickets: 0, memberAdults: 0, memberChildren: 0, accountAdults: 0, accountChildren: 0, declaredAdults: 0, declaredChildren: 0, nonmemberAdults: 0, nonmemberChildren: 0, guests: 0, unknownMemberTickets: 0, unknownMemberOrders: 0 };
  for (const row of rows) {
    if (!row.occupies) continue;
    result.orders = add(result.orders, 1);
    result.tickets = add(result.tickets, row.totalQty);
    result.guests = add(result.guests, row.guestQty);
    if (row.condition === 'account') {
      result.accountOrders = add(result.accountOrders, 1);
      result.account = add(result.account, row.memberQty);
      if (row.adultQty === null || row.childQty === null) {
        result.unknownMemberTickets = add(result.unknownMemberTickets, row.memberQty);
        result.unknownMemberOrders = add(result.unknownMemberOrders, 1);
      } else {
        result.accountAdults = add(result.accountAdults, row.adultQty);
        result.accountChildren = add(result.accountChildren, row.childQty);
      }
    } else if (row.condition === 'declared-member') {
      result.declaredMemberOrders = add(result.declaredMemberOrders, 1);
      result.declaredMember = add(result.declaredMember, row.memberQty);
      result.declaredAdults = add(result.declaredAdults, row.adultQty as number);
      result.declaredChildren = add(result.declaredChildren, row.childQty as number);
    } else {
      result.declaredNonmemberOrders = add(result.declaredNonmemberOrders, 1);
      result.declaredNonmember = add(result.declaredNonmember, row.memberQty);
      result.nonmemberAdults = add(result.nonmemberAdults, row.adultQty as number);
      result.nonmemberChildren = add(result.nonmemberChildren, row.childQty as number);
    }
  }
  result.memberAdults = add(result.accountAdults, result.declaredAdults);
  result.memberChildren = add(result.accountChildren, result.declaredChildren);
  add(result.account, result.declaredMember);
  return result;
}
const money = (cents: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(cents / 100);
const visiblePage = () => document.visibilityState === 'visible' && document.hasFocus();
const publicLockKey = (eventId: number, id: string) => `vv-public-cartero-order-review-v1:${eventId}:${id}`;
function publicLock(eventId: number, id: string): string | null {
  try { return localStorage.getItem(publicLockKey(eventId, id)); } catch { return 'storage-unavailable'; }
}
function writePublicLock(eventId: number, id: string) {
  const key = publicLockKey(eventId, id);
  localStorage.setItem(key, 'deliver');
  if (localStorage.getItem(key) !== 'deliver') throw new Error('storage');
}
function removePublicLock(eventId: number, id: string) {
  const key = publicLockKey(eventId, id);
  localStorage.removeItem(key);
  if (localStorage.getItem(key) !== null) throw new Error('storage');
}
class SessionError extends Error {}
async function assertAdminSession(userId: number, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('session');
    const data = record(await response.json());
    const user = record(data.user);
    if (data.ok !== true || user.id !== userId || user.role !== 'admin') throw new Error('session');
  } catch {
    if (signal.aborted) throw new Error('aborted');
    throw new SessionError('No se pudo confirmar la sesión de administración. Inicia sesión de nuevo o vuelve a intentarlo.');
  }
}
function csvCell(value: string | number): string {
  let text = String(value);
  // También se protegen fórmulas precedidas por espacios, tabuladores o controles Unicode.
  if (/^[\s\p{C}]*[=+\-@]/u.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}
function createCsv(rows: Row[]): string {
  const data: (string | number)[][] = [[
    'Origen', 'ID pedido', 'Nombre', 'Dirección completa', 'Urbanización', 'Calle', 'Número', 'Bloque', 'Piso', 'Letra', 'Condición', 'Cantidad de la condición', 'Adultos', 'Niños',
    'Entradas sin desglose adulto/niño', 'Revisión del desglose', 'Invitados', 'Total entradas', 'Importe EUR', 'Estado', 'Ocupa', 'Entrega', 'Comprobante público', 'Método de pago',
  ]];
  for (const row of rows) data.push([
    row.origin === 'member' ? 'Familiar' : 'Público', row.id, row.name, row.address || '',
    row.addressParts?.urbanization || '', row.addressParts?.street || '', row.addressParts?.number || '', row.addressParts?.block || '', row.addressParts?.floor || '', row.addressParts?.letter || '',
    conditionLabels[row.condition], row.memberQty,
    row.adultQty === null ? 'Desconocido' : row.adultQty, row.childQty === null ? 'Desconocido' : row.childQty,
    row.adultQty === null || row.childQty === null ? row.memberQty : 0, row.breakdownReview ? 'Datos contradictorios: revisar' : '', row.guestQty, row.totalQty,
    `${Math.floor(row.amountCents / 100)}.${String(row.amountCents % 100).padStart(2, '0')}`,
    statusLabels[row.status], row.occupies ? 'Sí' : 'No', deliveryLabels[row.delivery],
    row.proof === null ? 'No aplica' : row.proof ? 'Consta' : 'No consta', row.method,
  ]);
  return '\uFEFF' + data.map(line => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export default function EventReservationsOverview(props: EventReservationsOverviewProps) {
  if (positiveId(props.eventId) === null || positiveId(props.userId) === null) {
    return <section className="pv-card" role="alert">El evento o la identidad de administración no son válidos.</section>;
  }
  return <Overview key={`${props.eventId}:${props.userId}`} {...props} />;
}

function Overview({ eventId, userId, refreshToken, memberOrders, memberBusy, memberUncertain, onPublicBusyChange, onPublicUpdated, onMemberDelivery, onOpenPublic, onOpenMember }: EventReservationsOverviewProps) {
  const [foreground, setForeground] = useState(visiblePage);
  const [revision, setRevision] = useState(0);
  const [publicRows, setPublicRows] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [publicBusy, setPublicBusy] = useState('');
  const [actionMessage, setActionMessage] = useState<{ kind: 'error' | 'success'; text: string; orderId?: string; reviewId?: string } | null>(null);
  const [deliveryConfirmation, setDeliveryConfirmation] = useState<{ id: string; delivered: boolean } | null>(null);
  const [accessBlocked, setAccessBlocked] = useState(false);
  const [publicUncertain, setPublicUncertain] = useState<Record<string, boolean>>({});
  const [locksVersion, setLocksVersion] = useState(0);
  const [query, setQuery] = useState('');
  const [condition, setCondition] = useState('all');
  const [status, setStatus] = useState('all');
  const [delivery, setDelivery] = useState('all');
  const alive = useRef(false);
  const active = useRef(visiblePage());
  const generation = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const exportingRef = useRef(false);
  const publicBusyRef = useRef(false);
  const viewRef = useRef<unknown>(null);
  // Comprobar tras el await de exportación que los filtros y las fuentes no cambiaron.
  const viewIdentity = useMemo(() => ({}), [publicRows, memberOrders, query, condition, status, delivery, loading]);
  viewRef.current = viewIdentity;

  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
      controllers.current.forEach(controller => controller.abort());
      controllers.current.clear();
    };
  }, []);
  useEffect(() => {
    const pause = () => {
      if (!active.current && !alive.current) return;
      active.current = false;
      generation.current++;
      controllers.current.forEach(controller => controller.abort());
      controllers.current.clear();
      exportingRef.current = false;
      setPublicRows(null); setForeground(false); setLoading(false); setExporting(false);
      setDeliveryConfirmation(null);
      setQuery(''); setError(''); setExportError('');
    };
    const resume = () => {
      if (!visiblePage() || active.current) return;
      active.current = true;
      setPublicRows(null); setForeground(true); setRevision(value => value + 1);
    };
    const visibility = () => document.visibilityState === 'hidden' ? pause() : resume();
    const storage = (event: StorageEvent) => { if (!event.key || event.key.startsWith('vv-public-cartero-order-review-v1:')) setLocksVersion(value => value + 1); };
    window.addEventListener('blur', pause); window.addEventListener('focus', resume);
    window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', visibility); window.addEventListener('storage', storage);
    return () => {
      window.removeEventListener('blur', pause); window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', visibility); window.removeEventListener('storage', storage);
    };
  }, []);
  useEffect(() => {
    if (!foreground || accessBlocked) return;
    const controller = new AbortController();
    const started = ++generation.current;
    controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), 30000);
    let current = true;
    const owned = () => current && alive.current && active.current && generation.current === started;
    // Mantener el espacio y la posición de la tabla durante una actualización desde la ficha;
    // se oculta hasta confirmar los datos nuevos, sin permitir acciones con información antigua.
    setLoading(true); setError(''); setExportError('');
    (async () => {
      try {
        await assertAdminSession(userId, controller.signal);
        const response = await fetch(`/api/admin/events/${encodeURIComponent(String(eventId))}/public-orders/overview`, {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
          headers: { 'X-Expected-User-Id': String(userId) },
        });
        if (response.status === 401 || response.status === 403 || response.status === 409) throw new SessionError('La sesión administrativa no permite consultar estas reservas.');
        if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('response');
        const rows = parsePublic(await response.json(), eventId);
        await assertAdminSession(userId, controller.signal);
        if (!owned() || controller.signal.aborted || !visiblePage()) return;
        setPublicRows(rows);
      } catch (cause) {
        if (!owned()) return;
        setPublicRows(null);
        setError(controller.signal.aborted ? 'La consulta ha tardado demasiado. Vuelve a intentarlo.' : cause instanceof SessionError ? cause.message : 'No se pudo cargar o validar el listado completo. No se muestran datos parciales; vuelve a intentarlo.');
      } finally {
        window.clearTimeout(timer); controllers.current.delete(controller);
        if (owned()) setLoading(false);
      }
    })();
    return () => { current = false; window.clearTimeout(timer); controller.abort(); controllers.current.delete(controller); };
  }, [eventId, userId, foreground, revision, accessBlocked, refreshToken]);

  const result = useMemo(() => {
    if (!foreground || publicRows === null) return null;
    try {
      const rows = [...parseMembers(memberOrders, eventId), ...publicRows];
      return { rows, summary: summarize(rows), invalid: false };
    } catch {
      return { rows: [] as Row[], summary: null, invalid: true };
    }
  }, [memberOrders, eventId, publicRows, foreground]);
  const filtered = useMemo(() => {
    if (!result || result.invalid) return [];
    const needle = query.trim().toLocaleLowerCase('es');
    return result.rows.filter(row => {
      const search = `${row.id} ${row.name} ${row.phone || ''} ${row.email || ''} ${row.address || ''} ${row.origin === 'member' ? 'familiar' : 'público'} ${conditionLabels[row.condition]}`.toLocaleLowerCase('es');
      return (!needle || search.includes(needle)) &&
        (condition === 'all' || (condition === 'member' && row.origin === 'member') || (condition === 'public' && row.origin === 'public') || row.condition === condition) &&
        (status === 'all' || row.status === status) &&
        (delivery === 'all' || row.delivery === delivery || (delivery === 'unknown' && (row.delivery === 'no-record' || row.delivery === 'unavailable')));
    });
  }, [result, query, condition, status, delivery]);

  const changePublicDelivery = async (row: Row, delivered: boolean) => {
    setDeliveryConfirmation(null);
    if (row.origin !== 'public' || publicUncertain[row.id] || publicBusyRef.current || memberBusy || loading || !active.current || !visiblePage() ||
      !row.deliveryTrackingReady || (delivered ? row.status !== 'paid' || row.delivery !== 'unmarked' : row.delivery !== 'delivered') || publicLock(eventId, row.id)) {
      setActionMessage({ kind: 'error', orderId: row.id, text: `No se ha iniciado el cambio de entrega del pedido público #${row.id}. Actualiza la información y revisa el estado y los posibles bloqueos antes de actuar.` });
      return;
    }
    publicBusyRef.current = true; setPublicBusy(row.id); onPublicBusyChange(true); setActionMessage(null);
    const controller = new AbortController(), started = generation.current;
    controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), 30000);
    const owned = () => alive.current && active.current && generation.current === started;
    let sent = false;
    try {
      await assertAdminSession(userId, controller.signal);
      if (!owned() || controller.signal.aborted || !visiblePage()) return;
      if (publicLock(eventId, row.id)) throw new Error('locked');
      // El mismo bloqueo que la ficha pública sobrevive a cierres y respuestas perdidas.
      writePublicLock(eventId, row.id); setLocksVersion(value => value + 1);
      sent = true;
      const response = await fetch(`/api/admin/events/${encodeURIComponent(String(eventId))}/public-orders/${encodeURIComponent(row.id)}/deliver`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' },
        body: JSON.stringify({ delivered }),
      });
      if (response.status === 401 || response.status === 403) throw new SessionError('La sesión de administración ya no es válida.');
      if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('response');
      const result = record(await response.json());
      if (result.ok !== true || result.delivered !== delivered || typeof result.replay !== 'boolean') throw new Error('result');
      await assertAdminSession(userId, controller.signal);
      if (!owned() || controller.signal.aborted || !visiblePage()) return;
      removePublicLock(eventId, row.id); setLocksVersion(value => value + 1);
      setPublicRows(previous => previous?.map(item => item.id === row.id ? { ...item, delivery: delivered ? 'delivered' : 'unmarked' } : item) || null);
      setActionMessage({ kind: 'success', orderId: row.id, text: `Registro de entrega del pedido público #${row.id} actualizado a ${delivered ? 'entregado' : 'no entregado'}. Esta acción no envía entradas ni deshace una entrega física.` });
      onPublicUpdated();
    } catch (cause) {
      if (!owned()) return;
      if (cause instanceof SessionError) { setPublicRows(null); setAccessBlocked(true); setLoading(false); setError('La sesión no se pudo confirmar. Recarga la página o inicia sesión de nuevo.'); }
      if (sent) {
        // Si falló la verificación al retirar el bloqueo, intenta reponerlo y conserva además el bloqueo en memoria.
        try { if (!publicLock(eventId, row.id)) writePublicLock(eventId, row.id); } catch { /* El almacenamiento no disponible bloquea las acciones. */ }
        setPublicUncertain(previous => ({ ...previous, [row.id]: true }));
        setActionMessage({ kind: 'error', orderId: row.id, reviewId: row.id, text: `Resultado incierto para el pedido público #${row.id}: el registro podría haber cambiado. No repitas la operación. Abre «Ver detalles» para actualizar y revisar el pedido, la entrega y el bloqueo local con administración.` });
      }
      else setActionMessage({ kind: 'error', orderId: row.id, text: cause instanceof SessionError ? cause.message : 'No se pudo preparar el envío de forma segura. No se ha enviado ninguna operación; comprueba el bloqueo y el almacenamiento local.' });
    } finally {
      window.clearTimeout(timer); controllers.current.delete(controller); publicBusyRef.current = false; onPublicBusyChange(false);
      if (alive.current) setPublicBusy('');
    }
  };
  // La lectura del bloqueo también se actualiza al recibir eventos de otras pestañas.
  void locksVersion;
  const refresh = () => {
    if (!active.current || accessBlocked || publicBusyRef.current) return;
    generation.current++;
    controllers.current.forEach(controller => controller.abort());
    controllers.current.clear();
    setDeliveryConfirmation(null);
    exportingRef.current = false;
    setExporting(false); setPublicRows(null); setLoading(true); setError(''); setExportError('');
    setRevision(value => value + 1);
  };
  const download = async () => {
    if (exportingRef.current || loading || !result || result.invalid || !publicRows || !active.current || !visiblePage()) return;
    exportingRef.current = true; setExporting(true); setExportError('');
    const controller = new AbortController(), started = generation.current, identity = viewIdentity;
    controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), 30000);
    const owned = () => alive.current && active.current && generation.current === started;
    try {
      await assertAdminSession(userId, controller.signal);
      if (!owned() || controller.signal.aborted || !visiblePage()) return;
      if (viewRef.current !== identity) throw new Error('changed');
      const blob = new Blob([createCsv(filtered)], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url; link.download = `reservas-evento-${eventId}.csv`;
        document.body.appendChild(link); link.click(); link.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (cause) {
      if (!owned()) return;
      if (cause instanceof SessionError || controller.signal.aborted) {
        setPublicRows(null);
        setError(controller.signal.aborted ? 'Se agotó el tiempo al comprobar la sesión. Actualiza los datos.' : cause instanceof SessionError ? cause.message : 'No se pudo comprobar la sesión.');
      } else {
        setExportError('Los datos o filtros han cambiado o no se pudo preparar el archivo. Revisa el listado y vuelve a exportar.');
      }
    } finally {
      window.clearTimeout(timer); controllers.current.delete(controller);
      if (owned()) { exportingRef.current = false; setExporting(false); }
    }
  };
  const summary = result && !result.invalid ? result.summary : null;

  return <section className="pv-card pv-section-gap pv-reservations" aria-labelledby="pv-reservations-title">
    <div className="pv-card-head pv-reservations__head">
      <div><div className="pv-overline">ASISTENTES · ADMINISTRACIÓN</div><h2 id="pv-reservations-title">Resumen de reservas</h2></div>
      <button type="button" className="pv-btn pv-btn--secondary" onClick={refresh} disabled={!foreground || accessBlocked || loading || !!publicBusy}>Actualizar información pública</button>
    </div>
    <p className="pv-note">Los pedidos son operaciones, no personas únicas; las confirmaciones de asistencia (RSVP) no se cuentan. La condición pública de socio o no socio es solo declarada y no está verificada.</p>
    <p className="pv-note">El resumen cuenta los pedidos vigentes de todo el evento, independientemente de los filtros. Para reflejar cambios de estado o entrega, actualiza la información pública y también la lista familiar de asistentes.</p>
    {!foreground && <p role="status" className="pv-note">Información oculta. Al volver se comprobará la sesión y se recargarán los datos públicos.</p>}
    {foreground && loading && <p role="status" className="pv-note">Comprobando la sesión y cargando todas las reservas públicas…</p>}
    {foreground && error && <div className="pv-notice pv-notice--error" role="alert">{error}</div>}
    {foreground && actionMessage && <div className={`pv-notice pv-notice--${actionMessage.kind}`} role={actionMessage.kind === 'error' ? 'alert' : 'status'}>{actionMessage.text}{actionMessage.reviewId && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary" disabled={!!publicBusy || memberBusy} onClick={() => onOpenPublic(actionMessage.reviewId!)}>Ver detalles para revisión segura</button>}</div>}
    {foreground && !loading && result?.invalid && <div className="pv-notice pv-notice--error" role="alert">La lista familiar está incompleta o contiene datos no válidos. No se muestra ningún resultado parcial; actualiza la lista de asistentes y vuelve a intentarlo.</div>}
    {foreground && summary && <div style={{ visibility: loading ? 'hidden' : 'visible' }} aria-hidden={loading || undefined}>
      <div className="pv-reservations__metrics" aria-label="Totales de reservas vigentes">
        <div><span>Reservas vigentes</span><strong>{summary.orders}</strong></div>
        <div><span>Reservas de socios</span><strong>{add(summary.accountOrders, summary.declaredMemberOrders)}</strong><small>{summary.accountOrders} con cuenta + {summary.declaredMemberOrders} declaradas sin verificar</small></div>
        <div><span>Reservas de no socios declarados</span><strong>{summary.declaredNonmemberOrders}</strong><small>Solo condición declarada</small></div>
        <div><span>Entradas de socios totales</span><strong>{add(summary.account, summary.declaredMember)}</strong><small>{summary.account} con cuenta + {summary.declaredMember} declaradas sin verificar</small></div>
        <div><span>Entradas de no socios declarados</span><strong>{summary.declaredNonmember}</strong><small>Solo condición declarada</small></div>
        <div><span>Total de entradas</span><strong>{summary.tickets}</strong></div>
      </div>
      <div className="pv-reservations__breakdown">
        <h3>Desglose de entradas vigentes</h3>
        <ul>
          <li>Adultos socios{summary.unknownMemberOrders ? ' conocidos' : ''}: <strong>{summary.memberAdults}</strong> ({summary.accountAdults} con cuenta + {summary.declaredAdults} declarados).</li>
          <li>Niños socios{summary.unknownMemberOrders ? ' conocidos' : ''}: <strong>{summary.memberChildren}</strong> ({summary.accountChildren} con cuenta + {summary.declaredChildren} declarados).</li>
          <li>Invitados, de ambos orígenes: <strong>{summary.guests}</strong>.</li>
          <li>Adultos no socios declarados: <strong>{summary.nonmemberAdults}</strong> · Niños no socios declarados: <strong>{summary.nonmemberChildren}</strong>.</li>
        </ul>
        {summary.unknownMemberOrders > 0 && <p className="pv-reservations__warning"><strong>{summary.unknownMemberTickets} entradas de socios con cuenta sin desglose adulto/niño</strong> en {summary.unknownMemberOrders} pedido(s). Las cifras de adultos y niños socios son solo las conocidas; no son totales completos.</p>}
      </div>
      <div className="pv-filters pv-reservations__filters" aria-label="Filtros de pedidos">
        <label>Buscar<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Nombre, dirección, contacto o ID" autoComplete="off" /></label>
        <label>Origen o condición<select value={condition} onChange={event => setCondition(event.target.value)}><option value="all">Todos</option><option value="member">Familiar</option><option value="public">Público</option><option value="account">Socios con cuenta</option><option value="declared-member">Socios declarados</option><option value="declared-nonmember">No socios declarados</option></select></label>
        <label>Estado<select value={status} onChange={event => setStatus(event.target.value)}><option value="all">Todos</option>{statuses.map(item => <option value={item} key={item}>{statusLabels[item]}</option>)}</select></label>
        <label>Entrega<select value={delivery} onChange={event => setDelivery(event.target.value)}><option value="all">Todas</option><option value="delivered">Marcada como entregada</option><option value="unmarked">Sin marcar como entregada</option><option value="unknown">Sin registro o no disponible</option><option value="no-record">Sin registro histórico</option><option value="unavailable">No disponible</option></select></label>
      </div>
      <div className="pv-reservations__list-head"><p className="pv-note" role="status">{filtered.length} de {result?.rows.length} pedidos coinciden con los filtros, incluidos los no vigentes.</p><button type="button" className="pv-btn pv-btn--secondary" onClick={() => void download()} disabled={exporting || !filtered.length}>{exporting ? 'Comprobando sesión…' : 'Exportar todos los resultados filtrados a CSV'}</button></div>
      <p className="pv-note">El CSV incluye nombres y direcciones: restringe su acceso y conservación. Los domicilios familiares se exportan como texto completo cuando no hay desglose. No incluye correos, teléfonos ni referencias bancarias.</p>
      {exportError && <div className="pv-notice pv-notice--error" role="alert">{exportError}</div>}
      {filtered.length === 0 ? <div className="pv-empty"><strong>No hay pedidos para estos filtros.</strong><p>Prueba otros filtros o actualiza la información.</p></div> : <div className="pv-reservations__scroll" tabIndex={0} role="region" aria-label="Tabla de pedidos filtrados">
        <table className="pv-reservations__table" role="table">
          <caption>Todos los pedidos filtrados del evento</caption>
          <colgroup><col className="pv-reservations__col-reservation" /><col className="pv-reservations__col-contact" /><col className="pv-reservations__col-tickets" /><col className="pv-reservations__col-payment" /><col className="pv-reservations__col-delivery" /><col className="pv-reservations__col-actions" /></colgroup>
          <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Reserva</th><th scope="col" role="columnheader">Contacto y dirección</th><th scope="col" role="columnheader">Entradas</th><th scope="col" role="columnheader">Pago</th><th scope="col" role="columnheader">Entrega</th><th scope="col" role="columnheader">Acciones</th></tr></thead>
          <tbody role="rowgroup">{filtered.map(row => <tr role="row" key={`${row.origin}:${row.id}`}>
          <td role="cell" className="pv-reservations__reservation">
            <span className="pv-reservations__mobile-label" aria-hidden="true">Reserva</span>
            <strong>{row.name}</strong><div>{row.origin === 'member' ? 'Familiar' : 'Público'} #{row.id}</div>
          </td>
          <td role="cell" className="pv-reservations__contact">
            <span className="pv-reservations__mobile-label" aria-hidden="true">Contacto y dirección</span>
            <div className="pv-reservations__fields">
              <div><span className="pv-reservations__field-label">Teléfono: </span>{row.phone || '—'}</div>
              {row.email && <div><span className="pv-reservations__field-label">Correo: </span>{row.email}</div>}
              <div><span className="pv-reservations__field-label">Dirección: </span>{row.address || 'No disponible o no indicada'}{row.origin === 'member' && <small>Dirección registrada de la familia</small>}</div>
            </div>
          </td>
          <td role="cell" className="pv-reservations__tickets">
            <span className="pv-reservations__mobile-label" aria-hidden="true">Entradas</span>
            <div className="pv-reservations__fields">
              <div><span className="pv-reservations__field-label">Condición: </span>{conditionLabels[row.condition]}: {row.memberQty}</div>
              <div><span className="pv-reservations__field-label">Adultos / niños: </span>{row.adultQty === null || row.childQty === null ? <>Desconocido ({row.memberQty} sin desglose){row.breakdownReview && <small>Datos contradictorios: revisar</small>}</> : <>{row.adultQty} adultos · {row.childQty} niños</>}</div>
              <div><span className="pv-reservations__field-label">Invitados: </span>{row.guestQty}</div>
              <div><span className="pv-reservations__field-label">Total: </span>{row.totalQty}</div>
            </div>
          </td>
          <td role="cell" className="pv-reservations__payment">
            <span className="pv-reservations__mobile-label" aria-hidden="true">Pago</span>
            <div className="pv-reservations__fields">
              <div><span className="pv-reservations__field-label">Importe: </span>{money(row.amountCents)}</div>
              <div><span className="pv-reservations__field-label">Estado: </span>{statusLabels[row.status]}{!row.occupies && <small>No vigente / no ocupa</small>}</div>
              <div><span className="pv-reservations__field-label">Método: </span>{row.method}</div>
              <div><span className="pv-reservations__field-label">Comprobante público: </span>{row.proof === null ? 'No aplica' : row.proof ? 'Consta' : 'No consta'}</div>
            </div>
          </td>
          <td role="cell" className="pv-reservations__delivery"><span className="pv-reservations__mobile-label" aria-hidden="true">Entrega</span>{deliveryLabels[row.delivery]}</td>
          <td role="cell" className="pv-reservations__actions"><span className="pv-reservations__mobile-label" aria-hidden="true">Acciones</span><div className="pv-actions pv-reservations__action-list">
            <button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" disabled={!!publicBusy || memberBusy} aria-label={`Ver detalles del pedido ${row.origin === 'member' ? 'familiar' : 'público'} ${row.id}`} onClick={() => row.origin === 'member' ? onOpenMember(row.id) : onOpenPublic(row.id)}>Ver detalles</button>
            {row.origin === 'public' && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" disabled={!!publicBusy || memberBusy} aria-label={`Editar dirección del pedido público ${row.id}`} onClick={() => onOpenPublic(row.id)}>Editar dirección</button>}
            {row.status === 'paid' && row.delivery !== 'delivered' && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" disabled={!!publicBusy || memberBusy || !row.deliveryTrackingReady || !(row.delivery === 'unmarked' || (row.origin === 'member' && row.delivery === 'no-record')) || (row.origin === 'public' ? !!publicLock(eventId, row.id) || !!publicUncertain[row.id] : !!memberUncertain[row.id])} onClick={() => row.origin === 'public' ? setDeliveryConfirmation({ id: row.id, delivered: true }) : onMemberDelivery(row.id, true)} aria-label={`Entregar entradas del pedido ${row.origin === 'member' ? 'familiar' : 'público'} ${row.id}`}>Entregar entradas</button>}
            {row.delivery === 'delivered' && <button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" disabled={!!publicBusy || memberBusy || !row.deliveryTrackingReady || (row.origin === 'public' ? !!publicLock(eventId, row.id) || !!publicUncertain[row.id] : !!memberUncertain[row.id])} onClick={() => row.origin === 'public' ? setDeliveryConfirmation({ id: row.id, delivered: false }) : onMemberDelivery(row.id, false)} aria-label={`Corregir entrega del pedido ${row.origin === 'member' ? 'familiar' : 'público'} ${row.id}`}>Corregir entrega</button>}
            {row.origin === 'public' && deliveryConfirmation?.id === row.id && <div className="pv-reservations__confirmation" role="group" aria-label={`Confirmación de entrega del pedido público ${row.id}`}>
              <p>{deliveryConfirmation.delivered ? `¿Has comprobado que el pedido público #${row.id} está pagado y que sus entradas no se han entregado ya? Se registrará la entrega; no se envían entradas.` : `¿Confirmas corregir el pedido público #${row.id} a NO entregado? Esto solo cambia el registro y no puede deshacer una entrega física. Comprueba antes lo sucedido.`}</p>
              <button type="button" className="pv-btn pv-btn--small pv-btn--primary pv-reservations__detail" disabled={!!publicBusy || memberBusy} onClick={() => void changePublicDelivery(row, deliveryConfirmation.delivered)}>{deliveryConfirmation.delivered ? 'Sí, registrar entrega' : 'Sí, corregir entrega'}</button>
              <button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" disabled={!!publicBusy || memberBusy} onClick={() => setDeliveryConfirmation(null)}>Cancelar</button>
            </div>}
            {row.origin === 'public' && actionMessage?.orderId === row.id && <p className={`pv-reservations__action-message pv-reservations__action-message--${actionMessage.kind}`}>{actionMessage.text}</p>}
            {row.origin === 'public' && (publicLock(eventId, row.id) || publicUncertain[row.id]) && <small>Bloqueo local: abre el detalle para revisar antes de actuar.</small>}
            {row.origin === 'member' && memberUncertain[row.id] && <small>Resultado incierto: actualiza asistentes y revisa el pedido antes de actuar.</small>}
          </div></td>
        </tr>)}</tbody></table>
      </div>}
      <p className="pv-note">Un comprobante disponible no acredita el ingreso. El estado de entrega sin registro o no disponible no significa que las entradas no se hayan entregado.</p>
    </div>}
  </section>;
}
