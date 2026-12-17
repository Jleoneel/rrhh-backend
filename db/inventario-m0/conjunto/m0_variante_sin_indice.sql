-- SITH 2.0 — 01B.5-M0: ampliación FICTICIA para la variante del esquema SIN
-- ux_firmante_cedula (V6). Se carga DESPUÉS de m0_conjunto.sql, en una base
-- efímera a la que la prueba retiró el índice. Con el índice, estos casos
-- serían imposibles (cédula de firmante repetida con el mismo texto exacto).
-- La prueba también retira chk_permiso_estado y el NOT NULL de
-- servidor.tipo_identificacion para simular un esquema institucional distinto:
-- un estado no previsto debe aparecer como OTRO y un tipo nulo, como C25.

SET search_path = core, public;

INSERT INTO servidor (id, tipo_identificacion, numero_identificacion, nombres, estado_servidor, origen, activo) VALUES
  ('00000000-0000-4000-8000-b51000000041', 'Cedula', '9999900041', 'M0 FICTICIO S41', 'ACTIVO', 'manual', true);

INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password) VALUES
  ('00000000-0000-4000-8000-b51000000041', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false);

INSERT INTO firmante (id, nombre, numero_identificacion, password_hash, activo, debe_cambiar_password) VALUES
  -- C09 POS: dos firmantes ACTIVOS con la misma cédula exacta.
  ('00000000-0000-4000-8000-b52000000040', 'M0 FICTICIO F40A', '9999900040',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false),
  ('00000000-0000-4000-8000-b52100000040', 'M0 FICTICIO F40B', '9999900040',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false),
  -- C05 LIM: servidor activo con cuenta y DOS nombramientos inactivos repetidos.
  ('00000000-0000-4000-8000-b52000000041', 'M0 FICTICIO F41A', '9999900041', NULL, false, false),
  ('00000000-0000-4000-8000-b52100000041', 'M0 FICTICIO F41B', '9999900041', NULL, false, false);

-- Tipo de identificación NULO (rev. 2, B-01; solo posible si el esquema no
-- exige NOT NULL: la prueba lo retira) → C25 TIPO_NO_ADMITIDO.
INSERT INTO servidor (id, tipo_identificacion, numero_identificacion, nombres, estado_servidor, origen, activo) VALUES
  ('00000000-0000-4000-8000-b51000000042', NULL, '9999900042', 'M0 FICTICIO S42', 'ACTIVO', 'manual', true);

-- Estado no previsto (solo posible sin chk_permiso_estado) → C17.PERMISO.OTRO.
INSERT INTO permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                               horas_solicitadas, motivo, estado, jefe_firmante_id)
SELECT '00000000-0000-4000-8000-b51000000001', pt.id, '00000000-0000-4000-8000-b54000000001', '2026-05-21', '08:00', '09:00', 1,
       'M0 FICTICIO', 'EN_REVISION_FICTICIA', '00000000-0000-4000-8000-b52000000006'
FROM permiso_tipo pt WHERE pt.nombre = 'M0 FICTICIO PERMISO';

RESET search_path;
