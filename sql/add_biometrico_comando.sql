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
