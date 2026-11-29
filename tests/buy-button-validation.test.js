import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidOpaqueReference, validateBuyButtonCheckout } from '../server/lib/buy-button-validation.js';

// Objetos sintéticos: no contienen credenciales ni se envían a ningún servicio.
const REFERENCE = 'aB09_-'.repeat(8);
const IDS = { session: 'cs_test_Synthetic01', link: 'plink_Synthetic01', price: 'price_Synthetic01' };

function fixture(mode = 'payment', live = false) {
  const sessionId = live ? 'cs_live_Synthetic01' : IDS.session;
  const price = {
    object: 'price', id: IDS.price, livemode: live, currency: 'eur',
    type: mode === 'payment' ? 'one_time' : 'recurring',
    billing_scheme: 'per_unit', unit_amount: 2045, unit_amount_decimal: '2045',
    custom_unit_amount: null, transform_quantity: null, metadata: {},
    recurring: mode === 'payment' ? null : {
      interval: 'year', interval_count: 1, usage_type: 'licensed', trial_period_days: null,
    },
  };
  return {
    expected: {
      mode, livemode: live, paymentLinkId: IDS.link, clientReferenceId: REFERENCE,
      priceId: IDS.price, currency: 'eur', amountTotal: 2045, quantity: 1,
    },
    provenance: {
      sessionId, firstPage: true,
      ...(mode === 'subscription' ? { initialSubscriptionChargeVerified: true } : {}),
    },
    session: {
      object: 'checkout.session', id: sessionId, livemode: live, mode,
      status: 'complete', payment_status: 'paid', payment_link: IDS.link,
      client_reference_id: REFERENCE,
      payment_intent: mode === 'payment' ? 'pi_Synthetic01' : null,
      subscription: mode === 'subscription' ? 'sub_Synthetic01' : null,
      currency: 'eur', amount_subtotal: 2045, amount_total: 2045,
      currency_conversion: null, metadata: {},
      total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 },
    },
    lineItems: {
      object: 'list', has_more: false, url: `/v1/checkout/sessions/${sessionId}/line_items`,
      data: [{
        object: 'item', id: 'li_Synthetic01', quantity: 1, currency: 'eur',
        amount_subtotal: 2045, amount_total: 2045, amount_discount: 0, amount_tax: 0,
        price,
      }],
    },
  };
}

const validate = input => validateBuyButtonCheckout(input);
const reject = input => assert.equal(validate(input).ok, false);
const accept = input => assert.deepEqual(validate(input), { ok: true });

for (const mode of ['payment', 'subscription']) {
  for (const live of [false, true]) {
    test(`acepta ${mode} válido con livemode=${live} explícito`, () => accept(fixture(mode, live)));
  }
}

test('acepta identificadores expandibles como objeto o string en sus campos documentados', () => {
  for (const mode of ['payment', 'subscription']) {
    const input = fixture(mode);
    input.session.payment_link = { object: 'payment_link', id: IDS.link, livemode: false };
    if (mode === 'payment') {
      input.session.payment_intent = { object: 'payment_intent', id: 'pi_Synthetic01', livemode: false };
    } else {
      input.session.subscription = { object: 'subscription', id: 'sub_Synthetic01', livemode: false };
    }
    accept(input);
  }
});

test('permite desgloses explícitamente vacíos y una lista expandida coherente', () => {
  const input = fixture();
  input.session.discounts = [];
  input.session.total_details.breakdown = { discounts: [], taxes: [] };
  input.lineItems.data[0].discounts = [];
  input.lineItems.data[0].taxes = [];
  input.session.line_items = structuredClone(input.lineItems);
  accept(input);
});

test('no cambia los objetos que recibe', () => {
  const input = fixture('subscription');
  const original = structuredClone(input);
  accept(input);
  assert.deepEqual(input, original);
});

test('solo acepta referencias ASCII de 32 a 200 caracteres; no afirma entropía', () => {
  for (const value of ['a'.repeat(32), 'A1_-'.repeat(50), REFERENCE]) assert.equal(isValidOpaqueReference(value), true);
  for (const value of ['', 'a'.repeat(31), 'a'.repeat(201), ` ${REFERENCE}`, `${REFERENCE}\n`,
    `${REFERENCE}.`, `${REFERENCE}/`, `${REFERENCE}á`, 123, null, {}, undefined]) {
    assert.equal(isValidOpaqueReference(value), false);
  }
});

