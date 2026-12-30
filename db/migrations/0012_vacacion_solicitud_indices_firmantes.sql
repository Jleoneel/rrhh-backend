-- GET /api/permisos/bandeja-vacaciones (y el resumen que lo acompaña)
-- filtran core.vacacion_solicitud por jefe_firmante_id, gerente_id o
-- uath_id = la propia sesión — ninguna de las tres tenía índice, así que
-- cada carga de la bandeja de un firmante hacía sequential scan sobre una
-- tabla que solo crece (cada solicitud de vacaciones del hospital, para
-- siempre).
CREATE INDEX IF NOT EXISTS idx_vacacion_solicitud_jefe_firmante
  ON core.vacacion_solicitud (jefe_firmante_id);
CREATE INDEX IF NOT EXISTS idx_vacacion_solicitud_gerente
  ON core.vacacion_solicitud (gerente_id);
CREATE INDEX IF NOT EXISTS idx_vacacion_solicitud_uath
  ON core.vacacion_solicitud (uath_id);
