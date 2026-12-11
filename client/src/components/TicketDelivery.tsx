import { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, LoaderCircle, Search, Ticket, Undo2 } from 'lucide-react';
import './Private.css';

type Entity = Record<string, any>;
type DeliveryRow = Entity & { source: 'member' | 'public'; eventId: number; eventTitle: string; eventDate: string; delivered: boolean | null; deliveredAt: string | null };

function positiveId(value: unknown): number | null {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function money(cents: unknown): string {
  const n = Number(cents);
  return Number.isFinite(n) ? new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(n / 100) : '—';
}
function formatDate(raw: unknown): string {
  if (!raw) return 'Sin fecha';
  const parsed = new Date(String(raw).replace(' ', 'T') + (/[zZ]|[+-]\d\d:\d\d$/.test(String(raw)) ? '' : 'Z'));
  return Number.isNaN(parsed.getTime()) ? String(raw) : new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }).format(parsed);
}
function text(row: Entity): string {
  return String(row.full_name || row.family_users || row.name || `Familia #${row.family_id || '—'}`).trim();
}
function address(row: Entity): string {
  return String(row.address || [row.urbanization, row.street, row.street_number, row.block, row.floor, row.letter].filter(Boolean).join(', ') || 'Dirección no indicada');
}
function ticketCount(row: DeliveryRow): number {
  const memberTickets = row.source === 'public'
    ? Number(row.adult_qty || 0) + Number(row.child_qty || 0)
    : Number(row.member_qty || 0);
  return memberTickets + Number(row.guest_qty || 0);
}

