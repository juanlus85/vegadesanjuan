import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import MemberArea from '../client/src/components/MemberArea';
import AdminArea from '../client/src/components/AdminArea';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const scenario = new URL(location.href).searchParams.get('scenario') || '';
const in2026 = scenario === '2026';
const RealDate = Date;
class Clock extends RealDate {
  constructor(value?: any) { super(value === undefined ? (in2026 ? '2026-06-01T12:00:00Z' : '2027-06-01T12:00:00Z') : value); }
  static now() { return new RealDate(in2026 ? '2026-06-01T12:00:00Z' : '2027-06-01T12:00:00Z').getTime(); }
}
(globalThis as any).Date = Clock;
customElements.define('stripe-buy-button', class extends HTMLElement {});
let unexpected = 0;
const calls: { path: string; options: RequestInit }[] = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
const user = { id: 11, familyId: 21, name: 'Socio sintético', email: 'socio@example.invalid', role: 'member' };
const family = { id: 21, status: scenario === 'inactive' ? 'pending' : 'active' };
const charge: any = { id: 31, family_id: 21, kind: 'annual', year: 2027, status: 'pending', amount_cents: 2000, due_date: '2027-01-01', description: 'Cuota sintética' };
if (scenario === 'paid') charge.status = 'paid';
if (scenario === 'extra') charge.kind = 'extra';
if (scenario === 'wrong-family') charge.family_id = 22;
if (scenario === 'wrong-amount') charge.amount_cents = 1999;
if (scenario === 'future-date') charge.due_date = '2027-12-01';
if (scenario === 'past-year') { charge.year = 2026; charge.due_date = '2026-01-01'; }
if (scenario === 'future-year') { charge.year = 2028; charge.due_date = '2028-01-01'; }
if (scenario === '2026') { charge.year = 2026; charge.due_date = '2026-01-01'; }
window.fetch = (async (input: RequestInfo | URL, options: RequestInit = {}) => {
  const path = String(input); calls.push({ path, options });
  if (scenario === 'admin') {
    if (path === '/api/auth/me') return json({ ok: true, user: { id: 1, name: 'Admin', role: 'admin', familyId: null }, family: null });
    if (path === '/api/admin/overview') return json({ ok: true, counts: {} });
    if (path === '/api/admin/families') return json({ ok: true, families: [] });
    if (path === '/api/admin/charges') return json({ ok: true, charges: [] });
    if (path === '/api/admin/events') return json({ ok: true, events: [] });
    if (path === '/api/admin/settings') return json({ ok: true, settings: {} });
    if (path === '/api/admin/stripe-manual/intents') return json({ ok: true, intents: [] });
  } else {
    if (path === '/api/auth/me') return json({ ok: true, user, family });
    if (path === '/api/member/summary/v2') return json({ ok: true, identity: { userId: 11, familyId: 21 }, family, charges: [charge], members: [], payments: [] });
    if (path === '/api/member/events/v2') return json({ ok: true, identity: { userId: 11, familyId: 21 }, events: [] });
    if (path === '/api/member/card/status') return json({ ok: true, enabledTest: true, consentVersion: 'test', consentText: 'Prueba sintética' });
    if (path.startsWith('/api/member/transfer-proof/v3')) return json({ ok: true, targetType: 'charge', targetId: 31, proofs: [] });
    if (path === '/api/member/stripe-manual/intents/v2') {
      const body = JSON.parse(String(options.body));
      return json({ ok: true, identity: { userId: 11, familyId: 21 }, intent: { id: 41, chargeId: 31, mode: body.mode, reference: 'A'.repeat(43) } }, 201);
    }
  }
  unexpected++; throw new Error(`Red no permitida: ${path}`);
}) as typeof fetch;
XMLHttpRequest.prototype.open = (() => { unexpected++; throw new Error('Red bloqueada'); }) as typeof XMLHttpRequest.prototype.open;
function check(v: unknown, message: string): asserts v { if (!v) throw new Error(`${message}: ${document.body.textContent}`); }
async function run() {
  const root = createRoot(document.getElementById('root')!);
  await act(async () => { root.render(<MemoryRouter initialEntries={[scenario === 'admin' ? '/admin/cuotas' : '/socios/cuotas']}>{scenario === 'admin' ? <AdminArea /> : <MemberArea />}</MemoryRouter>); });
  for (let i = 0; i < 100 && !document.querySelector('.pv-heading'); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  check(document.querySelector('.pv-heading'), 'El panel no terminó de cargar');
  if (scenario === 'admin') {
    for (let i = 0; i < 100 && !calls.some(c => c.path === '/api/admin/stripe-manual/intents'); i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    check(document.querySelector('[aria-label="Revisión manual de Stripe"]'), 'Falta revisión administrativa');
    check(calls.some(c => c.path === '/api/admin/stripe-manual/intents'), 'No se ha consultado la revisión');
  } else {
    const section = document.querySelector<HTMLElement>('[aria-label="Pago con tarjeta de cuota anual"]');
    check(!!section === (scenario === 'eligible'), 'La visibilidad no corresponde a la elegibilidad');
    if (scenario === '2026') {
      check(!document.querySelector('stripe-buy-button') && !document.body.textContent?.includes('Preparar pago seguro') && !document.body.textContent?.includes('Probar suscripción con Stripe'), '2026 no debe ofrecer botones de cuota');
      check(!calls.some(c => c.path.startsWith('/api/member/transfer-proof')), '2026 exento no ofrece justificante de cuota');
    }
    if (scenario === 'eligible') {
      check(section, 'Falta formulario');
      const storageKey = 'stripe-manual-annual:v1:21:31';
      check(localStorage.getItem(storageKey) === null, 'La prueba empezó con un bloqueo anterior');
      const form = section.querySelector('form');
      check(form, 'Falta formulario sin bloqueo');
      // El POST se registra antes de consumir su respuesta y verificar de nuevo
      // la sesión. Esperar el render observable permite completar ambas fases
      // y procesar los cambios de React sin contar microtareas.
      await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
      const deadline = performance.now() + 15000;
      while (!section.querySelector('stripe-buy-button') && performance.now() < deadline) {
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      }
      const post = calls.filter(c => c.path === '/api/member/stripe-manual/intents/v2');
      check(post.length === 1 && post[0].options.method === 'POST', 'Debe crear una intención sintética');
      const h = post[0].options.headers as Record<string, string>;
      check(h['X-Expected-User-Id'] === '11' && h['X-Expected-Family-Id'] === '21', 'Faltan cabeceras de identidad');
      check(JSON.stringify(JSON.parse(String(post[0].options.body))) === JSON.stringify({ chargeId: 31, mode: 'payment', consent: false }), 'Cuerpo inesperado');
      check(localStorage.getItem(storageKey) === 'revision-requerida', 'Falta la protección del intento sintético');
      check(section.querySelector('stripe-buy-button')?.getAttribute('client-reference-id') === 'A'.repeat(43), 'No se integró la referencia sintética');
      check(!document.querySelector('script[src^="https://js.stripe.com/"]'), 'Se intentó cargar Stripe real');
    }
  }
  check(unexpected === 0, 'Hubo una petición no autorizada');
}
run().then(() => { document.getElementById('result')!.textContent = 'OK'; }, e => { document.getElementById('result')!.textContent = `ERROR: ${e.message}`; });
