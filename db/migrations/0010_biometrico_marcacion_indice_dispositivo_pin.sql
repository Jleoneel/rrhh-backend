-- Índice de soporte para las subconsultas por dispositivo_id+pin que usa
-- GET /api/biometricos/usuarios y GET /api/biometricos/dispositivos (conteo
-- y última marcación de cada ID/equipo). Sin este índice, cada subconsulta
-- hace sequential scan sobre core.biometrico_marcacion, que crece sin tope
-- con cada marcación que llega de los equipos — hoy ya es notorio y empeora
-- con el tiempo. El índice existente (idx_biometrico_marcacion_fecha) no
-- sirve para estos filtros porque no incluye dispositivo_id.
CREATE INDEX IF NOT EXISTS idx_biometrico_marcacion_dispositivo_pin
  ON core.biometrico_marcacion (dispositivo_id, pin);
