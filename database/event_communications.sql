-- Aplicar después de schema.sql. CREATE IF NOT EXISTS no repara esquemas previos.
-- El migrador comprueba columnas, claves, FKs y motor antes y después del DDL.
-- Plantillas son texto adicional; el mensaje obligatorio se construye en el servidor.
CREATE TABLE IF NOT EXISTS event_notification_templates (
  event_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  pending_text TEXT NOT NULL,
  confirmed_text TEXT NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_event_notice_template_event FOREIGN KEY (event_id) REFERENCES events(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_ticket_deliveries (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  delivered BOOLEAN NOT NULL DEFAULT FALSE,
  delivered_at DATETIME NULL,
  delivered_by BIGINT UNSIGNED NULL,
  CONSTRAINT fk_event_ticket_delivery_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id),
  CONSTRAINT fk_event_ticket_delivery_user FOREIGN KEY (delivered_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Una fila por destinatario: no se ponen otros destinatarios en To/CC/BCC.
-- recipient_key es "member" o el hash de la dirección de organización; también
-- hay marcadores estables para destinatarios no identificados. No hay reintentos
-- automáticos para sending, unknown, rejected ni needs_review. accepted significa
-- aceptación SMTP, NO entrega. Las instantáneas contienen datos personales.
-- pending y confirmed incluyen la cuenta creadora y los contactos configurados.
-- Una repetición no agrega destinatarios nuevos ni modifica la instantánea. Si
-- falta SMTP o un destinatario queda needs_review, corregir ajustes por sí solo
-- NO la reenvía. Administración debe investigar y gestionar el aviso de forma
-- explícita; nunca reencolar a ciegas un resultado incierto o sending antiguo.
-- Sin instantánea fiable del creador, el destinatario de la familia se marca
-- para revisión incluso si otra persona subió un justificante. Si la cuenta o
-- el correo han cambiado, la dirección original se conserva, pero no se envía
-- automáticamente hasta confirmar que sigue correspondiendo al creador.
-- Tras 10 minutos sending pasa a unknown, incluso si otro proceso va muy lento.
-- El aviso pendiente se conserva aunque se confirme el pedido; su texto indica
-- el estado en el momento de la solicitud. La red o el correo pueden alterar
-- el orden de llegada, por lo que no debe usarse como estado actual del pago.
-- El texto adicional de administración es literal y podría contradecir el mensaje
-- obligatorio: su contenido y revisión son responsabilidad de administración.
-- Todas las instancias deben ejecutar este protocolo; SQL y respaldos contienen
-- direcciones y mensajes y requieren acceso, retención y purga controlados.
CREATE TABLE IF NOT EXISTS event_notice_outbox (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id BIGINT UNSIGNED NOT NULL,
  order_id BIGINT UNSIGNED NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  recipient_user_id BIGINT UNSIGNED NULL,
  kind ENUM('pending','confirmed') NOT NULL,
  recipient_role ENUM('member','organization') NOT NULL,
  recipient_key VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  recipient_email VARCHAR(254) NULL,
  subject VARCHAR(100) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  state ENUM('queued','sending','accepted','rejected','unknown','needs_review','superseded') NOT NULL,
  reason VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  claimed_at DATETIME NULL,
  completed_at DATETIME NULL,
  UNIQUE KEY uq_event_notice_recipient (order_id, kind, recipient_key),
  KEY idx_event_notice_worker (state, id),
  KEY idx_event_notice_claimed (state, claimed_at),
  CONSTRAINT fk_event_notice_event FOREIGN KEY (event_id) REFERENCES events(id),
  CONSTRAINT fk_event_notice_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id),
  CONSTRAINT fk_event_notice_family FOREIGN KEY (family_id) REFERENCES families(id),
  CONSTRAINT fk_event_notice_user FOREIGN KEY (recipient_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