const mutations = [
  ['modo esperado ausente', x => { delete x.expected.mode; }],
  ['modo no permitido', x => { x.expected.mode = 'setup'; }],
  ['modo distinto al esperado', x => { x.session.mode = 'subscription'; }],
  ['livemode esperado ausente', x => { delete x.expected.livemode; }],
  ['livemode esperado no booleano', x => { x.expected.livemode = 'false'; }],
  ['livemode de la sesión no coincide', x => { x.session.livemode = true; }],
  ['id del Payment Link esperado ausente', x => { delete x.expected.paymentLinkId; }],
  ['id del Payment Link alterado', x => { x.session.payment_link = 'plink_Otro'; }],
  ['objeto Payment Link de otro tipo', x => { x.session.payment_link = { object: 'price', id: IDS.link, livemode: false }; }],
  ['objeto Payment Link de otro modo', x => { x.session.payment_link = { object: 'payment_link', id: IDS.link, livemode: true }; }],
  ['objeto Payment Link sin modo', x => { x.session.payment_link = { object: 'payment_link', id: IDS.link }; }],
  ['objeto Payment Link sin identificador', x => { x.session.payment_link = { object: 'payment_link', livemode: false }; }],
  ['referencia esperada ausente', x => { delete x.expected.clientReferenceId; }],
  ['referencia esperada demasiado corta', x => { x.expected.clientReferenceId = 'familia_1'; }],
  ['referencia esperada con caracteres prohibidos', x => { x.expected.clientReferenceId += '/'; }],
  ['referencia de la sesión ausente', x => { delete x.session.client_reference_id; }],
  ['referencia de la sesión alterada', x => { x.session.client_reference_id = 'z'.repeat(48); }],
  ['referencia con salto de línea', x => { x.session.client_reference_id += '\n'; }],
  ['Price ID esperado ausente', x => { delete x.expected.priceId; }],
  ['Price ID esperado inválido', x => { x.expected.priceId = 'invalid'; }],
  ['moneda esperada distinta', x => { x.expected.currency = 'usd'; }],
  ['total esperado distinto', x => { x.expected.amountTotal = 2000; }],
  ['cantidad esperada distinta', x => { x.expected.quantity = 2; }],
  ['ID de sesión ausente', x => { delete x.session.id; }],
  ['tipo de sesión incorrecto', x => { x.session.object = 'payment_intent'; }],
  ['sesión abierta', x => { x.session.status = 'open'; }],
  ['sesión expirada', x => { x.session.status = 'expired'; }],
  ['sesión sin estado', x => { delete x.session.status; }],
  ['pago pendiente', x => { x.session.payment_status = 'unpaid'; }],
  ['pago gratuito', x => { x.session.payment_status = 'no_payment_required'; }],
  ['estado de pago ausente', x => { delete x.session.payment_status; }],
  ['PaymentIntent ausente', x => { delete x.session.payment_intent; }],
  ['PaymentIntent nulo', x => { x.session.payment_intent = null; }],
  ['PaymentIntent malformado', x => { x.session.payment_intent = 'sub_wrong'; }],
  ['PaymentIntent expandido con modo erróneo', x => { x.session.payment_intent = { object: 'payment_intent', id: 'pi_Synthetic01', livemode: true }; }],
  ['suscripción contradictoria en pago único', x => { x.session.subscription = 'sub_Unexpected'; }],
  ['moneda de sesión USD', x => { x.session.currency = 'usd'; }],
  ['moneda de sesión con mayúsculas', x => { x.session.currency = 'EUR'; }],
  ['conversión de moneda aplicada', x => { x.session.currency_conversion = { source_currency: 'eur' }; }],
  ['conversión de moneda desconocida', x => { delete x.session.currency_conversion; }],
  ['importe subtotal distinto', x => { x.session.amount_subtotal = 2000; }],
  ['importe total cero', x => { x.session.amount_total = 0; }],
  ['importe total ausente', x => { delete x.session.amount_total; }],
  ['importe total decimal no entero', x => { x.session.amount_total = 2045.1; }],
  ['importe total en string', x => { x.session.amount_total = '2045'; }],
  ['descuento compensado por impuesto', x => { x.session.total_details.amount_discount = 50; x.session.total_details.amount_tax = 50; }],
  ['impuesto de sesión', x => { x.session.total_details.amount_tax = 45; }],
  ['importe de envío', x => { x.session.total_details.amount_shipping = 45; }],
  ['importe de envío desconocido', x => { x.session.total_details.amount_shipping = null; }],
  ['totales ausentes', x => { delete x.session.total_details; }],
  ['total de descuentos ausente', x => { delete x.session.total_details.amount_discount; }],
  ['descuento de sesión aunque sea cero', x => { x.session.discounts = [{ coupon: 'coupon_fake' }]; }],
  ['desglose con impuesto incluso cero', x => { x.session.total_details.breakdown = { discounts: [], taxes: [{ amount: 0 }] }; }],
  ['desglose con descuento incluso cero', x => { x.session.total_details.breakdown = { discounts: [{ amount: 0 }], taxes: [] }; }],
  ['desglose incompleto', x => { x.session.total_details.breakdown = { discounts: [] }; }],
  ['metadata de sesión no fiable', x => { x.session.metadata = { family: 'otra', price: IDS.price }; }],
  ['metadata no sustituye una referencia', x => { x.session.metadata = { client_reference_id: REFERENCE }; delete x.session.client_reference_id; }],
  ['metadata de precio no fiable', x => { x.lineItems.data[0].price.metadata = { authorized: 'true' }; }],
  ['falta la marca de primera página', x => { delete x.provenance.firstPage; }],
  ['primera página no comprobada', x => { x.provenance.firstPage = false; }],
  ['primera página indicada como string', x => { x.provenance.firstPage = 'true'; }],
  ['procedencia de otra sesión', x => { x.provenance.sessionId = 'cs_test_Otra'; }],
  ['paginación pendiente', x => { x.lineItems.has_more = true; }],
  ['has_more ausente', x => { delete x.lineItems.has_more; }],
  ['has_more no booleano', x => { x.lineItems.has_more = 'false'; }],
  ['lista atribuida a otra sesión', x => { x.lineItems.url = '/v1/checkout/sessions/cs_test_Otra/line_items'; }],
  ['URL de lista ausente', x => { delete x.lineItems.url; }],
  ['lista vacía', x => { x.lineItems.data = []; }],
  ['línea opcional adicional', x => { x.lineItems.data.push(structuredClone(x.lineItems.data[0])); }],
  ['lista sin objeto de tipo list', x => { x.lineItems.object = 'search_result'; }],
  ['línea de tipo desconocido', x => { x.lineItems.data[0].object = 'otro'; }],
  ['identificador de línea ausente', x => { delete x.lineItems.data[0].id; }],
  ['cantidad cero', x => { x.lineItems.data[0].quantity = 0; }],
  ['cantidad mayor que uno', x => { x.lineItems.data[0].quantity = 2; }],
  ['cantidad ausente', x => { delete x.lineItems.data[0].quantity; }],
  ['moneda de línea distinta', x => { x.lineItems.data[0].currency = 'usd'; }],
  ['subtotal de línea distinto', x => { x.lineItems.data[0].amount_subtotal = 2000; }],
  ['total de línea distinto', x => { x.lineItems.data[0].amount_total = 2000; }],
  ['descuento en línea', x => { x.lineItems.data[0].amount_discount = 45; }],
  ['impuesto en línea', x => { x.lineItems.data[0].amount_tax = 45; }],
  ['impuesto de línea sin datos', x => { delete x.lineItems.data[0].amount_tax; }],
  ['lista de descuentos con elemento de importe cero', x => { x.lineItems.data[0].discounts = [{ amount: 0 }]; }],
  ['lista de impuestos con elemento de importe cero', x => { x.lineItems.data[0].taxes = [{ amount: 0 }]; }],
  ['Price ID no autorizado', x => { x.lineItems.data[0].price.id = 'price_Otro'; }],
  ['Price reducido a string no permite comprobar tipo y recurrencia', x => { x.lineItems.data[0].price = IDS.price; }],
  ['Price ausente', x => { delete x.lineItems.data[0].price; }],
  ['Price de otro modo', x => { x.lineItems.data[0].price.livemode = true; }],
  ['Price sin modo', x => { delete x.lineItems.data[0].price.livemode; }],
  ['Price en otra divisa', x => { x.lineItems.data[0].price.currency = 'usd'; }],
  ['Price distinto del total', x => { x.lineItems.data[0].price.unit_amount = 2000; }],
  ['Price de cero', x => { x.lineItems.data[0].price.unit_amount = 0; }],
  ['decimal de Price contradictorio', x => { x.lineItems.data[0].price.unit_amount_decimal = '2045.1'; }],
  ['decimal de Price con salto final', x => { x.lineItems.data[0].price.unit_amount_decimal = '2045\n'; }],
  ['decimal de Price ausente', x => { delete x.lineItems.data[0].price.unit_amount_decimal; }],
  ['precio personalizable', x => { x.lineItems.data[0].price.custom_unit_amount = { minimum: 1 }; }],
  ['precio con transformación de cantidad', x => { x.lineItems.data[0].price.transform_quantity = { divide_by: 2 }; }],
  ['precio por tramos', x => { x.lineItems.data[0].price.billing_scheme = 'tiered'; }],
  ['precio de suscripción en pago único', x => { x.lineItems.data[0].price.type = 'recurring'; }],
  ['precio eliminado', x => { x.lineItems.data[0].price.deleted = true; }],
  ['líneas expandidas de otra sesión', x => { x.session.line_items = structuredClone(x.lineItems); x.session.line_items.url = '/v1/checkout/sessions/cs_test_Otra/line_items'; }],
  ['líneas expandidas paginadas', x => { x.session.line_items = structuredClone(x.lineItems); x.session.line_items.has_more = true; }],
  ['línea expandida con ID distinto', x => { x.session.line_items = structuredClone(x.lineItems); x.session.line_items.data[0].id = 'li_Otra'; }],
];

