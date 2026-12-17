-- SITH 2.0 — 01B.5-M0: plantilla AGREGADA de inventario (SOLO LECTURA).
--
-- Diseño: SITH-UX-2.0/reports/phase-01B5-identity-design.md (rev. 5), §9.1 y §20 M0.
-- Plan y definiciones: phase-01B5-M0-plan.md y phase-01B5-M0-preparacion.md.
--
-- Propiedades (no son garantías de anonimización; ver «Publicación por BANDAS»):
-- - Abre una transacción READ ONLY (REPEATABLE READ: una sola instantánea para
--   todas las cifras) y termina con ROLLBACK. No crea tablas, vistas, funciones
--   ni objetos temporales. Toda escritura fallaría por la transacción READ ONLY.
-- - La salida son RECUENTOS agregados: sin cédulas, nombres, UUID, ID de fila,
--   hashes, rutas ni fechas individuales.
-- - Publicación por BANDAS (rev. 2, B-02): en modo protegido ningún recuento
--   se publica exacto; cada cifra se publica solo como banda fija
--   (0-9, 10-19, 20-49, 50-99, 100-249, 250-499, 500-999, 1000-2499,
--   2500-4999, 5000-9999, 10000+). Todas las bandas empiezan en múltiplo de 10
--   y terminan en …9, y la primera incluye el 0. Rev. 3 (residual B-02): esto
--   NO es anonimización ni garantía universal. Con las relaciones modeladas en
--   las pruebas (grupos de cuadre, subconjuntos declarados) y SIN conocimiento
--   externo, ninguna cifra ajena a la alerta queda acotada por debajo de 9.
--   La alerta A.NO_PREVISTOS sí revela información exacta (ver su CTE): NO ⇒
--   C00 y todos los OTRO valen exactamente 0; SI ⇒ al menos uno es ≥ 1.
--   Solapamientos no modelados, conocimiento externo y entregas sucesivas
--   pueden permitir inferencias adicionales. Por eso la salida completa y la
--   alerta quedan bajo custodia y solo sale el extracto mínimo del instructivo.
-- - Cada grupo verifica partes = total; si no cuadra, ABORTA (ninguna categoría
--   se pierde en silencio). Lo no previsto cae en categorías explícitas:
--   C00 (residual) en la partición y OTRO en los estados.
--
-- Parámetros opcionales (SET antes de ejecutar; nunca se leen del .env):
--   sith_m0.bd_esperada           nombre de la base que se pretende inventariar;
--                                 si no coincide con la conectada, ABORTA.
--   sith_m0.corte                 instante de referencia ISO 8601 (por omisión,
--                                 el inicio de la sentencia).
--   sith_m0.cargos_equivalentes   grupos de cargos equivalentes para firmar
--                                 acciones (declaración institucional):
--                                 'uuid,uuid,uuid;uuid,uuid'. Por omisión, ninguno.
--   sith_m0.modo                  'protegido' (por omisión). 'verificacion' publica
--                                 los valores sin proteger y SOLO se admite en la
--                                 BD efímera de pruebas (sith_t_<12 hex>).
--
-- Ejecución (ver instructivo):
--   psql -X -q --csv -v ON_ERROR_STOP=1 -f m0_agregado.sql -o m0_salida.csv

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '15min';
SET LOCAL lock_timeout = '10s';

WITH
param AS (
  SELECT
    coalesce(nullif(current_setting('sith_m0.corte', true), '')::timestamptz, statement_timestamp()) AS corte,
    coalesce(nullif(current_setting('sith_m0.modo', true), ''), 'protegido') AS modo,
    nullif(current_setting('sith_m0.bd_esperada', true), '') AS bd_esperada
),

