import { useState } from 'react';
import { EventImage } from './PublicEventDetail';

export async function uploadEventImage(eventId: string | number, userId: number, file: File) {
  if (file.size < 1 || file.size > 5 * 1024 * 1024) throw new Error('La imagen debe ocupar como máximo 5 MB.');
  const response = await fetch(`/api/admin/events/${encodeURIComponent(String(eventId))}/image`, {
    method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/octet-stream', 'X-Requested-With': 'XMLHttpRequest', 'X-Expected-User-Id': String(userId) }, body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true) throw new Error(data.error || 'No se pudo guardar la imagen.');
}
export default function AdminEventImage({ eventId, userId }: { eventId: string | number; userId: number }) {
  const [file, setFile] = useState<File | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const update = async (remove: boolean) => {
    if (remove && !window.confirm('¿Eliminar la imagen de este evento? El archivo se borrará del servidor.')) return;
    if (!remove && !file) { setMessage('Selecciona una imagen.'); return; }
    setBusy(true); setMessage('');
    try {
      if (remove) {
        const response = await fetch(`/api/admin/events/${encodeURIComponent(String(eventId))}/image`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-Expected-User-Id': String(userId), 'X-Requested-With': 'XMLHttpRequest' } });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok !== true) throw new Error(data.error || 'No se pudo eliminar la imagen.');
      } else await uploadEventImage(eventId, userId, file!);
      setFile(null); setVersion(v => v + 1); setMessage(remove ? 'Imagen eliminada.' : 'Imagen guardada.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'No se pudo modificar la imagen.'); }
    finally { setBusy(false); }
  };
  return <section className="pv-event-image-editor" aria-label="Imagen del evento">
    <h3>Imagen del evento</h3><p className="pv-note">Opcional. JPEG, PNG o WebP, hasta 5 MB. Se mostrará públicamente si el evento está publicado.</p>
    <EventImage key={version} src={`/api/admin/events/${encodeURIComponent(String(eventId))}/image?v=${version}`} className="pv-event-image-preview" />
    <label>Seleccionar imagen<input key={version} type="file" accept="image/jpeg,image/png,image/webp" onChange={e => setFile(e.target.files?.[0] || null)} /></label>
    <div className="pv-actions"><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy || !file} onClick={() => void update(false)}>Guardar o sustituir imagen</button><button type="button" className="pv-btn pv-btn--secondary pv-btn--small" disabled={busy} onClick={() => void update(true)}>Eliminar imagen</button></div>
    {message && <p role="status" className="pv-note">{message}</p>}
  </section>;
}
