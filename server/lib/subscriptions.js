// Helpers puros. No contienen credenciales ni efectúan llamadas a Stripe.
export const ANNUAL_TRANSFER_CENTS = 2000;
export const ANNUAL_CARD_CENTS = 2045;
export const SUBSCRIPTION_CONSENT_VERSION = 'annual-card-v2';
export const SUBSCRIPTION_CONSENT_TEXT = 'Autorizo voluntariamente el cobro con tarjeta de 20,45 € al confirmar la suscripción desde 2027 y su renovación automática de 20,45 € cada 12 meses desde la activación, hasta su cancelación. El año 2026 está exento. Para cancelar, contacta con administración.';

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function localParts(date) {
  return Object.fromEntries(clock.formatToParts(date).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
}

// Únicamente para interpretar datos históricos del prototipo; NO usar para
// crear altas. El contrato actual comienza con el pago, no el 1 de enero.
// Busca la hora de Madrid sin depender de la zona horaria del servidor.
export function januaryAnchor(year) {
  if (!Number.isInteger(year) || year < 2027 || year > 9998) throw new RangeError('Año de suscripción no válido');
  const wall = Date.UTC(year, 0, 1, 9, 0, 0);
  let candidate = wall;
  for (let n = 0; n < 3; n++) {
    const p = localParts(new Date(candidate));
    candidate += wall - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  }
  const p = localParts(new Date(candidate));
  if (p.year !== year || p.month !== 1 || p.day !== 1 || p.hour !== 9 || p.minute !== 0 || p.second !== 0) {
    throw new RangeError('No se puede determinar la hora de Madrid');
  }
  return candidate / 1000;
}

export function nextTrialEnd(now = new Date()) {
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) throw new RangeError('Fecha no válida');
  const year = localParts(now).year;
  let nextYear = Math.max(2027, year);
  let trialEnd = januaryAnchor(nextYear);
  if (trialEnd * 1000 <= nowMs) trialEnd = januaryAnchor(++nextYear);
  // Estrictamente más de 72 h: aun con un Checkout abierto se conserva margen sobre las 48 h exigidas por Stripe.
  if (trialEnd * 1000 - nowMs <= 72 * 60 * 60 * 1000) return null;
  return trialEnd;
}

/** Solo para un intento persistido previamente; no crea ni activa suscripciones. */
export function subscriptionCheckoutParams({ attemptId, familyId, chargeId, reference, expiresAt, origin, now = new Date() }) {
  if (![attemptId, familyId, chargeId, expiresAt].every(Number.isSafeInteger) ||
      attemptId < 1 || familyId < 1 || chargeId < 1 || expiresAt < 1 ||
      typeof reference !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(reference) ||
      !(now instanceof Date) || !Number.isFinite(now.getTime()) || localParts(now).year < 2027) {
    throw new RangeError('Intento de suscripción no válido');
  }
  const current = Math.floor(now.getTime() / 1000);
  if (expiresAt < current + 30 * 60 || expiresAt > current + 24 * 60 * 60) throw new RangeError('Expiración no válida');
  let url;
  try { url = new URL(origin); } catch { throw new RangeError('Origen no válido'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.origin !== origin ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new RangeError('Origen no válido');
  const metadata = { kind: 'annual_subscription_v2', attempt_id: String(attemptId),
    family_id: String(familyId), charge_id: String(chargeId), reference };
  return {
    mode: 'subscription', payment_method_types: ['card'], payment_method_collection: 'always',
    expires_at: expiresAt, client_reference_id: reference, metadata,
    // Sin prueba ni ancla artificial: Stripe cobra al contratar y el intervalo
    // anual se alinea con la creación. Las confirmaciones requieren webhook.
    subscription_data: { metadata },
    line_items: [{ price_data: { currency: 'eur', unit_amount: ANNUAL_CARD_CENTS, recurring: { interval: 'year', interval_count: 1 },
      product_data: { name: 'Cuota anual por familia' } }, quantity: 1 }],
    success_url: `${origin}/socios/cuotas?subscription=return`, cancel_url: `${origin}/socios/cuotas?subscription=cancel`,
  };
}

// Validador histórico no conectado al webhook; NO acredita suscripciones v2.
// Solo la estructura de la API Stripe 2025-01-27.acacia (stripe-node 17.6.0).
// Las versiones desconocidas, líneas truncadas, importes diferentes o prorrateos se revisan manualmente.
export function annualInvoiceYear(invoice, subscriptionId) {
  if (!invoice || invoice.status !== 'paid' || invoice.currency !== 'eur' || invoice.amount_paid !== 2000 ||
      invoice.amount_due !== 2000 || invoice.amount_remaining !== 0 || invoice.subtotal !== 2000 || invoice.total !== 2000 ||
      invoice.paid_out_of_band !== false || invoice.starting_balance !== 0 || invoice.ending_balance !== 0 ||
      !(typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent?.id) ||
      !['subscription_cycle', 'subscription_create'].includes(invoice.billing_reason) ||
      !invoice.lines || invoice.lines.has_more !== false || !Array.isArray(invoice.lines.data) || invoice.lines.data.length !== 1) return null;
  const line = invoice.lines.data[0];
  const sub = typeof line?.subscription === 'string' ? line.subscription : line?.subscription?.id;
  const price = line?.price;
  if (!subscriptionId || sub !== subscriptionId || line.type !== 'subscription' || line.proration !== false || line.quantity !== 1 ||
      line.amount !== 2000 || line.currency !== 'eur' || price?.currency !== 'eur' || price.unit_amount !== 2000 ||
      price.recurring?.interval !== 'year' || price.recurring.interval_count !== 1 ||
      !Number.isSafeInteger(line.period?.start) || !Number.isSafeInteger(line.period?.end)) return null;
  const year = localParts(new Date(line.period.start * 1000)).year;
  if (year < 2027 || year > 9997) return null;
  if (line.period.start !== januaryAnchor(year) || line.period.end !== januaryAnchor(year + 1)) return null;
  return year;
}
