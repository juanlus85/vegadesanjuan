-- MySQL 8+ / MariaDB InnoDB. Aplicar después de transfer_proofs.sql.
-- Añade almacenamiento privado para instalaciones sin disco persistente.
-- Esta tabla no copia ni sustituye justificantes ya guardados en el sistema de archivos.
CREATE TABLE IF NOT EXISTS transfer_proof_data (
  proof_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  content MEDIUMBLOB NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  CONSTRAINT fk_transfer_proof_data_proof FOREIGN KEY (proof_id)
    REFERENCES transfer_proofs(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