-- ── Personas candidatas ─────────────────────────────────────────────────────
-- Clave exacta ratificada (Q-I2): solo se quitan espacios exteriores. Tipo de
-- identificación (Q-R5): solo se admite la cédula, con el literal canónico del
-- sistema 'Cedula' (DEFAULT del esquema y valor que escribe la aplicación),
-- sin otra transformación que los espacios exteriores. Otro tipo, un tipo
-- nulo o vacío, o una grafía distinta NO se vinculan aunque el número tenga
-- 10 dígitos: la fila es su propia unidad (C25) y la coincidencia de números
-- con otra unidad se informa en C11. El firmante no registra tipo: su número
-- es una cédula por construcción y solo se valida el formato (10 dígitos).
srv AS (
  SELECT s.id, s.activo, s.numero_identificacion AS bruto,
         btrim(s.numero_identificacion, E' \t\n\r\f') AS clave,
         coalesce(btrim(s.tipo_identificacion, E' \t\n\r\f') = 'Cedula', false) AS tipo_ok,
         coalesce(btrim(s.tipo_identificacion, E' \t\n\r\f') = 'Cedula', false)
           AND coalesce(btrim(s.numero_identificacion, E' \t\n\r\f') ~ '^[0-9]{10}$', false) AS valida,
         coalesce(btrim(s.p12_path) <> '', false) AS p12,
         us.id AS us_id, us.activo AS us_activo
  FROM core.servidor s
  LEFT JOIN core.usuario_servidor us ON us.servidor_id = s.id
),
frm AS (
  SELECT f.id, f.activo, f.cargo_id, f.numero_identificacion AS bruto,
         btrim(f.numero_identificacion, E' \t\n\r\f') AS clave,
         coalesce(btrim(f.numero_identificacion, E' \t\n\r\f') ~ '^[0-9]{10}$', false) AS valida,
         coalesce(btrim(f.p12_path) <> '', false) AS p12
  FROM core.firmante f
),
-- Unidad = una clave válida (agrupa servidores y firmantes) o una fila sin
-- cédula válida (cada una es su propia unidad: no se vincula con nada).
miembro AS (
  SELECT CASE WHEN valida THEN 'C:' || clave ELSE 'S:' || id::text END AS u,
         'S'::text AS origen, id, activo, bruto, p12, us_id, us_activo, tipo_ok
  FROM srv
  UNION ALL
  SELECT CASE WHEN valida THEN 'C:' || clave ELSE 'F:' || id::text END,
         'F', id, activo, bruto, p12, NULL::integer, NULL::boolean, NULL::boolean
  FROM frm
),
und AS (
  SELECT u,
         bool_or(u LIKE 'C:%') AS valida,
         count(*) FILTER (WHERE origen = 'S') AS n_s,
         count(*) FILTER (WHERE origen = 'S' AND activo) AS n_sa,
         count(*) FILTER (WHERE origen = 'S' AND us_id IS NOT NULL) AS n_us,
         count(*) FILTER (WHERE origen = 'S' AND us_activo) AS n_usa,
         count(*) FILTER (WHERE origen = 'F') AS n_f,
         count(*) FILTER (WHERE origen = 'F' AND activo) AS n_fa,
         bool_or(origen = 'S' AND p12) AS p12_s,
         bool_or(origen = 'F' AND p12) AS p12_f,
         coalesce(bool_or(origen = 'S' AND tipo_ok), false) AS tipo_s_ok
  FROM miembro
  GROUP BY u
),
-- Partición: cada unidad cae en EXACTAMENTE una categoría (CASE excluyente).
-- Lo que no encaja en ninguna definición cae en C00 (residual), nunca se omite.
part AS (
  SELECT u, n_us, tipo_s_ok, CASE
    WHEN NOT valida AND n_f = 1 AND n_fa = 1                                    THEN 'C10'
    WHEN NOT valida AND n_f = 1                                                 THEN 'C12'
    WHEN NOT valida AND n_s = 1                                                 THEN 'C25'
    WHEN valida AND n_f >= 2 AND n_fa >= 1                                      THEN 'C09'
    WHEN valida AND n_fa = 1 AND n_s = 1 AND n_sa = 1                           THEN 'C04'
    WHEN valida AND n_fa = 1 AND n_s = 1 AND n_sa = 0                           THEN 'C06'
    WHEN valida AND n_fa = 1 AND n_s = 0                                        THEN 'C03'
    WHEN valida AND n_fa = 0 AND n_s = 0 AND n_f >= 2                           THEN 'C12'
    WHEN valida AND n_fa = 0 AND n_s = 0 AND n_f = 1                            THEN 'C22'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 0                           THEN 'C21'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 1 AND n_us = 0 AND n_f = 0  THEN 'C02'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 1 AND n_us = 0 AND n_f >= 1 THEN 'C23'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 1 AND n_us = 1 AND n_usa = 0 THEN 'C24'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 1 AND n_usa = 1 AND n_f >= 1 THEN 'C05'
    WHEN valida AND n_fa = 0 AND n_s = 1 AND n_sa = 1 AND n_usa = 1 AND n_f = 0  THEN 'C01'
    ELSE 'C00' END AS cat
  FROM und
),
-- Persona (solo con clave válida) de cada servidor y firmante: «misma persona»
-- = misma clave exacta. Las filas sin cédula válida no son la misma persona que nadie.
srv_p AS (SELECT id, CASE WHEN valida THEN 'C:' || clave END AS p FROM srv),
frm_p AS (
  SELECT id, activo, cargo_id,
         CASE WHEN valida THEN 'C:' || clave ELSE 'F:' || id::text END AS u,
         CASE WHEN valida THEN 'C:' || clave END AS p
  FROM frm
),
-- C11: números de unidades distintas que solo coinciden tras quitar caracteres
-- no numéricos (guiones, espacios internos, puntos…) o ceros a la izquierda,
-- o que coinciden entre tipos de identificación distintos (B-01): nunca se
-- vinculan automáticamente; van a resolución.
c11 AS (
  SELECT n
  FROM (SELECT u, ltrim(regexp_replace(coalesce(bruto, ''), '[^0-9]', '', 'g'), '0') AS n FROM miembro) x
  WHERE n <> ''
  GROUP BY n
  HAVING count(DISTINCT u) >= 2
),

-- ── Cuentas (solo las activas) ──────────────────────────────────────────────
-- Estados con la misma semántica que 01B.4C (credenciales.js). Si el esquema no
-- tiene credencial_expira_en (anterior a 0004), la vigencia se lee como NULL.
cta AS (
  SELECT 'SERVIDOR'::text AS tipo, us.debe_cambiar_password AS debe,
         (to_jsonb(us) ->> 'credencial_expira_en')::timestamptz AS expira, us.password_hash AS h
  FROM core.usuario_servidor us WHERE us.activo
  UNION ALL
  SELECT 'FIRMANTE', f.debe_cambiar_password,
         (to_jsonb(f) ->> 'credencial_expira_en')::timestamptz, f.password_hash
  FROM core.firmante f WHERE f.activo
),
cta_e AS (
  SELECT c.tipo,
         CASE WHEN NOT c.debe THEN 'ACTIVA'
              WHEN c.expira IS NULL THEN 'PENDIENTE_ENTREGA'
              WHEN c.expira > p.corte THEN 'TEMPORAL_VIGENTE'
              ELSE 'TEMPORAL_CADUCADA' END AS estado,
         CASE WHEN c.h IS NULL THEN 'NULO'
              WHEN btrim(c.h) = '' THEN 'VACIO'
              WHEN c.h !~ '^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$' THEN 'NO_BCRYPT' END AS hash_inutil
  FROM cta c, param p
),

