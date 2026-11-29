/**
 * Preparación aislada para Checkout de Buy Buttons; NO integra Stripe ni realiza
 * operaciones de negocio. Se basa en los tipos locales de stripe 17.6.0:
 * Checkout.Session, LineItem, Price y ApiList, sin asumir atributos inventados.
 *
 * validateBuyButtonCheckout recibe un único objeto:
 *   session: Checkout Session completa de una fuente autenticada por el servidor.
 *   lineItems: respuesta ApiList de listLineItems de ESA sesión, primera página.
 *   expected: datos propios del servidor: { mode, livemode, paymentLinkId,
 *     clientReferenceId, priceId, currency: 'eur', amountTotal: 2045, quantity: 1 }.
 *   provenance: { sessionId, firstPage: true, initialSubscriptionChargeVerified? }.
 *
 * expected y provenance NUNCA se deben construir a partir de la sesión, la
 * metadata, el navegador ni el webhook sin verificación. La referencia esperada
 * debe proceder de una intención previamente autorizada y guardada en servidor,
 * generada con aleatoriedad criptográfica. Su formato no demuestra entropía;
 * comparar la referencia NO autentica al pagador ni prueba su identidad.
 *
 * has_more=false por sí solo NO demuestra que sea la primera página. Solo se
 * puede afirmar firstPage=true después de obtener de Stripe, para sessionId, la
 * primera página SIN starting_after ni ending_before y sin filtrarla ni truncarla.
 * El URL y la bandera no autentican los objetos: quien llama debe verificar su
 * procedencia, cuenta, modo y, si corresponde, la firma del webhook y recuperar
 * los datos con un cliente autorizado. El módulo no realiza esas operaciones.
 *
 * En suscripciones, ni payment_status=paid ni los importes de la sesión/Price
 * demuestran por sí solos un cobro positivo de la factura inicial: por ejemplo,
 * puede existir una prueba gratuita configurada fuera del Price. Por ello se
 * exige initialSubscriptionChargeVerified=true, declaración independiente del
 * servidor emitida SOLO después de verificar que no hubo prueba gratuita y que
 * el cargo inicial realmente procesado corresponde a 2045 EUR, sin aceptar como
 * prueba una factura cero, pendiente o pagada fuera de Stripe. Este módulo no
 * recibe ni valida facturas o cargos y no puede verificar dicha declaración.
 * Hasta implementar esa verificación por separado, se debe omitir la bandera y
 * se rechazarán las suscripciones. La conformidad aquí es solo un filtro de la
 * compra inicial; no contabiliza cuotas ni valida renovaciones, identidad,
 * consentimiento, duplicados, facturas, webhooks, reembolsos ni disputas.
 *
 * Política deliberadamente restrictiva: un Price debe estar expandido para
 * comprobar importe y recurrencia. No se aceptan conversiones de moneda,
 * impuestos, descuentos, gastos de envío, metadatos no vacíos ni un segundo
 * artículo. Los impuestos/descuentos con importe cero pero presentes en los
 * desgloses disponibles también se rechazan. No se puede inferir que el Payment
 * Link no OFREZCA otros precios o artículos: solo se verifica lo comprado. Si
 * faltan campos necesarios, se rechaza. amount_shipping=null se rechaza porque
 * no podemos inferir de manera fiable que signifique cero. El formato de la URL
 * de lista y los campos se deben volver a comprobar al cambiar de versión de API;
 * las variantes no reconocidas se rechazan, no se inventa su interpretación.
 */

const AMOUNT_EUR_CENTS = 2045;
const CURRENCY = 'eur';
const QUANTITY = 1;
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, key) => isRecord(value) && own(value, key);
const hasAll = (value, keys) => isRecord(value) && keys.every(key => own(value, key));
const failure = reason => ({ ok: false, reason });

/** Solo formato, no entropía ni autenticación. Stripe admite hasta 200 caracteres. */
export function isValidOpaqueReference(value) {
  // El mínimo de 32 caracteres es una política local más estricta que Stripe.
  return typeof value === 'string' && value.length >= 32 && value.length <= 200 &&
    !/[^A-Za-z0-9_-]/.test(value);
}

