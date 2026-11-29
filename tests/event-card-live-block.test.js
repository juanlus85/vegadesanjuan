import test from 'node:test';
import assert from 'node:assert/strict';
import { eventCardConfig, eventCardWebhookConfig } from '../server/lib/event-card-config.js';

// Valores deliberadamente ficticios: nunca se realiza una llamada a Stripe.
test('el checkout live permanece bloqueado incluso con el flag activo y no bloquea su webhook', () => {
  Object.assign(process.env, {
    EVENT_CARD_STRIPE_MODE: 'live',
    EVENT_CARD_STRIPE_SECRET_KEY: 'sk_live_FICTICIO',
    EVENT_CARD_STRIPE_WEBHOOK_SECRET: 'whsec_FICTICIO',
    EVENT_CARD_STRIPE_ENABLED: 'true',
    APP_ORIGIN: 'https://example.invalid',
  });
  assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503 && /desactivado/.test(error.message));
  assert.equal(eventCardWebhookConfig().mode, 'live');
});

test('el bloqueo de live no impide configurar checkout sintético en modo test', () => {
  Object.assign(process.env, {
    EVENT_CARD_STRIPE_MODE: 'test',
    EVENT_CARD_STRIPE_SECRET_KEY: 'sk_test_FICTICIO',
    EVENT_CARD_STRIPE_WEBHOOK_SECRET: 'whsec_FICTICIO',
    EVENT_CARD_STRIPE_ENABLED: 'true',
    APP_ORIGIN: 'http://localhost:3000',
  });
  assert.equal(eventCardConfig({ checkout: true }).mode, 'test');
  process.env.EVENT_CARD_STRIPE_ENABLED = 'false';
  assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503);
});

test('ni Checkout ni webhook de prueba se admiten en producción', () => {
  Object.assign(process.env, {
    NODE_ENV: 'production',
    EVENT_CARD_STRIPE_MODE: 'test',
    EVENT_CARD_STRIPE_SECRET_KEY: 'sk_test_FICTICIO',
    EVENT_CARD_STRIPE_WEBHOOK_SECRET: 'whsec_FICTICIO',
    EVENT_CARD_STRIPE_ENABLED: 'true',
    APP_ORIGIN: 'https://example.invalid',
  });
  assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503);
  assert.throws(() => eventCardWebhookConfig(), error => error.status === 503);
});