-- ── Jefaturas ───────────────────────────────────────────────────────────────
jef AS (
  SELECT uo.jefe_id AS fid FROM core.unidad_organica uo WHERE uo.activo AND uo.jefe_id IS NOT NULL
  UNION
  SELECT uo.jefe_superior_id FROM core.unidad_organica uo
  WHERE uo.activo AND NOT uo.omitir_jefe_superior AND uo.jefe_superior_id IS NOT NULL
),
c16 AS (
  SELECT f.id, coalesce(d.n_s, 0) >= 1 AS con_s
  FROM jef JOIN frm_p f ON f.id = jef.fid AND f.activo
  LEFT JOIN und d ON d.u = f.u
),
c27 AS (
  SELECT CASE WHEN uo.jefe_id IS NULL THEN 'JEFE_NULO'
              WHEN NOT fj.activo THEN 'JEFE_INACTIVO'
              WHEN NOT uo.omitir_jefe_superior AND fs.id IS NOT NULL AND NOT fs.activo THEN 'SUPERIOR_INACTIVO'
         END AS motivo
  FROM core.unidad_organica uo
  LEFT JOIN core.firmante fj ON fj.id = uo.jefe_id
  LEFT JOIN core.firmante fs ON fs.id = uo.jefe_superior_id
  WHERE uo.activo
),

-- ── Trámites ────────────────────────────────────────────────────────────────
grupos_eq AS (
  SELECT g.ord AS g, btrim(x)::uuid AS cargo_id
  FROM unnest(string_to_array(coalesce(current_setting('sith_m0.cargos_equivalentes', true), ''), ';'))
         WITH ORDINALITY AS g(txt, ord)
  CROSS JOIN LATERAL unnest(string_to_array(g.txt, ',')) AS x
  WHERE btrim(x) <> ''
),
eq AS (  -- cargo requerido por el paso → cargo que puede firmarlo
  SELECT c.id AS requerido, c.id AS habilitado FROM core.cargo c
  UNION
  SELECT a.cargo_id, b.cargo_id FROM grupos_eq a JOIN grupos_eq b ON a.g = b.g
),
-- Pasos institucionales pendientes de acciones en curso (BORRADOR o EN_FIRMA).
paso AS (
  SELECT af.id, af.accion_id, ap.estado AS estado_accion, af.cargo_id, ap.servidor_id AS benef,
         af.orden = min(af.orden) OVER (PARTITION BY af.accion_id) AS vigente
  FROM core.accion_firma af
  JOIN core.accion_personal ap ON ap.id = af.accion_id
  WHERE af.estado = 'PENDIENTE' AND af.rol_firma <> 'RECIBIDO' AND ap.estado IN ('BORRADOR', 'EN_FIRMA')
),
eleg AS (  -- personas activas que pueden firmar cada paso
  SELECT pa.id, pa.accion_id, pa.estado_accion, pa.vigente,
         count(DISTINCT coalesce(f.p, f.u)) FILTER (WHERE f.id IS NOT NULL) AS n_personas,
         coalesce(bool_or(f.p IS NOT NULL AND f.p = sp.p), false) AS incluye_benef
  FROM paso pa
  LEFT JOIN srv_p sp ON sp.id = pa.benef
  LEFT JOIN eq ON eq.requerido = pa.cargo_id
  LEFT JOIN frm_p f ON f.cargo_id = eq.habilitado AND f.activo
  GROUP BY pa.id, pa.accion_id, pa.estado_accion, pa.vigente
),
vac_paso AS (  -- titular del paso vigente de cada vacación en curso
  SELECT vs.servidor_id,
         CASE vs.estado WHEN 'PENDIENTE_JEFE' THEN vs.jefe_firmante_id
                        WHEN 'PENDIENTE_GERENTE' THEN vs.gerente_id
                        WHEN 'PENDIENTE_UATH' THEN vs.uath_id END AS titular
  FROM core.vacacion_solicitud vs
  WHERE vs.estado IN ('PENDIENTE_JEFE', 'PENDIENTE_GERENTE', 'PENDIENTE_UATH')
),
en_curso AS (  -- (trámite, ¿propio en la bandeja del propio titular?, ¿sin titular activo?)
  SELECT 'PERMISO'::text AS tramite,
         coalesce(f.p IS NOT NULL AND f.p = sp.p, false) AS propio,
         (f.id IS NULL OR NOT f.activo) AS huerfano
  FROM core.permiso_solicitud ps
  LEFT JOIN frm_p f ON f.id = ps.jefe_firmante_id
  LEFT JOIN srv_p sp ON sp.id = ps.servidor_id
  WHERE ps.estado = 'PENDIENTE'
  UNION ALL
  SELECT 'VACACION', coalesce(f.p IS NOT NULL AND f.p = sp.p, false), (f.id IS NULL OR NOT f.activo)
  FROM vac_paso v
  LEFT JOIN frm_p f ON f.id = v.titular
  LEFT JOIN srv_p sp ON sp.id = v.servidor_id
  UNION ALL
  SELECT 'ACCION',
         bool_or(e.vigente AND e.incluye_benef AND e.estado_accion = 'EN_FIRMA'),
         bool_or(e.n_personas = 0)
  FROM eleg e GROUP BY e.accion_id
),
c20 AS (
  SELECT DISTINCT e.accion_id FROM eleg e WHERE e.n_personas = 1 AND e.incluye_benef
),

-- ── Sesiones (tabla de 0002; si no existe → N/D) ────────────────────────────
ses AS (
  SELECT x.tipo, x.n
  FROM param p
  CROSS JOIN LATERAL (
    SELECT CASE WHEN to_regclass('core.sesion') IS NOT NULL THEN query_to_xml(format(
      'SELECT CASE WHEN tipo_usuario IN (''FIRMANTE'', ''SERVIDOR'') THEN tipo_usuario ELSE ''OTRO'' END AS tipo, count(*) AS n '
      'FROM core.sesion WHERE revocada_en IS NULL AND expira_en > to_timestamp(%s) GROUP BY 1',
      extract(epoch FROM p.corte)), false, false, '') END AS doc) d
  CROSS JOIN LATERAL XMLTABLE('/table/row' PASSING d.doc COLUMNS tipo text PATH 'tipo', n bigint PATH 'n') x
),

