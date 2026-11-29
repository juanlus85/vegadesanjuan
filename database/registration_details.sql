-- Información opcional del alta v2. No crea ni interpreta datos históricos.
CREATE TABLE IF NOT EXISTS family_registration_details (
  family_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  second_associate_enabled BOOLEAN NOT NULL,
  comments TEXT NOT NULL,
  CONSTRAINT fk_registration_details_family FOREIGN KEY (family_id) REFERENCES families(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Una fila también cuando todos los datos de contacto están vacíos: identifica al segundo asociado declarado.
CREATE TABLE IF NOT EXISTS member_registration_contacts (
  member_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  given_name VARCHAR(160) NOT NULL DEFAULT '',
  surname VARCHAR(160) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  email VARCHAR(254) NOT NULL DEFAULT '',
  CONSTRAINT fk_registration_contact_member FOREIGN KEY (member_id) REFERENCES family_members(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
