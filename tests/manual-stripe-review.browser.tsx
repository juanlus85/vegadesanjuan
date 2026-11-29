import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ManualStripeReview from '../client/src/components/ManualStripeReview';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const reference = 'A'.repeat(43);
const first = { id: '18446744073709551615', family_id: '22', family_address: 'Domicilio ficticio', user_name: 'Persona ficticia', charge_id: '33', reference, mode: 'payment', state: 'open' };
const second = { ...first, id: '5', family_id: '44', charge_id: '55', reference: 'B'.repeat(43), mode: 'subscription',
  consent_version: 'versión-ficticia', consent_text: 'Texto ficticio <script>NO EJECUTAR</script> de consentimiento', consented_at_utc: '2027-02-03 14:05:06' };
const closed = { ...first, id: '6', family_id: '77', charge_id: '88', state: 'reconciled' };
type Call = { path: string; options: RequestInit; resolve: (response: Response) => void; reject: (reason: Error) => void };
const calls: Call[] = [];
let unexpected = 0;
window.fetch = ((path: string, options: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  if (!/^\/api\/admin\/stripe-manual\/intents(?:\/[0-9]+\/confirm)?$/.test(path)) { unexpected++; reject(new Error('Red bloqueada')); return; }
  calls.push({ path, options, resolve, reject });
})) as typeof fetch;
XMLHttpRequest.prototype.open = function() { unexpected++; throw new Error('Red bloqueada'); } as typeof XMLHttpRequest.prototype.open;
Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: () => { unexpected++; return false; } });
const mount = document.getElementById('root')!;
let root: Root = createRoot(mount);
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
function response(status: number, data: unknown = { ok: true, intents: [first, second, closed] }) {
  return { ok: status >= 200 && status < 300, status, json: async () => data } as Response;
}
async function answer(index: number, status = 200, data?: unknown) {
  check(calls[index], `Falta la llamada ${index}`);
  await act(async () => { calls[index].resolve(response(status, data)); await Promise.resolve(); });
}
async function reject(index: number) { await act(async () => { calls[index].reject(new Error('fallo sintético')); await Promise.resolve(); }); }
function render(enabled?: any, strict = false) { act(() => root.render(strict ? <React.StrictMode><ManualStripeReview enabled={enabled} /></React.StrictMode> : <ManualStripeReview enabled={enabled} />)); }
function text() { return mount.textContent || ''; }
function select(id: string) {
  const element = mount.querySelector('select'); check(element, 'Falta selector');
  act(() => { element.value = id; element.dispatchEvent(new Event('change', { bubbles: true })); });
}
function input(name: string) { const el = mount.querySelector<HTMLInputElement>(`input[name="${name}"]`); check(el, `Falta ${name}`); return el; }
function set(name: string, value: string) {
  const el = input(name);
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
function checkbox() { const el = mount.querySelector<HTMLInputElement>('input[name=confirmedInStripe]'); check(el, 'Falta casilla Stripe'); return el; }
function consentCheckbox() { const el = mount.querySelector<HTMLInputElement>('input[name=consentReviewed]'); check(el, 'Falta casilla de revisión de consentimiento'); return el; }
function confirm() { act(() => checkbox().click()); }
function reviewConsent() { act(() => consentCheckbox().click()); }
function submit() { const form = mount.querySelector('form'); check(form, 'Falta formulario'); form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); }
function submitButton() { const el = mount.querySelector<HTMLButtonElement>('button[type=submit]'); check(el, 'Falta botón de envío'); return el; }
function reload() { const button = [...mount.querySelectorAll('button')].find(item => item.textContent === 'Actualizar lista'); check(button, 'Falta actualizar'); act(() => button.click()); }
function fill(subscription = false) { set('paymentIntentId', 'pi_Synthetic123'); if (subscription) set('subscriptionId', 'sub_Synthetic456'); set('amountCents', '2045'); set('currency', 'eur'); }
function checkSafety() {
  check(text().includes('NO consulta Stripe'), 'Falta advertencia de no consulta');
  for (const word of ['familia', 'referencia', 'cargo', 'estado', 'importe', 'moneda', 'duplicados', 'recurrencia', 'no repitas']) check(text().includes(word), `Falta advertencia ${word}`);
  check(text().includes('no prueba identidad') && text().includes('ni acredita por sí misma un pago'), 'Faltan límites de identidad/pago');
}
function checkPost(index: number, subscription = false) {
  const call = calls[index]; check(call && call.options.method === 'POST', 'Falta POST');
  check(call.path === `/api/admin/stripe-manual/intents/${subscription ? '5' : first.id}/confirm`, 'Ruta incorrecta o perdió precisión BIGINT');
  check(call.options.credentials === 'same-origin' && call.options.redirect === 'error' && call.options.cache === 'no-store', 'Opciones inseguras');
  const body = JSON.parse(String(call.options.body));
  const expected = { paymentIntentId: 'pi_Synthetic123', ...(subscription ? { subscriptionId: 'sub_Synthetic456' } : {}), currency: 'eur', amountCents: 2045, confirmedInStripe: true };
  check(JSON.stringify(body) === JSON.stringify(expected), `Cuerpo incorrecto: ${JSON.stringify(body)}`);
}
async function start() { render(true); check(calls.length === 1, 'Falta GET'); await answer(0); checkSafety(); }
async function main() {
  const scenario = new URL(location.href).searchParams.get('scenario') || '';
  if (scenario === 'inert') {
    for (const flag of [undefined, false, 'true', 1, null, {}, []]) { render(flag); check(!mount.querySelector('form,button,input,select') && calls.length === 0, 'Opt-in no estricto'); }
    render(true); check(calls.length === 1 && !!calls[0].options.signal, 'Falta GET habilitado');
    render(false); check(calls[0].options.signal?.aborted && !mount.querySelector('form,button,input,select'), 'Deshabilitar no cancela ni oculta');
    await answer(0); check(!mount.textContent && calls.length === 1, 'GET obsoleto actualizó la vista');
  } else if (scenario === 'payment') {
    await start();
    check(mount.querySelectorAll('option').length === 3, 'No filtra las intenciones no abiertas');
    select(first.id); check(text().includes('Domicilio ficticio') && text().includes('Persona ficticia') && text().includes(reference) && text().includes('Cargo #33'), 'Faltan datos de la intención');
    check(!mount.querySelector('[aria-label="Consentimiento registrado"]') && !mount.querySelector('[name=consentReviewed]'), 'Pago único muestra consentimiento');
    check(!input('paymentIntentId').value && !input('amountCents').value && !input('currency').value && !checkbox().checked, 'Hay datos o confirmación preestablecidos');
    check(!mount.querySelector('[name=subscriptionId]') && submitButton().disabled, 'Pago único contiene suscripción o permite enviar');
    fill(); check(submitButton().disabled, 'Casilla obligatoria');
    act(() => submit()); check(calls.length === 1, 'Se envió sin casilla');
    confirm(); check(!submitButton().disabled, 'Datos válidos no habilitan');
    set('amountCents', '2000'); check(!checkbox().checked && submitButton().disabled, 'Cambiar importe no revoca declaración');
    confirm(); act(() => submit()); check(calls.length === 1, 'Aceptó importe no compatible');
    set('amountCents', '2045'); set('currency', 'USD'); confirm(); act(() => submit()); check(calls.length === 1, 'Aceptó moneda no compatible');
    set('currency', 'eur'); confirm();
    act(() => { submit(); submit(); }); check(Number(calls.length) === 2, 'Doble envío no bloqueado'); checkPost(1);
    check(submitButton().disabled && input('paymentIntentId').disabled, 'Envío en curso permite cambios');
    await answer(1, 200, { ok: true, message: 'sintético' });
    check(text().includes('según tu confirmación manual') && submitButton().disabled, 'Éxito o bloqueo incorrectos');
    act(() => submit()); check(Number(calls.length) === 2, 'Se repitió una conciliación completada');
  } else if (scenario === 'subscription') {
    await start(); select('5'); check(text().includes('Suscripción') && !input('subscriptionId').value, 'Falta suscripción vacía');
    const evidence = mount.querySelector('[aria-label="Consentimiento registrado"]'); check(evidence, 'No presenta la evidencia');
    const evidenceText = evidence.textContent || '';
    check(evidenceText.includes(second.consent_text) && evidenceText.includes(second.consent_version) && evidenceText.includes(second.consented_at_utc), 'Falta texto, versión o fecha exactos');
    check(!evidence.querySelector('script') && evidenceText.includes('no es prueba independiente') && evidenceText.includes('condiciones reales de Stripe'), 'Evidencia insegura o sin límites');
    check(!checkbox().checked && !consentCheckbox().checked, 'Declaraciones premarcadas');
    fill(true); confirm(); check(submitButton().disabled, 'No requiere revisión separada de evidencia');
    act(() => submit()); check(calls.length === 1, 'Envió sin revisar evidencia');
    reviewConsent(); check(!submitButton().disabled, 'No habilita con ambas declaraciones');
    act(() => submit()); checkPost(1, true);
    check(mount.querySelector('select')?.disabled, 'Selector activo durante POST');
    await answer(1, 200, { ok: true }); check(submitButton().disabled, 'Permite repetir éxito');
  } else if (scenario === 'subscription-incomplete') {
    render(true);
    const variants: Array<Record<string, unknown>> = [
      { consent_version: null }, { consent_version: '' }, { consent_version: ' \t' }, { consent_version: '\u200b' }, { consent_version: 7 }, { consent_version: 'x'.repeat(65) },
      { consent_text: null }, { consent_text: '' }, { consent_text: '\n  ' }, { consent_text: {} }, { consent_text: 'x'.repeat(1025) },
      { consented_at_utc: null }, { consented_at_utc: '' }, { consented_at_utc: '2027-02-30 12:00:00' }, { consented_at_utc: '0000-00-00 00:00:00' },
      { consented_at_utc: '2027-02-03T14:05:06Z' }, { consented_at_utc: '2027-02-03 25:00:00' }, { consented_at_utc: 12 },
    ];
    for (let index = 0; index < variants.length; index++) {
      await answer(index, 200, { ok: true, intents: [{ ...second, ...variants[index] }] });
      select('5'); check(text().includes('evidencia registrada está incompleta'), `No advirtió evidencia incompleta ${index}`);
      fill(true); confirm(); check(consentCheckbox().disabled && submitButton().disabled, `Habilitó evidencia incompleta ${index}`);
      act(() => submit()); check(calls.length === index + 1, `Envió evidencia incompleta ${index}`);
      if (index + 1 < variants.length) reload();
    }
  } else if (scenario === 'refresh-consent') {
    await start(); select('5'); fill(true); confirm(); reviewConsent();
    reload(); await answer(1); check(!checkbox().checked && !consentCheckbox().checked && input('paymentIntentId').value === 'pi_Synthetic123', 'Recarga debe renovar ambas declaraciones sin perder datos iguales');
    confirm(); reviewConsent();
    reload(); await answer(2, 200, { ok: true, intents: [{ ...second, consent_text: 'Texto cambiado' }] });
    check(!mount.querySelector('form') && text().includes('descartado su borrador'), 'Cambio de texto no invalida borrador');
    select('5'); check(!input('paymentIntentId').value && !checkbox().checked && !consentCheckbox().checked, 'Cambio de evidencia conservó declaraciones');
    fill(true); confirm(); reviewConsent(); reload();
    await answer(3, 200, { ok: true, intents: [{ ...second, consent_text: 'Texto cambiado', consent_version: 'v-nueva' }] });
    check(!mount.querySelector('form'), 'Cambio de versión no invalida selección');
    select('5'); fill(true); confirm(); reviewConsent(); reload();
    await answer(4, 200, { ok: true, intents: [{ ...second, consent_text: 'Texto cambiado', consent_version: 'v-nueva', consented_at_utc: '2028-02-03 14:05:06' }] });
    check(!mount.querySelector('form') && calls.length === 5, 'Cambio de fecha no invalida selección');
  } else if (scenario === 'consent-race') {
    await start(); select('5'); fill(true); confirm(); reviewConsent();
    act(() => { consentCheckbox().click(); submit(); });
    check(calls.length === 1 && submitButton().disabled, 'Envió tras retirar revisión en el mismo evento');
  } else if (scenario === 'payment-extra-consent') {
    render(true); await answer(0, 200, { ok: true, intents: [{ ...first, consent_text: 'SECRETO', consent_version: 'SECRETO', consented_at_utc: '2027-01-01 00:00:00' }] });
    select(first.id); check(!text().includes('SECRETO') && !mount.querySelector('[aria-label="Consentimiento registrado"]'), 'Mostró evidencia ajena a suscripción');
    fill(); confirm(); act(() => submit()); checkPost(1);
  } else if (scenario.startsWith('post-')) {
    await start(); select(first.id); fill(); confirm(); act(() => submit()); checkPost(1);
    const kind = scenario.slice(5);
    if (kind === 'network') await reject(1);
    else if (kind === 'malformed') await answer(1, 200, { ok: false });
    else await answer(1, Number(kind), { ok: false, error: 'SECRETO SINTÉTICO' });
    check(text().includes('No repitas el envío') && text().includes('incierto'), 'Falta advertencia de resultado incierto');
    check(!text().includes('SECRETO SINTÉTICO'), 'Filtra detalle no confiable');
    check(input('paymentIntentId').value === 'pi_Synthetic123' && input('amountCents').value === '2045' && input('currency').value === 'eur', 'Perdió el formulario');
    check(!checkbox().checked && checkbox().disabled && submitButton().disabled, 'No bloquea el reenvío');
    act(() => submit()); reload(); check(calls.length === 3 && !calls[2].options.method, 'Reenvió automáticamente o no permite GET manual');
    await answer(2); check(input('paymentIntentId').value === 'pi_Synthetic123' && submitButton().disabled, 'Recarga altera borrador o elimina bloqueo');
  } else if (scenario.startsWith('get-')) {
    render(true); const kind = scenario.slice(4);
    if (kind === 'network') await reject(0);
    else if (kind === 'malformed') await answer(0, 200, { ok: true, intents: [{ ...first, reference: 'no-opaca' }] });
    else if (kind === 'newline') await answer(0, 200, { ok: true, intents: [{ ...first, reference: reference + '\n' }] });
    else if (kind === 'duplicate') await answer(0, 200, { ok: true, intents: [first, first] });
    else if (kind === 'bad-id') await answer(0, 200, { ok: true, intents: [{ ...first, id: '18446744073709551616' }] });
    else await answer(0, Number(kind), { ok: false });
    check(!!mount.querySelector('[role=alert]') && !mount.querySelector('form') && calls.length === 1, 'Error GET inseguro');
    reload(); check(Number(calls.length) === 2, 'La carga debe ser manual'); await answer(1); check(!!mount.querySelector('select'), 'No se recuperó la lista');
  } else if (scenario === 'stale') {
    render(true); render(false); render(true); check(calls.length === 2 && calls[0].options.signal?.aborted, 'GET anterior no cancelado');
    await answer(1, 200, { ok: true, intents: [second] }); await answer(0, 200, { ok: true, intents: [first] });
    check(mount.querySelector('option[value="5"]') && !mount.querySelector(`option[value="${first.id}"]`), 'Respuesta obsoleta sobrescribe la nueva');
  } else if (scenario === 'refresh-change') {
    await start(); select(first.id); set('paymentIntentId', 'pi_Synthetic123'); reload();
    await answer(1, 200, { ok: true, intents: [{ ...first, family_address: 'Cambio ficticio' }] });
    check(!mount.querySelector('form') && text().includes('descartado su borrador'), 'El cambio de domicilio no revoca selección');
    select(first.id); check(!input('paymentIntentId').value && !checkbox().checked, 'Conservó datos obsoletos');
  } else if (scenario === 'refresh-hidden-change') {
    await start(); select(first.id); set('paymentIntentId', 'pi_Synthetic123'); select('5'); reload();
    await answer(1, 200, { ok: true, intents: [{ ...first, family_id: '99' }, second] });
    select(first.id); check(!input('paymentIntentId').value && !checkbox().checked, 'Conservó borrador obsoleto que no estaba seleccionado');
  } else if (scenario === 'refresh-failure') {
    await start(); select(first.id); fill(); confirm(); reload(); await answer(1, 503, { ok: false });
    check(input('paymentIntentId').value === 'pi_Synthetic123' && submitButton().disabled, 'Error de lectura perdió el borrador o dejó enviar');
    act(() => submit()); check(calls.length === 2, 'Permitió confirmar desde una lista obsoleta');
    reload(); await answer(2); check(!checkbox().checked && input('paymentIntentId').value === 'pi_Synthetic123', 'La recuperación perdió datos o mantuvo la confirmación');
  } else if (scenario === 'family-lock') {
    render(true); await answer(0, 200, { ok: true, intents: [first, { ...second, family_id: first.family_id }] });
    select(first.id); fill(); confirm(); act(() => submit()); await answer(1, 503, { ok: false });
    select('5'); check(checkbox().disabled && submitButton().disabled && text().includes('envío previo'), 'No bloqueó otra intención de la misma familia');
    act(() => submit()); check(calls.length === 2, 'Permitió envío para la misma familia');
  } else if (scenario === 'unmount') {
    await start(); select(first.id); fill(); confirm(); act(() => submit()); checkPost(1);
    render(false); check(calls[1].options.signal?.aborted && !mount.querySelector('form'), 'POST no cancelado al desmontar');
    render(true); await answer(2); select(first.id); check(submitButton().disabled && checkbox().disabled && text().includes('envío previo'), 'Desmontar eliminó el bloqueo incierto');
    await answer(1, 200, { ok: true }); check(submitButton().disabled && !text().includes('ha registrado la conciliación'), 'Respuesta POST obsoleta modificó la nueva vista');
  } else if (scenario === 'strict') {
    render(true, true); check(calls.length === 2 && calls[0].options.signal?.aborted, 'StrictMode debe cancelar la carga anterior');
    await answer(1); await answer(0, 200, { ok: true, intents: [closed] });
    check(mount.querySelector('option[value="5"]'), 'StrictMode bloqueó la carga o aceptó resultado obsoleto');
  } else if (scenario === 'race') {
    await start(); select(first.id); fill(); confirm();
    const el = input('amountCents');
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, '2000'); el.dispatchEvent(new Event('input', { bubbles: true })); submit(); });
    check(calls.length === 1, 'Envío utilizó declaración obsoleta tras cambio simultáneo');
  } else throw new Error(`Escenario desconocido: ${scenario}`);
  check(unexpected === 0, 'Se intentó red no simulada');
  act(() => root.unmount());
}
main().then(() => { document.getElementById('result')!.textContent = 'OK'; }, error => { document.getElementById('result')!.textContent = `ERROR: ${error instanceof Error ? error.message : String(error)}`; });