-- ── Referencias históricas a firmantes sin identidad automática (C28) ───────
-- Todas las FK de un solo campo hacia core.firmante del esquema conectado
-- (salvo sesiones y lecturas, que se borran en cascada).
fk_f AS (
  SELECT c.conrelid::regclass::text AS tabla, a.attname AS columna
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  WHERE c.contype = 'f' AND c.confrelid = to_regclass('core.firmante') AND cardinality(c.conkey) = 1
    AND c.conrelid NOT IN (SELECT r FROM (VALUES (to_regclass('core.sesion')),
                                                 (to_regclass('core.notificacion_firma_lectura'))) v(r)
                           WHERE r IS NOT NULL)
),
ref_f AS (
  SELECT x.id, x.n
  FROM fk_f
  CROSS JOIN LATERAL XMLTABLE('/table/row' PASSING query_to_xml(
      format('SELECT %I AS id, count(*) AS n FROM %s WHERE %I IS NOT NULL GROUP BY 1', fk_f.columna, fk_f.tabla, fk_f.columna),
      false, false, '')
    COLUMNS id uuid PATH 'id', n bigint PATH 'n') x
),
c28 AS (
  SELECT f.id, sum(r.n) AS n
  FROM frm_p f
  JOIN part pt ON pt.u = f.u AND pt.cat IN ('C09', 'C10', 'C12', 'C22')
  JOIN ref_f r ON r.id = f.id
  GROUP BY f.id
),

-- ── Valores ─────────────────────────────────────────────────────────────────
val AS (
  SELECT cat AS id, count(*)::bigint AS valor, false AS nd FROM part GROUP BY cat
  UNION ALL SELECT 'T.PERSONAS', count(*), false FROM part
  UNION ALL SELECT 'C13', count(*), false FROM part WHERE cat = 'C04' AND n_us >= 1
  UNION ALL SELECT 'C04.SIN_CUENTA', count(*), false FROM part WHERE cat = 'C04' AND n_us = 0
  UNION ALL SELECT 'C25.TIPO_NO_ADMITIDO', count(*), false FROM part WHERE cat = 'C25' AND NOT tipo_s_ok
  UNION ALL SELECT 'C25.NUMERO_NO_VALIDO', count(*), false FROM part WHERE cat = 'C25' AND tipo_s_ok
  UNION ALL SELECT 'C11', count(*), false FROM c11
  UNION ALL SELECT 'C14', count(*), false FROM und WHERE p12_s AND p12_f
  UNION ALL SELECT 'T.CUENTAS_ACTIVAS.' || tipo, count(*), false FROM cta_e GROUP BY tipo
  UNION ALL SELECT 'C07.' || tipo || '.' || estado, count(*), false FROM cta_e GROUP BY tipo, estado
  UNION ALL SELECT 'C07.' || tipo, count(*), false FROM cta_e WHERE estado <> 'ACTIVA' GROUP BY tipo
  UNION ALL SELECT 'C08.' || tipo, count(*), false FROM cta_e WHERE hash_inutil IS NOT NULL GROUP BY tipo
  UNION ALL SELECT 'C08.' || tipo || '.' || hash_inutil, count(*), false FROM cta_e WHERE hash_inutil IS NOT NULL GROUP BY tipo, hash_inutil
  UNION ALL SELECT 'C16', count(*), false FROM c16
  UNION ALL SELECT 'C16.' || CASE WHEN con_s THEN 'CON_SERVIDOR' ELSE 'SIN_SERVIDOR' END, count(*), false FROM c16 GROUP BY con_s
  UNION ALL SELECT 'C27', count(*), false FROM c27 WHERE motivo IS NOT NULL
  UNION ALL SELECT 'C27.' || motivo, count(*), false FROM c27 WHERE motivo IS NOT NULL GROUP BY motivo
  UNION ALL SELECT 'T.PERMISO', count(*), false FROM core.permiso_solicitud
  UNION ALL SELECT 'C17.PERMISO.' || CASE WHEN estado IN ('PENDIENTE', 'APROBADO', 'RECHAZADO', 'CANCELADO') THEN estado ELSE 'OTRO' END,
                   count(*), false FROM core.permiso_solicitud GROUP BY 1
  UNION ALL SELECT 'T.VACACION', count(*), false FROM core.vacacion_solicitud
  UNION ALL SELECT 'C17.VACACION.' || CASE WHEN estado IN ('PENDIENTE_JEFE', 'PENDIENTE_GERENTE', 'PENDIENTE_UATH', 'APROBADO', 'NEGADO') THEN estado ELSE 'OTRO' END,
                   count(*), false FROM core.vacacion_solicitud GROUP BY 1
  UNION ALL SELECT 'T.ACCION', count(*), false FROM core.accion_personal
  UNION ALL SELECT 'C17.ACCION.' || CASE WHEN estado IN ('BORRADOR', 'EN_FIRMA', 'APROBADO', 'INSUBSISTENTE') THEN estado ELSE 'OTRO' END,
                   count(*), false FROM core.accion_personal GROUP BY 1
  UNION ALL SELECT 'T.FIRMA_ACCION', count(*), false FROM core.accion_firma
  UNION ALL SELECT 'C17.FIRMA_ACCION.' || CASE WHEN estado IN ('PENDIENTE', 'FIRMADO', 'RECHAZADO') THEN estado ELSE 'OTRO' END,
                   count(*), false FROM core.accion_firma GROUP BY 1
  UNION ALL SELECT 'C18', count(*), false FROM en_curso WHERE propio
  UNION ALL SELECT 'C18.' || tramite, count(*), false FROM en_curso WHERE propio GROUP BY tramite
  UNION ALL SELECT 'C20', count(*), false FROM c20
  UNION ALL SELECT 'C26', count(*), false FROM en_curso WHERE huerfano
  UNION ALL SELECT 'C26.' || tramite, count(*), false FROM en_curso WHERE huerfano GROUP BY tramite
  UNION ALL SELECT 'C19', coalesce(sum(n), 0)::bigint, false FROM ses HAVING to_regclass('core.sesion') IS NOT NULL
  UNION ALL SELECT 'C19.' || tipo, sum(n)::bigint, false FROM ses GROUP BY tipo
  UNION ALL SELECT id, NULL, true
            FROM (VALUES ('C19'), ('C19.FIRMANTE'), ('C19.SERVIDOR'), ('C19.OTRO')) v(id)
            WHERE to_regclass('core.sesion') IS NULL
  UNION ALL SELECT 'C15', count(*), false FROM core.onboarding_visto
  UNION ALL SELECT 'C15.' || CASE WHEN tipo_usuario IN ('FIRMANTE', 'SERVIDOR') THEN tipo_usuario ELSE 'OTRO' END,
                   count(*), false FROM core.onboarding_visto GROUP BY 1
  UNION ALL SELECT 'C28.FIRMANTES', count(*), false FROM c28
  UNION ALL SELECT 'C28.REFERENCIAS', coalesce(sum(n), 0)::bigint, false FROM c28
),

