-- Módulo Biométricos (v1): recepción de marcaciones de equipos ZKTeco por
-- el protocolo ADMS/push (el equipo envía a HPVCB vía HTTP en /iclock/*) y
-- visualización de marcaciones crudas. Todavía NO hay horarios, así que
-- aquí no se calcula atraso ni ausencia — solo se guarda lo que manda el
-- equipo tal cual.

-- Equipo biométrico. Se identifica por número de serie (SN), que es lo que
-- el equipo manda en cada request — la IP puede cambiar. Un equipo nuevo
-- se registra solo en su primer contacto, pero queda autorizado = false:
-- hasta que UATH lo autorice, sus datos se rechazan (el equipo los
-- conserva y los reenvía después, no se pierden) — así un equipo
-- desconocido en la red no puede meter marcaciones.
CREATE TABLE IF NOT EXISTS core.biometrico_dispositivo (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  numero_serie text NOT NULL UNIQUE,
  nombre text,
  ubicacion text,
  unidad_organica_id uuid REFERENCES core.unidad_organica(id),
  modelo text,
  firmware text,
  ip_ultima text,
  ultima_conexion timestamptz,
  autorizado boolean NOT NULL DEFAULT false,
  activo boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Usuario tal como existe DENTRO de un equipo (su PIN) — y a la vez la
-- tabla de mapeo PIN -> servidor de HPVCB. servidor_id NULL = "ID sin
-- mapear". El mapeo vive aquí (no copiado en cada marcación) para que
-- corregirlo arregle también todo el historial de ese PIN.
-- mapeo_origen: AUTO_CEDULA (PIN = cédula de un servidor activo) o MANUAL.
CREATE TABLE IF NOT EXISTS core.biometrico_usuario (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispositivo_id uuid NOT NULL REFERENCES core.biometrico_dispositivo(id),
  pin text NOT NULL,
  nombre_en_dispositivo text,
  servidor_id uuid REFERENCES core.servidor(id),
  mapeo_origen text,
  mapeado_por uuid REFERENCES core.firmante(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT biometrico_usuario_pin_unico UNIQUE (dispositivo_id, pin),
  CONSTRAINT ck_biometrico_mapeo_origen
    CHECK (mapeo_origen IS NULL OR mapeo_origen IN ('AUTO_CEDULA', 'MANUAL'))
);

CREATE INDEX IF NOT EXISTS idx_biometrico_usuario_servidor
  ON core.biometrico_usuario (servidor_id);

-- Marcación cruda. fecha_hora es la hora LOCAL del equipo (sin zona, tal
-- cual la manda) — recibido_en es cuándo llegó a HPVCB, que puede ser
-- mucho después si el equipo estuvo sin red (los guarda y reenvía).
-- estado_crudo: el "punch state" del equipo (0 entrada, 1 salida, ...,
-- 255 = el equipo no lo define) — se guarda tal cual; la entrada/salida
-- inferida por orden se calcula al consultar, no se persiste.
-- verificacion: modo de verificación (1 huella, 15 rostro, ...).
-- El UNIQUE evita duplicados cuando el equipo reenvía lo mismo.
CREATE TABLE IF NOT EXISTS core.biometrico_marcacion (
  id bigserial PRIMARY KEY,
  dispositivo_id uuid NOT NULL REFERENCES core.biometrico_dispositivo(id),
  pin text NOT NULL,
  fecha_hora timestamp NOT NULL,
  estado_crudo integer,
  verificacion integer,
  codigo_trabajo text,
  linea_cruda text,
  recibido_en timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT biometrico_marcacion_unica UNIQUE (dispositivo_id, pin, fecha_hora)
);

CREATE INDEX IF NOT EXISTS idx_biometrico_marcacion_fecha
  ON core.biometrico_marcacion (fecha_hora);
