import Stripe from 'stripe';
import { randomBytes } from 'node:crypto';
import db from './db.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Solo para pruebas intencionales: NODE_ENV=test, STRIPE_ENABLE_ISOLATED_TESTS=true
// y DATABASE_URL mysql://...@127.0.0.1[:puerto]/stripe_test_<nombre> sin
// parámetros ni fragmento. Debe ser un motor local aislado con datos sintéticos.
// Comprobamos también el destino efectivo del pool creado al arrancar: cambiar
// DATABASE_URL después NO cambia el pool. Una IP de loopback no demuestra por sí
// sola aislamiento: un túnel/proxy local o una BD operativa local la invalidan.
// El operador debe asegurar que no existen y que los datos son ficticios.
function isolatedTestDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw || /\s/.test(raw) || !/^mysql:\/\/[^/?#]+@127\.0\.0\.1(?::\d{1,5})?\/stripe_test_[a-z0-9_]+$/.test(raw)) return false;
  try {
    const url = new URL(raw);
    const config = db.pool?.config?.connectionConfig;
    const port = url.port ? Number(url.port) : 3306;
    return url.protocol === 'mysql:' && url.hostname === '127.0.0.1' &&
      Boolean(url.username) && Boolean(url.password) && port > 0 && port <= 65535 &&
      config?.host === '127.0.0.1' && config.port === port &&
      config.database === url.pathname.slice(1) &&
      config.user === decodeURIComponent(url.username) &&
      config.password === decodeURIComponent(url.password) &&
      !config.socketPath && !config.stream;
  } catch { return false; }
}

// No se toman URLs de redirección de Host ni de cabeceras suministradas por el cliente.
export function stripeConfig() {
  const secret = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const rawOrigin = process.env.APP_ORIGIN;
  if (secret && (!/^(?:sk|rk)_test_.+/.test(secret) || /\s/.test(secret))) {
    throw new HttpError(503, 'Los cobros reales están deshabilitados hasta completar la conciliación de reembolsos, disputas y pagos pendientes; solo se permiten claves Stripe de pruebas sk_test_ o rk_test_.');
  }
  if (process.env.NODE_ENV === 'production') {
    throw new HttpError(503, 'Stripe está deshabilitado en producción. Las pruebas requieren una instalación y una base de datos aisladas.');
  }
  if (process.env.NODE_ENV !== 'test' || process.env.STRIPE_ENABLE_ISOLATED_TESTS !== 'true' || !isolatedTestDatabase()) {
    throw new HttpError(503, 'Stripe está deshabilitado: solo se permite en pruebas explícitas con una base de datos local sintética y aislada.');
  }
  if (!secret || !webhookSecret || !rawOrigin) {
    throw new HttpError(503, 'Stripe no está configurado; no se puede iniciar el pago.');
  }
  if (!/^whsec_[^\s]+$/.test(webhookSecret)) {
    throw new HttpError(503, 'El secreto del webhook de Stripe no está configurado correctamente.');
  }
  let url;
  try { url = new URL(rawOrigin); } catch { throw new HttpError(503, 'APP_ORIGIN no es válido.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.origin === 'null') {
    throw new HttpError(503, 'APP_ORIGIN debe ser un origen HTTPS explícito sin ruta.');
  }
  return { stripe: new Stripe(secret), webhookSecret, origin: url.origin };
}

// Ejecutar antes de requireUser, que puede destruir una sesión inválida.
export function requireStripeConfig(_req, res, next) {
  try { stripeConfig(); return next(); }
  catch (error) { return sendError(res, error); }
}

export function positiveId(value) {
  const s = String(value ?? '');
  if (!/^[1-9]\d*$/.test(s)) throw new HttpError(400, 'Identificador no válido.');
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new HttpError(400, 'Identificador no válido.');
  return n;
}

export function integer(value, field, min = 0, max = 4294967295) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, `${field} no es válido.`);
  }
  return value;
}

export function bool(value, field) {
  if (typeof value !== 'boolean') throw new HttpError(400, `${field} debe ser verdadero o falso.`);
  return value;
}

export function text(value, field, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new HttpError(400, `${field} no es válido.`);
  }
  return value.trim();
}

export function madridDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}

export function madridDateTime(date = new Date()) {
  const p = madridDateParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

export function parseEventDate(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'La fecha del evento no es válida.');
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (local) {
    const [, y, m, d, h, min, s = '00'] = local;
    const test = new Date(`${y}-${m}-${d}T${h}:${min}:${s}Z`);
    if (!Number.isFinite(test.getTime()) || test.toISOString().slice(0, 19) !== `${y}-${m}-${d}T${h}:${min}:${s}`) {
      throw new HttpError(400, 'La fecha del evento no es válida.');
    }
    return `${y}-${m}-${d} ${h}:${min}:${s}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new HttpError(400, 'La fecha del evento no es válida.');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new HttpError(400, 'La fecha del evento no es válida.');
  return madridDateTime(date);
}

export async function transaction(pool, fn, cleanup = {}) {
  const connection = await pool.getConnection();
  let begun = false, commitStarted = false, destroy = false;
  try {
    await connection.beginTransaction();
    begun = true;
    const result = await fn(connection);
    commitStarted = true;
    await connection.commit();
    return result;
  } catch (error) {
    if (!begun || commitStarted) {
      // BEGIN o COMMIT pueden haberse aplicado aunque se haya perdido la
      // respuesta. No reutilizar la conexión ni afirmar que se ha revertido.
      destroy = true;
      throw new HttpError(503, 'El resultado es incierto; no repitas la operación y consulta con administración.');
    }
    try { await connection.rollback(); } catch {
      destroy = true;
      throw new HttpError(503, 'El resultado es incierto; no repitas la operación y consulta con administración.');
    }
    throw error;
  } finally {
    if (destroy || cleanup.discardAfterUse) { try { connection.destroy(); } catch { /* sin detalles de conexión */ } }
    else { try { connection.release(); } catch { try { connection.destroy(); } catch {} } }
  }
}

export function sendError(res, error) {
  if (error instanceof HttpError) return res.status(error.status).json({ ok: false, error: error.message });
  // Evitar incluir secretos, payloads de Stripe o datos personales en los logs.
  console.error('Error de pagos/eventos:', error?.code || error?.type || error?.name || 'desconocido');
  return res.status(500).json({ ok: false, error: 'No se pudo completar la operación.' });
}

export function route(handler) {
  return async (req, res) => {
    try { await handler(req, res); } catch (error) { sendError(res, error); }
  };
}

export function stripeId(value) {
  return typeof value === 'string' ? value : (value && typeof value.id === 'string' ? value.id : null);
}

// La referencia no incluye datos personales. Guardarla en BD antes de Stripe y
// no volver a crear un Checkout cuando una operación quede incierta.
export function createCheckoutReference() {
  return randomBytes(32).toString('base64url');
}

export function isCheckoutReference(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function validCheckoutUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'checkout.stripe.com' &&
      !url.username && !url.password && !url.port;
  } catch { return false; }
}
