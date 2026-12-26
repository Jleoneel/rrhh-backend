-- Rol del sistema marcado en el propio cargo.
--
-- Antes, el Administrador y el Gerente se identificaban con variables del .env
-- (ADMIN_CARGO_ID, GERENTE_CARGO_ID, GERENTE_CARGO_NOMBRE) y el Jefe de Área,
-- por su nombre. Ahora lo dice la fila del cargo: se puede renombrar sin romper
-- nada y no hay configuración que mantener.
--
-- Cada rol lo tiene un solo cargo. Los roles se marcan al desplegar o al
-- arrancar (src/shared/autorizacion/rolesCargo.js). Para pasar un rol a otro cargo:
--   UPDATE core.cargo SET rol_sistema = NULL WHERE rol_sistema = 'GERENTE';
--   UPDATE core.cargo SET rol_sistema = 'GERENTE' WHERE id = '<id del cargo>';
--
-- Solo DDL. El backend anterior ignora la columna.

ALTER TABLE core.cargo ADD COLUMN rol_sistema text;
ALTER TABLE core.cargo
    ADD CONSTRAINT ck_cargo_rol_sistema CHECK (rol_sistema IN ('ADMINISTRADOR', 'GERENTE', 'JEFE_AREA'));
CREATE UNIQUE INDEX uq_cargo_rol_sistema ON core.cargo (rol_sistema) WHERE rol_sistema IS NOT NULL;
COMMENT ON COLUMN core.cargo.rol_sistema IS
    'Papel del cargo en SITH: ADMINISTRADOR, GERENTE o JEFE_AREA. NULL en los demás. El nombre del cargo no decide permisos.';
