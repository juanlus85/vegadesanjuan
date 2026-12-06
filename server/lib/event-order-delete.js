import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, positiveId, transaction } from './stripe.js';
import { proofStorageMode, MAX_PROOF_BYTES } from '../routes/transfer-proofs.js';

// Solo reservas MANUALES sin pagos/referencias/Stripe. No se borra ninguna
// referencia bancaria: el registro existente protege frente a cobros duplicados.
// Todos los escritores deben usar las mismas barreras InnoDB y el mismo código.
const tables = {
  events: 'id', families: 'id', users: 'id,role,active',
  ticket_orders: 'id,event_id,family_id,status,stripe_session_id,expires_at',
  event_manual_orders: 'order_id,family_id,request_key',
  event_manual_payment_details: 'order_id', event_ticket_order_details: 'order_id',
  event_ticket_deliveries: 'order_id', event_notice_outbox: 'id,order_id,state',
  event_card_attempts: 'order_id', event_card_webhook_events: 'order_id',
  payments: 'id,ticket_order_id', manual_bank_references: 'reference_hash,target_type,target_id',
  transfer_proofs: 'id,family_id,stored_name,size_bytes',
  transfer_proof_payment_links: 'proof_id,family_id,charge_id,ticket_order_id',
  transfer_proof_data: 'proof_id', transfer_proof_purges: 'proof_id,stored_name,family_id,size_bytes,storage,status',
  audit_log: 'user_id,action,entity_type,entity_id,details',
};
const touched = ['ticket_orders', 'event_manual_orders', 'event_manual_payment_details', 'event_ticket_order_details',
  'event_ticket_deliveries', 'event_notice_outbox', 'transfer_proofs', 'transfer_proof_payment_links',
  'transfer_proof_data', 'transfer_proof_purges', 'audit_log'];