for (const [description, mutate] of mutations) {
  test(`rechaza: ${description}`, () => {
    const input = fixture();
    mutate(input);
    reject(input);
  });
}

const subscriptionMutations = [
  ['falta garantía externa sobre el cobro inicial', x => { delete x.provenance.initialSubscriptionChargeVerified; }],
  ['garantía externa falsa', x => { x.provenance.initialSubscriptionChargeVerified = false; }],
  ['garantía externa no booleana', x => { x.provenance.initialSubscriptionChargeVerified = 'true'; }],
  ['suscripción ausente', x => { delete x.session.subscription; }],
  ['suscripción nula', x => { x.session.subscription = null; }],
  ['suscripción expandida de otro tipo', x => { x.session.subscription = { object: 'payment_link', id: 'sub_Synthetic01', livemode: false }; }],
  ['PaymentIntent contradictorio en suscripción', x => { x.session.payment_intent = 'pi_Unexpected'; }],
  ['precio one_time', x => { x.lineItems.data[0].price.type = 'one_time'; }],
  ['recurrencia ausente', x => { delete x.lineItems.data[0].price.recurring; }],
  ['recurrencia mensual', x => { x.lineItems.data[0].price.recurring.interval = 'month'; }],
  ['intervalo anual de dos años', x => { x.lineItems.data[0].price.recurring.interval_count = 2; }],
  ['interval_count ausente', x => { delete x.lineItems.data[0].price.recurring.interval_count; }],
  ['precio por consumo', x => { x.lineItems.data[0].price.recurring.usage_type = 'metered'; }],
  ['prueba gratuita configurada en Price', x => { x.lineItems.data[0].price.recurring.trial_period_days = 7; }],
  ['prueba gratuita desconocida en Price', x => { delete x.lineItems.data[0].price.recurring.trial_period_days; }],
  ['suscripción gratuita aunque el total sea positivo', x => { x.session.payment_status = 'no_payment_required'; }],
  ['suscripción pendiente', x => { x.session.payment_status = 'unpaid'; }],
];
for (const [description, mutate] of subscriptionMutations) {
  test(`suscripción rechaza: ${description}`, () => {
    const input = fixture('subscription');
    mutate(input);
    reject(input);
  });
}

test('campos heredados no sustituyen los campos propios requeridos', () => {
  const input = fixture();
  const inherited = { amount_tax: 0 };
  input.session.total_details = Object.assign(Object.create(inherited), {
    amount_discount: 0, amount_shipping: 0,
  });
  reject(input);
});

test('entradas malformadas y accesores que fallan se rechazan sin propagar errores', () => {
  for (const value of [null, undefined, [], {}, 42, 'checkout']) reject(value);
  const input = fixture();
  Object.defineProperty(input.session, 'status', { get() { throw new Error('no leer'); } });
  assert.deepEqual(validate(input), { ok: false, reason: 'invalid_input' });
});

test('un importe decimal equivalente sin fracción y uno nulo se comprueban sin coerción', () => {
  for (const value of ['2045.000000000000', null]) {
    const input = fixture();
    input.lineItems.data[0].price.unit_amount_decimal = value;
    accept(input);
  }
});