-- ── Catálogo de salida: tipo y grupos de cuadre ─────────────────────────────
-- tipo: EXCLUYENTE (partición de personas), DESGLOSE (partes de otra cifra),
-- COMPLEMENTARIA (indicador que se superpone a la partición), CONTROL (total).
-- total_de: grupo del que la cifra es el total; parte_de: grupo del que es parte.
def (orden, id, tipo, etiqueta, total_de, parte_de) AS (
  VALUES
  (100, 'T.PERSONAS', 'CONTROL', 'Personas candidatas (claves de cédula exacta y filas sin cédula válida)', 'PART', NULL),
  (101, 'C01', 'EXCLUYENTE', 'Solo servidor activo con cuenta activa', NULL, 'PART'),
  (102, 'C02', 'EXCLUYENTE', 'Servidor activo sin cuenta ni nombramiento', NULL, 'PART'),
  (103, 'C03', 'EXCLUYENTE', 'Solo firmante activo con cédula válida', NULL, 'PART'),
  (104, 'C04', 'EXCLUYENTE', 'Vinculada: firmante activo y servidor activo', 'C04D', 'PART'),
  (105, 'C05', 'EXCLUYENTE', 'Nombramiento inactivo y servidor activo con cuenta activa (ID-H2)', NULL, 'PART'),
  (106, 'C06', 'EXCLUYENTE', 'Baja laboral con firmante activo (Q-R2)', NULL, 'PART'),
  (109, 'C09', 'EXCLUYENTE', 'Cédula de firmante repetida con alguno activo', NULL, 'PART'),
  (110, 'C10', 'EXCLUYENTE', 'Firmante activo sin cédula válida', NULL, 'PART'),
  (112, 'C12', 'EXCLUYENTE', 'Firmante inactivo sin cédula válida, o repetido sin servidor', NULL, 'PART'),
  (121, 'C21', 'EXCLUYENTE', 'Baja laboral sin nombramiento activo', NULL, 'PART'),
  (122, 'C22', 'EXCLUYENTE', 'Solo firmante inactivo con cédula válida', NULL, 'PART'),
  (123, 'C23', 'EXCLUYENTE', 'Servidor activo sin cuenta y con nombramiento inactivo', NULL, 'PART'),
  (124, 'C24', 'EXCLUYENTE', 'Servidor activo con cuenta desactivada', NULL, 'PART'),
  (125, 'C25', 'EXCLUYENTE', 'Servidor sin cédula admitida (tipo distinto de cédula o número sin formato)', 'C25D', 'PART'),
  (126, 'C00', 'EXCLUYENTE', 'No clasificada (residual: revisar antes de M1)', NULL, 'PART'),
  (141, 'C13', 'DESGLOSE', 'C04 con cuenta de servidor redundante (anterior a I1)', NULL, 'C04D'),
  (142, 'C04.SIN_CUENTA', 'DESGLOSE', 'C04 sin cuenta de servidor', NULL, 'C04D'),
  (143, 'C25.TIPO_NO_ADMITIDO', 'DESGLOSE', 'C25 con tipo de identificación distinto de cédula (o nulo o vacío)', NULL, 'C25D'),
  (144, 'C25.NUMERO_NO_VALIDO', 'DESGLOSE', 'C25 con tipo cédula y número sin el formato de cédula', NULL, 'C25D'),
  (150, 'C11', 'COMPLEMENTARIA', 'Números que coinciden solo tras una transformación no ratificada o entre tipos distintos', NULL, NULL),
  (151, 'C14', 'COMPLEMENTARIA', 'Personas con certificado en ambos contextos', NULL, NULL),
  (200, 'T.CUENTAS_ACTIVAS.SERVIDOR', 'CONTROL', 'Cuentas de servidor activas', 'CTA.S', NULL),
  (201, 'C07.SERVIDOR.ACTIVA', 'DESGLOSE', 'Cuentas de servidor sin restricción', NULL, 'CTA.S'),
  (202, 'C07.SERVIDOR', 'COMPLEMENTARIA', 'Cuentas de servidor restringidas o caducadas', 'C07.S', 'CTA.S'),
  (203, 'C07.SERVIDOR.PENDIENTE_ENTREGA', 'DESGLOSE', 'Restringidas sin vigencia (pendientes de entrega)', NULL, 'C07.S'),
  (204, 'C07.SERVIDOR.TEMPORAL_VIGENTE', 'DESGLOSE', 'Credencial temporal vigente', NULL, 'C07.S'),
  (205, 'C07.SERVIDOR.TEMPORAL_CADUCADA', 'DESGLOSE', 'Credencial temporal caducada', NULL, 'C07.S'),
  (206, 'C08.SERVIDOR', 'COMPLEMENTARIA', 'Cuentas de servidor activas sin hash utilizable', 'C08.S', NULL),
  (207, 'C08.SERVIDOR.NULO', 'DESGLOSE', 'Hash nulo', NULL, 'C08.S'),
  (208, 'C08.SERVIDOR.VACIO', 'DESGLOSE', 'Hash vacío', NULL, 'C08.S'),
  (209, 'C08.SERVIDOR.NO_BCRYPT', 'DESGLOSE', 'Hash fuera del formato bcrypt', NULL, 'C08.S'),
  (210, 'T.CUENTAS_ACTIVAS.FIRMANTE', 'CONTROL', 'Cuentas de firmante activas', 'CTA.F', NULL),
  (211, 'C07.FIRMANTE.ACTIVA', 'DESGLOSE', 'Cuentas de firmante sin restricción', NULL, 'CTA.F'),
  (212, 'C07.FIRMANTE', 'COMPLEMENTARIA', 'Cuentas de firmante restringidas o caducadas', 'C07.F', 'CTA.F'),
  (213, 'C07.FIRMANTE.PENDIENTE_ENTREGA', 'DESGLOSE', 'Restringidas sin vigencia (pendientes de entrega)', NULL, 'C07.F'),
  (214, 'C07.FIRMANTE.TEMPORAL_VIGENTE', 'DESGLOSE', 'Credencial temporal vigente', NULL, 'C07.F'),
  (215, 'C07.FIRMANTE.TEMPORAL_CADUCADA', 'DESGLOSE', 'Credencial temporal caducada', NULL, 'C07.F'),
  (216, 'C08.FIRMANTE', 'COMPLEMENTARIA', 'Cuentas de firmante activas sin hash utilizable', 'C08.F', NULL),
  (217, 'C08.FIRMANTE.NULO', 'DESGLOSE', 'Hash nulo', NULL, 'C08.F'),
  (218, 'C08.FIRMANTE.VACIO', 'DESGLOSE', 'Hash vacío', NULL, 'C08.F'),
  (219, 'C08.FIRMANTE.NO_BCRYPT', 'DESGLOSE', 'Hash fuera del formato bcrypt', NULL, 'C08.F'),
  (300, 'C16', 'COMPLEMENTARIA', 'Firmantes activos con jefatura en unidades activas', 'C16', NULL),
  (301, 'C16.CON_SERVIDOR', 'DESGLOSE', 'Con servidor de la misma cédula', NULL, 'C16'),
  (302, 'C16.SIN_SERVIDOR', 'DESGLOSE', 'Sin servidor', NULL, 'C16'),
  (310, 'C27', 'COMPLEMENTARIA', 'Unidades activas con jefatura sin titular activo', 'C27', NULL),
  (311, 'C27.JEFE_NULO', 'DESGLOSE', 'Sin jefe asignado', NULL, 'C27'),
  (312, 'C27.JEFE_INACTIVO', 'DESGLOSE', 'Jefe con nombramiento inactivo', NULL, 'C27'),
  (313, 'C27.SUPERIOR_INACTIVO', 'DESGLOSE', 'Jefe superior (no omitido) con nombramiento inactivo', NULL, 'C27'),
  (400, 'T.PERMISO', 'CONTROL', 'Solicitudes de permiso', 'PERM', NULL),
  (401, 'C17.PERMISO.PENDIENTE', 'DESGLOSE', 'En curso', NULL, 'PERM'),
  (402, 'C17.PERMISO.APROBADO', 'DESGLOSE', 'Aprobadas', NULL, 'PERM'),
  (403, 'C17.PERMISO.RECHAZADO', 'DESGLOSE', 'Rechazadas', NULL, 'PERM'),
  (404, 'C17.PERMISO.CANCELADO', 'DESGLOSE', 'Canceladas', NULL, 'PERM'),
  (405, 'C17.PERMISO.OTRO', 'DESGLOSE', 'Estado no previsto', NULL, 'PERM'),
  (410, 'T.VACACION', 'CONTROL', 'Solicitudes de vacación', 'VAC', NULL),
  (411, 'C17.VACACION.PENDIENTE_JEFE', 'DESGLOSE', 'En curso: jefe', NULL, 'VAC'),
  (412, 'C17.VACACION.PENDIENTE_GERENTE', 'DESGLOSE', 'En curso: gerente', NULL, 'VAC'),
  (413, 'C17.VACACION.PENDIENTE_UATH', 'DESGLOSE', 'En curso: UATH', NULL, 'VAC'),
  (414, 'C17.VACACION.APROBADO', 'DESGLOSE', 'Aprobadas', NULL, 'VAC'),
  (415, 'C17.VACACION.NEGADO', 'DESGLOSE', 'Negadas', NULL, 'VAC'),
  (416, 'C17.VACACION.OTRO', 'DESGLOSE', 'Estado no previsto', NULL, 'VAC'),
  (420, 'T.ACCION', 'CONTROL', 'Acciones de personal', 'ACC', NULL),
  (421, 'C17.ACCION.BORRADOR', 'DESGLOSE', 'En curso: borrador', NULL, 'ACC'),
  (422, 'C17.ACCION.EN_FIRMA', 'DESGLOSE', 'En curso: en firma', NULL, 'ACC'),
  (423, 'C17.ACCION.APROBADO', 'DESGLOSE', 'Aprobadas', NULL, 'ACC'),
  (424, 'C17.ACCION.INSUBSISTENTE', 'DESGLOSE', 'Insubsistentes', NULL, 'ACC'),
  (425, 'C17.ACCION.OTRO', 'DESGLOSE', 'Estado no previsto', NULL, 'ACC'),
  (430, 'T.FIRMA_ACCION', 'CONTROL', 'Pasos de firma de acciones', 'FIRMA', NULL),
  (431, 'C17.FIRMA_ACCION.PENDIENTE', 'DESGLOSE', 'Pendientes', NULL, 'FIRMA'),
  (432, 'C17.FIRMA_ACCION.FIRMADO', 'DESGLOSE', 'Firmados', NULL, 'FIRMA'),
  (433, 'C17.FIRMA_ACCION.RECHAZADO', 'DESGLOSE', 'Rechazados', NULL, 'FIRMA'),
  (434, 'C17.FIRMA_ACCION.OTRO', 'DESGLOSE', 'Estado no previsto', NULL, 'FIRMA'),
  (440, 'C18', 'COMPLEMENTARIA', 'Trámites propios en curso en la bandeja del propio titular (Q-R7)', 'C18', NULL),
  (441, 'C18.PERMISO', 'DESGLOSE', 'Permisos', NULL, 'C18'),
  (442, 'C18.VACACION', 'DESGLOSE', 'Vacaciones', NULL, 'C18'),
  (443, 'C18.ACCION', 'DESGLOSE', 'Acciones (paso vigente)', NULL, 'C18'),
  (450, 'C20', 'COMPLEMENTARIA', 'Acciones con un paso que solo podría firmar el beneficiario', NULL, NULL),
  (460, 'C26', 'COMPLEMENTARIA', 'Trámites en curso sin titular activo', 'C26', NULL),
  (461, 'C26.PERMISO', 'DESGLOSE', 'Permisos', NULL, 'C26'),
  (462, 'C26.VACACION', 'DESGLOSE', 'Vacaciones (paso vigente)', NULL, 'C26'),
  (463, 'C26.ACCION', 'DESGLOSE', 'Acciones (algún paso pendiente)', NULL, 'C26'),
  (500, 'C19', 'COMPLEMENTARIA', 'Sesiones vigentes', 'C19', NULL),
  (501, 'C19.FIRMANTE', 'DESGLOSE', 'De firmante', NULL, 'C19'),
  (502, 'C19.SERVIDOR', 'DESGLOSE', 'De servidor', NULL, 'C19'),
  (503, 'C19.OTRO', 'DESGLOSE', 'Tipo no previsto', NULL, 'C19'),
  (510, 'C15', 'COMPLEMENTARIA', 'Registros de onboarding', 'C15', NULL),
  (511, 'C15.FIRMANTE', 'DESGLOSE', 'De firmante', NULL, 'C15'),
  (512, 'C15.SERVIDOR', 'DESGLOSE', 'De servidor', NULL, 'C15'),
  (513, 'C15.OTRO', 'DESGLOSE', 'Tipo no previsto', NULL, 'C15'),
  (520, 'C28.FIRMANTES', 'COMPLEMENTARIA', 'Firmantes sin identidad automática con referencias históricas', NULL, NULL),
  (521, 'C28.REFERENCIAS', 'COMPLEMENTARIA', 'Referencias históricas a esos firmantes', NULL, NULL)
),
valn AS (
  SELECT d.orden, d.id, d.tipo, d.etiqueta,
         CASE WHEN bool_or(v.nd) THEN NULL ELSE coalesce(sum(v.valor), 0)::bigint END AS valor,
         coalesce(bool_or(v.nd), false) AS nd
  FROM def d LEFT JOIN val v ON v.id = d.id
  GROUP BY d.orden, d.id, d.tipo, d.etiqueta
),
mbr AS (
  SELECT total_de AS grupo, id, 'TOTAL'::text AS rol FROM def WHERE total_de IS NOT NULL
  UNION ALL
  SELECT parte_de, id, 'PARTE' FROM def WHERE parte_de IS NOT NULL
),

