import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { AlertTriangle, Download, Eye, FileText, LockKeyhole, Newspaper, Pencil, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import './AdminAnnouncements.css';

type Id = string | number;
type Attachment = { id: Id; name: string; mime: string; size: number };
type Announcement = { id: Id; title: string; body: string; buttonText: string | null; buttonUrl: string | null; published: boolean; displayDate: string; archived: boolean; createdAt: string; updatedAt: string; attachments: Attachment[] };
type Draft = { id: Id | null; title: string; body: string; buttonText: string; buttonUrl: string; published: boolean; displayDate: string; archived: boolean };
type PendingFile = { key: string; file: File };
type UploadMarker = { announcementId: Id; name: string; size: number; previousIds: string[] };
type Notice = { kind: 'error' | 'success' | 'info'; text: string };

const API = '/api/admin/announcements';
const MAX_FILE = 8 * 1024 * 1024;
const ACCEPT = '.pdf,.jpg,.jpeg,.png,.webp,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.odt,.ods,.odp';
const EXTENSIONS = new Set(ACCEPT.split(',').map(ext => ext.slice(1)));
const validId = (id: unknown): id is Id => (typeof id === 'string' && id.length > 0) || (typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
const sameId = (a: Id, b: Id) => String(a) === String(b);
const itemPath = (id: Id) => `${API}/${encodeURIComponent(String(id))}`;
const attachmentPath = (id: Id) => `${API}/attachments/${encodeURIComponent(String(id))}`;
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const sizeText = (size: number) => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / (1024 * 1024)).toFixed(1)} MiB`;
function dateText(raw: string) {
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? raw : new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Madrid' }).format(parsed);
}
function parseAttachment(value: unknown): Attachment {
  const a = value as Record<string, unknown> | null;
  if (!a || !validId(a.id) || typeof a.name !== 'string' || typeof a.mime !== 'string' || typeof a.size !== 'number' || !Number.isSafeInteger(a.size) || a.size < 0) throw new Error('La respuesta del servidor contiene un adjunto incompleto.');
  return { id: a.id, name: a.name, mime: a.mime, size: a.size };
}
function parseAnnouncement(value: unknown): Announcement {
  const a = value as Record<string, unknown> | null;
  const buttonText = a?.buttonText == null ? null : a.buttonText;
  const buttonUrl = a?.buttonUrl == null ? null : a.buttonUrl;
  if (!a || !validId(a.id) || typeof a.title !== 'string' || typeof a.body !== 'string' || (typeof buttonText !== 'string' && buttonText !== null) || (typeof buttonUrl !== 'string' && buttonUrl !== null) || ![true, false, 0, 1, '0', '1'].includes(a.published as never) || typeof a.createdAt !== 'string' || typeof a.updatedAt !== 'string' || typeof a.displayDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.displayDate) || typeof a.archived !== 'boolean' || !Array.isArray(a.attachments)) throw new Error('La respuesta del servidor contiene una noticia incompleta.');
  return { id: a.id, title: a.title, body: a.body, buttonText, buttonUrl, published: a.published === true || a.published === 1 || a.published === '1', displayDate: a.displayDate, archived: a.archived, createdAt: a.createdAt, updatedAt: a.updatedAt, attachments: a.attachments.map(parseAttachment) };
}
class RequestError extends Error { constructor(message: string, public status = 0) { super(message); } }
async function request(path: string, userId: number, options: RequestInit = {}) {
  let response: Response;
  try {
    response = await fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'X-Requested-With': 'XMLHttpRequest', 'X-Expected-User-Id': String(userId), ...options.headers } });
  } catch { throw new RequestError('No se pudo conectar o se interrumpió la respuesta.'); }
  const data: unknown = await response.json().catch(() => null);
  const result = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  if (!response.ok || result?.ok !== true) throw new RequestError(typeof result?.error === 'string' ? result.error : `El servidor no confirmó la operación (${response.status}).`, response.status);
  return result;
}
function markerKey(userId: number, kind: 'create' | 'upload') { return `vegavecina.admin.announcements.${userId}.${kind}`; }
function readMarker<T>(key: string): T | null {
  try { const value = localStorage.getItem(key); return value ? JSON.parse(value) as T : null; } catch { return null; }
}
function setMarker(key: string, value: unknown) {
  // Si no se puede conservar la marca, no se envía la operación que podría duplicarse.
  localStorage.setItem(key, JSON.stringify(value));
}
function clearMarker(key: string) { localStorage.removeItem(key); }
function matchesFile(file: File, marker: UploadMarker) { return file.name === marker.name && file.size === marker.size; }
function validButtonUrl(value: string) {
  if (value.length > 2048 || /[\p{Cc}\p{Cf}\p{Cs}\\]/u.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  if (!/^https?:\/\//i.test(value)) return false;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password; } catch { return false; }
}

export default function AdminAnnouncements({ userId, onAccessError }: { userId: number; onAccessError: (status: number) => void }) {
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [form, setForm] = useState<Draft | null>(null);
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [busy, setBusy] = useState('');
  const [createUncertain, setCreateUncertain] = useState(() => !!readMarker(markerKey(userId, 'create')));
  const [uploadUncertain, setUploadUncertain] = useState<UploadMarker | null>(() => readMarker(markerKey(userId, 'upload')));
  const [reviewed, setReviewed] = useState(false);
  const [reviewedUpload, setReviewedUpload] = useState(false);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  const sequence = useRef(0);
  const createKey = markerKey(userId, 'create');
  const uploadKey = markerKey(userId, 'upload');
  const editing = form?.id == null ? undefined : announcements.find(a => sameId(a.id, form.id!));
  const uncertainForEditing = !!(uploadUncertain && form?.id != null && sameId(uploadUncertain.announcementId, form.id));

  const showError = useCallback((error: unknown) => {
    if (error instanceof RequestError && [401, 403].includes(error.status)) { onAccessError(error.status); return; }
    setNotice({ kind: 'error', text: error instanceof Error ? error.message : 'No se pudo completar la operación.' });
  }, [onAccessError]);
  const refresh = useCallback(async () => {
    const token = ++sequence.current;
    setLoading(true); setLoadError(''); setReviewed(false); setReviewedUpload(false);
    try {
      const data = await request(API, userId);
      if (!Array.isArray(data.announcements)) throw new Error('La respuesta del listado está incompleta.');
      const list = data.announcements.map(parseAnnouncement);
      if (mounted.current && token === sequence.current) { setAnnouncements(list); setLoading(false); }
      return list;
    } catch (error) {
      if (mounted.current && token === sequence.current) {
        setLoading(false);
        if (error instanceof RequestError && [401, 403].includes(error.status)) onAccessError(error.status);
        else setLoadError(error instanceof Error ? error.message : 'No se pudo cargar el listado.');
      }
      throw error;
    }
  }, [onAccessError, userId]);
  useEffect(() => {
    mounted.current = true;
    void refresh().catch(() => {});
    const sync = () => { setCreateUncertain(!!readMarker(createKey)); setUploadUncertain(readMarker<UploadMarker>(uploadKey)); };
    window.addEventListener('storage', sync);
    return () => { mounted.current = false; sequence.current++; window.removeEventListener('storage', sync); };
  }, [createKey, uploadKey, refresh]);

  const updateList = (announcement: Announcement) => setAnnouncements(current => {
    const exists = current.some(item => sameId(item.id, announcement.id));
    const updated = exists ? current.map(item => sameId(item.id, announcement.id) ? announcement : item) : [announcement, ...current];
    return updated.sort((a, b) => b.displayDate.localeCompare(a.displayDate) || Number(b.id) - Number(a.id));
  });
  const jsonWrite = async (path: string, method: 'POST' | 'PUT', payload: { title: string; body: string; buttonText: string | null; buttonUrl: string | null; published: boolean; displayDate: string; archived: boolean }) => {
    const data = await request(path, userId, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return parseAnnouncement(data.announcement);
  };
  const chooseFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || []); event.target.value = '';
    const problems: string[] = [];
    setFiles(current => {
      const next = [...current];
      for (const file of selected) {
        const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : '';
        if (!file.size) { problems.push(`${file.name}: el archivo está vacío`); continue; }
        if (file.size > MAX_FILE) { problems.push(`${file.name}: supera 8 MiB`); continue; }
        if (!EXTENSIONS.has(ext)) { problems.push(`${file.name}: formato no admitido`); continue; }
        if (next.some(entry => entry.file.name === file.name && entry.file.size === file.size && entry.file.lastModified === file.lastModified)) { problems.push(`${file.name}: ya está en la lista de pendientes`); continue; }
        next.push({ key: `${Date.now()}-${Math.random()}`, file });
      }
      return next;
    });
    setNotice(problems.length ? { kind: 'error', text: problems.join('. ') + '.' } : null);
  };
  const openCreate = () => {
    if (busy || createUncertain || readMarker(createKey)) return;
    setForm({ id: null, title: '', body: '', buttonText: '', buttonUrl: '', published: false, displayDate: today(), archived: false }); setFiles([]); setNotice(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const openEdit = (announcement: Announcement) => {
    if (busy) return;
    setForm({ id: announcement.id, title: announcement.title, body: announcement.body, buttonText: announcement.buttonText ?? '', buttonUrl: announcement.buttonUrl ?? '', published: announcement.published, displayDate: announcement.displayDate, archived: announcement.archived }); setFiles([]); setNotice(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!form || inFlight.current || busy) return;
    if (!Number.isSafeInteger(userId) || userId < 1) { showError(new Error('No se pudo confirmar la identidad de administración.')); return; }
    const title = form.title.trim(), body = form.body.trim(), buttonText = form.buttonText.trim(), buttonUrl = form.buttonUrl.trim();
    if (!title || !body || !form.displayDate) { setNotice({ kind: 'error', text: 'Indica el título, el texto y la fecha de la noticia.' }); return; }
    if ((buttonText && !buttonUrl) || (!buttonText && buttonUrl)) { setNotice({ kind: 'error', text: 'Para añadir un botón, indica tanto el texto como el enlace.' }); return; }
    if (/[\p{Cc}\p{Cf}\p{Cs}]/u.test(form.buttonText) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(form.buttonUrl) || (buttonUrl && !validButtonUrl(buttonUrl))) { setNotice({ kind: 'error', text: 'El botón debe tener texto válido y un enlace http://, https:// o una ruta interna que empiece por /.' }); return; }
    if (form.id === null && (createUncertain || readMarker(createKey))) { setCreateUncertain(true); return; }
    const marker = readMarker<UploadMarker>(uploadKey);
    if (marker && (files.length || (form.id != null && sameId(marker.announcementId, form.id)))) { setUploadUncertain(marker); setNotice({ kind: 'error', text: 'Revisa primero la subida pendiente de confirmación.' }); return; }
    inFlight.current = true; setBusy('save'); setNotice(null);
    let current: Announcement | undefined;
    let stage = form.id === null ? 'create' : 'update';
    try {
      if (form.id === null) {
        setMarker(createKey, { pending: true }); setCreateUncertain(true);
        current = await jsonWrite(API, 'POST', { title, body, buttonText: buttonText || null, buttonUrl: buttonUrl || null, published: false, displayDate: form.displayDate, archived: form.archived });
        clearMarker(createKey); if (mounted.current) setCreateUncertain(false);
        if (!mounted.current) return;
        setForm({ ...form, id: current.id }); updateList(current);
      } else {
        if (!editing) throw new Error('La noticia ya no está en el listado. Actualiza antes de guardar.');
        // Nunca publicamos un borrador antes de terminar sus archivos.
        const initialPublished = editing.published && form.published;
        current = await jsonWrite(itemPath(form.id), 'PUT', { title, body, buttonText: buttonText || null, buttonUrl: buttonUrl || null, published: initialPublished, displayDate: form.displayDate, archived: form.archived });
        if (!sameId(current.id, form.id)) throw new Error('La respuesta corresponde a otra noticia.');
        if (!mounted.current) return;
        updateList(current);
      }
      for (const entry of files) {
        if (!mounted.current) return;
        if (readMarker(uploadKey)) throw new Error('Hay una subida pendiente de revisión.');
        stage = 'upload';
        const pending: UploadMarker = { announcementId: current.id, name: entry.file.name, size: entry.file.size, previousIds: current.attachments.map(a => String(a.id)) };
        setMarker(uploadKey, pending); setUploadUncertain(pending);
        const data = await request(`${itemPath(current.id)}/attachments`, userId, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(entry.file.name) }, body: entry.file });
        const attachment = parseAttachment(data.attachment);
        if (pending.previousIds.includes(String(attachment.id))) throw new Error('El servidor devolvió un identificador de adjunto ya existente.');
        clearMarker(uploadKey); if (mounted.current) setUploadUncertain(null);
        current = { ...current, attachments: [...current.attachments, attachment] };
        if (!mounted.current) return;
        updateList(current); setFiles(remaining => remaining.filter(file => file.key !== entry.key));
      }
      if (form.published && !current.published) {
        stage = 'publish';
        current = await jsonWrite(itemPath(current.id), 'PUT', { title, body, buttonText: buttonText || null, buttonUrl: buttonUrl || null, published: true, displayDate: form.displayDate, archived: form.archived });
        if (!current.published) throw new Error('El servidor no confirmó la publicación.');
        if (!mounted.current) return;
        updateList(current);
      }
      if (!mounted.current) return;
      setForm(null); setFiles([]); setNotice({ kind: 'success', text: current.published ? 'Noticia guardada y publicada: es visible en la web pública.' : 'Borrador guardado: es privado.' });
      void refresh().catch(() => {});
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof RequestError && [401, 403].includes(error.status)) { showError(error); return; }
      const detail = error instanceof Error ? error.message : 'No se pudo completar la operación.';
      if (stage === 'create') {
        setCreateUncertain(true);
        setNotice({ kind: 'error', text: `${detail} No se pudo confirmar si se creó el borrador. Revisa el listado antes de intentar crear otro.` });
      } else if (stage === 'upload') {
        setUploadUncertain(readMarker<UploadMarker>(uploadKey));
        setNotice({ kind: 'error', text: `${detail} La subida puede haberse completado. Revisa los adjuntos antes de repetirla; no se volverá a subir automáticamente.` });
      } else {
        setNotice({ kind: 'error', text: `${detail} No se pudo confirmar el estado guardado. Actualiza el listado y revisa la noticia antes de continuar.` });
      }
      void refresh().catch(() => {});
    } finally { inFlight.current = false; if (mounted.current) setBusy(''); }
  };
  const toggle = async (announcement: Announcement) => {
    if (inFlight.current || busy || (uploadUncertain && sameId(uploadUncertain.announcementId, announcement.id))) return;
    const publish = !announcement.published;
    if (!window.confirm(publish ? '¿Publicar esta noticia? Será visible en la web pública, incluidos sus adjuntos.' : '¿Despublicar esta noticia? Pasará a ser un borrador privado.')) return;
    inFlight.current = true; setBusy(`toggle-${announcement.id}`); setNotice(null);
    try {
      const updated = await jsonWrite(itemPath(announcement.id), 'PUT', { title: announcement.title, body: announcement.body, buttonText: announcement.buttonText, buttonUrl: announcement.buttonUrl, published: publish, displayDate: announcement.displayDate, archived: announcement.archived });
      if (!sameId(updated.id, announcement.id) || updated.published !== publish) throw new Error('El servidor no confirmó el cambio de visibilidad.');
      updateList(updated); setNotice({ kind: 'success', text: publish ? 'Noticia publicada: visible en la web pública.' : 'Noticia despublicada: el borrador es privado.' });
      if (form?.id != null && sameId(form.id, announcement.id)) setForm(null);
    } catch (error) { showError(error); void refresh().catch(() => {}); }
    finally { inFlight.current = false; if (mounted.current) setBusy(''); }
  };
  const removeAnnouncement = async (announcement: Announcement) => {
    if (inFlight.current || busy || (uploadUncertain && sameId(uploadUncertain.announcementId, announcement.id))) return;
    if (!window.confirm(`¿Eliminar «${announcement.title}» y sus adjuntos? Esta acción no se puede deshacer.`)) return;
    inFlight.current = true; setBusy(`delete-${announcement.id}`); setNotice(null);
    try {
      await request(itemPath(announcement.id), userId, { method: 'DELETE' });
      setAnnouncements(current => current.filter(item => !sameId(item.id, announcement.id)));
      if (form?.id != null && sameId(form.id, announcement.id)) { setForm(null); setFiles([]); }
      setNotice({ kind: 'success', text: 'Noticia eliminada.' });
    } catch (error) { showError(error); void refresh().catch(() => {}); }
    finally { inFlight.current = false; if (mounted.current) setBusy(''); }
  };
  const removeAttachment = async (announcement: Announcement, attachment: Attachment) => {
    if (inFlight.current || busy || uncertainForEditing) return;
    if (!window.confirm(`¿Eliminar el adjunto «${attachment.name}»? Esta acción no se puede deshacer.`)) return;
    inFlight.current = true; setBusy(`attachment-${attachment.id}`); setNotice(null);
    try {
      await request(`${itemPath(announcement.id)}/attachments/${encodeURIComponent(String(attachment.id))}`, userId, { method: 'DELETE' });
      updateList({ ...announcement, attachments: announcement.attachments.filter(a => !sameId(a.id, attachment.id)) });
      setNotice({ kind: 'success', text: 'Adjunto eliminado.' });
    } catch (error) { showError(error); void refresh().catch(() => {}); }
    finally { inFlight.current = false; if (mounted.current) setBusy(''); }
  };
  const acknowledgeCreate = () => {
    if (!reviewed || loading || !!loadError || busy) return;
    if (!window.confirm('Confirma que has revisado la lista y que crear otra noticia no duplicará la anterior.')) return;
    clearMarker(createKey); setCreateUncertain(false); setReviewed(false); setForm(null); setFiles([]);
    setNotice({ kind: 'info', text: 'Revisión confirmada. Puedes crear una noticia o editar la que ya existe.' });
  };
  const acknowledgeUpload = (alreadyUploaded: boolean) => {
    if (!uploadUncertain || !reviewedUpload || loading || !!loadError || busy) return;
    if (!window.confirm(alreadyUploaded ? '¿Confirmas que el archivo ya está adjunto? Se retirará de la lista de pendientes.' : '¿Confirmas que el archivo NO está adjunto? Podrás volver a seleccionarlo o reintentar su subida.')) return;
    if (alreadyUploaded) setFiles(current => current.filter(entry => !matchesFile(entry.file, uploadUncertain)));
    clearMarker(uploadKey); setUploadUncertain(null); setReviewedUpload(false);
    setNotice({ kind: 'info', text: alreadyUploaded ? 'Archivo marcado como revisado; no se subirá de nuevo.' : 'Revisión confirmada. Puedes volver a intentar la subida.' });
  };
  const uncertainAnnouncement = uploadUncertain && announcements.find(a => sameId(a.id, uploadUncertain.announcementId));
  const candidates = uploadUncertain && uncertainAnnouncement ? uncertainAnnouncement.attachments.filter(a => !uploadUncertain.previousIds.includes(String(a.id)) && a.name === uploadUncertain.name && a.size === uploadUncertain.size) : [];

  return <div className="an-admin">
    <div className="pv-heading"><div><div className="pv-eyebrow">COMUNICACIÓN CON EL BARRIO</div><h1>Noticias y comunicados</h1><p>Gestiona los contenidos y archivos que quieres compartir con la comunidad.</p></div><button type="button" className="pv-btn pv-btn--primary" onClick={openCreate} disabled={!!busy || createUncertain || loading || !!loadError}><Plus size={17} /> Nueva noticia</button></div>
    <div className="an-visibility"><div><Eye size={19} /><span><strong>Publicado: visible en la web pública</strong><small>La noticia y sus adjuntos pueden ser consultados por cualquier visitante.</small></span></div><div><LockKeyhole size={19} /><span><strong>Borrador: privado</strong><small>No se muestra en la web pública.</small></span></div></div>
    {notice && <div className={`an-notice an-notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</div>}
    {createUncertain && <section className="an-warning" role="alert"><h2><AlertTriangle size={19} /> Creación pendiente de revisión</h2><p>La respuesta no se confirmó. Puede que el borrador ya exista. Espera a que termine la operación, actualiza el listado y compruébalo antes de crear otro para evitar duplicados.</p><label><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} disabled={loading || !!loadError || !!busy} /> He revisado el listado actualizado.</label><div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy} onClick={() => void refresh().catch(() => {})}><RefreshCw size={15} /> Actualizar listado</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!reviewed || loading || !!loadError || !!busy} onClick={acknowledgeCreate}>Confirmar revisión</button></div></section>}
    {uploadUncertain && <section className="an-warning" role="alert"><h2><AlertTriangle size={19} /> Subida pendiente de revisión</h2><p>No se confirmó «{uploadUncertain.name}» ({sizeText(uploadUncertain.size)}) en la noticia #{uploadUncertain.announcementId}. No se repetirá automáticamente. Espera a que termine la operación, actualiza el listado y revisa los adjuntos.</p>{uncertainAnnouncement ? <div className="an-review-files"><strong>Adjuntos actuales de «{uncertainAnnouncement.title}»:</strong>{uncertainAnnouncement.attachments.length ? <ul>{uncertainAnnouncement.attachments.map(a => <li key={String(a.id)}>{a.name} · {sizeText(a.size)}{candidates.some(c => sameId(c.id, a.id)) ? ' · coincidencia nueva' : ''}</li>)}</ul> : <p>Sin adjuntos registrados.</p>}</div> : !loading && !loadError ? <p>No se encuentra esa noticia en el listado; comprueba si se ha eliminado.</p> : null}<label><input type="checkbox" checked={reviewedUpload} onChange={e => setReviewedUpload(e.target.checked)} disabled={loading || !!loadError || !!busy} /> He comprobado la noticia y sus adjuntos en el listado actualizado.</label><div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy} onClick={() => void refresh().catch(() => {})}><RefreshCw size={15} /> Actualizar listado</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!reviewedUpload || loading || !!loadError || !!busy} onClick={() => acknowledgeUpload(true)}>Ya está adjunto: no repetir</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!reviewedUpload || loading || !!loadError || !!busy} onClick={() => acknowledgeUpload(false)}>No está adjunto: permitir reintento</button></div></section>}
    {form && <section className="pv-card an-editor" aria-labelledby="an-editor-title"><div className="pv-card-head"><div><div className="pv-overline">{form.id === null ? 'NUEVA NOTICIA' : `NOTICIA #${form.id}`}</div><h2 id="an-editor-title">{form.id === null ? 'Crear noticia o comunicado' : 'Editar noticia o comunicado'}</h2></div><button type="button" className="pv-icon-button" aria-label="Cerrar edición" disabled={!!busy} onClick={() => { setForm(null); setFiles([]); }}><X size={19} /></button></div>
      <form className="pv-form" onSubmit={save}><fieldset disabled={!!busy || (form.id === null && createUncertain)} className="an-fields"><label>Título<input required maxLength={200} value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} /></label><label>Fecha de la noticia<input type="date" required value={form.displayDate} onChange={e => setForm({ ...form, displayDate: e.target.value })} /><small>Se mostrará en la web y determinará el orden de las noticias.</small></label><label>Texto<textarea required rows={8} maxLength={100000} value={form.body} onChange={e => setForm({ ...form, body: e.target.value })} /></label>
      <div className="an-publication an-button-fields"><h3>Botón opcional</h3><p>Aparecerá después del texto. Para quitarlo, deja ambos campos vacíos.</p><label>Texto del botón<input maxLength={100} placeholder="Por ejemplo: Más información" value={form.buttonText} onChange={e => setForm({ ...form, buttonText: e.target.value })} /></label><label>Enlace del botón<input type="text" maxLength={2048} placeholder="https://... o /eventos" value={form.buttonUrl} onChange={e => setForm({ ...form, buttonUrl: e.target.value })} /></label></div>
      <div className="an-publication"><label className="an-publication-choice"><input type="checkbox" checked={form.archived} onChange={e => setForm({ ...form, archived: e.target.checked })} /><span><strong>Noticia antigua</strong><small>Solo se mostrará al pulsar «Ver noticias antiguas» en la sección pública.</small></span></label></div>
      <div className="an-publication"><label className="an-publication-choice"><input type="checkbox" checked={form.published} onChange={e => setForm({ ...form, published: e.target.checked })} /><span><strong>Publicar en la web pública</strong><small>{form.published ? 'Al guardar, cualquier visitante podrá ver la noticia y sus adjuntos.' : 'Sin marcar, se guardará como borrador privado.'}</small></span></label>{editing?.published && <p>Esta noticia ya es pública: los archivos añadidos pueden ser visibles inmediatamente.</p>}{form.published && !editing?.published && <p>Se guardará primero como borrador; solo se publicará después de subir todos los archivos seleccionados.</p>}</div>
      <div className="an-attachments"><h3>Archivos adjuntos</h3><p>Imágenes JPG, PNG o WebP, PDF y documentos habituales. Máximo 8 MiB por archivo. El servidor puede aplicar restricciones adicionales.</p>{editing && (editing.attachments.length ? <ul className="an-file-list">{editing.attachments.map(attachment => <li key={String(attachment.id)}><FileText size={19} /><div className="an-file-details"><strong>{attachment.name}</strong><small>{sizeText(attachment.size)}{attachment.mime ? ` · ${attachment.mime}` : ''}</small></div><div className="an-file-actions"><a className="pv-btn pv-btn--secondary pv-btn--small" href={attachmentPath(attachment.id)} target="_blank" rel="noopener noreferrer" aria-label={`Ver ${attachment.name}`}><Eye size={15} /> Ver</a><a className="pv-btn pv-btn--secondary pv-btn--small" href={attachmentPath(attachment.id)} download={attachment.name} aria-label={`Descargar ${attachment.name}`}><Download size={15} /> Descargar</a><button type="button" className="pv-btn pv-btn--secondary pv-btn--small an-danger" disabled={uncertainForEditing} onClick={() => void removeAttachment(editing, attachment)} aria-label={`Eliminar ${attachment.name}`}><Trash2 size={15} /> Eliminar</button></div></li>)}</ul> : <p>No hay adjuntos guardados.</p>)}
      <label className="an-file-picker"><Upload size={17} /> Añadir imágenes o archivos<input type="file" multiple accept={ACCEPT} onChange={chooseFiles} /></label>{files.length > 0 && <><strong className="an-pending-title">Pendientes de subir</strong><ul className="an-file-list">{files.map(entry => <li key={entry.key}><FileText size={19} /><div className="an-file-details"><strong>{entry.file.name}</strong><small>{sizeText(entry.file.size)}</small></div><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" onClick={() => setFiles(current => current.filter(file => file.key !== entry.key))} aria-label={`Quitar ${entry.file.name} de los pendientes`}><X size={15} /> Quitar</button></li>)}</ul></>}</div>
      <div className="pv-actions"><button type="submit" className="pv-btn pv-btn--primary" disabled={uncertainForEditing || (!!uploadUncertain && files.length > 0)}>{busy === 'save' ? 'Guardando…' : form.published ? 'Guardar y publicar' : 'Guardar borrador'}</button><button type="button" className="pv-btn pv-btn--secondary" onClick={() => { setForm(null); setFiles([]); }}>Cancelar</button></div></fieldset></form></section>}
    <section className="pv-card an-list" aria-labelledby="an-list-title"><div className="an-list-head"><div><div className="pv-overline">CONTENIDOS</div><h2 id="an-list-title">Noticias y comunicados</h2></div><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy || loading} onClick={() => void refresh().catch(() => {})}><RefreshCw size={15} /> Actualizar</button></div>
      {loading ? <p className="an-empty">Cargando noticias…</p> : loadError ? <div className="an-notice an-notice--error" role="alert">{loadError} <button type="button" className="an-inline-button" onClick={() => void refresh().catch(() => {})}>Reintentar</button></div> : !announcements.length ? <div className="an-empty"><Newspaper size={26} /><strong>Aún no hay noticias</strong><span>Las noticias y comunicados aparecerán aquí.</span></div> : <div className="an-items">{announcements.map(announcement => <article className="an-item" key={String(announcement.id)}><div className="an-item-heading"><div><span className={`an-status ${announcement.published ? 'an-status--published' : 'an-status--draft'}`}>{announcement.published ? 'Publicado · web pública' : 'Borrador · privado'}</span>{announcement.archived && <span className="an-status an-status--draft">Noticia antigua</span>}<h3>{announcement.title}</h3></div></div><p className="an-body">{announcement.body}</p><div className="an-meta"><span>Fecha: {announcement.displayDate.split('-').reverse().join('/')}</span><span>Actualizado: {dateText(announcement.updatedAt)}</span><span>{announcement.attachments.length} {announcement.attachments.length === 1 ? 'adjunto' : 'adjuntos'}</span></div><div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy} onClick={() => openEdit(announcement)}><Pencil size={15} /> Editar y gestionar adjuntos</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={!!busy || !!(uploadUncertain && sameId(uploadUncertain.announcementId, announcement.id))} onClick={() => void toggle(announcement)}>{announcement.published ? <LockKeyhole size={15} /> : <Eye size={15} />}{announcement.published ? 'Despublicar' : 'Publicar'}</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small an-danger" disabled={!!busy || !!(uploadUncertain && sameId(uploadUncertain.announcementId, announcement.id))} onClick={() => void removeAnnouncement(announcement)}><Trash2 size={15} /> Eliminar</button></div></article>)}</div>}
    </section>
  </div>;
}
