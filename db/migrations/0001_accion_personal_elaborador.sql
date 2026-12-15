-- 01B.2 — Integridad de las Acciones de Personal (decisión D-04 del PO; aclaración A-03).
--
-- Registra QUIÉN ELABORA cada acción de personal, para que solo el elaborador
-- con cargo autorizado vigente pueda editar la acción y su propuesta en BORRADOR.
--
-- Conservadora y compatible con los datos existentes:
-- - Solo DDL. La columna admite NULL y no tiene valor por defecto ni relleno:
--   las acciones existentes quedan con elaborado_por = NULL, que significa
--   «sin autoría verificable». No se infiere ninguna autoría histórica (ni del
--   firmante del paso ELABORA, ni de registros, ni de nombres).
-- - Ningún dato, documento, firma ni estado existente cambia.
-- - La clave foránea usa la acción por defecto (NO ACTION): el backend no
--   elimina firmantes, y una autoría registrada no puede quedar huérfana.
-- - Una vez registrada, la autoría no se reescribe (trigger). Pasar de NULL a
--   un firmante sigue siendo posible a nivel de base para un eventual
--   procedimiento institucional aprobado; el backend no expone esa vía.

ALTER TABLE core.accion_personal ADD COLUMN elaborado_por uuid;

ALTER TABLE core.accion_personal
  ADD CONSTRAINT accion_personal_elaborado_por_fkey
  FOREIGN KEY (elaborado_por) REFERENCES core.firmante(id);

CREATE INDEX idx_accion_personal_elaborado_por ON core.accion_personal USING btree (elaborado_por);

COMMENT ON COLUMN core.accion_personal.elaborado_por IS
  'Firmante que elaboró la acción (POST /api/acciones, 01B.2/D-04). NULL = sin autoría verificable (acciones anteriores a 01B.2); nunca se infiere.';

CREATE FUNCTION core.fn_proteger_elaborado_por() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.elaborado_por IS NOT NULL AND NEW.elaborado_por IS DISTINCT FROM OLD.elaborado_por THEN
    RAISE EXCEPTION 'la autoría registrada de una acción de personal no puede modificarse'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_proteger_elaborado_por
  BEFORE UPDATE OF elaborado_por ON core.accion_personal
  FOR EACH ROW EXECUTE FUNCTION core.fn_proteger_elaborado_por();
