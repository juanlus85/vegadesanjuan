import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Download, FileText, X } from 'lucide-react';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import './PublicAnnouncements.css';

type Attachment = { id: string; name: string; mime: string; size: number | null };
type Announcement = { id: string; title: string; body: string; buttonText: string | null; buttonUrl: string | null; displayDate: string | null; archived: boolean | null; attachments: Attachment[] };
type Status = 'loading' | 'loaded' | 'error';

function safeButton(text: unknown, link: unknown): { buttonText: string | null; buttonUrl: string | null } {
  const none = { buttonText: null, buttonUrl: null };
  if (typeof text !== 'string' || typeof link !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(text) || /[\p{Cc}\p{Cf}\p{Cs}\\]/u.test(link)) return none;
  const buttonText = text.trim(), buttonUrl = link.trim();
  if (!buttonText || !buttonUrl || Array.from(buttonText).length > 100 || buttonUrl.length > 2048) return none;
  if (buttonUrl.startsWith('/')) return buttonUrl.startsWith('//') ? none : { buttonText, buttonUrl };
  if (!/^https?:\/\//i.test(buttonUrl)) return none;
  try {
    const url = new URL(buttonUrl);
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password ? { buttonText, buttonUrl } : none;
  } catch { return none; }
}

// Los identificadores proceden de la API, no son rutas ni URL suministradas por el contenido.
function identifier(value: unknown): string | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' || /[\x00-\x1f\x7f]/.test(value)) return null;
  try { encodeURIComponent(value); return value; } catch { return null; }
}

function attachmentUrl(id: string): string {
  return `/api/public/announcements/attachments/${encodeURIComponent(id)}`;
}

function parseAnnouncements(data: unknown): Announcement[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Respuesta inválida');
  const result = data as Record<string, unknown>;
  if (result.ok !== true || !Array.isArray(result.announcements)) throw new Error('Respuesta inválida');
  return result.announcements.flatMap((item: unknown): Announcement[] => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Publicación inválida');
    const announcement = item as Record<string, unknown>;
    const published = announcement.published;
    if (![true, false, 1, 0, '1', '0'].includes(published as boolean | number | string)) throw new Error('Estado de publicación inválido');
    // La API debe filtrar borradores. Esta comprobación adicional evita mostrarlos si incumple el contrato.
    if (published === false || published === 0 || published === '0') return [];
    const id = identifier(announcement.id);
    if (!id || typeof announcement.title !== 'string' || typeof announcement.body !== 'string' || !Array.isArray(announcement.attachments)) throw new Error('Publicación incompleta');
    if (announcement.archived != null && typeof announcement.archived !== 'boolean') throw new Error('Estado de archivo inválido');
    const attachments = announcement.attachments.map((item: unknown): Attachment => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Adjunto inválido');
      const attachment = item as Record<string, unknown>;
      const attachmentId = identifier(attachment.id);
      if (!attachmentId || typeof attachment.name !== 'string' || typeof attachment.mime !== 'string') throw new Error('Adjunto incompleto');
      const size = typeof attachment.size === 'number' && Number.isFinite(attachment.size) && attachment.size >= 0 ? attachment.size : null;
      return { id: attachmentId, name: attachment.name || 'Archivo adjunto', mime: attachment.mime.trim().toLowerCase(), size };
    });
    return [{ id, title: announcement.title, body: announcement.body, ...safeButton(announcement.buttonText, announcement.buttonUrl), displayDate: typeof announcement.displayDate === 'string' ? announcement.displayDate : null, archived: typeof announcement.archived === 'boolean' ? announcement.archived : null, attachments }];
  });
}

function announcementDate(value: string | null): { label: string; dateTime?: string } {
  if (!value) return { label: 'Fecha no disponible' };
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return { label: 'Fecha no disponible' };
  const year = Number(match[1]); const month = Number(match[2]); const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return { label: 'Fecha no disponible' };
  return { label: new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date), dateTime: `${match[1]}-${match[2]}-${match[3]}` };
}

function attachmentSize(size: number | null): string {
  if (size === null) return '';
  if (size < 1024) return `${size} B`;
  const unit = size < 1024 * 1024 ? 'KiB' : 'MiB';
  const value = size / (unit === 'KiB' ? 1024 : 1024 * 1024);
  return `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 }).format(value)} ${unit}`;
}

function isImage(attachment: Attachment): boolean {
  return ['image/jpeg', 'image/png', 'image/webp'].includes(attachment.mime);
}

function isPdf(attachment: Attachment): boolean {
  return attachment.mime === 'application/pdf';
}