-- ── Comprobaciones (cualquier fallo ABORTA la ejecución sin salida) ─────────
cuadre AS (  -- grupos cuyas partes no suman el total
  SELECT m.grupo
  FROM mbr m JOIN valn v ON v.id = m.id
  WHERE NOT v.nd
  GROUP BY m.grupo
  HAVING sum(v.valor) FILTER (WHERE m.rol = 'PARTE') IS DISTINCT FROM sum(v.valor) FILTER (WHERE m.rol = 'TOTAL')
),
chk AS (
  SELECT
    CASE WHEN p.modo NOT IN ('protegido', 'verificacion')
         THEN ('M0 ABORTADO: modo no admitido: ' || p.modo)::int ELSE 0 END
  + CASE WHEN p.modo = 'verificacion' AND current_database() !~ '^sith_t_[0-9a-f]{12}$'
         THEN ('M0 ABORTADO: el modo verificacion solo se admite en la BD efimera de pruebas, no en ' || current_database())::int ELSE 0 END
  + CASE WHEN p.bd_esperada IS NOT NULL AND p.bd_esperada <> current_database()
         THEN ('M0 ABORTADO: la base conectada no es la declarada en sith_m0.bd_esperada (' || p.bd_esperada || ')')::int ELSE 0 END
  + CASE WHEN current_setting('transaction_read_only') <> 'on'
         THEN ('M0 ABORTADO: la transaccion no es de solo lectura ' || p.modo)::int ELSE 0 END
  + CASE WHEN EXISTS (SELECT 1 FROM val v WHERE NOT EXISTS (SELECT 1 FROM def d WHERE d.id = v.id))
         THEN ('M0 ABORTADO: cifra sin definicion: ' || (SELECT min(v.id) FROM val v WHERE NOT EXISTS (SELECT 1 FROM def d WHERE d.id = v.id)))::int ELSE 0 END
  + CASE WHEN EXISTS (SELECT 1 FROM cuadre)
         THEN ('M0 ABORTADO: grupo sin cuadre: ' || (SELECT min(grupo) FROM cuadre))::int ELSE 0 END
    AS ok
  FROM param p
),