function isStripeId(value, prefix) {
  return typeof value === 'string' && value.length > prefix.length && value.length <= 255 &&
    value.startsWith(prefix) && !/[^A-Za-z0-9_]/.test(value) &&
    /[A-Za-z0-9]/.test(value.slice(prefix.length));
}

// En los campos expandibles se exige tipo y modo si el valor es objeto; si es
// string la sesión obtenida de una fuente fiable aporta el contexto de modo.
function expandableId(value, prefix, objectType, livemode) {
  if (typeof value === 'string') return isStripeId(value, prefix) ? value : null;
  if (!isRecord(value) || !has(value, 'id') || !has(value, 'object') ||
      !has(value, 'livemode') || value.object !== objectType ||
      value.livemode !== livemode || !isStripeId(value.id, prefix)) return null;
  return value.id;
}

function emptyMetadata(value) {
  return value === null || (isRecord(value) && Object.keys(value).length === 0);
}

// Las listas de detalle opcionales pueden no estar expandidas. Si aparecen,
// cualquier entrada es sospechosa incluso si su importe es cero.
function optionalEmptyList(object, key) {
  return !own(object, key) || (Array.isArray(object[key]) && object[key].length === 0);
}

function validExpected(expected) {
  return hasAll(expected, ['mode', 'livemode', 'paymentLinkId', 'clientReferenceId', 'priceId', 'currency', 'amountTotal', 'quantity']) &&
    (expected.mode === 'payment' || expected.mode === 'subscription') &&
    typeof expected.livemode === 'boolean' &&
    isStripeId(expected.paymentLinkId, 'plink_') &&
    isValidOpaqueReference(expected.clientReferenceId) &&
    isStripeId(expected.priceId, 'price_') &&
    expected.currency === CURRENCY && expected.amountTotal === AMOUNT_EUR_CENTS &&
    expected.quantity === QUANTITY;
}

function validPrice(price, expected) {
  // LineItem.price es un Price expandido en los tipos locales. Un ID aislado
  // no permite verificar moneda, importe ni tipo y no se admite aquí.
  if (!hasAll(price, ['object', 'id', 'livemode', 'currency', 'unit_amount', 'billing_scheme',
    'unit_amount_decimal', 'custom_unit_amount', 'transform_quantity', 'recurring', 'metadata', 'type']) ||
      price.object !== 'price' ||
      !isStripeId(price.id, 'price_') || price.id !== expected.priceId ||
      !has(price, 'livemode') || price.livemode !== expected.livemode ||
      price.currency !== expected.currency || price.unit_amount !== expected.amountTotal ||
      price.billing_scheme !== 'per_unit' ||
      !has(price, 'unit_amount_decimal') ||
      !(price.unit_amount_decimal === null ||
        (typeof price.unit_amount_decimal === 'string' && !/[^0-9.]/.test(price.unit_amount_decimal) &&
          /^2045(?:\.0{1,12})?$/.test(price.unit_amount_decimal))) ||
      !has(price, 'custom_unit_amount') || price.custom_unit_amount !== null ||
      !has(price, 'transform_quantity') || price.transform_quantity !== null ||
      !has(price, 'recurring') || !has(price, 'metadata') || !emptyMetadata(price.metadata) ||
      (own(price, 'deleted') && price.deleted !== false)) return false;

  if (expected.mode === 'payment') return price.type === 'one_time' && price.recurring === null;
  const recurring = price.recurring;
  return price.type === 'recurring' && hasAll(recurring, ['interval', 'interval_count', 'usage_type', 'trial_period_days']) &&
    recurring.interval === 'year' && recurring.interval_count === 1 &&
    recurring.usage_type === 'licensed' && has(recurring, 'trial_period_days') &&
    recurring.trial_period_days === null;
}

function validLineItems(list, sessionId, expected) {
  if (!hasAll(list, ['object', 'has_more', 'url', 'data']) || list.object !== 'list' || list.has_more !== false ||
      list.url !== `/v1/checkout/sessions/${sessionId}/line_items` ||
      !Array.isArray(list.data) || list.data.length !== 1) return false;
  const line = list.data[0];
  return hasAll(line, ['object', 'id', 'quantity', 'currency', 'amount_subtotal', 'amount_total',
    'amount_discount', 'amount_tax', 'price']) && line.object === 'item' && isStripeId(line.id, 'li_') &&
    line.quantity === expected.quantity && line.currency === expected.currency &&
    line.amount_subtotal === expected.amountTotal && line.amount_total === expected.amountTotal &&
    line.amount_discount === 0 && line.amount_tax === 0 &&
    optionalEmptyList(line, 'discounts') && optionalEmptyList(line, 'taxes') &&
    (!own(line, 'metadata') || emptyMetadata(line.metadata)) && validPrice(line.price, expected);
}

