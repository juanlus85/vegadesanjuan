-- MySQL 8.0.16+ / MariaDB con CHECK aplicado e InnoDB: aplicar DESPUÉS de schema.sql,
-- transfer_proofs.sql y transfer_proof_data.sql. No ejecuta ni acredita pagos.
-- CREATE IF NOT EXISTS no repara tablas preexistentes: inspeccionar sus columnas,
-- motores, índices, CHECK y claves foráneas antes de aceptar esta migración.
-- Los tres índices redundantes permiten FKs compuestas incluso en motores que
-- exigen una clave candidata completa. Los ALTER pueden bloquear tablas y
-- confirman implícitamente; planificar ventana/copia y verificar el esquema.
-- Un índice homónimo distinto hace fallar la migración, no se altera en silencio.
SET @ddl = IF((SELECT COUNT(*) = 2 AND SUM(non_unique) = 0 AND
  SUM((seq_in_index = 1 AND column_name = 'id') OR (seq_in_index = 2 AND column_name = 'family_id')) = 2
  FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'transfer_proofs'
    AND index_name = 'uq_proof_id_family'),
  'SELECT 1', 'ALTER TABLE transfer_proofs ADD UNIQUE KEY uq_proof_id_family (id, family_id)');
PREPARE proof_link_ddl FROM @ddl;
EXECUTE proof_link_ddl;
DEALLOCATE PREPARE proof_link_ddl;
SET @ddl = IF((SELECT COUNT(*) = 2 AND SUM(non_unique) = 0 AND
  SUM((seq_in_index = 1 AND column_name = 'id') OR (seq_in_index = 2 AND column_name = 'family_id')) = 2
  FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'charges'
    AND index_name = 'uq_charge_id_family'),
  'SELECT 1', 'ALTER TABLE charges ADD UNIQUE KEY uq_charge_id_family (id, family_id)');
PREPARE proof_link_ddl FROM @ddl;
EXECUTE proof_link_ddl;
DEALLOCATE PREPARE proof_link_ddl;
SET @ddl = IF((SELECT COUNT(*) = 2 AND SUM(non_unique) = 0 AND
  SUM((seq_in_index = 1 AND column_name = 'id') OR (seq_in_index = 2 AND column_name = 'family_id')) = 2
  FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'ticket_orders'
    AND index_name = 'uq_ticket_order_id_family'),
  'SELECT 1', 'ALTER TABLE ticket_orders ADD UNIQUE KEY uq_ticket_order_id_family (id, family_id)');
PREPARE proof_link_ddl FROM @ddl;
EXECUTE proof_link_ddl;
DEALLOCATE PREPARE proof_link_ddl;

CREATE TABLE IF NOT EXISTS transfer_proof_payment_links (
  proof_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  family_id BIGINT UNSIGNED NOT NULL,
  charge_id BIGINT UNSIGNED NULL,
  ticket_order_id BIGINT UNSIGNED NULL,
  KEY idx_proof_link_family_charge (family_id, charge_id),
  KEY idx_proof_link_family_order (family_id, ticket_order_id),
  KEY idx_proof_link_charge_family (charge_id, family_id),
  KEY idx_proof_link_order_family (ticket_order_id, family_id),
  CONSTRAINT fk_proof_link_proof FOREIGN KEY (proof_id, family_id) REFERENCES transfer_proofs(id, family_id) ON DELETE CASCADE,
  CONSTRAINT fk_proof_link_family FOREIGN KEY (family_id) REFERENCES families(id),
  CONSTRAINT fk_proof_link_charge FOREIGN KEY (charge_id, family_id) REFERENCES charges(id, family_id),
  CONSTRAINT fk_proof_link_order FOREIGN KEY (ticket_order_id, family_id) REFERENCES ticket_orders(id, family_id),
  CONSTRAINT chk_proof_link_exactly_one CHECK ((charge_id IS NOT NULL AND ticket_order_id IS NULL) OR
    (charge_id IS NULL AND ticket_order_id IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Las lápidas se conservan incluso tras una purga correcta: impiden repetir la
-- purga de ese archivo y permiten reintentar DELETE de forma idempotente. Sin
-- FK a la prueba/familia para que sobreviva a su eliminación. No almacenar rutas,
-- nombres originales ni contenido en este diario.
CREATE TABLE IF NOT EXISTS transfer_proof_purges (
  stored_name CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  proof_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  storage ENUM('filesystem','mysql') NOT NULL,
  status ENUM('pending','done') NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  UNIQUE KEY uq_proof_purge_proof (proof_id),
  KEY idx_proof_purge_family_status (family_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
