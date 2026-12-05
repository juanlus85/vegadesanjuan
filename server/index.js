import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './lib/db.js';
import { installTransferProofBodyPolicy } from './lib/body-policy.js';
import { createSessionMiddleware, checkOrigin, requireUser, requireAdmin } from './lib/auth.js';
import { startAnnualScheduler } from './lib/annual.js';
import { startEventNoticeWorker } from './lib/event-notices.js';
import { startPublicCarteroNoticeWorker } from './lib/public-cartero-notices.js';
import coreRouter from './routes/core.js';
import eventsRouter from './routes/events.js';
import eventImagesRouter from './routes/event-images.js';
import publicCarteroRouter from './routes/public-cartero.js';
import stripeRouter, { webhookHandler } from './routes/stripe.js';
import transferProofRouter, { validateProofStorage } from './routes/transfer-proofs.js';
import { createManualStripeIntentRouter } from './routes/manual-stripe-intents.js';
import { createAdminManualStripeRouter } from './routes/admin-manual-stripe.js';
import { createAdminFamilyImportRouter } from './routes/admin-family-import.js';
import adminEventNoticesRouter from './routes/admin-event-notices.js';
import adminEventCardIncidentsRouter from './routes/admin-event-card-incidents.js';
import eventCardRouter, { eventCardWebhookHandler } from './routes/event-card-checkout.js';
import announcementsRouter, { startAnnouncementCleanup } from './routes/announcements.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
// Rechazar el arranque antes de crear sesiones o escuchar si falta el almacén privado.
await validateProofStorage();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'private, no-store');
  next();
});

// Stripe signatures require the original request body, before JSON parsing and sessions.
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), webhookHandler);
app.post('/api/event-card/webhook', express.raw({ type: 'application/json', limit: '1mb' }), eventCardWebhookHandler);
// Reject non-binary proof uploads before any global body parser reads them.
installTransferProofBodyPolicy(app);
app.use(express.json({ limit: '128kb' }));

app.get('/api/health', async (_req, res) => {
  try { await db.query('SELECT 1'); res.json({ ok: true }); }
  catch { res.status(503).json({ ok: false, error: 'Base de datos no disponible.' }); }
});
app.use('/api', createSessionMiddleware());
// Este router valida origen exacto y X-Requested-With en cada mutación y
// controla su propio cuerpo binario; el middleware general no lo admite.
app.use('/api', publicCarteroRouter);
app.use('/api', checkOrigin);

