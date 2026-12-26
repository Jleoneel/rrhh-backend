-- Biométricos (relojes ZKTeco): tablas y horario general.
--
-- Reúne sql/add_biometricos.sql, add_biometrico_comando.sql,
-- add_biometrico_horario.sql y add_biometrico_almuerzo.sql. Es repetible: donde
-- ya existan (desarrollo) no cambia nada, y en una base sin ellas las crea.
-- La fila del horario la crea la aplicación al consultarlo por primera vez.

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

-- Cola de comandos hacia los equipos biométricos. El protocolo ADMS no
-- tiene "borrar ahora": el equipo pregunta por comandos pendientes cada
-- ~10s (GET /iclock/getrequest) y ahí se le entrega la orden; el equipo
-- confirma después con POST /iclock/devicecmd. Esta tabla es esa cola.
--
-- v1: un solo uso — borrar un usuario (PIN) del equipo cuando el
-- servidor correspondiente se da de baja en el sistema, para no dejarle
-- la huella/rostro enrolada indefinidamente (los equipos tienen un
-- máximo de usuarios). El comando en sí (DATA DELETE USERINFO PIN=...)
-- sigue la documentación pública del protocolo PUSH/ADMS de ZKTeco —
-- NO verificado todavía contra el firmware real del SenseFace 2A de
-- pruebas (ZAM70-NF24HA-Ver3.0.15).
CREATE TABLE IF NOT EXISTS core.biometrico_comando (
  id bigserial PRIMARY KEY,
  dispositivo_id uuid NOT NULL REFERENCES core.biometrico_dispositivo(id),
  pin text NOT NULL,
  comando text NOT NULL,
  motivo text,
  estado text NOT NULL DEFAULT 'PENDIENTE',
  creado_en timestamptz NOT NULL DEFAULT now(),
  enviado_en timestamptz,
  confirmado_en timestamptz,
  respuesta_cruda text,
  CONSTRAINT ck_biometrico_comando_estado
    CHECK (estado IN ('PENDIENTE', 'ENVIADO', 'CONFIRMADO', 'ERROR'))
);

CREATE INDEX IF NOT EXISTS idx_biometrico_comando_pendientes
  ON core.biometrico_comando (dispositivo_id)
  WHERE estado = 'PENDIENTE';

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
  almuerzo_min integer NOT NULL DEFAULT 30,
  almuerzo_max_min integer NOT NULL DEFAULT 90,
  almuerzo_desde time NOT NULL DEFAULT '11:00',
  almuerzo_hasta time NOT NULL DEFAULT '15:00',
  CONSTRAINT ck_biometrico_horario_almuerzo
    CHECK (almuerzo_hasta > almuerzo_desde AND almuerzo_min >= 0 AND almuerzo_max_min > 0),
  CONSTRAINT ck_biometrico_horario_unica_fila CHECK (id = 1),
  CONSTRAINT ck_biometrico_horario_orden CHECK (hora_salida > hora_entrada),
  CONSTRAINT ck_biometrico_horario_minutos
    CHECK (tolerancia_min >= 0 AND margen_duplicado_min >= 0)
);

