-- SITH 2.0 — Fixtures 100 % FICTICIOS para pruebas (Fase 02B).
--
-- Ningún dato corresponde a personas, cargos, unidades ni credenciales reales:
-- - Cédulas con prefijo 99 (código de provincia inexistente en Ecuador).
-- - Correos bajo el dominio reservado .test (RFC 2606).
-- - UUID con patrón 00000000-0000-4000-8000-…; nombres con la marca FICTICIO.
-- - Contraseña de todos los usuarios: "Ficticia#2026" (hash bcrypt, coste 10).
-- - Sin certificados: p12_path NULL y p12_activo false.
-- - El cargo administrador es el marcado con rol_sistema = ADMINISTRADOR; su
--   id coincide con el ficticio de test/support/aislamiento.js.
--
-- Solo se cargan en bases creadas sobre el PostgreSQL efímero de pruebas.

SET search_path = core, public;

-- Catálogos ---------------------------------------------------------------
INSERT INTO cargo (id, nombre, rol_sistema) VALUES
  ('00000000-0000-4000-8000-000000000000', 'ADMINISTRADOR UATH (FICTICIO)', 'ADMINISTRADOR'),
  ('00000000-0000-4000-8000-00000000c002', 'ANALISTA DE TALENTO HUMANO (FICTICIO)', NULL),
  ('00000000-0000-4000-8000-00000000c003', 'DIRECTOR DE AREA (FICTICIO)', NULL);

INSERT INTO regimen_laboral (id, codigo, nombre, origen) VALUES
  ('00000000-0000-4000-8000-00000000a001', 'RL-F01', 'REGIMEN FICTICIO', 'manual');

INSERT INTO escala_ocupacional (id, codigo, nombre, origen) VALUES
  ('00000000-0000-4000-8000-00000000a101', 'EO-F01', 'ESCALA FICTICIA 1', 'manual');

INSERT INTO nivel_gestion (id, codigo, nombre) VALUES
  ('00000000-0000-4000-8000-00000000a201', 'NG-F02', 'SEGUNDO NIVEL DE GESTION');

INSERT INTO denominacion_puesto (id, codigo_legacy, nombre, origen) VALUES
  ('00000000-0000-4000-8000-00000000a301', 'DP-F001', 'ASISTENTE ADMINISTRATIVO (FICTICIO)', 'manual'),
  ('00000000-0000-4000-8000-00000000a302', 'DP-F002', 'ENFERMERO (FICTICIO)', 'manual');

INSERT INTO tipo_accion (id, nombre, requiere_propuesta) VALUES
  ('00000000-0000-4000-8000-00000000b001', 'TIPO DE ACCION FICTICIO A', false),
  ('00000000-0000-4000-8000-00000000b002', 'TIPO DE ACCION FICTICIO B', true);

INSERT INTO tipo_accion_firma (tipo_accion_id, rol_firma, orden, cargo_id) VALUES
  ('00000000-0000-4000-8000-00000000b001', 'ELABORA', 1, '00000000-0000-4000-8000-00000000c002'),
  ('00000000-0000-4000-8000-00000000b001', 'APRUEBA_TH', 2, '00000000-0000-4000-8000-000000000000');

INSERT INTO permiso_tipo (nombre) VALUES
  ('PERMISO PERSONAL (FICTICIO)'),
  ('CITA MEDICA (FICTICIO)');

INSERT INTO configuracion_notificaciones (id, email_notificacion_permisos, email_notificacion_vacaciones) VALUES
  (1, 'permisos@sith.test', 'vacaciones@sith.test');

