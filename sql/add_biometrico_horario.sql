-- Horario TEMPORAL general del módulo Biométricos, mientras no exista el
-- módulo de horarios: una sola fila (id = 1) editable por UATH desde la
-- pantalla. Asistencia (entrada/salida/atraso) se calcula al consultar a
-- partir de esta fila — nada se persiste, así que cuando lleguen los
-- horarios reales solo cambia la fuente del cálculo, sin migrar datos.
--
-- regimen_laboral_id: el horario aplica SOLO a servidores cuyo puesto
-- activo es de este régimen (el resto no cuenta en Asistencia). Se
-- precarga con LOSEP (código 1), pero es configurable.
-- dias_laborables: ISO (1 = lunes ... 7 = domingo).
-- margen_duplicado_min: dos marcaciones del mismo día separadas por
-- menos que esto se tratan como una sola (la gente suele marcar dos veces).
CREATE TABLE IF NOT EXISTS core.biometrico_horario_config (
  id smallint PRIMARY KEY DEFAULT 1,
  hora_entrada time NOT NULL DEFAULT '08:00',
  hora_salida time NOT NULL DEFAULT '16:30',
  tolerancia_min integer NOT NULL DEFAULT 10,
  margen_duplicado_min integer NOT NULL DEFAULT 2,
  dias_laborables integer[] NOT NULL DEFAULT '{1,2,3,4,5}',
  regimen_laboral_id uuid REFERENCES core.regimen_laboral(id),
  updated_by uuid REFERENCES core.firmante(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_biometrico_horario_unica_fila CHECK (id = 1),
  CONSTRAINT ck_biometrico_horario_orden CHECK (hora_salida > hora_entrada),
  CONSTRAINT ck_biometrico_horario_minutos
    CHECK (tolerancia_min >= 0 AND margen_duplicado_min >= 0)
);

INSERT INTO core.biometrico_horario_config (id, regimen_laboral_id)
SELECT 1, (SELECT id FROM core.regimen_laboral WHERE codigo = '1')
ON CONFLICT (id) DO NOTHING;
