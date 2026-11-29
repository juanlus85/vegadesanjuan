-- Aplicar coordinadamente después de schema.sql y event_attendance_details.sql.
-- El migrador debe comprobar motor, columnas, FKs, índices y datos antes y
-- después: IF NOT EXISTS no repara un esquema existente. El DDL confirma
-- implícitamente; no desplegar mezclando versiones escritoras antiguas y nuevas.
-- El backend público aporta public_event_orders por separado. Todos los
-- escritores de plazas y cambios de capacidad deben bloquear events.id ANTES
-- de consultar ambas tablas y escribir; sus lecturas deben ser actuales incluso
-- bajo REPEATABLE READ. Instalar su tabla antes de habilitar estos escritores.
CREATE TABLE IF NOT EXISTS event_payment_config (
  event_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  transfer_allowed BOOLEAN NOT NULL DEFAULT TRUE,
  bizum_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  bizum_destination VARCHAR(100) NOT NULL DEFAULT '',
  public_cartero BOOLEAN NOT NULL DEFAULT FALSE,
  -- Una clave única con NULL para los demás eventos protege incluso dos
  -- administradores que intentan habilitar el público simultáneamente.
  public_cartero_unique TINYINT GENERATED ALWAYS AS
    (CASE WHEN public_cartero = 1 THEN 1 ELSE NULL END) STORED,
  UNIQUE KEY uq_event_public_cartero (public_cartero_unique),
  CONSTRAINT fk_event_payment_config_event FOREIGN KEY (event_id) REFERENCES events(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS event_manual_payment_details (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  method ENUM('transfer','bizum') NOT NULL,
  destination VARCHAR(255) NOT NULL,
  CONSTRAINT fk_event_manual_payment_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Solo faltantes: no sobrescribe la configuración editada por administración.
INSERT INTO event_payment_config (event_id, transfer_allowed, bizum_allowed, bizum_destination, public_cartero)
SELECT e.id, 1, 0, '', 0 FROM events e
ON DUPLICATE KEY UPDATE event_id = event_payment_config.event_id;

-- Únicamente pedidos identificados como manuales, sin inventar el destino
-- histórico ni pagos. La cadena vacía significa destino desconocido.
INSERT INTO event_manual_payment_details (order_id, method, destination)
SELECT m.order_id, 'transfer', '' FROM event_manual_orders m
ON DUPLICATE KEY UPDATE order_id = event_manual_payment_details.order_id;