// La petición explícita habilita el modo provisional; se puede deshabilitar
// operativamente sin tocar el checkout antiguo (que mantiene su propio bloqueo).
const manualStripeEnabled = process.env.STRIPE_MANUAL_ENABLED !== 'false';
const manualTables = {
  families: 'id,status,stripe_subscription_id',
  users: 'id,family_id,role,active,name',
  charges: 'id,family_id,kind,year,status,amount_cents,due_date,paid_at,paid_reference,marked_by',
  subscription_attempts: 'id,family_id,stripe_subscription_id',
  stripe_manual_intents: 'id,reference,family_id,user_id,charge_id,mode,state,consent_version,consent_text,consented_at_utc,stripe_payment_intent_id,stripe_subscription_id,created_at_utc,reconciled_at_utc',
  payments: 'id,family_id,charge_id,amount_cents,provider,status,stripe_payment_intent_id,reference,paid_at',
  audit_log: 'id,user_id,action,entity_type,entity_id,details',
};
const manualUniqueIndexes = {
  families: [['stripe_subscription_id']],
  users: [['id']],
  charges: [['id'], ['family_id', 'year']],
  subscription_attempts: [['family_id'], ['stripe_subscription_id']],
  stripe_manual_intents: [['id'], ['reference'], ['charge_id'], ['stripe_payment_intent_id'], ['stripe_subscription_id']],
  payments: [['id'], ['stripe_payment_intent_id']],
  audit_log: [['id']],
};
let manualSchemaBusy = false;
// Solo el gate puede emitir esta señal: el router de intenciones no ha sido
// invocado y esta petición no ha escrito ninguna intención ni pago. No usarla
// para errores del handler, rollback incierto o un COMMIT potencial.
function rejectManualGate(req, res, error) {
  const requestId = req.get('X-Manual-Request-Id');
  const userHeader = req.get('X-Expected-User-Id');
  const familyHeader = req.get('X-Expected-Family-Id');
  const validId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
  const { userId, familyId, role } = req.session || {};
  const chargeId = req.body?.chargeId;
  const mode = req.body?.mode;
  if (req.method === 'POST' && req.baseUrl === '/api/member/stripe-manual' && req.path === '/intents/v2' &&
      role === 'member' && validId(userHeader) && validId(familyHeader) &&
      userId === Number(userHeader) && familyId === Number(familyHeader) &&
      Number.isSafeInteger(chargeId) && chargeId > 0 && ['payment', 'subscription'].includes(mode) &&
      typeof requestId === 'string' && /^[a-f0-9]{32}$/.test(requestId)) {
    return res.status(503).json({ ok: false, code: 'STRIPE_MANUAL_GATE_NO_WRITE', requestId,
      identity: { userId, familyId }, chargeId, mode, error });
  }
  return res.status(503).json({ ok: false, error });
}
async function manualSchemaGate(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  if (!manualStripeEnabled) return rejectManualGate(req, res, 'El modo provisional de Stripe está deshabilitado.');
  if (req.method === 'POST' && req.baseUrl === '/api/admin/stripe-manual') {
    const year = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric' }).format(new Date()));
    if (!Number.isInteger(year) || year < 2027) return res.status(409).json({ ok: false, error: 'La conciliación de cuotas anuales comienza en 2027.' });
  }
  // Una conexión conserva los bloqueos de metadatos hasta que termine el
  // handler; limitar a una por proceso evita agotar el pool con verificaciones.
  if (manualSchemaBusy) return rejectManualGate(req, res, 'La revisión de Stripe está ocupada. Consulta el estado antes de repetir cualquier operación.');
  manualSchemaBusy = true;
  let conn;
  try {
    conn = await db.getConnection();
    await conn.beginTransaction();
    for (const [table, columns] of Object.entries(manualTables)) {
      // Nombres constantes, nunca procedentes de la solicitud. LIMIT 0 toma
      // MDL sin bloquear filas, incluso cuando la tabla está vacía.
      await conn.execute(`SELECT ${columns} FROM ${table} LIMIT 0`);
    }
    const [tables] = await conn.execute("SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('families','users','charges','subscription_attempts','stripe_manual_intents','payments','audit_log')");
    for (const name of Object.keys(manualTables)) {
      const found = tables.filter(row => row.TABLE_NAME === name);
      if (found.length !== 1 || found[0].TABLE_TYPE !== 'BASE TABLE' || String(found[0].ENGINE).toLowerCase() !== 'innodb') throw new Error('esquema incompatible');
    }
    const [indexes] = await conn.execute("SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, SEQ_IN_INDEX, NON_UNIQUE, SUB_PART FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('families','users','charges','subscription_attempts','stripe_manual_intents','payments','audit_log') ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX");
    for (const [table, required] of Object.entries(manualUniqueIndexes)) {
      const groups = new Map();
      for (const row of indexes.filter(item => item.TABLE_NAME === table)) {
        if (!groups.has(row.INDEX_NAME)) groups.set(row.INDEX_NAME, []);
        groups.get(row.INDEX_NAME).push(row);
      }
      for (const columns of required) {
        if (![...groups.values()].some(rows => rows.length === columns.length && rows.every((row, i) =>
          row.COLUMN_NAME === columns[i] && Number(row.SEQ_IN_INDEX) === i + 1 && Number(row.NON_UNIQUE) === 0 && row.SUB_PART == null))) throw new Error('índice incompatible');
      }
    }
    const [columns] = await conn.execute("SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'stripe_manual_intents' AND COLUMN_NAME IN ('reference','stripe_payment_intent_id','stripe_subscription_id')) OR (TABLE_NAME IN ('families','payments','subscription_attempts') AND COLUMN_NAME = 'stripe_subscription_id') OR (TABLE_NAME = 'payments' AND COLUMN_NAME = 'stripe_payment_intent_id'))");
    for (const [table, column, collation] of [
      ['stripe_manual_intents', 'reference', 'ascii_bin'], ['stripe_manual_intents', 'stripe_payment_intent_id', 'utf8mb4_bin'],
      ['stripe_manual_intents', 'stripe_subscription_id', 'utf8mb4_bin'], ['families', 'stripe_subscription_id', 'utf8mb4_bin'],
      ['subscription_attempts', 'stripe_subscription_id', 'utf8mb4_bin'], ['payments', 'stripe_payment_intent_id', 'utf8mb4_bin'],
    ]) {
      const found = columns.filter(row => row.TABLE_NAME === table && row.COLUMN_NAME === column);
      if (found.length !== 1 || found[0].COLLATION_NAME !== collation) throw new Error('collation incompatible');
    }
  } catch {
    if (conn) { try { await conn.rollback(); conn.release(); } catch { try { conn.destroy(); } catch {} } }
    manualSchemaBusy = false;
    return res.status(503).json({ ok: false, error: 'Stripe provisional no disponible: administración debe comprobar las tablas e índices necesarios. No se ha preparado ningún pago.' });
  }
  // No liberar en close: el handler puede seguir ejecutándose después de que el
  // navegador desconecte. res.end también se invoca al responder en ese caso.
  const end = res.end;
  let ending = false;
  res.end = function (...args) {
    if (ending) return this;
    ending = true;
    void (async () => {
      try { await conn.rollback(); conn.release(); }
      catch { try { conn.destroy(); } catch {} }
      finally { manualSchemaBusy = false; end.apply(res, args); }
    })();
    return this;
  };
  return next();
}
app.use('/api/member/stripe-manual', requireUser, manualSchemaGate);
app.use('/api/admin/stripe-manual', requireAdmin, manualSchemaGate);
app.use('/api', createManualStripeIntentRouter({ enabled: manualStripeEnabled }), createAdminManualStripeRouter({ enabled: manualStripeEnabled }));
app.use('/api', createAdminFamilyImportRouter(), adminEventNoticesRouter, adminEventCardIncidentsRouter, eventCardRouter);
app.use('/api', announcementsRouter, eventImagesRouter, coreRouter, eventsRouter, stripeRouter, transferProofRouter);
app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'Ruta no encontrada.' }));
app.use((error, _req, res, _next) => {
  // JSON parser errors may embed private request data in their message.
  const category = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'solicitud no procesada';
  console.error('Error al procesar una solicitud:', category);
  if (res.headersSent) return;
  if (error?.code === 'ER_DUP_ENTRY') return res.status(409).json({ ok: false, error: 'Ya existe un registro con esos datos.' });
  if (error?.code === 'TRANSFER_PROOF_STORAGE') return res.status(503).json({ ok: false, error: error.message });
  if (error?.code === 'TRANSFER_PROOF_COMMIT_UNKNOWN') {
    const reference = typeof error.proofId === 'string' && /^[a-f0-9-]{36}$/.test(error.proofId) ? error.proofId : undefined;
    if (reference) console.error('Justificante pendiente de reconciliar, referencia:', reference);
    return res.status(503).json({ ok: false, error: 'No se pudo confirmar el justificante. No repitas la subida; consulta con administración.', reference });
  }
  if (error?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'El cuerpo de la solicitud supera el tamaño permitido.' });
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
  const message = status < 500 && error instanceof SyntaxError ? 'El JSON de la solicitud no es válido.'
    : status < 500 && typeof error?.message === 'string' ? error.message.slice(0, 300)
    : 'No se pudo completar la operación.';
  return res.status(status).json({ ok: false, error: message });
});

