-- Almuerzo detectado por marcaciones (módulo Biométricos).
-- Cada servidor almuerza a distinta hora y marcarlo no es obligatorio:
-- dos marcaciones SEGUIDAS entre la entrada y la salida, separadas como
-- máximo almuerzo_max_min y ambas dentro de [almuerzo_desde,
-- almuerzo_hasta], se toman como salida y regreso de almuerzo.
--
-- almuerzo_min: duración permitida. Se descuenta de las horas trabajadas
-- (lo real si marcó y fue más largo) y lo que exceda se informa, sin
-- contar como atraso.
ALTER TABLE core.biometrico_horario_config
  ADD COLUMN IF NOT EXISTS almuerzo_min integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS almuerzo_max_min integer NOT NULL DEFAULT 90,
  ADD COLUMN IF NOT EXISTS almuerzo_desde time NOT NULL DEFAULT '11:00',
  ADD COLUMN IF NOT EXISTS almuerzo_hasta time NOT NULL DEFAULT '15:00';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_biometrico_horario_almuerzo') THEN
    ALTER TABLE core.biometrico_horario_config
      ADD CONSTRAINT ck_biometrico_horario_almuerzo
      CHECK (almuerzo_hasta > almuerzo_desde AND almuerzo_min >= 0
             AND almuerzo_max_min > 0);
  END IF;
END $$;