-- Firmantes (roles: administrador UATH, jefe/firmante, analista, inactivo) ---
INSERT INTO firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo) VALUES
  ('00000000-0000-4000-8000-00000000f001', 'ADMIN UATH FICTICIO', '9999999901', '00000000-0000-4000-8000-000000000000',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', 'admin@sith.test', false, true),
  ('00000000-0000-4000-8000-00000000f002', 'JEFE FICTICIO', '9999999902', '00000000-0000-4000-8000-00000000c003',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', 'jefe@sith.test', false, true),
  ('00000000-0000-4000-8000-00000000f003', 'ANALISTA FICTICIO', '9999999903', '00000000-0000-4000-8000-00000000c002',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', 'analista@sith.test', true, true),
  ('00000000-0000-4000-8000-00000000f004', 'FIRMANTE INACTIVO FICTICIO', '9999999904', '00000000-0000-4000-8000-00000000c002',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', 'inactivo@sith.test', false, false);

-- Estructura organizacional ------------------------------------------------
INSERT INTO unidad_organica (id, codigo_legacy, nombre, origen, jefe_id, jefe_superior_id, unidad_padre_id) VALUES
  ('00000000-0000-4000-8000-00000000d001', 'UO-F001', 'DIRECCION FICTICIA', 'manual',
   '00000000-0000-4000-8000-00000000f002', NULL, NULL),
  ('00000000-0000-4000-8000-00000000d002', 'UO-F002', 'UNIDAD FICTICIA DE ENFERMERIA', 'manual',
   '00000000-0000-4000-8000-00000000f002', '00000000-0000-4000-8000-00000000f001', '00000000-0000-4000-8000-00000000d001');

INSERT INTO puesto (id, regimen_laboral_id, partida_individual, estado_puesto, grado, rmu_puesto,
                    unidad_organica_id, denominacion_puesto_id, origen, escala_ocupacional_id, nivel_gestion_id,
                    modalidad_laboral, codigo_modalidad_laboral) VALUES
  ('00000000-0000-4000-8000-0000000e0001', '00000000-0000-4000-8000-00000000a001', 'PF-0001', 'OCUPADO', '7', 1000.00,
   '00000000-0000-4000-8000-00000000d002', '00000000-0000-4000-8000-00000000a302', 'manual',
   '00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a201', 'NOMBRAMIENTO FICTICIO', 'MF-1'),
  ('00000000-0000-4000-8000-0000000e0002', '00000000-0000-4000-8000-00000000a001', 'PF-0002', 'OCUPADO', '5', 900.00,
   '00000000-0000-4000-8000-00000000d001', '00000000-0000-4000-8000-00000000a301', 'manual',
   '00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a201', 'NOMBRAMIENTO FICTICIO', 'MF-1'),
  ('00000000-0000-4000-8000-0000000e0003', '00000000-0000-4000-8000-00000000a001', 'PF-0003', 'VACANTE', '7', 1000.00,
   '00000000-0000-4000-8000-00000000d002', '00000000-0000-4000-8000-00000000a302', 'manual',
   '00000000-0000-4000-8000-00000000a101', '00000000-0000-4000-8000-00000000a201', 'NOMBRAMIENTO FICTICIO', 'MF-1');

-- Servidores (roles: servidor activo, servidor que debe cambiar clave, baja) --
INSERT INTO servidor (id, numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo) VALUES
  ('00000000-0000-4000-8000-000000005001', '9999999911', 'SERVIDOR FICTICIO UNO', 'ACTIVO', 'manual', 'servidor1@sith.test', '2020-01-15', 30, true),
  ('00000000-0000-4000-8000-000000005002', '9999999912', 'SERVIDOR FICTICIO DOS', 'ACTIVO', 'manual', 'servidor2@sith.test', '2023-06-01', 30, true),
  ('00000000-0000-4000-8000-000000005003', '9999999913', 'SERVIDOR FICTICIO DE BAJA', 'INACTIVO', 'manual', 'servidor3@sith.test', '2019-03-01', 30, false);

INSERT INTO asignacion_puesto (puesto_id, servidor_id, fecha_inicio, estado) VALUES
  ('00000000-0000-4000-8000-0000000e0001', '00000000-0000-4000-8000-000000005001', '2020-01-15', 'ACTIVA'),
  ('00000000-0000-4000-8000-0000000e0002', '00000000-0000-4000-8000-000000005002', '2023-06-01', 'ACTIVA');

INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password) VALUES
  ('00000000-0000-4000-8000-000000005001', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false),
  ('00000000-0000-4000-8000-000000005002', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, true),
  ('00000000-0000-4000-8000-000000005003', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false);

-- Saldos y solicitudes ----------------------------------------------------
INSERT INTO saldo_permiso (servidor_id, horas_totales, horas_usadas, fecha_ingreso) VALUES
  ('00000000-0000-4000-8000-000000005001', 120, 8, '2020-01-15'),
  ('00000000-0000-4000-8000-000000005002', 120, 0, '2023-06-01');

INSERT INTO permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                               horas_solicitadas, motivo, estado, jefe_firmante_id)
SELECT '00000000-0000-4000-8000-000000005001', pt.id, '00000000-0000-4000-8000-00000000d002',
       '2026-03-02', '08:00', '10:00', 2, 'MOTIVO FICTICIO', 'PENDIENTE', '00000000-0000-4000-8000-00000000f002'
FROM permiso_tipo pt WHERE pt.nombre = 'PERMISO PERSONAL (FICTICIO)';

INSERT INTO vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado, jefe_firmante_id) VALUES
  ('00000000-0000-4000-8000-000000005001', 'VACACION_PROGRAMADA', '2026-08-03', '2026-08-07', 5, 'PENDIENTE_JEFE',
   '00000000-0000-4000-8000-00000000f002');

RESET search_path;
