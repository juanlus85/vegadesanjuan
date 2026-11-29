-- Integrada en migrate.js después de schema.sql, event_attendance_details.sql
-- y event_communications.sql. Inspeccionar el esquema y ensayar en una base
-- aislada; evaluar recuperación con las copias existentes. DDL confirma
-- implícitamente e IF NOT EXISTS no
-- repara tablas antiguas. Todas las instancias escritoras deben actualizarse a
-- la vez; no activar sin los predicados y comprobaciones indicados al integrar.
-- El desglose compartido aún no existía en el esquema. La ruta manual debe
-- escribirlo también; no rellenar históricos adivinando datos desconocidos.
CREATE TABLE IF NOT EXISTS event_ticket_order_details (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  adult_qty INT UNSIGNED NOT NULL,
  child_qty INT UNSIGNED NOT NULL,
  guest_qty INT UNSIGNED NOT NULL,
  CONSTRAINT fk_event_ticket_detail_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_card_attempts (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reference CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  environment ENUM('test','live') NOT NULL,
  adult_qty INT UNSIGNED NOT NULL,
  child_qty INT UNSIGNED NOT NULL,
  guest_qty INT UNSIGNED NOT NULL,
  member_price_cents INT UNSIGNED NOT NULL,
  guest_price_cents INT UNSIGNED NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  state ENUM('created','open','paid','expired','failed','needs_review') NOT NULL DEFAULT 'created',
  stripe_session_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  stripe_payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  checkout_url TEXT NULL,
  review_reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at_utc DATETIME NOT NULL,
  updated_at_utc DATETIME NOT NULL,
  UNIQUE KEY uq_event_card_request (family_id,request_key),
  UNIQUE KEY uq_event_card_reference (reference),
  UNIQUE KEY uq_event_card_session (stripe_session_id),
  UNIQUE KEY uq_event_card_intent (stripe_payment_intent_id),
  KEY ix_event_card_event_family (event_id,family_id),
  CONSTRAINT fk_event_card_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id),
  CONSTRAINT fk_event_card_event FOREIGN KEY (event_id) REFERENCES events(id),
  CONSTRAINT fk_event_card_family FOREIGN KEY (family_id) REFERENCES families(id),
  CONSTRAINT fk_event_card_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Serializa un evento de pago y uno de riesgo para el mismo PaymentIntent,
-- incluso cuando el riesgo llega antes de que se asocie al pedido. No purgar
-- mientras haya procesos activos ni antes de completar la retención acordada.
CREATE TABLE IF NOT EXISTS event_card_pi_locks (
  payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Solo identificadores y datos necesarios para conciliación, no payload ni email.
-- Las incidencias no vinculables quedan durables y deben revisarse; no se
-- presume que todos los eventos del endpoint pertenezcan a esta aplicación.
CREATE TABLE IF NOT EXISTS event_card_webhook_events (
  event_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  event_type VARCHAR(120) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payload_sha256 BINARY(32) NOT NULL,
  livemode BOOLEAN NOT NULL,
  object_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  payment_intent_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reference CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NULL,
  amount_cents INT UNSIGNED NULL,
  currency VARCHAR(10) CHARACTER SET ascii COLLATE ascii_bin NULL,
  order_id BIGINT UNSIGNED NULL,
  result ENUM('handled','ignored','needs_review') NOT NULL,
  reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at_utc DATETIME NOT NULL,
  KEY ix_event_card_webhook_intent (payment_intent_id),
  KEY ix_event_card_webhook_review (result,created_at_utc),
  CONSTRAINT fk_event_card_webhook_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