export default function TicketDelivery({ events, userId }: { events: Entity[]; userId: number }) {
  const [rows, setRows] = useState<DeliveryRow[]>([]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('pending');
  const [eventFilter, setEventFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setMessage(null);
    try {
      const result = await Promise.all(events.filter(event => positiveId(event.id)).map(async event => {
        const headers = { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Expected-User-Id': String(userId) } } as RequestInit;
        const [memberResponse, publicResponse] = await Promise.all([
          fetch(`/api/admin/events/${event.id}/attendees`, headers),
          fetch(`/api/admin/events/${event.id}/public-orders/overview`, headers),
        ]);
        const memberData = await memberResponse.json(), publicData = await publicResponse.json();
        if (!memberResponse.ok || memberData.ok !== true || !Array.isArray(memberData.orders)) throw new Error(memberData.error || 'No se pudieron cargar las reservas de socios.');
        if (!publicResponse.ok || publicData.ok !== true || !Array.isArray(publicData.orders)) throw new Error(publicData.error || 'No se pudieron cargar las reservas públicas.');
        const details = { eventId: Number(event.id), eventTitle: String(event.title || `Evento #${event.id}`), eventDate: String(event.startsAt || event.starts_at || '') };
        return [
          ...memberData.orders.map((order: Entity) => ({ ...order, source: 'member' as const, delivered: order.ticketsDelivered, deliveredAt: order.deliveredAt, ...details })),
          ...publicData.orders.map((order: Entity) => ({ ...order, source: 'public' as const, delivered: order.delivered === true || order.delivered === 1 || order.delivered === '1', deliveredAt: order.delivered_at, ...details })),
        ];
      }));
      setRows(result.flat());
    } catch (error) { setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'No se pudieron cargar las reservas.' }); }
    finally { setLoading(false); }
  }, [events, userId]);

  useEffect(() => { void load(); }, [load]);

  const changeDelivery = async (row: DeliveryRow, delivered: boolean) => {
    const id = positiveId(row.id); if (!id || busy) return;
    const confirmText = delivered ? `¿Marcar como entregadas las entradas de «${text(row)}»?` : `¿Corregir la reserva de «${text(row)}» como no entregada?`;
    if (!window.confirm(`${confirmText}\n\nEsta acción solo registra el estado en la aplicación.`)) return;
    const stripe = row.orderMethod === 'card' || row.stripe_session_id != null;
    if (delivered && stripe && !window.confirm('Este pedido tiene pago con tarjeta. Confirma que has comprobado el pago en Stripe antes de entregar las entradas.')) return;
    setBusy(`${row.source}:${row.eventId}:${id}`); setMessage(null);
    try {
      const endpoint = row.source === 'public' ? `/api/admin/events/${row.eventId}/public-orders/${id}/deliver` : `/api/admin/events/${row.eventId}/orders/${id}/delivery/v1`;
      const response = await fetch(endpoint, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify(row.source === 'public' ? { delivered } : { delivered, ...(delivered && stripe ? { confirmStripeDashboard: true, confirmStripeUnmatchedRisks: true } : {}) }) });
      const data = await response.json();
      if (!response.ok || data.ok !== true || data.delivered !== delivered) throw new Error(data.error || 'No se pudo actualizar la entrega.');
      setRows(previous => previous.map(item => item.source === row.source && String(item.eventId) === String(row.eventId) && String(item.id) === String(id) ? { ...item, delivered, deliveredAt: delivered ? new Date().toISOString() : null } : item));
      setMessage({ kind: 'success', text: `Reserva de ${text(row)} actualizada.` });
    } catch (error) { setMessage({ kind: 'error', text: error instanceof Error ? error.message : 'No se pudo actualizar la entrega.' }); }
    finally { setBusy(''); }
  };

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return rows.filter(row => {
      const state = row.delivered === true ? 'delivered' : 'pending';
      const matchesFilter = filter === 'all' || (filter === 'pending' ? row.status === 'paid' && state === 'pending' : state === filter);
      const matchesEvent = eventFilter === 'all' || String(row.eventId) === eventFilter;
      const haystack = `${text(row)} ${row.email || ''} ${row.phone || ''} ${address(row)} ${row.id} ${row.eventTitle}`.toLocaleLowerCase();
      return matchesFilter && matchesEvent && (!needle || haystack.includes(needle));
    }).sort((a, b) => Number(a.delivered === true) - Number(b.delivered === true) || String(a.eventDate).localeCompare(String(b.eventDate)));
  }, [rows, query, filter, eventFilter]);
  const visibleTickets = visible.reduce((total, row) => total + ticketCount(row), 0);
  const pendingTickets = visible.filter(row => row.status === 'paid' && row.delivered !== true).reduce((total, row) => total + ticketCount(row), 0);

  return <section className="pv-card pv-ticket-delivery" aria-labelledby="ticket-delivery-title">
    <div className="pv-card-head"><div><div className="pv-overline">EVENTOS · ENTREGA</div><h2 id="ticket-delivery-title">Entrega de tickets</h2><p className="pv-card-copy">Busca una reserva y marca las entradas entregadas sin abrir cada evento.</p></div><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={loading || !!busy} onClick={() => void load()}><LoaderCircle size={16} className={loading ? 'pv-spin' : ''} /> Actualizar</button></div>
    {message && <div className={`pv-notice pv-notice--${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>{message.kind === 'success' ? <CheckCircle2 size={18} /> : <Ticket size={18} />}<span>{message.text}</span></div>}
    <div className="pv-ticket-delivery-filters"><label className="pv-search"><Search size={17} /><span className="pv-sr-only">Buscar reserva</span><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Nombre, teléfono, dirección o pedido" /></label><label>Estado<select value={filter} onChange={event => setFilter(event.target.value)}><option value="pending">Pendientes de entregar</option><option value="delivered">Ya entregadas</option><option value="all">Todas</option></select></label><label>Evento<select value={eventFilter} onChange={event => setEventFilter(event.target.value)}><option value="all">Todos los eventos</option>{events.map(event => <option key={event.id} value={String(event.id)}>{event.title}</option>)}</select></label></div>
    <p className="pv-note">{loading ? 'Cargando reservas…' : `${visible.length} reserva(s) mostrada(s) · ${visibleTickets} ticket(s) mostrados · ${pendingTickets} ticket(s) pendientes de entrega`}</p>
    {!loading && visible.length === 0 ? <div className="pv-empty"><div className="pv-empty-icon"><Ticket size={24} /></div><strong>No hay reservas para mostrar</strong><p>Prueba a cambiar el filtro o la búsqueda.</p></div> : <div className="pv-ticket-delivery-list">{visible.map(row => { const id = String(row.id); const isBusy = busy === `${row.source}:${row.eventId}:${id}`; const paid = row.status === 'paid'; return <article className={`pv-ticket-delivery-card ${row.delivered ? 'is-delivered' : ''}`} key={`${row.source}:${row.eventId}:${id}`}><div className="pv-ticket-delivery-main"><div className="pv-ticket-delivery-title"><strong>{text(row)}</strong><span>Pedido #{id} · {row.eventTitle}</span></div><div className="pv-ticket-delivery-details"><span><b>Entradas:</b> {ticketCount(row)}</span><span><b>Importe:</b> {money(row.amount_cents)}</span><span><b>Contacto:</b> {row.phone || row.email || 'No indicado'}</span><span><b>Dirección:</b> {address(row)}</span></div><div className="pv-ticket-delivery-status"><span className={`pv-badge pv-badge--${paid ? 'good' : 'warn'}`}>{paid ? 'Pago confirmado' : String(row.status || 'Pendiente')}</span><span className={`pv-badge pv-badge--${row.delivered ? 'good' : 'neutral'}`}>{row.delivered ? 'Entregadas' : 'Pendientes'}</span></div></div><button type="button" className={`pv-btn pv-ticket-delivery-action ${row.delivered ? 'pv-btn--secondary' : 'pv-btn--primary'}`} disabled={!paid || !!busy} onClick={() => void changeDelivery(row, !row.delivered)}>{isBusy ? 'Guardando…' : row.delivered ? <><Undo2 size={17} /> Corregir entrega</> : <><CheckCircle2 size={17} /> Entregar tickets</>}</button></article>; })}</div>}
  </section>;
}