const knownChildren = new Set([
  'ticket_orders:event_manual_orders:order_id', 'ticket_orders:event_manual_payment_details:order_id',
  'ticket_orders:event_ticket_order_details:order_id', 'ticket_orders:event_ticket_deliveries:order_id',
  'ticket_orders:event_notice_outbox:order_id', 'ticket_orders:event_card_attempts:order_id',
  'ticket_orders:event_card_webhook_events:order_id', 'ticket_orders:payments:ticket_order_id',
  'ticket_orders:transfer_proof_payment_links:ticket_order_id',
  'ticket_orders:transfer_proof_payment_links:family_id',
  'transfer_proofs:transfer_proof_data:proof_id', 'transfer_proofs:transfer_proof_payment_links:proof_id',
  'transfer_proofs:transfer_proof_payment_links:family_id',
]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex = /^[a-f0-9]{64}$/;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const schemaError = () => new HttpError(503, 'El esquema o los bloqueos necesarios para borrar requieren revisión; no se ha confirmado el borrado.');
const conflict = message => new HttpError(409, message);
const same = (a, b) => String(a) === String(b);

// No conserva la clave, el ID del pedido, el evento ni el contenido de la
// reserva. Es un marcador seudónimo de seguridad para que una petición antigua
// no vuelva a crear la reserva tras eliminar su clave de idempotencia.
export function retiredOrderKey(familyId, requestKey) {
  return createHash('sha256').update(`event-manual-retired-v1:${familyId}:${requestKey}`, 'utf8').digest('hex');
}
export async function assertNotRetiredOrderKey(conn, familyId, requestKey) {
  const [rows] = await conn.execute("SELECT id FROM audit_log WHERE action='event_order_request_retired' AND entity_type='ticket_order_request' AND entity_id=? LIMIT 1", [retiredOrderKey(familyId, requestKey)]);
  if (rows.length) throw conflict('Esta clave corresponde a una reserva eliminada. No reenvíes la solicitud anterior; crea una nueva intención si procede.');
}

async function schemaGate(conn) {
  try {
    // LIMIT 0 mantiene los bloqueos de metadatos hasta el fin de la transacción.
    for (const [name, columns] of Object.entries(tables)) await conn.execute(`SELECT ${columns} FROM ${name} LIMIT 0`);
    const names = Object.keys(tables);
    const [engines] = await conn.execute(`SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${names.map(() => '?').join(',')})`, names);
    if (names.some(n => engines.filter(r => r.TABLE_NAME === n && r.TABLE_TYPE === 'BASE TABLE' && String(r.ENGINE).toLowerCase() === 'innodb').length !== 1)) throw new Error();
    const [indexes] = await conn.execute("SELECT TABLE_NAME,INDEX_NAME,COLUMN_NAME,SEQ_IN_INDEX,NON_UNIQUE,SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ticket_orders','transfer_proofs','transfer_proof_payment_links','transfer_proof_data','transfer_proof_purges') ORDER BY TABLE_NAME,INDEX_NAME,SEQ_IN_INDEX");
    for (const [table, columns] of [['ticket_orders',['id']], ['transfer_proofs',['id']], ['transfer_proofs',['stored_name']],
      ['transfer_proof_payment_links',['proof_id']], ['transfer_proof_data',['proof_id']], ['transfer_proof_purges',['proof_id']], ['transfer_proof_purges',['stored_name']]]) {
      const groups = new Map();
      for (const r of indexes.filter(r => r.TABLE_NAME === table)) {
        if (!groups.has(r.INDEX_NAME)) groups.set(r.INDEX_NAME, []);
        groups.get(r.INDEX_NAME).push(r);
      }
      if (![...groups.values()].some(rows => rows.length === columns.length && rows.every((r, i) => r.COLUMN_NAME === columns[i] && Number(r.SEQ_IN_INDEX) === i + 1 && Number(r.NON_UNIQUE) === 0 && r.SUB_PART == null))) throw new Error();
    }
    const [refs] = await conn.execute("SELECT TABLE_NAME,COLUMN_NAME,REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IN ('ticket_orders','transfer_proofs','event_manual_orders','event_manual_payment_details','event_ticket_order_details','event_ticket_deliveries','event_notice_outbox','transfer_proof_payment_links','transfer_proof_data','transfer_proof_purges')");
    if (refs.some(r => !knownChildren.has(`${r.REFERENCED_TABLE_NAME}:${r.TABLE_NAME}:${r.COLUMN_NAME}`))) throw new Error();
    const [triggers] = await conn.execute(`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${touched.map(() => '?').join(',')})`, touched);
    if (triggers.length) throw new Error();
  } catch { throw schemaError(); }
}

async function lockAndInspect(conn, { eventId, orderId, adminId, checkAdmin }) {
  await schemaGate(conn);
  const [events] = await conn.execute('SELECT id FROM events WHERE id=? FOR UPDATE', [eventId]);
  if (events.length !== 1) throw new HttpError(404, 'Evento no encontrado.');
  const [owners] = await conn.execute('SELECT family_id FROM ticket_orders WHERE id=? AND event_id=?', [orderId, eventId]);
  if (owners.length !== 1) throw new HttpError(404, 'Pedido no encontrado. Si ya se solicitó el borrado, consulta su estado antes de repetir.');
  const familyId = positiveId(owners[0].family_id);
  const [families] = await conn.execute('SELECT id FROM families WHERE id=? FOR UPDATE', [familyId]);
  if (families.length !== 1) throw conflict('La familia del pedido requiere revisión.');
  await checkAdmin(conn, adminId);
  const [orders] = await conn.execute('SELECT id,event_id,family_id,status,stripe_session_id,expires_at FROM ticket_orders WHERE id=? AND event_id=? FOR UPDATE', [orderId, eventId]);
  const order = orders[0];
  if (orders.length !== 1 || !same(order.family_id, familyId) || !same(order.event_id, eventId)) throw conflict('El pedido cambió durante la operación.');
  const [manual] = await conn.execute('SELECT order_id,family_id,request_key FROM event_manual_orders WHERE order_id=? FOR UPDATE', [orderId]);
  if (manual.length !== 1 || !same(manual[0].family_id, familyId) || !uuid.test(manual[0].request_key || '') ||
      !['pending','cancelled'].includes(order.status) || order.stripe_session_id != null || order.expires_at != null) {
    throw conflict('Solo se pueden borrar pedidos manuales pendientes o cancelados sin actividad de tarjeta; los demás requieren revisión.');
  }
  const [attempts] = await conn.execute('SELECT order_id FROM event_card_attempts WHERE order_id=? FOR UPDATE', [orderId]);
  const [webhooks] = await conn.execute('SELECT event_id FROM event_card_webhook_events WHERE order_id=? FOR UPDATE', [orderId]);
  const [payments] = await conn.execute('SELECT id FROM payments WHERE ticket_order_id=? FOR UPDATE', [orderId]);
  const [references] = await conn.execute("SELECT reference_hash FROM manual_bank_references WHERE target_type='ticket_order' AND target_id=? FOR UPDATE", [orderId]);
  if (attempts.length || webhooks.length || payments.length || references.length) {
    throw conflict('El pedido tiene pagos, referencias bancarias o actividad Stripe. No se puede borrar sin revisión de conciliación; no se ha hecho ningún reembolso.');
  }
  const [notices] = await conn.execute('SELECT id,state,event_id,family_id FROM event_notice_outbox WHERE order_id=? FOR UPDATE', [orderId]);
  if (notices.some(n => !same(n.event_id,eventId) || !same(n.family_id,familyId) || !['queued','accepted','rejected','needs_review','superseded'].includes(n.state))) {
    throw conflict('Hay un aviso de correo en curso o de resultado incierto, o datos compartidos; espera y solicita revisión.');
  }
  const [links] = await conn.execute('SELECT proof_id,family_id,charge_id,ticket_order_id FROM transfer_proof_payment_links WHERE ticket_order_id=? FOR UPDATE', [orderId]);
  if (links.length > 50) throw conflict('Hay demasiados justificantes o datos inconsistentes; solicita revisión.');
  const proofs = [];
  for (const link of links) {
    if (!uuid.test(link.proof_id || '') || !same(link.family_id,familyId) || link.charge_id != null || !same(link.ticket_order_id,orderId)) throw conflict('Un justificante parece compartido o inconsistente; solicita revisión.');
    const [allLinks] = await conn.execute('SELECT proof_id,family_id,charge_id,ticket_order_id FROM transfer_proof_payment_links WHERE proof_id=? FOR UPDATE', [link.proof_id]);
    const [rows] = await conn.execute('SELECT id,family_id,stored_name,size_bytes FROM transfer_proofs WHERE id=? FOR UPDATE', [link.proof_id]);
    const p = rows[0];
    if (allLinks.length !== 1 || rows.length !== 1 || !same(p.family_id,familyId) || !hex.test(p.stored_name || '') ||
        !Number.isSafeInteger(Number(p.size_bytes)) || Number(p.size_bytes) < 1 || Number(p.size_bytes) > MAX_PROOF_BYTES) throw conflict('Un justificante parece compartido o inconsistente; solicita revisión.');
    const [journal] = await conn.execute('SELECT proof_id,stored_name,family_id,size_bytes,storage,status FROM transfer_proof_purges WHERE proof_id=? FOR UPDATE', [p.id]);
    const [data] = await conn.execute('SELECT proof_id FROM transfer_proof_data WHERE proof_id=? FOR UPDATE', [p.id]);
    const mode = proofStorageMode();
    if (journal.length > 1 || (journal.length && (journal[0].status !== 'pending' || mode !== 'filesystem' || journal[0].storage !== mode ||
        journal[0].stored_name !== p.stored_name || !same(journal[0].family_id,familyId) || !same(journal[0].size_bytes,p.size_bytes))) ||
        (mode === 'mysql' ? data.length !== 1 : data.length !== 0)) throw conflict('El almacenamiento o la purga del justificante requiere revisión.');
    proofs.push({ ...p, pending: journal.length === 1, mode });
  }
  return { familyId, order, requestKey: manual[0].request_key, proofs };
}

async function unlinkAndFinish(pool, proof, familyId, orderId) {
  let conn, begun = false, committing = false, dir, file;
  try {
    conn = await pool.getConnection(); await conn.beginTransaction(); begun = true;
    const [families] = await conn.execute('SELECT id FROM families WHERE id=? FOR UPDATE', [familyId]);
    if (families.length !== 1) throw new Error();
    const [entries] = await conn.execute('SELECT proof_id,stored_name,family_id,size_bytes,storage,status FROM transfer_proof_purges WHERE proof_id=? FOR UPDATE', [proof.id]);
    const entry = entries[0];
    if (entries.length !== 1 || !same(entry.family_id,familyId) || entry.storage !== 'filesystem') throw new Error();
    if (entry.status === 'done') { await conn.rollback(); conn.release(); conn = null; return true; }
    if (entry.status !== 'pending' || !hex.test(entry.stored_name || '') || entry.stored_name !== proof.stored_name) throw new Error();
    const [rows] = await conn.execute('SELECT id,family_id,stored_name,size_bytes FROM transfer_proofs WHERE id=? FOR UPDATE', [proof.id]);
    const [links] = await conn.execute('SELECT proof_id,family_id,charge_id,ticket_order_id FROM transfer_proof_payment_links WHERE proof_id=? FOR UPDATE', [proof.id]);
    const [data] = await conn.execute('SELECT proof_id FROM transfer_proof_data WHERE proof_id=? FOR UPDATE', [proof.id]);
    if (rows.length !== 1 || !same(rows[0].family_id,familyId) || rows[0].stored_name !== entry.stored_name || !same(rows[0].size_bytes,entry.size_bytes) ||
        links.length !== 1 || !same(links[0].family_id,familyId) || links[0].charge_id != null || !same(links[0].ticket_order_id,orderId) || data.length) throw new Error();
    // Cartero comparte directorio pero no el índice UNIQUE. No purgar mientras
    // puedan existir escritores públicos, ni si otro archivo usa este nombre.
    // Es un requisito operativo para TODAS las instancias, no solo esta.
    if (process.env.PUBLIC_CARTERO_UPLOADS_ENABLED === 'true') throw new Error();
    const [publicTables] = await conn.execute("SELECT TABLE_NAME,TABLE_TYPE,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='public_event_proofs'");
    if (publicTables.length) {
      if (publicTables.length !== 1 || publicTables[0].TABLE_TYPE !== 'BASE TABLE' || String(publicTables[0].ENGINE).toLowerCase() !== 'innodb') throw new Error();
      const [other] = await conn.execute('SELECT order_id FROM public_event_proofs WHERE stored_name=? FOR UPDATE', [entry.stored_name]);
      if (other.length) throw new Error();
    }
    const configured = process.env.UPLOADS_DIR;
    if (!configured || !path.isAbsolute(configured)) throw new Error();
    const resolved = path.resolve(configured), canonical = await fs.realpath(resolved), repository = await fs.realpath(root);
    const relative = path.relative(repository, canonical);
    if (canonical !== resolved || relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw new Error();
    dir = await fs.open(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const stat = await dir.stat(), anchored = `/proc/self/fd/${dir.fd}`;
    if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || await fs.realpath(anchored) !== canonical) throw new Error();
    const filename = `${anchored}/${entry.stored_name}`;
    try { file = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (file) {
      const s = await file.stat();
      if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && s.uid !== process.getuid())) throw new Error();
      await fs.unlink(filename); await file.close(); file = null;
    }
    await dir.sync();
    const [unlinked] = await conn.execute('DELETE FROM transfer_proof_payment_links WHERE proof_id=? AND family_id=? AND ticket_order_id=? AND charge_id IS NULL', [proof.id,familyId,orderId]);
    const [deleted] = await conn.execute('DELETE FROM transfer_proofs WHERE id=? AND family_id=?', [proof.id,familyId]);
    const [updated] = await conn.execute("UPDATE transfer_proof_purges SET status='done',completed_at=UTC_TIMESTAMP() WHERE proof_id=? AND family_id=? AND status='pending'", [proof.id,familyId]);
    if (unlinked.affectedRows !== 1 || deleted.affectedRows !== 1 || updated.affectedRows !== 1) throw new Error();
    committing = true; await conn.commit(); conn.release(); conn = null;
    return true;
  } catch {
    if (conn) {
      if (committing || !begun) conn.destroy();
      else { try { await conn.rollback(); conn.release(); } catch { conn.destroy(); } }
    }
    return false;
  } finally {
    if (file) await file.close().catch(() => {});
    if (dir) await dir.close().catch(() => {});
  }
}

async function deleteOrStage(conn, context) {
  const { eventId, orderId, adminId } = context;
  const { familyId, order, requestKey, proofs } = await lockAndInspect(conn, context);
  const disk = proofs.filter(p => p.mode === 'filesystem');
  if (disk.length) {
    if (process.env.PUBLIC_CARTERO_UPLOADS_ENABLED === 'true') throw conflict('Los justificantes comparten directorio con subidas públicas activas; desactívalas en todas las instancias y solicita revisión antes de borrar.');
    for (const p of disk) if (!p.pending) {
      const [inserted] = await conn.execute("INSERT INTO transfer_proof_purges (stored_name,proof_id,family_id,size_bytes,storage,status,completed_at) VALUES (?,?,?,?,'filesystem','pending',NULL)", [p.stored_name,p.id,familyId,p.size_bytes]);
      if (inserted.affectedRows !== 1) throw schemaError();
    }
    // La cancelación provisional impide más subidas/confirmaciones y libera
    // plazas mientras el journal durable garantiza la recuperación en disco.
    if (order.status === 'pending') {
      const [changed] = await conn.execute("UPDATE ticket_orders SET status='cancelled' WHERE id=? AND status='pending'", [orderId]);
      if (changed.affectedRows !== 1) throw schemaError();
    }
    return { stage: true, familyId, proofs: disk };
  }
  for (const p of proofs) {
    const [inserted] = await conn.execute("INSERT INTO transfer_proof_purges (stored_name,proof_id,family_id,size_bytes,storage,status,completed_at) VALUES (?,?,?,?,'mysql','done',UTC_TIMESTAMP())", [p.stored_name,p.id,familyId,p.size_bytes]);
    const [link] = await conn.execute('DELETE FROM transfer_proof_payment_links WHERE proof_id=? AND family_id=? AND ticket_order_id=? AND charge_id IS NULL', [p.id,familyId,orderId]);
    const [data] = await conn.execute('DELETE FROM transfer_proof_data WHERE proof_id=?', [p.id]);
    const [metadata] = await conn.execute('DELETE FROM transfer_proofs WHERE id=? AND family_id=?', [p.id,familyId]);
    if ([inserted,link,data,metadata].some(r => r.affectedRows !== 1)) throw schemaError();
  }
  await conn.execute('DELETE FROM event_notice_outbox WHERE order_id=?', [orderId]);
  await conn.execute('DELETE FROM event_ticket_deliveries WHERE order_id=?', [orderId]);
  await conn.execute('DELETE FROM event_ticket_order_details WHERE order_id=?', [orderId]);
  await conn.execute('DELETE FROM event_manual_payment_details WHERE order_id=?', [orderId]);
  const [manual] = await conn.execute('DELETE FROM event_manual_orders WHERE order_id=? AND family_id=?', [orderId,familyId]);
  const [deleted] = await conn.execute('DELETE FROM ticket_orders WHERE id=? AND event_id=? AND family_id=?', [orderId,eventId,familyId]);
  if (manual.affectedRows !== 1 || deleted.affectedRows !== 1) throw schemaError();
  // Quitar motivos y referencias previas, sin borrar la auditoría de otras entidades.
  await conn.execute("UPDATE audit_log SET details=NULL WHERE entity_type='ticket_order' AND entity_id=?", [String(orderId)]);
  await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (NULL,'event_order_request_retired','ticket_order_request',?,NULL)", [retiredOrderKey(familyId,requestKey)]);
  await conn.execute("INSERT INTO audit_log (user_id,action,entity_type,entity_id,details) VALUES (?,'ticket_order_deleted','ticket_order',?,NULL)", [adminId,String(orderId)]);
  return { stage: false };
}

export async function deleteFamilyOrder(pool, context) {
  // Dos fases únicamente para disco. Si unlink/fsync o su COMMIT es incierto,
  // la lápida permite reintentar sin dar por eliminado el pedido.
  const first = await transaction(pool, conn => deleteOrStage(conn, context));
  if (!first.stage) return { deleted: true };
  for (const proof of first.proofs) {
    if (!await unlinkAndFinish(pool, proof, first.familyId, context.orderId)) return { deleted: false, purgePending: true };
  }
  let final;
  try { final = await transaction(pool, conn => deleteOrStage(conn, context)); }
  catch {
    // Ya hay escrituras confirmadas (cancelación y/o purgas). No presentar un
    // posible 4xx de la segunda fase como si no hubiera cambiado nada.
    throw new HttpError(503, 'El borrado quedó parcialmente procesado o su resultado es incierto. La reserva pudo quedar cancelada y los justificantes purgados; consulta el estado con administración.');
  }
  // No puede haber nuevas subidas al pedido cancelado con escritores actuales.
  if (final.stage) return { deleted: false, purgePending: true };
  return { deleted: true };
}