/**
 * Retorna {ok:true} únicamente si pasa el filtro; en cualquier otro caso retorna
 * {ok:false, reason} con códigos no sensibles. Es síncrono y no modifica entradas.
 */
export function validateBuyButtonCheckout(input) {
  try {
    if (!hasAll(input, ['session', 'lineItems', 'expected', 'provenance']) ||
        !validExpected(input.expected)) return failure('invalid_expected');
    const { expected, session, lineItems, provenance } = input;
    if (!hasAll(session, ['object', 'id', 'livemode', 'mode', 'status', 'payment_status',
      'payment_link', 'client_reference_id', 'payment_intent', 'subscription', 'currency',
      'amount_subtotal', 'amount_total', 'currency_conversion', 'metadata', 'total_details']) ||
        session.object !== 'checkout.session' ||
        !isStripeId(session.id, 'cs_')) return failure('invalid_session');
    if (!hasAll(provenance, ['sessionId', 'firstPage']) || provenance.sessionId !== session.id ||
        provenance.firstPage !== true ||
        (expected.mode === 'subscription' && (!has(provenance, 'initialSubscriptionChargeVerified') ||
          provenance.initialSubscriptionChargeVerified !== true))) {
      return failure('unverified_provenance');
    }
    if (!has(session, 'livemode') || session.livemode !== expected.livemode ||
        session.mode !== expected.mode || session.status !== 'complete' ||
        session.payment_status !== 'paid') return failure('invalid_session_state');
    if (expandableId(session.payment_link, 'plink_', 'payment_link', expected.livemode) !== expected.paymentLinkId ||
        !isValidOpaqueReference(session.client_reference_id) ||
        session.client_reference_id !== expected.clientReferenceId) return failure('invalid_association');
    if (!has(session, 'payment_intent') || !has(session, 'subscription')) return failure('invalid_payment_reference');
    if (expected.mode === 'payment') {
      if (!expandableId(session.payment_intent, 'pi_', 'payment_intent', expected.livemode) ||
          session.subscription !== null) return failure('invalid_payment_reference');
    } else if (!expandableId(session.subscription, 'sub_', 'subscription', expected.livemode) ||
               session.payment_intent !== null) return failure('invalid_payment_reference');

    if (session.currency !== expected.currency || session.amount_subtotal !== expected.amountTotal ||
        session.amount_total !== expected.amountTotal || !has(session, 'currency_conversion') ||
        session.currency_conversion !== null || !has(session, 'metadata') ||
        !emptyMetadata(session.metadata)) return failure('invalid_session_amounts');
    const totals = session.total_details;
    if (!hasAll(totals, ['amount_discount', 'amount_tax', 'amount_shipping']) ||
        totals.amount_discount !== 0 || totals.amount_tax !== 0 ||
        totals.amount_shipping !== 0 ||
        (own(session, 'discounts') && session.discounts !== null &&
          (!Array.isArray(session.discounts) || session.discounts.length !== 0))) {
      return failure('invalid_session_adjustments');
    }
    if (own(totals, 'breakdown') && (!hasAll(totals.breakdown, ['discounts', 'taxes']) ||
        !Array.isArray(totals.breakdown.discounts) || totals.breakdown.discounts.length !== 0 ||
        !Array.isArray(totals.breakdown.taxes) || totals.breakdown.taxes.length !== 0)) {
      return failure('invalid_session_adjustments');
    }
    if (!validLineItems(lineItems, session.id, expected)) return failure('invalid_line_items');
    // Si hay líneas expandidas en la propia sesión, no permitir datos contradictorios.
    if (own(session, 'line_items') &&
        (!validLineItems(session.line_items, session.id, expected) ||
          session.line_items.data[0].id !== lineItems.data[0].id)) return failure('invalid_line_items');
    return { ok: true };
  } catch {
    // Los objetos malformados o con accesores que fallan nunca se aceptan.
    return failure('invalid_input');
  }
}
