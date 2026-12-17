-- 01B.4C — Gestión de credenciales (D-08; decisiones P4-08, P4-09, P4-10 y
-- Q-C1…Q-C5 ratificadas por el PO).
--
-- 1. Vigencia de las credenciales temporales (P4-10: 72 horas). El backend
--    fija `credencial_expira_en` al emitir una credencial temporal y la pone a
--    NULL cuando el titular cambia su contraseña. Una cuenta con
--    `debe_cambiar_password = true` y sin vigencia (NULL) se trata como
--    credencial caducada (Q-C2, opción A): no puede iniciar sesión hasta que
--    Administración o la Responsable de la UATH le emitan una credencial nueva.
--
-- 2. Auditoría de la emisión (Q-C5): nueva acción CREDENCIAL_TEMPORAL_EMITIDA.
--    El detalle registra la cuenta, la operación y la vigencia; NUNCA la
--    credencial ni su hash.
--
-- Conservadora: solo DDL. Ninguna fila existente cambia; ninguna contraseña
-- se modifica. Compatible con el backend anterior, que no lee la columna
-- nueva ni escribe la acción nueva. Reversión: ver informe 01B.4C.

ALTER TABLE core.firmante
    ADD COLUMN credencial_expira_en timestamp with time zone;

ALTER TABLE core.usuario_servidor
    ADD COLUMN credencial_expira_en timestamp with time zone;

COMMENT ON COLUMN core.firmante.credencial_expira_en IS
    'Fin de vigencia de la credencial temporal (01B.4C). NULL con debe_cambiar_password = true: credencial no vigente.';
COMMENT ON COLUMN core.usuario_servidor.credencial_expira_en IS
    'Fin de vigencia de la credencial temporal (01B.4C). NULL con debe_cambiar_password = true: credencial no vigente.';

ALTER TABLE core.auditoria DROP CONSTRAINT ck_auditoria_accion;
ALTER TABLE core.auditoria ADD CONSTRAINT ck_auditoria_accion CHECK ((accion = ANY (ARRAY[
    'SALDO_ASIGNADO'::text, 'SALDO_CORREGIDO'::text,
    'VACACION_APROBADA_JEFE'::text, 'VACACION_APROBADA_SUPERIOR'::text, 'VACACION_APROBADA_UATH'::text, 'VACACION_NEGADA'::text,
    'PERMISO_APROBADO'::text, 'PERMISO_RECHAZADO'::text,
    'CREDENCIAL_TEMPORAL_EMITIDA'::text])));
