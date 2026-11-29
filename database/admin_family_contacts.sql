-- Aplicar tras schema.sql. Correo de contacto introducido por administración;
-- no crea cuentas, credenciales ni consentimiento y no modifica registros existentes.
CREATE TABLE IF NOT EXISTS admin_family_contacts (
  family_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  contact_email VARCHAR(254) NOT NULL,
  CONSTRAINT fk_admin_family_contact_family FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
