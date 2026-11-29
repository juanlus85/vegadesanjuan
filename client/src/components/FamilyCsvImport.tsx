import { useLayoutEffect, useRef, useState } from 'react';

// Integración: montar dentro del área administrativa como <FamilyCsvImport userId={user.id} />.
type Duplicate = { type: string; row?: number; familyId?: string | null };
type Row = { row: number; status: 'valid' | 'review' | 'error'; errors: string[]; review: string[]; warnings: string[]; duplicates: Duplicate[]; values: Record<string, string> };
type Receipt = { ok: boolean; requestId: string; identity: { userId: number }; imported?: { row: number; familyId: string }[]; code?: string; error?: string; duplicates?: { row: number; matches: Duplicate[] }[] };
const CSV_MAX = 64 * 1024, JSON_MAX = 120 * 1024, endpoint = '/api/admin/family-import';
const validId = (id: number) => Number.isSafeInteger(id) && id > 0;
const validRequestId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const storageKey = (userId: number) => `family-csv-import-pending-${userId}`;
type PendingReference = { requestId: string; payloadHash: string };
function readPending(userId: number): PendingReference | null {
  const text = localStorage.getItem(storageKey(userId));
  if (!text) return null;
  if (validRequestId(text)) return { requestId: text, payloadHash: '' }; // referencia de una versión anterior
  const value = JSON.parse(text);
  if (!value || !validRequestId(value.requestId) || typeof value.payloadHash !== 'string' || (value.payloadHash && !/^[0-9a-f]{64}$/.test(value.payloadHash))) throw new Error('Referencia pendiente no verificable.');
  return value;
}
function savePending(userId: number, value: PendingReference) {
  const existing = readPending(userId);
  if (existing && (existing.requestId !== value.requestId || (existing.payloadHash && existing.payloadHash !== value.payloadHash))) throw new Error('Hay otra importación pendiente en este navegador. Recarga y consulta su referencia.');
  localStorage.setItem(storageKey(userId), JSON.stringify(value));
  const saved = readPending(userId);
  if (!saved || saved.requestId !== value.requestId || saved.payloadHash !== value.payloadHash) throw new Error('No se pudo conservar la referencia de recuperación.');
}
async function payloadDigest(userId: number, csv: string, delimiter: string, rows: number[]) {
  const bytes = new TextEncoder().encode(JSON.stringify([userId, csv, delimiter, rows]));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
}
function isStrings(value: unknown): value is string[] { return Array.isArray(value) && value.every(item => typeof item === 'string'); }
function parseRows(data: unknown, userId: number): Row[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Respuesta de previsualización no válida.');
  const result = data as { ok?: unknown; identity?: { userId?: unknown }; importEnabled?: unknown; rows?: unknown };
  if (result.ok !== true || result.identity?.userId !== userId || result.importEnabled !== true || !Array.isArray(result.rows) || result.rows.length > 50) throw new Error('Respuesta de previsualización no válida.');
  for (const row of result.rows) {
    if (!row || typeof row !== 'object' || !Number.isInteger(row.row) || row.row < 2 || !['valid', 'review', 'error'].includes(row.status) ||
        !isStrings(row.errors) || !isStrings(row.review) || !isStrings(row.warnings) || !Array.isArray(row.duplicates) ||
        !row.duplicates.every((item: unknown) => item && typeof item === 'object' && typeof (item as Duplicate).type === 'string') ||
        !row.values || typeof row.values !== 'object' || Array.isArray(row.values) || !Object.values(row.values).every(value => typeof value === 'string')) throw new Error('Respuesta de previsualización no válida.');
  }
  return result.rows as Row[];
}
function parseReceipt(data: unknown, userId: number, requestId: string): Receipt | null {
  if (!data || typeof data !== 'object') return null;
  const r = data as Receipt;
  if (r.requestId !== requestId || r.identity?.userId !== userId) return null;
  if (r.ok === true && Array.isArray(r.imported) && r.imported.length > 0 && r.imported.length <= 50 && r.imported.every(x => Number.isInteger(x.row) && typeof x.familyId === 'string' && /^[1-9][0-9]*$/.test(x.familyId))) return r;
  if (r.ok === false && r.code === 'FAMILY_IMPORT_DUPLICATES' && Array.isArray(r.duplicates) && r.duplicates.every(x => Number.isInteger(x.row) && Array.isArray(x.matches) && x.matches.every(d => d && typeof d.type === 'string'))) return r;
  if (r.ok === false && ['FAMILY_IMPORT_INVALID_ROWS', 'FAMILY_IMPORT_INVALID_CSV', 'FAMILY_IMPORT_INVALID_SELECTION'].includes(r.code || '') && typeof r.error === 'string' && r.error.length <= 500) return r;
  return null;
}
function duplicateText(item: Duplicate) {
  switch (item.type) {
    case 'correo_csv': return `Posible correo repetido en la fila ${item.row}.`;
    case 'vivienda_nombre_csv': return `Posible vivienda y nombre repetidos en la fila ${item.row}.`;
    case 'clave_fuente_csv': return `Clave de fuente repetida en la fila ${item.row}.`;
    case 'clave_fuente_bd': return `Clave de fuente ya importada para la familia #${item.familyId}.`;
    case 'correo_bd': return item.familyId ? `Posible correo de la familia #${item.familyId}.` : 'Posible correo de una cuenta sin familia.';
    case 'vivienda_nombre_bd': return `Posible vivienda y nombre de la familia #${item.familyId}.`;
    case 'resultados_truncados': return 'Hay más coincidencias que las mostradas; revisa la base de datos.';
    default: return 'Coincidencia posible; revisa la base de datos.';
  }
}
export default function FamilyCsvImport({ userId }: { userId: number }) {
  const [file, setFile] = useState<File | null>(null), [delimiter, setDelimiter] = useState(';');
  const [rows, setRows] = useState<Row[] | null>(null), [csvText, setCsvText] = useState('');
  const [selected, setSelected] = useState<number[]>([]), [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(''), [pendingHash, setPendingHash] = useState(''), [reference, setReference] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const request = useRef<AbortController | null>(null), generation = useRef(0);
  useLayoutEffect(() => {
    generation.current++; request.current?.abort(); request.current = null;
    setRows(null); setCsvText(''); setSelected([]); setConfirmed(false); setFile(null); setBusy(false); setError(''); setReceipt(null);
    try {
      const stored = readPending(userId);
      setPending(stored?.requestId || ''); setPendingHash(stored?.payloadHash || ''); setReference(stored?.requestId || '');
    } catch { setPending(''); setPendingHash(''); setReference(''); setError('No se pudo verificar la referencia guardada; no se enviará ningún lote.'); }
    return () => { generation.current++; request.current?.abort(); request.current = null; };
  }, [userId]);
  const resetPreview = () => { generation.current++; request.current?.abort(); request.current = null; setRows(null); setCsvText(''); setSelected([]); setConfirmed(false); setError(''); setBusy(false); setReceipt(null); };
  async function verifySession(signal: AbortSignal) {
    const response = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
    if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('La sesión no se pudo confirmar. Recarga la página.');
    const data = await response.json();
    if (data?.ok !== true || data?.user?.id !== userId || data?.user?.role !== 'admin') throw new Error('La sesión ha cambiado. Recarga la página.');
  }
  async function readJson(response: Response) {
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('Respuesta no verificable.');
    return response.json();
  }
  async function run(kind: 'template' | 'preview' | 'import' | 'result') {
    if (!validId(userId) || request.current || (kind === 'preview' && !file)) return;
    if (kind === 'import' && (!rows || !csvText || !selected.length || !confirmed)) return;
    const queryId = kind === 'result' ? reference.trim() : pending;
    if (kind === 'result' && !validRequestId(queryId)) { setError('Indica una referencia UUID válida.'); return; }
    const controller = new AbortController(), currentGeneration = generation.current;
    request.current = controller; setBusy(true); setError('');
    const current = () => !controller.signal.aborted && generation.current === currentGeneration;
    let sentId = '', timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const headers: Record<string, string> = { 'X-Expected-User-Id': String(userId) };
      let payload: string | undefined, path = kind === 'result' ? `result/${encodeURIComponent(queryId)}` : kind;
      if (kind === 'preview') {
        if (!file || file.size > CSV_MAX) throw new Error('El CSV supera 64 KiB. Divide el archivo antes de previsualizarlo.');
        let text: string;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
        catch { throw new Error('El archivo no es UTF-8 válido. En Excel, guarda como CSV UTF-8.'); }
        if (!current()) return;
        payload = JSON.stringify({ csv: text, delimiter });
        if (new TextEncoder().encode(payload).byteLength > JSON_MAX) throw new Error('El JSON resultante supera 120 KiB; divide el CSV.');
        headers['Content-Type'] = 'application/json';
      }
      if (kind === 'import') {
        await verifySession(controller.signal); if (!current()) return;
        const id = pending || crypto.randomUUID();
        if (!validRequestId(id)) throw new Error('No se pudo crear una referencia UUID segura.');
        const chosen = [...selected].sort((a, b) => a - b);
        const digest = await payloadDigest(userId, csvText, delimiter, chosen); if (!current()) return;
        if (pending && !pendingHash) throw new Error('No se conserva la huella del lote original; consulta el recibo y solicita revisión antes de repetirlo.');
        if (pending && pendingHash !== digest) throw new Error('El CSV, el separador o las filas no coinciden con el lote pendiente. Usa exactamente los datos originales.');
        payload = JSON.stringify({ csv: csvText, delimiter, requestId: id, rows: chosen, confirm: true });
        if (new TextEncoder().encode(payload).byteLength > JSON_MAX) throw new Error('El JSON resultante supera 120 KiB; divide el CSV.');
        // Solo UUID y huella: no persistimos el CSV ni la selección.
        try { savePending(userId, { requestId: id, payloadHash: digest }); }
        catch (e) { throw new Error(e instanceof Error && e.message ? e.message : 'No se pudo conservar la referencia de recuperación; no se ha enviado el lote.'); }
        setPending(id); setPendingHash(digest); setReference(id); sentId = id; headers['Content-Type'] = 'application/json';
        timer = setTimeout(() => controller.abort(), 30000);
      }
      if (kind === 'result' && !pending) {
        // Una referencia introducida manualmente también debe sobrevivir a un
        // 404 o una pérdida de red antes de permitir cualquier reintento.
        try { savePending(userId, { requestId: queryId, payloadHash: '' }); }
        catch { throw new Error('No se pudo conservar la referencia de recuperación.'); }
        setPending(queryId);
      }
      const response = await fetch(`${endpoint}/${path}`, { method: ['preview', 'import'].includes(kind) ? 'POST' : 'GET', headers, body: payload,
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal });
      if (!current()) return;
      if (kind === 'template') {
        if (!response.ok || !/^text\/csv(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('No se pudo comprobar la plantilla.');
        const blob = await response.blob(); await verifySession(controller.signal); if (!current()) return;
        const url = URL.createObjectURL(blob); const anchor = document.createElement('a');
        anchor.href = url; anchor.download = 'plantilla-familias.csv'; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else if (kind === 'preview') {
        const data = await readJson(response);
        if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : 'No se pudo previsualizar.');
        const parsed = parseRows(data, userId); await verifySession(controller.signal); if (!current()) return;
        setRows(parsed); setCsvText(JSON.parse(payload!).csv); setSelected([]); setConfirmed(false); setReceipt(null);
      } else {
        const id = kind === 'import' ? sentId : queryId, data = await readJson(response);
        await verifySession(controller.signal); if (!current()) return;
        const parsed = parseReceipt(data, userId, id);
        if (parsed) {
          setReceipt(parsed); setConfirmed(false);
          if (pending === id || sentId === id || (kind === 'result' && !pending)) { try { localStorage.removeItem(storageKey(userId)); } catch {} setPending(''); setPendingHash(''); }
          setReference(id);
          if (parsed.ok) { setRows(null); setCsvText(''); setSelected([]); }
        } else {
          const message = typeof data?.error === 'string' && data.error.length <= 500 ? data.error : 'Resultado no verificable.';
          throw new Error(`${message} Conserva la referencia ${id}; un recibo ausente no demuestra que el lote no se haya guardado.`);
        }
      }
    } catch (e) {
      // Un timeout/abort no demuestra fallo del COMMIT. La referencia ya está guardada.
      if (generation.current === currentGeneration) {
        const message = e instanceof Error && e.message && e.name !== 'AbortError' ? e.message : 'No se pudo confirmar el resultado.';
        setError(sentId ? `${message} Resultado posiblemente incierto. Consulta ${sentId} y no envíes una clave nueva.` : message);
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (request.current === controller) request.current = null;
      if (generation.current === currentGeneration) setBusy(false);
    }
  }
  if (!validId(userId)) return <p role="alert">No hay una identidad administradora válida.</p>;
  return <section aria-labelledby="family-csv-title">
    <h2 id="family-csv-title">Importar familias existentes por CSV</h2>
    <p>Solo se importarán las filas completas y válidas seleccionadas. El lote es íntegro: ante cualquier posible duplicado no se importa ninguna familia seleccionada. Se crean familias pendientes, sin cuentas, consentimiento, cuotas, pagos ni situación histórica de 2025; la preferencia declarada no activa pagos.</p>
    <p><strong>Limitación:</strong> las búsquedas de duplicados son orientativas; otras rutas pueden crear una familia concurrentemente entre la comprobación y la escritura. Una clave externa estable por fuente ayuda a impedir reimportaciones de esta herramienta, pero no protege frente a esas otras rutas.</p>
    <p>Una familia por fila; máximo 50, 64 KiB de CSV y 120 KiB de JSON. Usa CSV UTF-8 con comas o punto y coma y elige el separador real. Se aceptan fechas AAAA-MM-DD o DD/MM/AAAA, reales y no futuras. Fuente es obligatoria; clave_fuente es opcional y debe ser estable y única dentro de esa fuente. Si falta información obligatoria, se explica en la previsualización; no se inventa. Los nombres y fechas conocidos de los hijos se guardan.</p>
    <p>«Otras personas» admite JSON con nombre y relacion, y fecha_nacimiento opcional. No incluyas datos sensibles en comentarios y facilita datos personales solo si estás autorizado. Gestiona el archivo de forma privada.</p>
    {pending && <p role="status"><strong>Resultado pendiente o incierto: {pending}.</strong> Consulta el recibo. Si no aparece, no significa que no se haya guardado. Para reintentar usa exactamente el mismo CSV, separador y filas: se enviará la misma referencia, nunca una nueva. {!pendingHash && 'No se dispone de la huella original: solo se puede consultar el resultado o solicitar revisión.'}</p>}
    <button type="button" className="pv-btn pv-btn--secondary" disabled={busy} onClick={() => void run('template')}>Descargar plantilla vacía</button>
    <div><label>Archivo CSV <input key={userId} type="file" accept=".csv,text/csv" disabled={busy} onChange={event => { resetPreview(); setFile(event.target.files?.[0] || null); }} /></label></div>
    <div><label>Separador <select value={delimiter} disabled={busy} onChange={event => { resetPreview(); setDelimiter(event.target.value); }}><option value=";">Punto y coma (;)</option><option value=",">Coma (,)</option></select></label></div>
    <button type="button" className="pv-btn pv-btn--primary" disabled={busy || !file} onClick={() => void run('preview')}>{busy ? 'Procesando…' : 'Previsualizar sin guardar'}</button>
    {error && <p role="alert">{error}</p>}
    <section aria-label="Recuperar recibo"><h3>Consultar resultado por referencia</h3>
      <label>Referencia UUID <input value={reference} disabled={busy} onChange={event => setReference(event.target.value.trim().toLowerCase())} /></label>{' '}
      <button type="button" disabled={busy || !validRequestId(reference)} onClick={() => void run('result')}>Consultar recibo</button>
    </section>
    {receipt && <section aria-label="Resultado de la importación"><p role="status">Referencia {receipt.requestId}: {receipt.ok ? `${receipt.imported?.length} familias importadas en estado pendiente.` : receipt.code === 'FAMILY_IMPORT_DUPLICATES' ? 'Lote rechazado por posibles duplicados; no se ha importado ninguna familia.' : `${receipt.error} No se ha importado ninguna familia.`}</p>
      {receipt.imported && <ul>{receipt.imported.map(item => <li key={item.row}>Fila {item.row}: familia #{item.familyId}</li>)}</ul>}
      {receipt.duplicates && <ul>{receipt.duplicates.map(item => <li key={item.row}>Fila {item.row}: {item.matches.map(duplicateText).join(' ')}</li>)}</ul>}
    </section>}
    {rows && <section aria-label="Resultado de la previsualización"><p role="status">{rows.length} filas analizadas; {selected.length} seleccionadas. No se ha escrito ningún dato en la previsualización.</p>
      {rows.map(row => <article key={row.row} style={{ borderTop: '1px solid #ccc', padding: '0.75rem 0', overflowWrap: 'anywhere' }}>
        <h3>Fila {row.row}: {row.status === 'valid' ? 'válida' : row.status === 'review' ? 'pendiente de datos' : 'errores'}</h3>
        <label><input type="checkbox" disabled={busy || row.status !== 'valid'} checked={selected.includes(row.row)} onChange={event => { setSelected(event.target.checked ? [...selected, row.row].sort((a, b) => a - b) : selected.filter(n => n !== row.row)); setConfirmed(false); }} /> Seleccionar fila {row.row}</label>
        {[...row.errors, ...row.review, ...row.warnings, ...row.duplicates.map(duplicateText)].length > 0 && <ul>{[...row.errors, ...row.review, ...row.warnings, ...row.duplicates.map(duplicateText)].map((message, i) => <li key={i}>{message}</li>)}</ul>}
        <details><summary>Ver datos de la fila</summary><dl>{Object.entries(row.values).map(([key, value]) => <div key={key}><dt>{key}</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{value || 'No indicado'}</dd></div>)}</dl></details>
      </article>)}
      <p>Resumen: {selected.length} familias seleccionadas, filas {selected.join(', ') || 'ninguna'}. Las filas incompletas o con errores no se importarán.</p>
      <label><input type="checkbox" disabled={busy || !selected.length} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> Confirmo la importación de estas filas y he revisado las posibles coincidencias.</label>{' '}
      <button type="button" className="pv-btn pv-btn--primary" disabled={busy || !selected.length || !confirmed} onClick={() => void run('import')}>{pending ? 'Reintentar con la misma referencia' : 'Confirmar importación'}</button>
    </section>}
  </section>;
}
