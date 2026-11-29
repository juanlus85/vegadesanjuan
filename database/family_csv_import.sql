-- Aplicar después de schema.sql y las migraciones del alta v2. Todas las tablas
-- implicadas deben ser InnoDB. No guarda CSV ni nombres en recibos o auditoría.
CREATE TABLE IF NOT EXISTS family_csv_import_guard (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT INTO family_csv_import_guard (id) VALUES (1) ON DUPLICATE KEY UPDATE id = id;

CREATE TABLE IF NOT EXISTS family_csv_import_batches (
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  admin_id BIGINT UNSIGNED NOT NULL,
  payload_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  response_status SMALLINT UNSIGNED NULL,
  receipt_json TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_family_csv_batch_admin FOREIGN KEY (admin_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- source_hash es SHA-256 de la fuente normalizada; source_key_hash identifica
-- la combinación exacta fuente + clave externa. NULL permite claves no indicadas.
CREATE TABLE IF NOT EXISTS family_csv_import_items (
  request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  csv_row SMALLINT UNSIGNED NOT NULL,
  family_id BIGINT UNSIGNED NOT NULL,
  source_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_key_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  PRIMARY KEY (request_id, csv_row),
  UNIQUE KEY uq_family_csv_family (family_id),
  UNIQUE KEY uq_family_csv_source_key (source_key_hash),
  CONSTRAINT fk_family_csv_item_batch FOREIGN KEY (request_id) REFERENCES family_csv_import_batches(request_id),
  CONSTRAINT fk_family_csv_item_family FOREIGN KEY (family_id) REFERENCES families(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
