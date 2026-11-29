-- Migración aditiva, aplicar manualmente tras schema.sql y antes de habilitar
-- las rutas actualizadas en TODAS las instancias escritoras. No altera, rellena
-- ni corrige pagos históricos; respaldar y reconciliar manualmente los datos
-- existentes antes del despliegue. No usar con instancias antiguas concurrentes.
-- CREATE IF NOT EXISTS no repara una tabla incompatible; verificar motor InnoDB,
-- columna binaria de 32 bytes NOT NULL y clave primaria exactamente por ella.
-- Las rutas comprueban estas propiedades en la transacción y fallan cerradas.
-- El identificador de entrada ha de ser el identificador de operación bancaria,
-- no un concepto reutilizable. Se normaliza NFKC, mayúsculas y solo letras y
-- cifras; SHA-256 almacena la clave. La conciliación humana sigue siendo
-- imprescindible: dos identificadores distintos pueden ser una transferencia.
-- Una transferencia que cubra varios cargos requiere revisión especial, no
-- registrarla varias veces mediante estas rutas. Nunca borrar estas claves
-- automáticamente, incluso cuando se reembolse o anule el pago.
CREATE TABLE IF NOT EXISTS manual_bank_references (
  reference_hash BINARY(32) NOT NULL PRIMARY KEY,
  target_type ENUM('ticket_order','charge') NOT NULL,
  target_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