function AnnouncementImage({ attachment, onOpen }: { attachment: Attachment; onOpen: (attachment: Attachment) => void }) {
  const [failed, setFailed] = useState(false);
  return <div className="announcements-image">
    {failed ? <p role="status">No se ha podido mostrar la imagen. Puedes intentar descargarla desde los archivos adjuntos.</p>
      : <button className="announcements-image-button" type="button" onClick={() => onOpen(attachment)} aria-label="Ampliar imagen adjunta"><img src={attachmentUrl(attachment.id)} alt="Imagen adjunta" loading="lazy" onError={() => setFailed(true)} /></button>}
  </div>;
}

function PdfThumbnail({ attachment }: { attachment: Attachment }) {
  const previewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'waiting' | 'loading' | 'loaded' | 'error'>('waiting');

  useEffect(() => {
    const element = previewRef.current;
    if (!element) return;
    const controller = new AbortController();
    let active = true;
    let started = false;
    let loadingTask: { promise: Promise<any>; destroy: () => Promise<void> } | undefined;
    let renderTask: { promise: Promise<void>; cancel: () => void } | undefined;

    const load = async () => {
      if (started || !active) return;
      started = true;
      setState('loading');
      try {
        const [pdfjs, response] = await Promise.all([
          import('pdfjs-dist'),
          fetch(attachmentUrl(attachment.id), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal }),
        ]);
        if (!response.ok) throw new Error('No se pudo cargar el PDF');
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const data = await response.arrayBuffer();
        if (!active) return;
        loadingTask = pdfjs.getDocument({ data, isEvalSupported: false, useWorkerFetch: false, disableAutoFetch: true, disableStream: true, maxImageSize: 8388608, verbosity: 0 });
        const documentProxy = await loadingTask.promise;
        if (!active) return;
        const page = await documentProxy.getPage(1);
        if (!active) return;
        const baseViewport = page.getViewport({ scale: 1 });
        if (!Number.isFinite(baseViewport.width) || !Number.isFinite(baseViewport.height) || baseViewport.width <= 0 || baseViewport.height <= 0) throw new Error('Dimensiones de PDF no válidas');
        const cssWidth = Math.min(320, Math.max(180, element.clientWidth || 240));
        const scale = Math.min(cssWidth / baseViewport.width, 400 / baseViewport.height, 1.5);
        const viewport = page.getViewport({ scale });
        const outputScale = Math.min(window.devicePixelRatio || 1, 1.5);
        const canvas = canvasRef.current;
        const context = canvas?.getContext('2d', { alpha: false });
        if (!canvas || !context) throw new Error('Canvas no disponible');
        canvas.width = Math.ceil(viewport.width * outputScale);
        canvas.height = Math.ceil(viewport.height * outputScale);
        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;
        const rendering = page.render({ canvasContext: context, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE, transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined });
        renderTask = rendering;
        await rendering.promise;
        if (active) setState('loaded');
      } catch {
        if (active) setState('error');
      } finally {
        renderTask = undefined;
        const task = loadingTask;
        loadingTask = undefined;
        if (task) await task.destroy().catch(() => undefined);
      }
    };

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'undefined') void load();
    else {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect();
          void load();
        }
      }, { rootMargin: '160px 0px' });
      observer.observe(element);
    }
    return () => {
      active = false;
      controller.abort();
      observer?.disconnect();
      renderTask?.cancel();
      const canvas = canvasRef.current;
      if (canvas) { canvas.width = 0; canvas.height = 0; canvas.replaceChildren(); }
      const task = loadingTask;
      loadingTask = undefined;
      if (task) void task.destroy().catch(() => undefined);
    };
  }, [attachment.id]);

  return <a className="announcements-pdf-preview" href={attachmentUrl(attachment.id)} target="_blank" rel="noreferrer" aria-label={state === 'error' ? 'Vista previa del PDF no disponible. Abrir PDF en una pestaña nueva' : 'Abrir PDF en una pestaña nueva'}>
    <div ref={previewRef} className={`announcements-pdf-canvas announcements-pdf-${state}`}>
      <canvas ref={canvasRef} aria-hidden="true" />
      {state === 'waiting' && <span>Vista previa del PDF</span>}
      {state === 'loading' && <span role="status">Cargando vista previa…</span>}
      {state === 'error' && <span><FileText size={28} aria-hidden="true" />Vista previa del PDF no disponible.<strong>Haz clic aquí para abrirlo en una pestaña nueva.</strong></span>}
    </div>
  </a>;
}

