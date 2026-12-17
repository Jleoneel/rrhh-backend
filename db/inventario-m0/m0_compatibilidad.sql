-- SITH 2.0 — 01B.5-M0: comprobación de COMPATIBILIDAD DEL ESQUEMA (SOLO LECTURA).
--
-- Paso previo a m0_agregado.sql. Solo consulta el CATÁLOGO del sistema
-- (pg_class, pg_attribute, pg_extension, pg_proc): no lee ninguna fila de datos
-- de la aplicación. Indica, para cada objeto que usa la plantilla agregada, si
-- es obligatorio (sin él la plantilla no puede ejecutarse) u opcional (la
-- plantilla lo detecta y publica «N/D» o «NO»).
--
--   psql -X -q --csv -v ON_ERROR_STOP=1 -f m0_compatibilidad.sql -o m0_compatibilidad.csv
--
-- Resultado: una fila por objeto y una fila final RESUMEN con
-- APTO (todos los obligatorios presentes) o NO_APTO.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '1min';

WITH
req (orden, tabla, columna, obligatorio, uso) AS (
  VALUES
  (1,  'core.servidor', 'id', true, 'personas'),
  (2,  'core.servidor', 'activo', true, 'personas'),
  (3,  'core.servidor', 'numero_identificacion', true, 'personas'),
  (44, 'core.servidor', 'tipo_identificacion', true, 'personas (tipo admitido, Q-R5)'),
  (4,  'core.servidor', 'p12_path', true, 'C14'),
  (5,  'core.usuario_servidor', 'servidor_id', true, 'personas, C07, C08'),
  (6,  'core.usuario_servidor', 'activo', true, 'personas, C07, C08'),
  (7,  'core.usuario_servidor', 'password_hash', true, 'C08'),
  (8,  'core.usuario_servidor', 'debe_cambiar_password', true, 'C07'),
  (9,  'core.usuario_servidor', 'credencial_expira_en', false, 'C07 (vigencia; 0004)'),
  (10, 'core.firmante', 'id', true, 'personas'),
  (11, 'core.firmante', 'activo', true, 'personas'),
  (12, 'core.firmante', 'numero_identificacion', true, 'personas'),
  (13, 'core.firmante', 'cargo_id', true, 'C18, C20, C26'),
  (14, 'core.firmante', 'password_hash', true, 'C08'),
  (15, 'core.firmante', 'debe_cambiar_password', true, 'C07'),
  (16, 'core.firmante', 'p12_path', true, 'C14'),
  (17, 'core.firmante', 'credencial_expira_en', false, 'C07 (vigencia; 0004)'),
  (18, 'core.cargo', 'id', true, 'C20 (equivalencias)'),
  (19, 'core.unidad_organica', 'jefe_id', true, 'C16, C27'),
  (20, 'core.unidad_organica', 'jefe_superior_id', true, 'C16, C27'),
  (21, 'core.unidad_organica', 'omitir_jefe_superior', true, 'C16, C27'),
  (22, 'core.unidad_organica', 'activo', true, 'C16, C27'),
  (23, 'core.permiso_solicitud', 'estado', true, 'C17, C18, C26'),
  (24, 'core.permiso_solicitud', 'servidor_id', true, 'C18'),
  (25, 'core.permiso_solicitud', 'jefe_firmante_id', true, 'C18, C26'),
  (26, 'core.vacacion_solicitud', 'estado', true, 'C17, C18, C26'),
  (27, 'core.vacacion_solicitud', 'servidor_id', true, 'C18'),
  (28, 'core.vacacion_solicitud', 'jefe_firmante_id', true, 'C18, C26'),
  (29, 'core.vacacion_solicitud', 'gerente_id', true, 'C18, C26'),
  (30, 'core.vacacion_solicitud', 'uath_id', true, 'C18, C26'),
  (31, 'core.accion_personal', 'estado', true, 'C17, C18, C20, C26'),
  (32, 'core.accion_personal', 'servidor_id', true, 'C18, C20'),
  (33, 'core.accion_personal', 'elaborado_por', false, 'K11 (0001)'),
  (34, 'core.accion_firma', 'accion_id', true, 'C17, C18, C20, C26'),
  (35, 'core.accion_firma', 'estado', true, 'C17'),
  (36, 'core.accion_firma', 'rol_firma', true, 'C18, C20, C26'),
  (37, 'core.accion_firma', 'orden', true, 'C18'),
  (38, 'core.accion_firma', 'cargo_id', true, 'C18, C20, C26'),
  (39, 'core.onboarding_visto', 'tipo_usuario', true, 'C15'),
  (40, 'core.sesion', 'tipo_usuario', false, 'C19 (0002); si falta, N/D'),
  (41, 'core.sesion', 'revocada_en', false, 'C19 (0002)'),
  (42, 'core.sesion', 'expira_en', false, 'C19 (0002)'),
  (43, 'public.sith_schema_migrations', 'version', false, 'K08')
),
estado AS (
  SELECT r.*,
         to_regclass(r.tabla) IS NOT NULL AS tabla_presente,
         EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass(r.tabla) AND a.attname = r.columna
                 AND a.attnum > 0 AND NOT a.attisdropped) AS presente
  FROM req r
),
funciones AS (  -- funciones del sistema que usa la plantilla (XML requiere libxml)
  SELECT 100 AS orden, 'pg_catalog.query_to_xml / XMLTABLE' AS objeto, true AS obligatorio,
         'C19, C28, K08' AS uso,
         EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'query_to_xml')
           AND (SELECT setting FROM pg_settings WHERE name = 'server_version_num')::int >= 100000 AS presente
)
SELECT orden, tabla || '.' || columna AS objeto,
       CASE WHEN obligatorio THEN 'OBLIGATORIO' ELSE 'OPCIONAL' END AS requisito,
       uso, CASE WHEN presente THEN 'PRESENTE' ELSE 'AUSENTE' END AS estado
FROM estado
UNION ALL
SELECT orden, objeto, 'OBLIGATORIO', uso, CASE WHEN presente THEN 'PRESENTE' ELSE 'AUSENTE' END FROM funciones
UNION ALL
SELECT 999, 'RESUMEN', '', 'apto para m0_agregado.sql',
       CASE WHEN (SELECT bool_and(presente) FROM estado WHERE obligatorio)
             AND (SELECT bool_and(presente) FROM funciones) THEN 'APTO' ELSE 'NO_APTO' END
ORDER BY 1;

ROLLBACK;