app.use(express.static(dist, { index: false, fallthrough: true, maxAge: '1h' }));
const pageMeta = {
  '/': ['Asociación de Vecinos Vega de San Juan', 'Asociación de Vecinos Vega de San Juan, en San Juan de Aznalfarache. Un barrio que nos une.'],
  '/asociacion': ['La asociación | Vega de San Juan', 'Conoce los objetivos, el ámbito y las actividades de la Asociación de Vecinos Vega de San Juan.'],
  '/contacto': ['Contacto | Vega de San Juan', 'Contacta con la Asociación de Vecinos Vega de San Juan.'],
  '/noticias': ['Noticias | Vega de San Juan', 'Noticias y comunicados de la Asociación de Vecinos Vega de San Juan.'],
  '/alta': ['Hazte socio | Vega de San Juan', 'Forma parte de la asociación. La cuota anual es de 20 € por vivienda.'],
  '/acceso': ['Acceso de socios | Vega de San Juan', 'Accede al área de socios de la Asociación de Vecinos Vega de San Juan.'],
  '/cartero-real': ['Reserva del Cartero Real | Vega de San Juan', 'Reserva para la actividad del Cartero Real de la Asociación de Vecinos Vega de San Juan.'],
};
app.get('/sitemap.xml', (_req, res) => {
  const origin = process.env.APP_ORIGIN;
  if (!origin || !/^https:\/\/[^/]+$/.test(origin)) return res.status(503).type('text/plain').send('Origen no configurado.');
  const entries = Object.keys(pageMeta).filter(p => p !== '/acceso').map(p => `<url><loc>${origin}${p}</loc></url>`).join('');
  return res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</urlset>`);
});
app.get('*', async (req, res) => {
  const isPrivate = /^\/(socios|admin)(\/|$)/.test(req.path);
  const eventPath = /^\/eventos\/([^/]+)\/?$/.exec(req.path);
  const eventIdentifier = eventPath?.[0] === req.path ? eventPath?.[1] : undefined;
  const numericId = eventIdentifier && /^[1-9]\d*$/.exec(eventIdentifier);
  const slug = eventIdentifier && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(eventIdentifier);
  const isEvent = !!eventIdentifier && (numericId?.[0] === eventIdentifier ||
    (eventIdentifier.length <= 60 && slug?.[0] === eventIdentifier && !/^[0-9]+$/.test(eventIdentifier)));
  const meta = pageMeta[req.path] || (isEvent ? ['Actividad | Vega de San Juan', 'Consulta los detalles de esta actividad de la Asociación de Vecinos Vega de San Juan.'] : null);
  if (!meta && !isPrivate) return res.status(404).type('html').send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="robots" content="noindex"><title>Página no encontrada</title><h1>Página no encontrada</h1><p><a href="/">Volver al inicio</a></p></html>');
  try {
    let html = await fs.readFile(path.join(dist, 'index.html'), 'utf8');
    if (meta) {
      html = html.replace(/<title>[^<]*<\/title>/, `<title>${meta[0]}</title>`)
        .replace(/<meta name="description" content="[^"]*"\s*\/>/, `<meta name="description" content="${meta[1]}" />`);
      if (process.env.APP_ORIGIN && /^https:\/\/[^/]+$/.test(process.env.APP_ORIGIN)) html = html.replace('</head>', `<link rel="canonical" href="${process.env.APP_ORIGIN}${req.path}" /></head>`);
    } else {
      html = html.replace('</head>', '<meta name="robots" content="noindex,nofollow" /></head>');
      res.set('Cache-Control', 'private, no-store');
    }
    return res.type('html').send(html);
  } catch { return res.status(503).type('text/plain').send('La aplicación aún no está compilada. Ejecuta npm run build.'); }
});

const port = Number(process.env.PORT || 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Puerto no válido.');
startAnnualScheduler();
startAnnouncementCleanup();
app.listen(port, '0.0.0.0', () => {
  console.log(`Aplicación lista en el puerto ${port}.`);
  startEventNoticeWorker();
  startPublicCarteroNoticeWorker();
});
