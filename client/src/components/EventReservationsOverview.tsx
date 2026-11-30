import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import './Private.css';
import './EventReservationsOverview.css';

export type EventReservationsOverviewProps = {
  eventId: number;
  userId: number;
  memberOrders: Record<string, any>[];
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
    if (!id || seen.has(id) || member === null || delivered === null || proof === null ||
      typeof row.full_name !== 'string' || typeof row.email !== 'string' || typeof row.phone !== 'string' ||
      (row.created_at !== null && typeof row.created_at !== 'string') ||
      (row.payment_method !== 'transfer' && row.payment_method !== 'bizum')) throw new Error('order');
    seen.add(id);
    const categoryQty = add(adult, child);
    return {
      id, origin: 'public', name: row.full_name.trim() || 'Nombre no indicado', phone: row.phone.trim() || null, email: row.email.trim() || null,
      condition: member ? 'declared-member' : 'declared-nonmember', status,
      occupies: status === 'pending' || status === 'paid' || status === 'needs_review',
      memberQty: categoryQty, adultQty: adult, childQty: child, guestQty: guest,
      totalQty: add(categoryQty, guest), amountCents: amount,
      delivery: delivered ? 'delivered' : 'unmarked', proof,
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
    optionalText(row.address);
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
      id, origin: 'member', name: name?.trim() || `Familia #${familyId}`, phone: phone?.trim() || null, email: null, condition: 'account', status, occupies,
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
class SessionError extends Error {}
async function assertAdminSession(userId: number, signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('session');
    const data = record(await response.json());
    const user = record(data.user);
    if (data.ok !== true || positiveId(user.id) !== String(userId) || user.role !== 'admin') throw new Error('session');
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
    'Origen', 'ID pedido', 'Nombre', 'Condición', 'Cantidad de la condición', 'Adultos', 'Niños',
    'Entradas sin desglose adulto/niño', 'Revisión del desglose', 'Invitados', 'Total entradas', 'Importe EUR', 'Estado', 'Ocupa', 'Entrega', 'Comprobante público', 'Método de pago',
  ]];
  for (const row of rows) data.push([
    row.origin === 'member' ? 'Familiar' : 'Público', row.id, row.name, conditionLabels[row.condition], row.memberQty,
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

function Overview({ eventId, userId, memberOrders, onOpenPublic, onOpenMember }: EventReservationsOverviewProps) {
  const [foreground, setForeground] = useState(visiblePage);
  const [revision, setRevision] = useState(0);
  const [publicRows, setPublicRows] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [query, setQuery] = useState('');
  const [condition, setCondition] = useState('all');
  const [status, setStatus] = useState('all');
  const [delivery, setDelivery] = useState('all');
  const alive = useRef(false);
  const active = useRef(visiblePage());
  const generation = useRef(0);
  const controllers = useRef(new Set<AbortController>());
  const exportingRef = useRef(false);
  const viewRef = useRef<unknown>(null);
  // Comprobar tras el await de exportación que los filtros y las fuentes no cambiaron.
  const viewIdentity = useMemo(() => ({}), [publicRows, memberOrders, query, condition, status, delivery]);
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
      setQuery(''); setError(''); setExportError('');
    };
    const resume = () => {
      if (!visiblePage() || active.current) return;
      active.current = true;
      setPublicRows(null); setForeground(true); setRevision(value => value + 1);
    };
    const visibility = () => document.visibilityState === 'hidden' ? pause() : resume();
    window.addEventListener('blur', pause); window.addEventListener('focus', resume);
    window.addEventListener('pagehide', pause); window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('blur', pause); window.removeEventListener('focus', resume);
      window.removeEventListener('pagehide', pause); window.removeEventListener('pageshow', resume);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);
  useEffect(() => {
    if (!foreground) return;
    const controller = new AbortController();
    const started = ++generation.current;
    controllers.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), 30000);
    let current = true;
    const owned = () => current && alive.current && active.current && generation.current === started;
    setPublicRows(null); setLoading(true); setError(''); setExportError('');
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
  }, [eventId, userId, foreground, revision]);

  const result = useMemo(() => {
    if (!foreground || loading || publicRows === null) return null;
    try {
      const rows = [...parseMembers(memberOrders, eventId), ...publicRows];
      return { rows, summary: summarize(rows), invalid: false };
    } catch {
      return { rows: [] as Row[], summary: null, invalid: true };
    }
  }, [memberOrders, eventId, publicRows, foreground, loading]);
  const filtered = useMemo(() => {
    if (!result || result.invalid) return [];
    const needle = query.trim().toLocaleLowerCase('es');
    return result.rows.filter(row => {
      const search = `${row.id} ${row.name} ${row.phone || ''} ${row.email || ''} ${row.origin === 'member' ? 'familiar' : 'público'} ${conditionLabels[row.condition]}`.toLocaleLowerCase('es');
      return (!needle || search.includes(needle)) &&
        (condition === 'all' || (condition === 'member' && row.origin === 'member') || (condition === 'public' && row.origin === 'public') || row.condition === condition) &&
        (status === 'all' || row.status === status) &&
        (delivery === 'all' || row.delivery === delivery || (delivery === 'unknown' && (row.delivery === 'no-record' || row.delivery === 'unavailable')));
    });
  }, [result, query, condition, status, delivery]);

  const refresh = () => {
    if (!active.current) return;
    generation.current++;
    controllers.current.forEach(controller => controller.abort());
    controllers.current.clear();
    exportingRef.current = false;
    setExporting(false); setPublicRows(null); setLoading(true); setError(''); setExportError('');
    setRevision(value => value + 1);
  };
  const download = async () => {
    if (exportingRef.current || !result || result.invalid || !publicRows || !active.current || !visiblePage()) return;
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
      <button type="button" className="pv-btn pv-btn--secondary" onClick={refresh} disabled={!foreground || loading}>Actualizar información pública</button>
    </div>
    <p className="pv-note">Los pedidos son operaciones, no personas únicas; las confirmaciones de asistencia (RSVP) no se cuentan. La condición pública de socio o no socio es solo declarada y no está verificada.</p>
    <p className="pv-note">El resumen cuenta los pedidos vigentes de todo el evento, independientemente de los filtros. Para reflejar cambios de estado o entrega, actualiza la información pública y también la lista familiar de asistentes.</p>
    {!foreground && <p role="status" className="pv-note">Información oculta. Al volver se comprobará la sesión y se recargarán los datos públicos.</p>}
    {foreground && loading && <p role="status" className="pv-note">Comprobando la sesión y cargando todas las reservas públicas…</p>}
    {foreground && error && <div className="pv-notice pv-notice--error" role="alert">{error}</div>}
    {foreground && !loading && result?.invalid && <div className="pv-notice pv-notice--error" role="alert">La lista familiar está incompleta o contiene datos no válidos. No se muestra ningún resultado parcial; actualiza la lista de asistentes y vuelve a intentarlo.</div>}
    {foreground && !loading && summary && <>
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
        <label>Buscar<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Nombre, contacto o ID" autoComplete="off" /></label>
        <label>Origen o condición<select value={condition} onChange={event => setCondition(event.target.value)}><option value="all">Todos</option><option value="member">Familiar</option><option value="public">Público</option><option value="account">Socios con cuenta</option><option value="declared-member">Socios declarados</option><option value="declared-nonmember">No socios declarados</option></select></label>
        <label>Estado<select value={status} onChange={event => setStatus(event.target.value)}><option value="all">Todos</option>{statuses.map(item => <option value={item} key={item}>{statusLabels[item]}</option>)}</select></label>
        <label>Entrega<select value={delivery} onChange={event => setDelivery(event.target.value)}><option value="all">Todas</option><option value="delivered">Marcada como entregada</option><option value="unmarked">Sin marcar como entregada</option><option value="unknown">Sin registro o no disponible</option><option value="no-record">Sin registro histórico</option><option value="unavailable">No disponible</option></select></label>
      </div>
      <div className="pv-reservations__list-head"><p className="pv-note" role="status">{filtered.length} de {result?.rows.length} pedidos coinciden con los filtros, incluidos los no vigentes.</p><button type="button" className="pv-btn pv-btn--secondary" onClick={() => void download()} disabled={exporting || !filtered.length}>{exporting ? 'Comprobando sesión…' : 'Exportar todos los resultados filtrados a CSV'}</button></div>
      <p className="pv-note">El CSV contiene nombres y otros datos de los pedidos: restringe su acceso y conservación. No incluye correos, teléfonos ni referencias bancarias.</p>
      {exportError && <div className="pv-notice pv-notice--error" role="alert">{exportError}</div>}
      {filtered.length === 0 ? <div className="pv-empty"><strong>No hay pedidos para estos filtros.</strong><p>Prueba otros filtros o actualiza la información.</p></div> : <div className="pv-reservations__scroll" tabIndex={0} role="region" aria-label="Tabla de pedidos; desplázate horizontalmente para ver todas las columnas">
        <table className="pv-reservations__table"><caption>Todos los pedidos filtrados del evento</caption><thead><tr><th scope="col">Origen e ID</th><th scope="col">Nombre</th><th scope="col">Contacto</th><th scope="col">Condición y cantidad</th><th scope="col">Adultos / niños</th><th scope="col">Invitados</th><th scope="col">Total</th><th scope="col">Importe</th><th scope="col">Estado</th><th scope="col">Entrega</th><th scope="col">Comprobante público</th><th scope="col">Pago</th><th scope="col">Acción</th></tr></thead><tbody>{filtered.map(row => <tr key={`${row.origin}:${row.id}`}>
          <td>{row.origin === 'member' ? 'Familiar' : 'Público'} #{row.id}</td><td>{row.name}</td><td>{row.phone || '—'}{row.email && <small>{row.email}</small>}</td><td>{conditionLabels[row.condition]}: {row.memberQty}</td>
          <td>{row.adultQty === null || row.childQty === null ? <>Desconocido ({row.memberQty} sin desglose){row.breakdownReview && <small> Datos contradictorios: revisar</small>}</> : <>{row.adultQty} adultos · {row.childQty} niños</>}</td>
          <td>{row.guestQty}</td><td>{row.totalQty}</td><td>{money(row.amountCents)}</td><td>{statusLabels[row.status]}{!row.occupies && <small> No vigente / no ocupa</small>}</td><td>{deliveryLabels[row.delivery]}</td><td>{row.proof === null ? 'No aplica' : row.proof ? 'Consta' : 'No consta'}</td><td>{row.method}</td>
          <td><button type="button" className="pv-btn pv-btn--small pv-btn--secondary pv-reservations__detail" aria-label={`Ver detalles del pedido ${row.origin === 'member' ? 'familiar' : 'público'} ${row.id}`} onClick={() => row.origin === 'member' ? onOpenMember(row.id) : onOpenPublic(row.id)}>Ver detalles</button></td>
        </tr>)}</tbody></table>
      </div>}
      <p className="pv-note">Un comprobante disponible no acredita el ingreso. El estado de entrega sin registro o no disponible no significa que las entradas no se hayan entregado.</p>
    </>}
  </section>;
}
