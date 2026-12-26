-- N-12 / N-13 — Auditoría de Acciones de Personal, certificados, numeración y
-- registros que se eliminan.
--
-- 1. Quien actúa puede ser un servidor (cancela su propia solicitud, firma la
--    recepción de su acción) y no tener cuenta de firmante: `firmante_id` pasa a
--    ser opcional y `servidor_actor_id` identifica a esa persona. Siempre hay
--    exactamente un actor.
-- 2. Acciones nuevas. Al eliminar o cancelar, el detalle conserva una copia
--    completa del registro: la fila se borra, su historial no.
--
-- Conservadora: solo DDL; ninguna fila existente cambia. Compatible con el
-- backend anterior, que siempre informa `firmante_id`.

ALTER TABLE core.auditoria ALTER COLUMN firmante_id DROP NOT NULL;
ALTER TABLE core.auditoria ADD COLUMN servidor_actor_id uuid;
ALTER TABLE core.auditoria
    ADD CONSTRAINT auditoria_servidor_actor_id_fkey FOREIGN KEY (servidor_actor_id) REFERENCES core.servidor(id);
ALTER TABLE core.auditoria
    ADD CONSTRAINT ck_auditoria_actor CHECK (num_nonnulls(firmante_id, servidor_actor_id) = 1);
COMMENT ON COLUMN core.auditoria.servidor_actor_id IS
    'Servidor que actuó sin cuenta de firmante (N-12). Excluyente con firmante_id.';

ALTER TABLE core.auditoria DROP CONSTRAINT ck_auditoria_accion;
ALTER TABLE core.auditoria ADD CONSTRAINT ck_auditoria_accion CHECK ((accion = ANY (ARRAY[
    'SALDO_ASIGNADO'::text, 'SALDO_CORREGIDO'::text,
    'VACACION_APROBADA_JEFE'::text, 'VACACION_APROBADA_SUPERIOR'::text, 'VACACION_APROBADA_UATH'::text, 'VACACION_NEGADA'::text,
    'PERMISO_APROBADO'::text, 'PERMISO_RECHAZADO'::text,
    'CREDENCIAL_TEMPORAL_EMITIDA'::text,
    'ACCION_CREADA'::text, 'ACCION_EDITADA'::text, 'ACCION_FIRMADA'::text, 'ACCION_RECEPCION_FIRMADA'::text,
    'ACCION_INSUBSISTENTE'::text, 'ACCION_ELIMINADA'::text,
    'ACCION_ANEXO_AGREGADO'::text, 'ACCION_ANEXO_ELIMINADO'::text, 'NUMERACION_CONFIGURADA'::text,
    'PERMISO_CANCELADO'::text, 'VACACION_CANCELADA'::text, 'CRONOGRAMA_ELIMINADO'::text,
    'CERTIFICADO_REGISTRADO'::text])));