function attachmentLabel(attachment: Attachment): string {
  if (isImage(attachment)) return 'Descargar imagen';
  if (isPdf(attachment)) return 'Abrir PDF en una pestaña nueva';
  return 'Descargar archivo';
}

function announcementList(announcements: Announcement[], onOpenImage: (images: Attachment[], index: number) => void) {
  return <div className="announcements-list">{announcements.map(announcement => {
    const date = announcementDate(announcement.displayDate);
    const images = announcement.attachments.filter(isImage);
    const pdfs = announcement.attachments.filter(isPdf);
    return <article className="announcements-card" key={announcement.id}>
      <div className="announcements-card-heading"><p className="announcements-date"><CalendarDays size={16} aria-hidden="true" /><span>Fecha: {date.dateTime ? <time dateTime={date.dateTime}>{date.label}</time> : date.label}</span></p><h2>{announcement.title}</h2></div>
      <p className="announcements-body">{announcement.body}</p>
      {announcement.buttonText && announcement.buttonUrl && <a className="announcements-action" href={announcement.buttonUrl} {...(!announcement.buttonUrl.startsWith('/') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{announcement.buttonText}</a>}
      {images.length > 0 && <div className="announcements-images">{images.map((attachment, index) => <AnnouncementImage key={attachment.id} attachment={attachment} onOpen={() => onOpenImage(images, index)} />)}</div>}
      {pdfs.length > 0 && <div className="announcements-pdf-previews" aria-label="Vistas previas de documentos PDF">{pdfs.map(attachment => <PdfThumbnail key={attachment.id} attachment={attachment} />)}</div>}
      {announcement.attachments.length > 0 && <section className="announcements-attachments" aria-label={`Archivos adjuntos de ${announcement.title}`}><h3><FileText size={18} aria-hidden="true" /> Archivos adjuntos</h3><ul>{announcement.attachments.map(attachment => { const pdf = isPdf(attachment); return <li key={attachment.id}><a href={attachmentUrl(attachment.id)} {...(pdf ? { target: '_blank', rel: 'noreferrer' } : { download: attachment.name })} aria-label={attachmentLabel(attachment)}><Download size={17} aria-hidden="true" /><span>{attachmentLabel(attachment)}{attachmentSize(attachment.size) && <small> · {attachmentSize(attachment.size)}</small>}</span></a></li>; })}</ul></section>}
    </article>;
  })}</div>;
}

type ImageGallery = { images: Attachment[]; index: number };

function ImageModal({ gallery, onClose }: { gallery: ImageGallery | null; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [currentIndex, setCurrentIndex] = useState(0);

  useEffect(() => {
    if (!gallery) return;
    setCurrentIndex(Math.min(Math.max(gallery.index, 0), gallery.images.length - 1));
    if (dialogRef.current && !dialogRef.current.open) dialogRef.current.showModal();
  }, [gallery]);

  if (!gallery || gallery.images.length === 0) return null;
  const attachment = gallery.images[currentIndex] ?? gallery.images[0];
  const hasNavigation = gallery.images.length > 1;
  const goTo = (index: number) => setCurrentIndex((index + gallery.images.length) % gallery.images.length);

  return <dialog ref={dialogRef} className="announcements-modal" aria-labelledby="announcements-modal-title" onClose={onClose} onKeyDown={event => {
    if (!hasNavigation) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); goTo(currentIndex - 1); }
    if (event.key === 'ArrowRight') { event.preventDefault(); goTo(currentIndex + 1); }
  }} onClick={event => { if (event.target === event.currentTarget) dialogRef.current?.close(); }}>
    <div className="announcements-modal-heading"><h2 id="announcements-modal-title">Imagen ampliada</h2><button autoFocus className="announcements-modal-close" type="button" onClick={() => dialogRef.current?.close()} aria-label="Cerrar imagen ampliada"><X size={22} aria-hidden="true" /></button></div>
    <div className="announcements-modal-viewer">
      {hasNavigation && <button className="announcements-modal-nav announcements-modal-prev" type="button" onClick={() => goTo(currentIndex - 1)} aria-label="Imagen anterior"><ChevronLeft size={28} aria-hidden="true" /></button>}
      <img className="announcements-modal-image" src={attachmentUrl(attachment.id)} alt="Imagen adjunta ampliada" />
      {hasNavigation && <button className="announcements-modal-nav announcements-modal-next" type="button" onClick={() => goTo(currentIndex + 1)} aria-label="Imagen siguiente"><ChevronRight size={28} aria-hidden="true" /></button>}
    </div>
    {hasNavigation && <p className="announcements-modal-counter" aria-live="polite">Imagen {currentIndex + 1} de {gallery.images.length}</p>}
    <a className="announcements-modal-download" href={attachmentUrl(attachment.id)} download={attachment.name}><Download size={17} aria-hidden="true" /> Descargar imagen</a>
  </dialog>;
}

export default function PublicAnnouncements() {
  const [status, setStatus] = useState<Status>('loading');
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveStatus, setArchiveStatus] = useState<Status>('loading');
  const [archivedAnnouncements, setArchivedAnnouncements] = useState<Announcement[]>([]);
  const [archiveAttempt, setArchiveAttempt] = useState(0);
  const [selectedImageGallery, setSelectedImageGallery] = useState<ImageGallery | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setStatus('loading');
    setAnnouncements([]);
    fetch('/api/public/announcements', { method: 'GET', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Respuesta no satisfactoria');
        return parseAnnouncements(await response.json());
      })
      .then(items => { if (active) { setAnnouncements(items.filter(item => item.archived !== true)); setStatus('loaded'); } })
      .catch(() => { if (active) setStatus('error'); });
    return () => { active = false; controller.abort(); };
  }, [attempt]);

  useEffect(() => {
    if (!archiveOpen) return;
    const controller = new AbortController();
    let active = true;
    setArchiveStatus('loading');
    setArchivedAnnouncements([]);
    fetch('/api/public/announcements?archived=1', { method: 'GET', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Respuesta no satisfactoria');
        return parseAnnouncements(await response.json());
      })
      .then(items => { if (active) { setArchivedAnnouncements(items.filter(item => item.archived === true)); setArchiveStatus('loaded'); } })
      .catch(() => { if (active) setArchiveStatus('error'); });
    return () => { active = false; controller.abort(); };
  }, [archiveOpen, archiveAttempt]);

  return <div className="announcements-page">
    <section className="announcements-hero" aria-labelledby="announcements-title">
      <div className="wrap">
        <p className="eyebrow"><span className="label-mark" aria-hidden="true" />ACTUALIDAD VECINAL</p>
        <h1 id="announcements-title">Noticias y <em>comunicados.</em></h1>
        <p>Información y novedades de la Asociación de Vecinos Vega de San Juan.</p>
      </div>
    </section>
    <section className="announcements-content" aria-label="Publicaciones de la asociación">
      <div className="wrap announcements-container">
        {status === 'loading' && <p className="announcements-state" role="status">Cargando noticias y comunicados…</p>}
        {status === 'error' && <div className="announcements-state announcements-error" role="alert"><p>No se han podido cargar las noticias y comunicados. Vuelve a intentarlo.</p><button type="button" onClick={() => setAttempt(value => value + 1)}>Reintentar</button></div>}
        {status === 'loaded' && announcements.length === 0 && <p className="announcements-state" role="status">Todavía no hay noticias ni comunicados actuales. Vuelve pronto.</p>}
        {status === 'loaded' && announcements.length > 0 && announcementList(announcements, (images, index) => setSelectedImageGallery({ images, index }))}
        <button className="announcements-archive-toggle" type="button" aria-expanded={archiveOpen} aria-controls="announcements-archive" onClick={() => {
          if (!archiveOpen) { setArchiveStatus('loading'); setArchivedAnnouncements([]); }
          setArchiveOpen(!archiveOpen);
        }}>{archiveOpen ? 'Ocultar noticias antiguas' : 'Ver noticias antiguas'}</button>
        <section id="announcements-archive" className="announcements-archive" aria-label="Noticias antiguas" hidden={!archiveOpen}>
          {archiveOpen && <>
            {archiveStatus === 'loading' && <p className="announcements-state" role="status">Cargando noticias antiguas…</p>}
            {archiveStatus === 'error' && <div className="announcements-state announcements-error" role="alert"><p>No se han podido cargar las noticias antiguas. Vuelve a intentarlo.</p><button type="button" onClick={() => { setArchiveStatus('loading'); setArchiveAttempt(value => value + 1); }}>Reintentar</button></div>}
            {archiveStatus === 'loaded' && archivedAnnouncements.length === 0 && <p className="announcements-state" role="status">No hay noticias antiguas.</p>}
            {archiveStatus === 'loaded' && archivedAnnouncements.length > 0 && announcementList(archivedAnnouncements, (images, index) => setSelectedImageGallery({ images, index }))}
          </>}
        </section>
      </div>
    </section>
    <ImageModal gallery={selectedImageGallery} onClose={() => setSelectedImageGallery(null)} />
  </div>;
}
