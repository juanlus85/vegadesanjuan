-- Diseño aditivo; aplicar solo mediante la migración/integración supervisada.
-- Requiere previamente families, users, charges y subscription_attempts compatibles
-- con database/schema.sql y database/subscriptions.sql, e InnoDB transaccional.
-- CREATE TABLE IF NOT EXISTS NO comprueba ni corrige una tabla ya existente:
-- antes de cualquier integración un operador debe comparar todas las columnas,
-- tipos, nulabilidad, collations, índices, claves foráneas y motor con este diseño.
-- Los IDs opacos Stripe usan utf8mb4_bin solo en tablas nuevas; CREATE IF NOT
-- EXISTS NO convierte collations existentes. La inspección y migración de
-- producción quedan pendientes de diseño y pruebas. No se garantiza TiDB.
-- El DDL MySQL puede producir COMMIT implícito; no ejecutar como parte de una
-- transacción de negocio ni tratar este archivo como una migración aplicada.
--
-- La creación confirma primero needs_review. Otra transacción revalida y la
-- abre. Una caída o respuesta incierta conserva needs_review u open; nunca se
-- borra automáticamente. Sin un COMMIT confirmado no se entrega la referencia.
-- En ambas fases otros pagos cooperativos deben bloquear familia y consultar
-- esta tabla; una ausencia tras COMMIT incierto de la primera fase no puede
-- haber expuesto un botón, pero requiere revisión antes de repetir.
-- Exclusividad por cargo incluso si el intento se cancela o reconcilia. El índice
-- familiar facilita la inspección/bloqueo de intentos; no impone por sí solo la
-- exclusividad familiar. TODOS los escritores de pagos, conciliación, bajas y
-- suscripciones deberán coordinarse con el mismo bloqueo de familia y comprobar
-- esta tabla antes de que el modo se considere seguro para integración real.
CREATE TABLE IF NOT EXISTS stripe_manual_intents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  reference CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  charge_id BIGINT UNSIGNED NOT NULL,
  mode ENUM('payment','subscription') NOT NULL,
  state ENUM('open','reconciled','needs_review','cancelled') NOT NULL DEFAULT 'open',
  consent_version VARCHAR(64) NULL,
  consent_text VARCHAR(1024) NULL,
  consented_at_utc DATETIME NULL,
  stripe_payment_intent_id VARCHAR(255) COLLATE utf8mb4_bin NULL,
  stripe_subscription_id VARCHAR(255) COLLATE utf8mb4_bin NULL,
  created_at_utc DATETIME NOT NULL,
  reconciled_at_utc DATETIME NULL,
  UNIQUE KEY uq_manual_intent_reference (reference),
  UNIQUE KEY uq_manual_intent_charge (charge_id),
  UNIQUE KEY uq_manual_intent_payment_intent (stripe_payment_intent_id),
  UNIQUE KEY uq_manual_intent_subscription (stripe_subscription_id),
  KEY ix_manual_intent_family (family_id),
  CONSTRAINT fk_manual_intent_family FOREIGN KEY (family_id) REFERENCES families(id),
  CONSTRAINT fk_manual_intent_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_manual_intent_charge FOREIGN KEY (charge_id) REFERENCES charges(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
