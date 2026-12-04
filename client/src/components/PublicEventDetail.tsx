import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowRight, ArrowUpRight, CalendarDays, MapPin, Maximize2, X } from 'lucide-react';

type PublicEvent = {
  id: number; title: string; description: string | null; location: string | null; startsAt: string;
  future: boolean; publicBooking: boolean; ticketsEnabled: boolean; priceConfirmed: boolean;
  memberPriceCents: number; guestPriceCents: number; mapsUrl: string | null;
};
export function isEventSlug(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 60) return false;
  const match = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(value);
  return !!match && match[0] === value && !/^[0-9]+$/.test(value);
}
export function isEventIdentifier(value: string): boolean {
  return /^[1-9]\d*$/.exec(value)?.[0] === value || isEventSlug(value);
}
export function EventImage({ src, className, alt = '' }: { src: string; className: string; alt?: string }) {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => setLoaded(false), [src]);
  return <img src={src} className={className} alt={alt} style={{ display: loaded ? undefined : 'none' }} onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />;
}
function EventImagePreview({ src, title }: { src: string; title: string }) {
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { setLoaded(false); dialog.current?.close(); setOpen(false); }, [src]);
  return <div className="event-image-preview" style={{ display: loaded ? undefined : 'none' }}>
    <button type="button" className="event-image-trigger" aria-label={`Ampliar imagen de ${title}`} aria-haspopup="dialog" onClick={() => { dialog.current?.showModal(); setOpen(true); }}>
      <img src={src} className="event-detail-image" alt={`Imagen de ${title}`} onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
      <span><Maximize2 size={16} aria-hidden="true" /> Ampliar imagen</span>
    </button>
    <dialog ref={dialog} className="event-image-dialog" aria-label={`Imagen ampliada de ${title}`} onClose={() => setOpen(false)} onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <button type="button" className="event-image-close" autoFocus onClick={() => dialog.current?.close()}><X size={19} aria-hidden="true" /> Cerrar</button>
      {open && <img src={src} alt={`Imagen ampliada de ${title}`} />}
    </dialog>
  </div>;
}
export function eventDate(value?: string) {
  const parts = value?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!parts) return 'Fecha pendiente de confirmar';
  return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))));
}
const money = (cents: number) => new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' }).format(Number(cents) / 100);
function safeMapsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    const mapsPath = /^\/maps(?:\/|$)/.test(url.pathname);
    if (['maps.app.goo.gl', 'maps.google.com', 'maps.google.es'].includes(host) ||
      (host === 'goo.gl' && mapsPath) ||
      (['google.com', 'www.google.com', 'google.es', 'www.google.es'].includes(host) && mapsPath)) return url.href;
  } catch { /* El enlace no tiene un formato válido. */ }
  return null;
}
export default function PublicEventDetail() {
  const { id } = useParams();
  const [event, setEvent] = useState<PublicEvent | null>(null);
  const [status, setStatus] = useState<'loading' | 'missing' | 'error' | 'loaded'>('loading');
  useEffect(() => {
    let alive = true;
    setStatus('loading'); setEvent(null);
    const markMissing = () => {
      setStatus('missing');
      document.querySelector('meta[name="robots"]')?.setAttribute('content', 'noindex, nofollow');
    };
    if (!id || !isEventIdentifier(id)) { markMissing(); return () => { alive = false; }; }
    fetch(`/api/public/events/${encodeURIComponent(id)}`, { cache: 'no-store' }).then(async response => {
      if (response.status === 404) { if (alive) markMissing(); return; }
      const data = await response.json();
      if (!response.ok || data.ok !== true || !data.event || !Number.isSafeInteger(data.event.id) || data.event.id < 1) throw new Error();
      if (alive) { setEvent(data.event as PublicEvent); setStatus('loaded'); }
    }).catch(() => { if (alive) setStatus('error'); });
    return () => { alive = false; };
  }, [id]);
  useEffect(() => { if (event) document.title = `${event.title} | Vega de San Juan`; }, [event]);
  const time = event?.startsAt?.match(/[ T](\d{2}):(\d{2})/);
  const mapsUrl = safeMapsUrl(event?.mapsUrl);
  return <section className="event-detail section-pad"><div className="wrap">
    <Link className="underlined-link event-back" to="/#actividades">← Volver a actividades</Link>
    {status === 'loading' && <p>Cargando actividad…</p>}
    {status === 'missing' && <h1>Esta actividad no está disponible.</h1>}
    {status === 'error' && <p role="alert">No se ha podido cargar la actividad. Vuelve a intentarlo más tarde.</p>}
    {event && status === 'loaded' && <div className="event-detail-grid">
      <div><p className="eyebrow">AGENDA VECINAL</p><h1>{event.title}</h1>
        <div className="event-detail-meta"><p><CalendarDays size={19} /> <span>{eventDate(event.startsAt)}{time && (time[1] !== '00' || time[2] !== '00') ? ` · ${time[1]}:${time[2]} h` : ' · Hora pendiente de confirmar'}</span></p>
          <p><MapPin size={19} /> <span>{event.location || 'Lugar pendiente de confirmar'}</span></p>
          {mapsUrl && <a className="event-map-link" href={mapsUrl} target="_blank" rel="noopener noreferrer">Ver en Google Maps <ArrowUpRight size={16} /></a>}</div>
        {event.description && <div className="event-detail-description"><h2>Sobre la actividad</h2><p>{event.description}</p></div>}
        {event.ticketsEnabled && event.priceConfirmed && <p className="event-detail-prices">Precio Asociado: {money(event.memberPriceCents)} · Invitados: {money(event.guestPriceCents)}{event.publicBooking ? ` · No socios: ${money(event.guestPriceCents)} por persona` : ''}</p>}
        {event.publicBooking ? <Link className="button button-green" to="/cartero-real">Ir a la inscripción <ArrowRight size={18} /></Link>
          : event.future ? <Link className="underlined-link" to="/socios/eventos">Consultar en el área de socios <ArrowUpRight size={17} /></Link> : <p>Esta actividad ya ha comenzado o ha finalizado.</p>}
      </div>
      <EventImagePreview src={`/api/public/events/${event.id}/image`} title={event.title} />
    </div>}
  </div></section>;
}
