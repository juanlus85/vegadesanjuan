-- Diseño preparatorio, NO activa Stripe ni se aplica desde scripts/migrate.js.
-- Requiere schema.sql, subscriptions.sql y stripe_manual_intents.sql, tablas
-- InnoDB comprobadas e idénticas al esquema esperado. MySQL 8.0 y MariaDB usan
-- DDL con COMMIT implícito: inspeccionar primero, realizar copia y ensayar en BD
-- aislada. IF NOT EXISTS NO valida ni transforma una tabla ya existente.
-- TiDB y motores/proxies no se han verificado. No usar datos o claves de prueba
-- en la BD operativa, ni mezclar claves/eventos test y live en una instalación.
--
-- La familia y el cargo se bloquean antes de insertar también payments.status=
-- 'pending', incluso para suscripción. Así los escritores existentes que sí
-- revisan payments detectan el intento. Todos los demás escritores deben ser
-- auditados para usar el mismo protocolo; esta tabla no los obliga a cumplirlo.
-- Una fila por cargo se conserva incluso tras un fallo/expiración/reembolso:
-- su resolución y eventual reintento exigen reconciliación administrativa
-- contrastada con Stripe, no borrado automático ni repetición tras 24 horas.
CREATE TABLE IF NOT EXISTS stripe_checkout_v2_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  reference CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment ENUM('test','live') NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  charge_id BIGINT UNSIGNED NOT NULL,
  payment_id BIGINT UNSIGNED NOT NULL,
  mode ENUM('payment','subscription') NOT NULL,
  expected_cents INT UNSIGNED NOT NULL,
  currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  consent_version VARCHAR(64) NULL,
  consent_text TEXT NULL,
  consented_at_utc DATETIME NULL,
  state ENUM('created','open','paid','expired','failed','cancelled','refunded','needs_review') NOT NULL DEFAULT 'created',
  stripe_session_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  stripe_customer_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  stripe_subscription_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  stripe_payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  stripe_invoice_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  session_expires_at BIGINT UNSIGNED NOT NULL,
  created_at_utc DATETIME NOT NULL,
  updated_at_utc DATETIME NOT NULL,
  -- Conservadora: solo una suscripción v2 por familia, incluso cancelada.
  subscription_family_id BIGINT UNSIGNED GENERATED ALWAYS AS
    (CASE WHEN mode = 'subscription' THEN family_id ELSE NULL END) STORED,
  UNIQUE KEY uq_checkout_v2_reference (reference),
  UNIQUE KEY uq_checkout_v2_charge (charge_id),
  UNIQUE KEY uq_checkout_v2_payment (payment_id),
  UNIQUE KEY uq_checkout_v2_subscription_family (subscription_family_id),
  UNIQUE KEY uq_checkout_v2_session (stripe_session_id),
  UNIQUE KEY uq_checkout_v2_customer (stripe_customer_id),
  UNIQUE KEY uq_checkout_v2_subscription (stripe_subscription_id),
  UNIQUE KEY uq_checkout_v2_payment_intent (stripe_payment_intent_id),
  UNIQUE KEY uq_checkout_v2_invoice (stripe_invoice_id),
  KEY ix_checkout_v2_family (family_id),
  CONSTRAINT fk_checkout_v2_family FOREIGN KEY (family_id) REFERENCES families(id),
  CONSTRAINT fk_checkout_v2_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_checkout_v2_charge FOREIGN KEY (charge_id) REFERENCES charges(id),
  CONSTRAINT fk_checkout_v2_payment FOREIGN KEY (payment_id) REFERENCES payments(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Los identificadores Stripe anteriores se validan como ASCII sin espacios en
-- aplicación antes de compararse. ascii_bin puede tratar espacios finales como
-- iguales: no almacenar identificadores no canónicos. El webhook actual solo
-- acepta livemode=false y usa stripe_events para deduplicar transaccionalmente.
-- Las renovaciones, cancelación, reembolsos, disputas y versiones de evento
-- requieren implementación y pruebas de integración antes de habilitar live.