-- ── Capacidades técnicas (K01, K02, K03, K08–K11) ───────────────────────────
tablas_protegidas AS (
  SELECT to_regclass(t) AS rel
  FROM unnest(ARRAY['core.firmante', 'core.usuario_servidor', 'core.servidor', 'core.sesion',
                    'core.unidad_organica', 'core.asignacion_puesto']) AS t
  WHERE to_regclass(t) IS NOT NULL
),
rol_escritura AS (
  SELECT r.oid, r.rolsuper
  FROM pg_roles r
  WHERE r.rolname !~ '^pg_'
    AND (r.rolsuper OR EXISTS (
      SELECT 1 FROM tablas_protegidas tp
      WHERE has_table_privilege(r.oid, tp.rel, 'INSERT, UPDATE, DELETE, TRUNCATE')
         OR has_any_column_privilege(r.oid, tp.rel, 'INSERT, UPDATE')))
),
columna AS (
  SELECT to_regclass(t) AS rel, c AS col
  FROM (VALUES ('core.usuario_servidor', 'credencial_expira_en'), ('core.firmante', 'credencial_expira_en'),
               ('core.accion_personal', 'elaborado_por')) v(t, c)
),
col_existe AS (
  SELECT c.rel, c.col, EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.rel AND a.attname = c.col
                                AND NOT a.attisdropped AND a.attnum > 0) AS si
  FROM columna c
),
cap (orden, id, etiqueta, valor) AS (
  SELECT 900, 'K01', 'Índice único de cédula de firmante (ux_firmante_cedula o equivalente)',
         CASE WHEN EXISTS (
           SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
           WHERE i.indrelid = to_regclass('core.firmante') AND i.indisunique AND i.indnkeyatts = 1
             AND a.attname = 'numero_identificacion') THEN 'SI' ELSE 'NO' END
  UNION ALL
  SELECT 901, 'K02', 'Extensión pgcrypto',
         coalesce((SELECT 'SI (' || extversion || ')' FROM pg_extension WHERE extname = 'pgcrypto'), 'NO')
  UNION ALL
  SELECT 902, 'K03.ROLES_ESCRITURA', 'Roles no superusuario con escritura en tablas protegidas (§9.7)',
         (SELECT count(*) FROM rol_escritura WHERE NOT rolsuper)::text
  UNION ALL
  SELECT 903, 'K03.SUPERUSUARIOS', 'Roles superusuario', (SELECT count(*) FROM rol_escritura WHERE rolsuper)::text
  UNION ALL
  SELECT 908, 'K08.VERSION', 'PostgreSQL (server_version_num)', current_setting('server_version_num')
  UNION ALL
  SELECT 909, 'K08.MIGRACIONES', 'Migraciones registradas',
         CASE WHEN to_regclass('public.sith_schema_migrations') IS NULL THEN 'SIN REGISTRO'
              ELSE coalesce((xpath('/table/row/v/text()', query_to_xml(
                     'SELECT string_agg(version, '','' ORDER BY version) AS v FROM public.sith_schema_migrations',
                     false, false, '')))[1]::text, '(ninguna)') END
  UNION ALL
  SELECT 910, 'K09', 'Vigencia de credenciales temporales (credencial_expira_en, 0004)',
         CASE WHEN bool_and(si) THEN 'SI' WHEN bool_or(si) THEN 'PARCIAL' ELSE 'NO' END
  FROM col_existe WHERE col = 'credencial_expira_en'
  UNION ALL
  SELECT 911, 'K10', 'Sesiones revocables (core.sesion, 0002)',
         CASE WHEN to_regclass('core.sesion') IS NOT NULL THEN 'SI' ELSE 'NO' END
  UNION ALL
  SELECT 912, 'K11', 'Elaborador de acciones (accion_personal.elaborado_por, 0001)',
         CASE WHEN bool_and(si) THEN 'SI' ELSE 'NO' END
  FROM col_existe WHERE col = 'elaborado_por'
),

