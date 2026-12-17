-- SITH 2.0 — 01B.5-M0: conjunto 100 % FICTICIO para validar la plantilla.
--
-- Solo se carga en bases del PostgreSQL efímero de pruebas, sobre el baseline
-- con 0001–0004 y SIN db/fixtures (las cifras dependen solo de este archivo).
-- - Cédulas del rango de prueba 99999… (prefijo 99: provincia inexistente).
-- - Nombres con la marca «M0 FICTICIO»; UUID con el patrón …-8000-b5xxxxxxxxxx.
-- - Hash bcrypt ficticio (el de db/fixtures, contraseña «Ficticia#2026»).
-- - Rutas de certificado inventadas («ficticio/…»): no existe ningún archivo.
-- - Instante de corte de la validación: 2026-06-01T12:00:00Z (sith_m0.corte).
--
-- Cada caso indica su categoría esperada. «POS» = caso positivo, «LIM» = caso
-- límite, «NEG» = caso parecido que NO debe contarse en esa categoría. Los
-- resultados esperados están en ../esperados.json (escritos antes de ejecutar).

SET search_path = core, public;

-- Catálogos ----------------------------------------------------------------
INSERT INTO cargo (id, nombre) VALUES
  ('00000000-0000-4000-8000-b53000000001', 'M0 FICTICIO CARGO CJ (TRES TITULARES: F06, F33, F35)'),
  ('00000000-0000-4000-8000-b53000000002', 'M0 FICTICIO CARGO CX (UN SOLO TITULAR: F08)'),
  ('00000000-0000-4000-8000-b53000000003', 'M0 FICTICIO CARGO CY (TITULAR ACTIVO F09, INACTIVO F24)'),
  ('00000000-0000-4000-8000-b53000000004', 'M0 FICTICIO CARGO CZ (EQUIVALENTE A CX SI SE DECLARA)'),
  ('00000000-0000-4000-8000-b53000000005', 'M0 FICTICIO CARGO CW (SOLO TITULAR INACTIVO)'),
  ('00000000-0000-4000-8000-b53000000006', 'M0 FICTICIO CARGO CG (GERENCIA)');

INSERT INTO regimen_laboral (id, codigo, nombre, origen) VALUES
  ('00000000-0000-4000-8000-b56000000001', 'RL-M0', 'M0 FICTICIO REGIMEN', 'manual');
INSERT INTO denominacion_puesto (id, codigo_legacy, nombre, origen) VALUES
  ('00000000-0000-4000-8000-b56000000002', 'DP-M0', 'M0 FICTICIO DENOMINACION', 'manual');
INSERT INTO tipo_accion (id, nombre) VALUES
  ('00000000-0000-4000-8000-b57000000001', 'M0 FICTICIO TIPO DE ACCION');
INSERT INTO permiso_tipo (nombre) VALUES ('M0 FICTICIO PERMISO');

-- Servidores ----------------------------------------------------------------
INSERT INTO servidor (id, tipo_identificacion, numero_identificacion, nombres, estado_servidor, origen, activo, p12_path) VALUES
  ('00000000-0000-4000-8000-b51000000001', 'Cedula', '9999900001',   'M0 FICTICIO S01', 'ACTIVO', 'manual', true,  NULL),  -- C01 POS
  ('00000000-0000-4000-8000-b51000000002', 'Cedula', ' 9999900002 ', 'M0 FICTICIO S02', 'ACTIVO', 'manual', true,  NULL),  -- C01 LIM (espacios exteriores)
  ('00000000-0000-4000-8000-b51000000003', 'Cedula', '9999900003',   'M0 FICTICIO S03', 'ACTIVO', 'manual', true,  NULL),  -- C02 POS
  ('00000000-0000-4000-8000-b51000000004', 'Cedula', '9999900004',   'M0 FICTICIO S04', 'ACTIVO', 'manual', true,  NULL),  -- C23 (C02 NEG: nombramiento inactivo)
  ('00000000-0000-4000-8000-b51000000005', 'Cedula', '9999900005',   'M0 FICTICIO S05', 'ACTIVO', 'manual', true,  NULL),  -- C05 POS
  ('00000000-0000-4000-8000-b51000000008', 'Cedula', '9999900008',   'M0 FICTICIO S08', 'ACTIVO', 'manual', true,  'ficticio/s08.p12'),  -- C04 POS, C13, C14 POS
  ('00000000-0000-4000-8000-b51000000009', 'Cedula', '9999900009',   'M0 FICTICIO S09', 'ACTIVO', 'manual', true,  'ficticio/s09.p12'),  -- C04 LIM (sin cuenta; C13 NEG; C14 NEG)
  ('00000000-0000-4000-8000-b51000000011', 'Cedula', '9999900011',   'M0 FICTICIO S11', 'INACTIVO', 'manual', false, NULL), -- C06 POS
  ('00000000-0000-4000-8000-b51000000012', 'Cedula', '9999900012',   'M0 FICTICIO S12', 'INACTIVO', 'manual', false, NULL), -- C06 LIM (sin cuenta)
  ('00000000-0000-4000-8000-b51000000014', 'Cedula', '9999900014',   'M0 FICTICIO S14', 'ACTIVO', 'manual', true,  NULL),  -- C01 (C11 con F14)
  ('00000000-0000-4000-8000-b51000000015', 'Cedula', '9999900015',   'M0 FICTICIO S15', 'ACTIVO', 'manual', true,  NULL),  -- C02 LIM (C11 con F15)
  ('00000000-0000-4000-8000-b51000000017', 'Cedula', '9999900017',   'M0 FICTICIO S17', 'ACTIVO', 'manual', true,  NULL),  -- C01 (C11 con F17)
  ('00000000-0000-4000-8000-b51000000023', 'Cedula', '9999900023',   'M0 FICTICIO S23', 'INACTIVO', 'manual', false, NULL), -- C21 POS
  ('00000000-0000-4000-8000-b51000000024', 'Cedula', '9999900024',   'M0 FICTICIO S24', 'INACTIVO', 'manual', false, NULL), -- C21 LIM (firmante inactivo)
  ('00000000-0000-4000-8000-b51000000025', 'Cedula', '9999900025',   'M0 FICTICIO S25', 'ACTIVO', 'manual', true,  NULL),  -- C24 POS
  ('00000000-0000-4000-8000-b51000000026', 'Cedula', NULL,           'M0 FICTICIO S26', 'ACTIVO', 'manual', true,  NULL),  -- C25 POS (sin cédula)
  ('00000000-0000-4000-8000-b51000000027', 'Pasaporte', 'AB123456',  'M0 FICTICIO S27', 'ACTIVO', 'manual', true,  NULL),  -- C25 LIM (otro tipo)
  ('00000000-0000-4000-8000-b51000000028', 'Cedula', '999990002',    'M0 FICTICIO S28', 'INACTIVO', 'manual', false, NULL), -- C25 LIM (9 dígitos)
  ('00000000-0000-4000-8000-b51000000029', 'Cedula', '9999900029',   'M0 FICTICIO S29A', 'ACTIVO', 'manual', true, NULL),  -- C00 (dos servidores,
  ('00000000-0000-4000-8000-b51100000029', 'Cedula', '9999900029 ',  'M0 FICTICIO S29B', 'ACTIVO', 'manual', true, NULL),  --      misma clave exacta)
  ('00000000-0000-4000-8000-b51000000030', 'Cedula', '9999900030',   'M0 FICTICIO S30', 'ACTIVO', 'manual', true,  NULL),  -- C01
  ('00000000-0000-4000-8000-b51000000031', 'Cedula', '9999900031',   'M0 FICTICIO S31', 'ACTIVO', 'manual', true,  NULL),  -- C01
  ('00000000-0000-4000-8000-b51000000035', 'Cedula', '9999900035',   'M0 FICTICIO S35', 'ACTIVO', 'manual', true,  NULL);  -- C04 (con F35, cargo compartido)

-- Cuentas de servidor (C07/C08 solo cuentan las activas) ---------------------
INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password, credencial_expira_en) VALUES
  ('00000000-0000-4000-8000-b51000000001', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000002', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  true,  NULL),   -- C07 PENDIENTE_ENTREGA
  ('00000000-0000-4000-8000-b51000000005', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000008', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000011', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000014', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000017', '$2b$10$corto',                                                 true,  false, NULL),   -- C08 NO_BCRYPT LIM (prefijo válido)
  ('00000000-0000-4000-8000-b51000000023', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000025', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', false, true,  NULL),   -- C07 NEG (cuenta inactiva)
  ('00000000-0000-4000-8000-b51000000028', '',                                                             true,  false, NULL),   -- C08 VACIO
  ('00000000-0000-4000-8000-b51000000029', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL),
  ('00000000-0000-4000-8000-b51000000030', 'texto-plano-ficticio', true, true, '2026-06-01T22:00:00Z'),                           -- C07 VIGENTE, C08 NO_BCRYPT
  ('00000000-0000-4000-8000-b51000000031', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  true,  '2026-06-01T12:00:00Z'), -- C07 CADUCADA LIM (= corte)
  ('00000000-0000-4000-8000-b51000000035', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true,  false, NULL);

-- Firmantes -----------------------------------------------------------------
INSERT INTO firmante (id, nombre, numero_identificacion, cargo_id, password_hash, activo, debe_cambiar_password, credencial_expira_en, p12_path) VALUES
  ('00000000-0000-4000-8000-b52000000004', 'M0 FICTICIO F04', '9999900004', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', false, false, NULL, NULL),
  ('00000000-0000-4000-8000-b52000000005', 'M0 FICTICIO F05', '9999900005', '00000000-0000-4000-8000-b53000000005',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', false, false, NULL, NULL),
  ('00000000-0000-4000-8000-b52000000006', 'M0 FICTICIO F06', '9999900006', '00000000-0000-4000-8000-b53000000001',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, 'ficticio/f06.p12'),   -- C03 POS (C14 NEG)
  ('00000000-0000-4000-8000-b52000000007', 'M0 FICTICIO F07', '9999900007', '00000000-0000-4000-8000-b53000000006',
   NULL, true, true, '2026-06-01T11:00:00Z', NULL),                                                          -- C03 LIM; C08 NULO; C07 CADUCADA
  ('00000000-0000-4000-8000-b52000000008', 'M0 FICTICIO F08', '9999900008', '00000000-0000-4000-8000-b53000000002',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, 'ficticio/f08.p12'),   -- C04 (con S08)
  ('00000000-0000-4000-8000-b52000000009', 'M0 FICTICIO F09', ' 9999900009', '00000000-0000-4000-8000-b53000000003',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, true, NULL, ''),                      -- C04 LIM (espacio exterior); C07 PENDIENTE
  ('00000000-0000-4000-8000-b52000000010', 'M0 FICTICIO F10', NULL, NULL, '', true, false, NULL, NULL),        -- C10 POS (sin cédula); C08 VACIO
  ('00000000-0000-4000-8000-b52000000011', 'M0 FICTICIO F11', '9999900011', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C06 (con S11)
  ('00000000-0000-4000-8000-b52000000012', 'M0 FICTICIO F12', '9999900012', NULL,
   'texto-plano-ficticio', true, false, NULL, NULL),                                                        -- C06 (con S12); C08 NO_BCRYPT
  ('00000000-0000-4000-8000-b52000000013', 'M0 FICTICIO F13', '', NULL, '$2a$10$corto', true, false, NULL, NULL), -- C10 LIM (vacía); C08 NO_BCRYPT
  ('00000000-0000-4000-8000-b52000000014', 'M0 FICTICIO F14', '09999900014', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C10; C11 (cero a la izquierda)
  ('00000000-0000-4000-8000-b52000000015', 'M0 FICTICIO F15', '99999-00015', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C10; C11 (guion)
  ('00000000-0000-4000-8000-b52000000016', 'M0 FICTICIO F16', '99999-00016', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C10; C11 NEG (sin pareja)
  ('00000000-0000-4000-8000-b52000000017', 'M0 FICTICIO F17', '99999 00017', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C10; C11 (espacio interno)
  ('00000000-0000-4000-8000-b52000000018', 'M0 FICTICIO F18A', '9999900018', NULL,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C09 LIM: repetida aun con
  ('00000000-0000-4000-8000-b52100000018', 'M0 FICTICIO F18B', '9999900018 ', NULL,                          --   ux_firmante_cedula (el índice
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', false, false, NULL, NULL),                --   compara el valor sin recortar)
  ('00000000-0000-4000-8000-b52000000019', 'M0 FICTICIO F19A', '9999900019', NULL, NULL, false, false, NULL, NULL),   -- C12 LIM (repetido inactivo,
  ('00000000-0000-4000-8000-b52100000019', 'M0 FICTICIO F19B', ' 9999900019', NULL, NULL, false, false, NULL, NULL),  --   C09 NEG)
  ('00000000-0000-4000-8000-b52000000020', 'M0 FICTICIO F20', NULL, NULL, NULL, false, false, NULL, NULL),    -- C12 POS (sin cédula); C08 NEG (inactivo); C28
  ('00000000-0000-4000-8000-b52000000021', 'M0 FICTICIO F21', 'ABC', NULL, NULL, false, false, NULL, NULL),   -- C12 (cédula inválida)
  ('00000000-0000-4000-8000-b52000000022', 'M0 FICTICIO F22', '9999900022', NULL, NULL, false, false, NULL, NULL), -- C22 POS (C12 NEG: cédula válida); C28
  ('00000000-0000-4000-8000-b52000000024', 'M0 FICTICIO F24', '9999900024', '00000000-0000-4000-8000-b53000000003',
   NULL, false, false, NULL, NULL),                                                                         -- C21 (con S24)
  ('00000000-0000-4000-8000-b52000000032', 'M0 FICTICIO F32', '9999900032', '00000000-0000-4000-8000-b53000000004',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL),                 -- C03
  ('00000000-0000-4000-8000-b52000000033', 'M0 FICTICIO F33', '9999900033', '00000000-0000-4000-8000-b53000000001',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, true, '2026-06-01T13:00:00Z', NULL), -- C03; C07 VIGENTE
  ('00000000-0000-4000-8000-b52000000035', 'M0 FICTICIO F35', '9999900035', '00000000-0000-4000-8000-b53000000001',
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false, NULL, NULL);                 -- C04 (con S35); tercer titular de CJ

-- Unidades y jefaturas (C16, C27) ------------------------------------------
INSERT INTO unidad_organica (id, codigo_legacy, nombre, origen, jefe_id, jefe_superior_id, activo, omitir_jefe_superior) VALUES
  ('00000000-0000-4000-8000-b54000000001', 'UO-M0-1', 'M0 FICTICIO U1', 'manual',
   '00000000-0000-4000-8000-b52000000006', '00000000-0000-4000-8000-b52000000008', true, false),
  ('00000000-0000-4000-8000-b54000000002', 'UO-M0-2', 'M0 FICTICIO U2', 'manual',
   '00000000-0000-4000-8000-b52000000008', NULL, true, false),
  ('00000000-0000-4000-8000-b54000000003', 'UO-M0-3', 'M0 FICTICIO U3', 'manual',             -- C27 JEFE_INACTIVO
   '00000000-0000-4000-8000-b52000000022', NULL, true, false),
  ('00000000-0000-4000-8000-b54000000004', 'UO-M0-4', 'M0 FICTICIO U4', 'manual', NULL, NULL, true, false), -- C27 JEFE_NULO
  ('00000000-0000-4000-8000-b54000000005', 'UO-M0-5', 'M0 FICTICIO U5', 'manual',             -- C27 NEG (unidad inactiva)
   '00000000-0000-4000-8000-b52000000005', NULL, false, false),
  ('00000000-0000-4000-8000-b54000000006', 'UO-M0-6', 'M0 FICTICIO U6', 'manual',             -- C27 SUPERIOR_INACTIVO
   '00000000-0000-4000-8000-b52000000033', '00000000-0000-4000-8000-b52000000020', true, false),
  ('00000000-0000-4000-8000-b54000000007', 'UO-M0-7', 'M0 FICTICIO U7', 'manual',             -- C27 LIM (superior omitido)
   '00000000-0000-4000-8000-b52000000032', '00000000-0000-4000-8000-b52000000024', true, true),
  ('00000000-0000-4000-8000-b54000000008', 'UO-M0-8', 'M0 FICTICIO U8', 'manual',             -- C16 NEG (superior activo omitido)
   '00000000-0000-4000-8000-b52000000006', '00000000-0000-4000-8000-b52000000007', true, true);

INSERT INTO puesto (id, regimen_laboral_id, partida_individual, estado_puesto, unidad_organica_id, denominacion_puesto_id, origen) VALUES
  ('00000000-0000-4000-8000-b55000000001', '00000000-0000-4000-8000-b56000000001', 'PF-M0-1', 'OCUPADO',
   '00000000-0000-4000-8000-b54000000001', '00000000-0000-4000-8000-b56000000002', 'manual');

-- Permisos (C17, C18, C26, C28) ---------------------------------------------
INSERT INTO permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                               horas_solicitadas, motivo, estado, jefe_firmante_id)
SELECT v.servidor_id::uuid, pt.id, '00000000-0000-4000-8000-b54000000001', '2026-05-20', '08:00', '09:00', 1,
       'M0 FICTICIO', v.estado, v.jefe::uuid
FROM permiso_tipo pt
CROSS JOIN (VALUES
  ('00000000-0000-4000-8000-b51000000008', 'PENDIENTE', '00000000-0000-4000-8000-b52000000008'),  -- C18 POS (propio)
  ('00000000-0000-4000-8000-b51000000001', 'PENDIENTE', '00000000-0000-4000-8000-b52000000006'),  -- C18 NEG
  ('00000000-0000-4000-8000-b51000000001', 'PENDIENTE', NULL),                                    -- C26 POS (sin jefe)
  ('00000000-0000-4000-8000-b51000000002', 'PENDIENTE', '00000000-0000-4000-8000-b52000000022'),  -- C26 LIM (jefe inactivo); C28
  ('00000000-0000-4000-8000-b51000000014', 'PENDIENTE', '00000000-0000-4000-8000-b52000000014'),  -- C18 NEG (solo C11); C28
  ('00000000-0000-4000-8000-b51000000017', 'PENDIENTE', '00000000-0000-4000-8000-b52000000006'),
  ('00000000-0000-4000-8000-b51000000008', 'APROBADO',  '00000000-0000-4000-8000-b52000000008'),  -- C18 NEG (no en curso)
  ('00000000-0000-4000-8000-b51000000001', 'APROBADO',  '00000000-0000-4000-8000-b52000000020'),  -- C28 (histórico)
  ('00000000-0000-4000-8000-b51000000001', 'APROBADO',  '00000000-0000-4000-8000-b52000000006'),
  ('00000000-0000-4000-8000-b51000000001', 'APROBADO',  '00000000-0000-4000-8000-b52000000006'),
  ('00000000-0000-4000-8000-b51000000001', 'APROBADO',  '00000000-0000-4000-8000-b52000000006'),
  ('00000000-0000-4000-8000-b51000000002', 'RECHAZADO', '00000000-0000-4000-8000-b52000000006')
) AS v(servidor_id, estado, jefe)
WHERE pt.nombre = 'M0 FICTICIO PERMISO';

-- Vacaciones (C17, C18, C26) ------------------------------------------------
INSERT INTO vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado,
                                jefe_firmante_id, gerente_id, uath_id) VALUES
  ('00000000-0000-4000-8000-b51000000001', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_JEFE',
   '00000000-0000-4000-8000-b52000000008', NULL, NULL),                                              -- C18 NEG
  ('00000000-0000-4000-8000-b51000000009', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_JEFE',
   '00000000-0000-4000-8000-b52000000009', NULL, NULL),                                              -- C18 LIM (cédula con espacio)
  ('00000000-0000-4000-8000-b51000000001', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_GERENTE',
   '00000000-0000-4000-8000-b52000000006', '00000000-0000-4000-8000-b52000000007', NULL),
  ('00000000-0000-4000-8000-b51000000008', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_UATH',
   '00000000-0000-4000-8000-b52000000006', NULL, '00000000-0000-4000-8000-b52000000008'),           -- C18 POS
  ('00000000-0000-4000-8000-b51000000001', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_UATH',
   '00000000-0000-4000-8000-b52000000006', NULL, NULL),                                              -- C26 POS (sin UATH)
  ('00000000-0000-4000-8000-b51000000008', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'APROBADO',
   '00000000-0000-4000-8000-b52000000008', NULL, '00000000-0000-4000-8000-b52000000008'),           -- C18 NEG (cerrada)
  ('00000000-0000-4000-8000-b51000000001', 'VACACION_PROGRAMADA', '2026-07-01', '2026-07-03', 3, 'PENDIENTE_GERENTE',
   '00000000-0000-4000-8000-b52000000006', '00000000-0000-4000-8000-b52000000022', NULL);           -- C26 LIM (gerente inactivo); C28

-- Acciones de personal (C17, C18, C20, C26, C28) -----------------------------
INSERT INTO accion_personal (id, tipo_accion_id, servidor_id, puesto_id, fecha_elaboracion, estado) VALUES
  ('00000000-0000-4000-8000-b58000000001', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000008',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA'),   -- A1: C18 y C20 (paso CX)
  ('00000000-0000-4000-8000-b58000000002', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000008',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA'),   -- A2: C18/C20 NEG
  ('00000000-0000-4000-8000-b58000000003', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000009',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA'),   -- A3: C18 y C20 LIM (otro titular inactivo)
  ('00000000-0000-4000-8000-b58000000004', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000001',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA'),   -- A4: C26 (sin titular activo)
  ('00000000-0000-4000-8000-b58000000005', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000008',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'BORRADOR'),   -- A5: C20 (C18 NEG: borrador)
  ('00000000-0000-4000-8000-b58000000006', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000001',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'APROBADO'),   -- A6: histórico; C28
  ('00000000-0000-4000-8000-b58000000007', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000035',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA'),   -- A7: C18 POS; C20 NEG (cargo con tres titulares)
  ('00000000-0000-4000-8000-b58000000008', '00000000-0000-4000-8000-b57000000001', '00000000-0000-4000-8000-b51000000008',
   '00000000-0000-4000-8000-b55000000001', '2026-05-20', 'EN_FIRMA');   -- A8: C20 POS; C18 NEG (su paso no es el vigente)

INSERT INTO accion_firma (accion_id, rol_firma, orden, cargo_id, servidor_id, firmante_id, estado) VALUES
  ('00000000-0000-4000-8000-b58000000001', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000001', NULL, '00000000-0000-4000-8000-b52000000006', 'FIRMADO'),
  ('00000000-0000-4000-8000-b58000000001', 'REVISA',   2, '00000000-0000-4000-8000-b53000000002', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000001', 'RECIBIDO', 3, NULL, '00000000-0000-4000-8000-b51000000008', NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000002', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000001', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000002', 'REVISA',   2, '00000000-0000-4000-8000-b53000000003', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000003', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000003', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000004', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000005', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000005', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000002', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000006', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000001', NULL, '00000000-0000-4000-8000-b52000000020', 'FIRMADO'),
  ('00000000-0000-4000-8000-b58000000006', 'REVISA',   2, '00000000-0000-4000-8000-b53000000001', NULL, '00000000-0000-4000-8000-b52000000006', 'FIRMADO'),
  ('00000000-0000-4000-8000-b58000000007', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000001', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000008', 'ELABORA',  1, '00000000-0000-4000-8000-b53000000001', NULL, NULL, 'PENDIENTE'),
  ('00000000-0000-4000-8000-b58000000008', 'REVISA',   2, '00000000-0000-4000-8000-b53000000002', NULL, NULL, 'PENDIENTE');

-- Sesiones (C19): vigente = no revocada y expira después del corte ----------
INSERT INTO sesion (tipo_usuario, firmante_id, usuario_servidor_id, version_cuenta, creada_en, expira_en, revocada_en, motivo_revocacion)
SELECT 'FIRMANTE', '00000000-0000-4000-8000-b52000000006'::uuid, NULL::integer, 0,
       '2026-06-01T10:00:00Z'::timestamptz, '2026-06-01T13:00:00Z'::timestamptz, NULL::timestamptz, NULL::text  -- C19 POS
UNION ALL
SELECT 'FIRMANTE', '00000000-0000-4000-8000-b52000000008', NULL, 0,
       '2026-06-01T10:00:00Z', '2026-06-01T11:00:00Z', NULL, NULL                                               -- C19 NEG (expirada)
UNION ALL
SELECT 'SERVIDOR', NULL, us.id, 0, '2026-06-01T10:00:00Z', v.expira::timestamptz, v.revocada::timestamptz, v.motivo
FROM usuario_servidor us
JOIN (VALUES
  ('00000000-0000-4000-8000-b51000000001', '2026-06-01T13:00:00Z', NULL, NULL),                                  -- C19 POS
  ('00000000-0000-4000-8000-b51000000008', '2026-06-01T13:00:00Z', NULL, NULL),                                  -- C19 POS
  ('00000000-0000-4000-8000-b51000000014', '2026-06-01T13:00:00Z', '2026-06-01T11:00:00Z', 'LOGOUT'),            -- C19 NEG (revocada)
  ('00000000-0000-4000-8000-b51000000017', '2026-06-01T12:00:00Z', NULL, NULL)                                   -- C19 LIM (expira = corte)
) AS v(servidor_id, expira, revocada, motivo) ON us.servidor_id = v.servidor_id::uuid;

-- Onboarding (C15) ----------------------------------------------------------
INSERT INTO onboarding_visto (tipo_usuario, usuario_id, modulo, version) VALUES
  ('FIRMANTE', '00000000-0000-4000-8000-b52000000006', 'm0-ficticio', 1),
  ('FIRMANTE', '00000000-0000-4000-8000-b52000000008', 'm0-ficticio', 1),
  ('SERVIDOR', '00000000-0000-4000-8000-b51000000001', 'm0-ficticio', 1);

-- Tipo de identificación (rev. 2, B-01; Q-R5: solo se admite la cédula, literal
-- canónico 'Cedula', sin más transformación que los espacios exteriores).
INSERT INTO servidor (id, tipo_identificacion, numero_identificacion, nombres, estado_servidor, origen, activo) VALUES
  ('00000000-0000-4000-8000-b51000000036', 'Pasaporte', '9999900036', 'M0 FICTICIO S36', 'ACTIVO', 'manual', true),  -- C25 TIPO (10 dígitos; colisión con F36 → C11)
  ('00000000-0000-4000-8000-b51000000037', '',          '9999900037', 'M0 FICTICIO S37', 'ACTIVO', 'manual', true),  -- C25 TIPO LIM (tipo vacío)
  ('00000000-0000-4000-8000-b51000000038', ' Cedula ',  '9999900038', 'M0 FICTICIO S38', 'ACTIVO', 'manual', true),  -- C01 (tipo admitido con espacios exteriores)
  ('00000000-0000-4000-8000-b51000000039', 'CEDULA',    '9999900039', 'M0 FICTICIO S39', 'ACTIVO', 'manual', true);  -- C25 TIPO LIM (otra grafía: sin transformación)
INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password) VALUES
  ('00000000-0000-4000-8000-b51000000038', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false);
INSERT INTO firmante (id, nombre, numero_identificacion, password_hash, activo, debe_cambiar_password) VALUES
  ('00000000-0000-4000-8000-b52000000036', 'M0 FICTICIO F36', '9999900036',                                -- C03 (NO se vincula con S36,
   '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, false);                            --   de otro tipo); C11 con S36

RESET search_path;
