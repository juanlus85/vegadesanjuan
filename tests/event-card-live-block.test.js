import test from 'node:test';
import assert from 'node:assert/strict';
import { eventCardConfig, eventCardWebhookConfig } from '../server/lib/event-card-config.js';

// Valores deliberadamente ficticios: construir el SDK no realiza peticiones.
const names = ['NODE_ENV', 'EVENT_CARD_STRIPE_MODE', 'EVENT_CARD_STRIPE_SECRET_KEY', 'EVENT_CARD_STRIPE_WEBHOOK_SECRET', 'EVENT_CARD_STRIPE_ENABLED', 'APP_ORIGIN'];
test('checkout live exige activación explícita, credenciales del mismo modo, webhook y origen válido', () => {
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const base = { NODE_ENV: 'production', EVENT_CARD_STRIPE_MODE: 'live', EVENT_CARD_STRIPE_SECRET_KEY: 'sk_live_FICTICIO',
    EVENT_CARD_STRIPE_WEBHOOK_SECRET: 'whsec_FICTICIO', EVENT_CARD_STRIPE_ENABLED: 'true', APP_ORIGIN: 'https://example.invalid' };
  try {
    Object.assign(process.env, base);
    assert.equal(eventCardConfig({ checkout: true }).mode, 'live');
    process.env.EVENT_CARD_STRIPE_SECRET_KEY = 'rk_live_FICTICIO';
    assert.equal(eventCardConfig({ checkout: true }).mode, 'live');
    for (const [name, value] of [
      ['EVENT_CARD_STRIPE_ENABLED', 'false'], ['EVENT_CARD_STRIPE_ENABLED', 'TRUE'], ['EVENT_CARD_STRIPE_ENABLED', '1'],
      ['EVENT_CARD_STRIPE_SECRET_KEY', 'sk_test_FICTICIO'], ['EVENT_CARD_STRIPE_SECRET_KEY', 'rk_test_FICTICIO'],
      ['EVENT_CARD_STRIPE_WEBHOOK_SECRET', 'malformado'], ['EVENT_CARD_STRIPE_MODE', 'bad'], ['APP_ORIGIN', 'http://example.invalid'],
    ]) {
      Object.assign(process.env, base, { [name]: value });
      assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503, `${name}=${value}`);
    }
    Object.assign(process.env, base); delete process.env.EVENT_CARD_STRIPE_ENABLED;
    assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503);
    process.env.EVENT_CARD_STRIPE_ENABLED = 'false';
    delete process.env.EVENT_CARD_STRIPE_SECRET_KEY; delete process.env.APP_ORIGIN;
    assert.equal(eventCardWebhookConfig().mode, 'live', 'el webhook no depende del flag, la clave del checkout ni APP_ORIGIN');
  } finally { for (const [name, value] of Object.entries(old)) value === undefined ? delete process.env[name] : process.env[name] = value; }
});

test('el modo test solo funciona fuera de producción; también queda prohibido su webhook en producción', () => {
  const old = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    Object.assign(process.env, { NODE_ENV: 'test', EVENT_CARD_STRIPE_MODE: 'test', EVENT_CARD_STRIPE_SECRET_KEY: 'sk_test_FICTICIO',
      EVENT_CARD_STRIPE_WEBHOOK_SECRET: 'whsec_FICTICIO', EVENT_CARD_STRIPE_ENABLED: 'true', APP_ORIGIN: 'http://localhost:3000' });
    assert.equal(eventCardConfig({ checkout: true }).mode, 'test');
    process.env.EVENT_CARD_STRIPE_ENABLED = 'false';
    assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503);
    assert.equal(eventCardWebhookConfig().mode, 'test');
    process.env.NODE_ENV = 'production';
    process.env.EVENT_CARD_STRIPE_ENABLED = 'true';
    assert.throws(() => eventCardConfig({ checkout: true }), error => error.status === 503);
    assert.throws(() => eventCardWebhookConfig(), error => error.status === 503);
  } finally { for (const [name, value] of Object.entries(old)) value === undefined ? delete process.env[name] : process.env[name] = value; }
});
