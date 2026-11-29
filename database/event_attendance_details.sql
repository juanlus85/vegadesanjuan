-- Desglose DECLARADO por la familia para una confirmación de asistencia.
-- Adultos y niños son categorías declaradas; no se infieren de nacimientos.
-- Una fila ausente significa desconocido, no cero. No se rellenan RSVP históricos.
-- Esto no crea pedidos, pagos, entradas ni reservas de aforo.
-- Aplicar en un despliegue controlado antes de servir la API v3. Todas las
-- instancias deben usar las rutas actualizadas para invalidar datos heredados.
-- El migrador actual no incluye este archivo; no se necesitan triggers.
CREATE TABLE IF NOT EXISTS event_rsvp_details (
  rsvp_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  adult_qty INT UNSIGNED NOT NULL,
  child_qty INT UNSIGNED NOT NULL,
  guest_qty INT UNSIGNED NOT NULL,
  CONSTRAINT fk_event_rsvp_details_rsvp FOREIGN KEY (rsvp_id) REFERENCES event_rsvps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Pedido manual vinculado a ticket_orders. La fila heredada conserva los límites
-- acumulados de socios y aforo; pending + expires_at NULL no caduca por sí solo.
-- El desglose y los precios son la instantánea declarada, no edades calculadas.
CREATE TABLE IF NOT EXISTS event_manual_orders (
  order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  family_id BIGINT UNSIGNED NOT NULL,
  request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  adult_qty INT UNSIGNED NOT NULL,
  child_qty INT UNSIGNED NOT NULL,
  member_price_cents INT UNSIGNED NOT NULL,
  guest_price_cents INT UNSIGNED NOT NULL,
  amount_cents INT UNSIGNED NOT NULL,
  UNIQUE KEY uq_event_manual_request (family_id, request_key),
  CONSTRAINT fk_event_manual_order FOREIGN KEY (order_id) REFERENCES ticket_orders(id),
  CONSTRAINT fk_event_manual_family FOREIGN KEY (family_id) REFERENCES families(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