-- ── Alerta de casos no previstos (información exacta: bajo custodia) ────────
-- SI cuando C00 o algún estado/tipo OTRO es distinto de 0. Lo que revela:
-- - NO: C00 y CADA cifra OTRO valen exactamente 0 (suma de no negativos = 0);
-- - SI: al menos una de ellas es ≥ 1 (sin indicar cuál ni cuántas).
-- No forma parte del extracto que sale de la custodia (instructivo §4).
alerta AS (
  SELECT 990 AS orden, 'A.NO_PREVISTOS'::text AS id, 'ALERTA'::text AS tipo,
         'Casos no previstos (C00 o algún estado o tipo OTRO): analizar bajo custodia antes de M1'::text AS etiqueta,
         CASE WHEN coalesce(sum(valor), 0) > 0 THEN 'SI' ELSE 'NO' END AS valor
  FROM valn
  WHERE NOT nd AND (id = 'C00' OR id LIKE '%.OTRO')
),

salida AS (
  SELECT v.orden, v.id, v.tipo, v.etiqueta,
         CASE WHEN v.nd THEN 'N/D'
              WHEN p.modo = 'verificacion' THEN v.valor::text
              WHEN v.valor < 10 THEN '0-9'
              WHEN v.valor < 20 THEN '10-19'
              WHEN v.valor < 50 THEN '20-49'
              WHEN v.valor < 100 THEN '50-99'
              WHEN v.valor < 250 THEN '100-249'
              WHEN v.valor < 500 THEN '250-499'
              WHEN v.valor < 1000 THEN '500-999'
              WHEN v.valor < 2500 THEN '1000-2499'
              WHEN v.valor < 5000 THEN '2500-4999'
              WHEN v.valor < 10000 THEN '5000-9999'
              ELSE '10000+' END AS valor
  FROM valn v CROSS JOIN param p
  UNION ALL
  SELECT orden, id, tipo, etiqueta, valor FROM alerta
  UNION ALL
  SELECT orden, id, 'CAPACIDAD', etiqueta, valor FROM cap
)
SELECT s.orden, s.id, s.tipo, s.etiqueta, s.valor
FROM salida s, chk
WHERE chk.ok = 0
ORDER BY s.orden;

ROLLBACK;
