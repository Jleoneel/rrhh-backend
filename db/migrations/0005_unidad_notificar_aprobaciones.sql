-- INT-MASTER-1217 — Exclusión de unidades de las notificaciones de aprobación
-- (fix del PO en master, commit 8dd5855, 2026-12-17).
--
-- Permite elegir, por unidad orgánica, si los permisos y vacaciones aprobados
-- de sus servidores notifican al correo fijo configurado en
-- core.configuracion_notificaciones. Antes se notificaba siempre, sin poder
-- excluir unidades.
--
-- Conservadora y compatible:
-- - Solo DDL. DEFAULT true: ninguna unidad existente cambia de comportamiento.
-- - El backend anterior no lee la columna (en una reversión se ignora).
-- - Producción ya tiene esta columna, añadida con el script histórico
--   sql/add_notificar_aprobaciones_unidad.sql (ADD COLUMN IF NOT EXISTS, misma
--   definición). La adopción del ejecutor de migraciones en bases existentes
--   (DEP-14) debe registrar esta versión como aplicada tras comprobar que la
--   columna coincide (boolean NOT NULL DEFAULT true); aquí no se usa IF NOT
--   EXISTS para no aceptar en silencio una definición distinta.
-- - Numeración: 0005 corresponde a este cambio; la expansión de identidad de
--   01B.5 (M1) pasa a la siguiente versión libre.

ALTER TABLE core.unidad_organica
    ADD COLUMN notificar_aprobaciones boolean DEFAULT true NOT NULL;

COMMENT ON COLUMN core.unidad_organica.notificar_aprobaciones IS
    'Si es false, los permisos y vacaciones aprobados de servidores de esta unidad no notifican al correo fijo de core.configuracion_notificaciones (INT-MASTER-1217).';
