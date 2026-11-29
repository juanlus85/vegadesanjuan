import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Solo inspección estática de archivos: sin conexiones ni motor de base de datos.
const paths = ['schema.sql', 'subscriptions.sql', 'stripe_manual_intents.sql'];
const files = Object.fromEntries(await Promise.all(paths.map(async path =>
  [path, await readFile(new URL(`../database/${path}`, import.meta.url), 'utf8')])));
const clean = text => text.replace(/^\s*--.*$/gm, '');
const tables = new Map();
for (const [file, source] of Object.entries(files)) {
  for (const match of clean(source).matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+)\s*\(([\s\S]*?)\)\s*ENGINE\s*=\s*InnoDB\s+DEFAULT\s+CHARSET\s*=\s*utf8mb4\s+COLLATE\s*=\s*utf8mb4_unicode_ci\s*;/gi)) {
    assert.ok(!tables.has(match[1]), `Tabla repetida: ${match[1]}`);
    tables.set(match[1], { file, body: match[2] });
  }
}
const expected = [
  ['schema.sql', 'families', 'stripe_customer_id', null],
  ['schema.sql', 'families', 'stripe_subscription_id', null],
  ['schema.sql', 'ticket_orders', 'stripe_session_id', 'uq_ticket_stripe_session'],
  ['schema.sql', 'payments', 'stripe_session_id', 'uq_payment_session'],
  ['schema.sql', 'payments', 'stripe_payment_intent_id', 'uq_payment_intent'],
  ['schema.sql', 'payments', 'stripe_invoice_id', 'uq_payment_invoice'],
  ['schema.sql', 'stripe_events', 'event_id', 'PRIMARY'],
  ['subscriptions.sql', 'subscription_attempts', 'stripe_session_id', 'uq_subscription_attempt_session'],
  ['subscriptions.sql', 'subscription_attempts', 'stripe_customer_id', 'uq_subscription_attempt_customer'],
  ['subscriptions.sql', 'subscription_attempts', 'stripe_subscription_id', 'uq_subscription_attempt_subscription'],
  ['stripe_manual_intents.sql', 'stripe_manual_intents', 'stripe_payment_intent_id', 'uq_manual_intent_payment_intent'],
  ['stripe_manual_intents.sql', 'stripe_manual_intents', 'stripe_subscription_id', 'uq_manual_intent_subscription'],
];

test('todos los IDs opacos Stripe declarados conservan tipo/nulabilidad y usan utf8mb4_bin', () => {
  const found = [];
  for (const [table, { file, body }] of tables) {
    for (const match of body.matchAll(/\b(stripe_[a-z_]+_id)\s+(?=[a-z])/gi)) found.push(`${file}:${table}:${match[1]}`);
    if (table === 'stripe_events' && /\bevent_id\s+(?=[a-z])/i.test(body)) found.push(`${file}:${table}:event_id`);
  }
  assert.deepEqual(found.sort(), expected.map(([f, t, c]) => `${f}:${t}:${c}`).sort());
  for (const [file, table, column, index] of expected) {
    const info = tables.get(table);
    assert.equal(info?.file, file, `${table} en ${file}`);
    const declaration = index === 'PRIMARY' ? 'NOT\\s+NULL\\s+PRIMARY\\s+KEY' : 'NULL';
    assert.match(info.body, new RegExp(`\\b${column}\\s+VARCHAR\\(255\\)\\s+COLLATE\\s+utf8mb4_bin\\s+${declaration}(?=\\s*[,\\n])`, 'i'), `${table}.${column}`);
    if (index && index !== 'PRIMARY') {
      assert.match(info.body, new RegExp(`\\bUNIQUE\\s+KEY\\s+${index}\\s*\\(\\s*${column}\\s*\\)`, 'i'), index);
    }
  }
});

test('no se cambia el texto ordinario, las claves del prototipo o los DDL aditivos', () => {
  for (const [file, source] of Object.entries(files)) {
    assert.doesNotMatch(clean(source), /\bALTER\s+TABLE\b/i, file);
    const creates = [...clean(source).matchAll(/\bCREATE\s+TABLE\b/gi)].length;
    assert.equal([...tables.values()].filter(item => item.file === file).length, creates, `${file}: tablas y collation por defecto`);
    assert.match(source, /CREATE[\s\S]*IF NOT[\s\S]*EXISTS[\s\S]*(?:NO convierte|no\s*--\s*convierte)/i, `${file}: advertencia de tablas existentes`);
  }
  assert.match(tables.get('users').body, /email\s+VARCHAR\(255\)\s+NOT NULL/i);
  assert.match(tables.get('payments').body, /reference\s+VARCHAR\(255\)\s+NULL/i);
  assert.match(tables.get('stripe_events').body, /event_type\s+VARCHAR\(120\)\s+NOT NULL/i);
  assert.match(tables.get('subscription_attempts').body, /consent_text\s+TEXT\s+NOT NULL/i);
  const manual = tables.get('stripe_manual_intents').body;
  assert.match(manual, /consent_text\s+VARCHAR\(1024\)\s+NULL/i);
  assert.match(manual, /reference\s+CHAR\(43\)\s+CHARACTER SET ascii\s+COLLATE ascii_bin\s+NOT NULL/i);
  for (const [name, column] of [['uq_manual_intent_reference', 'reference'], ['uq_manual_intent_charge', 'charge_id']]) {
    assert.match(manual, new RegExp(`UNIQUE KEY ${name}\\s*\\(${column}\\)`, 'i'));
  }
  assert.match(manual, /KEY\s+ix_manual_intent_family\s*\(family_id\)/i);
});
