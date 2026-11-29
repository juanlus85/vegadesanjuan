-- Cartero público: diseño aditivo para MySQL 8+/MariaDB con InnoDB.
-- REQUIERE schema.sql, event_payment_methods.sql y manual_bank_references.sql.
-- No ejecutar sin migrador,
-- respaldo, inspección de esquemas preexistentes y coordinación de TODOS los
-- escritores de aforo y de referencias. CREATE IF NOT EXISTS no repara tablas.
-- event_payment_config pertenece a event_payment_methods.sql: no se crea aquí.
-- Verificar event_id, transfer_allowed, bizum_allowed, bizum_destination y
-- public_cartero, InnoDB y clave única por event_id, antes de habilitar. Verificar
-- también la columna generada public_cartero_unique y su índice único: garantizan
-- que no se habiliten dos eventos públicos incluso bajo cambios concurrentes.
-- El migrador debe comprobar previamente que target_type contiene EXACTAMENTE
-- enum('ticket_order','charge') o enum('ticket_order','charge','public_event_order').
-- No reducir un enum diferente ni ejecutar el ALTER si hay valores adicionales.
-- Solo tras preflight y reconciliación históricos puede el migrador ejecutar:
-- ALTER TABLE manual_bank_references MODIFY COLUMN target_type
--   ENUM('ticket_order','charge','public_event_order') NOT NULL;
-- ALTER no es transaccional en MySQL; probar previamente en entorno aislado.

CREATE TABLE IF NOT EXISTS public_event_orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  token_hash BINARY(32) NOT NULL,
  request_hash BINARY(32) NOT NULL,
  status ENUM('pending','paid','needs_review','cancelled') NOT NULL DEFAULT 'pending',
  declared_member BOOLEAN NOT NULL,
  adult_qty INT UNSIGNED NOT NULL, child_qty INT UNSIGNED NOT NULL, guest_qty INT UNSIGNED NOT NULL,
  member_price_cents INT UNSIGNED NOT NULL, guest_price_cents INT UNSIGNED NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  full_name VARCHAR(160) NOT NULL, email VARCHAR(254) NOT NULL, phone VARCHAR(40) NOT NULL,
  urbanization VARCHAR(160) NOT NULL, street VARCHAR(160) NOT NULL, street_number VARCHAR(40) NOT NULL,
  block VARCHAR(40) NOT NULL DEFAULT '', floor VARCHAR(40) NOT NULL DEFAULT '', letter VARCHAR(40) NOT NULL DEFAULT '',
  comments TEXT NOT NULL,
  payment_method ENUM('transfer','bizum') NOT NULL,
  bizum_destination VARCHAR(255) NOT NULL DEFAULT '',
  bank_reference VARCHAR(255) NULL, paid_at DATETIME NULL, paid_by BIGINT UNSIGNED NULL,
  delivered BOOLEAN NOT NULL DEFAULT FALSE, delivered_at DATETIME NULL, delivered_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_public_order_request (request_key),
  KEY idx_public_order_event_status (event_id,status),
  CONSTRAINT fk_public_order_event FOREIGN KEY (event_id) REFERENCES events(id),
  CONSTRAINT fk_public_order_paid_by FOREIGN KEY (paid_by) REFERENCES users(id),
  CONSTRAINT fk_public_order_delivered_by FOREIGN KEY (delivered_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Un solo archivo por pedido. Nunca se almacena la ruta ni nombre del cliente.
CREATE TABLE IF NOT EXISTS public_event_proofs (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  stored_name CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  mime_type ENUM('application/pdf','image/jpeg','image/png') NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_public_proof_stored_name (stored_name),
  CONSTRAINT fk_public_proof_order FOREIGN KEY (order_id) REFERENCES public_event_orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- El identificador es HMAC con secreto del servidor; ventana fija compartida por
-- procesos. Limpiar administrativamente buckets antiguos con una política de retención.
CREATE TABLE IF NOT EXISTS public_event_limits (
  bucket_key BINARY(32) NOT NULL PRIMARY KEY,
  window_start DATETIME NOT NULL,
  attempts INT UNSIGNED NOT NULL
) ENGINE=InnoDB;

-- Instantáneas con datos personales. accepted = aceptación SMTP, NO entrega.
-- sending abandonado -> unknown; unknown/rejected/needs_review nunca se reencolan
-- automáticamente. Cada destinatario se envía por separado, sin justificantes.
CREATE TABLE IF NOT EXISTS public_event_notice_outbox (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL, order_id BIGINT UNSIGNED NOT NULL,
  kind ENUM('pending','confirmed') NOT NULL,
  recipient_role ENUM('applicant','organization') NOT NULL,
  recipient_key VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  recipient_email VARCHAR(254) NULL,
  subject VARCHAR(100) NOT NULL, body MEDIUMTEXT NOT NULL,
  state ENUM('queued','sending','accepted','rejected','unknown','needs_review') NOT NULL,
  reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, claimed_at DATETIME NULL, completed_at DATETIME NULL,
  UNIQUE KEY uq_public_notice_recipient (order_id,kind,recipient_key),
  KEY idx_public_notice_queue (state,id), KEY idx_public_notice_claim (state,claimed_at),
  CONSTRAINT fk_public_notice_order FOREIGN KEY (order_id) REFERENCES public_event_orders(id),
  CONSTRAINT fk_public_notice_event FOREIGN KEY (event_id) REFERENCES events(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
