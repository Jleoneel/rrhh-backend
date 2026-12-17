-- SITH 2.0 — 01B.5-M0: plantilla de LISTAS DE RESOLUCIÓN (SOLO LECTURA).
--
-- ⚠ PRODUCE DATOS INDIVIDUALES (cédulas, nombres, ID). NO forma parte del
-- informe agregado y NO sale del entorno institucional (plan M0, regla 5):
-- se genera aparte, bajo custodia de la UATH, con acceso restringido y
-- autorización expresa. La salida nunca se comparte con el equipo de
-- desarrollo ni con la revisión independiente.
--
-- Exige `SET sith_m0.listas_autorizadas = 'si'` (y, si se declara,
-- `sith_m0.bd_esperada`); sin ello ABORTA. Misma clave y mismas definiciones
-- que m0_agregado.sql (la prueba V9 verifica que los recuentos coinciden).
--
-- Rev. 2 (B-01): el tipo de identificación interviene en la clave; C25 indica
-- el motivo (TIPO_NO_ADMITIDO / NUMERO_NO_VALIDO) y C11 incluye las
-- coincidencias de número entre tipos distintos.
--
-- Categorías listadas: C00, C09, C10, C11, C12, C25 (personas que requieren
-- resolución), C20, C26, C27 (trámites y jefaturas que requieren decisión
-- antes del corte) y K03 (roles con escritura, para la declaración de §9.7).
--
--   psql -X -q --csv -v ON_ERROR_STOP=1 -f m0_listas_resolucion.sql -o <ruta bajo custodia>

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog, pg_temp;
SET LOCAL statement_timeout = '15min';
SET LOCAL lock_timeout = '10s';

WITH
param AS (
  SELECT coalesce(nullif(current_setting('sith_m0.listas_autorizadas', true), ''), 'no') AS autorizadas,
         nullif(current_setting('sith_m0.bd_esperada', true), '') AS bd_esperada
),
srv AS (  -- misma política de tipo y clave que m0_agregado.sql (Q-I2, Q-R5)
  SELECT s.id, s.activo, s.nombres, s.numero_identificacion AS bruto, s.tipo_identificacion AS tipo,
         btrim(s.numero_identificacion, E' \t\n\r\f') AS clave,
         coalesce(btrim(s.tipo_identificacion, E' \t\n\r\f') = 'Cedula', false) AS tipo_ok,
         coalesce(btrim(s.tipo_identificacion, E' \t\n\r\f') = 'Cedula', false)
           AND coalesce(btrim(s.numero_identificacion, E' \t\n\r\f') ~ '^[0-9]{10}$', false) AS valida,
         us.id AS us_id, us.activo AS us_activo
  FROM core.servidor s LEFT JOIN core.usuario_servidor us ON us.servidor_id = s.id
),
frm AS (
  SELECT f.id, f.activo, f.nombre, f.cargo_id, f.numero_identificacion AS bruto,
         btrim(f.numero_identificacion, E' \t\n\r\f') AS clave,
         coalesce(btrim(f.numero_identificacion, E' \t\n\r\f') ~ '^[0-9]{10}$', false) AS valida
  FROM core.firmante f
),
miembro AS (
  SELECT CASE WHEN valida THEN 'C:' || clave ELSE 'S:' || id::text END AS u, 'S'::text AS origen,
         'core.servidor'::text AS tabla, id::text AS ref, nombres AS nombre, activo, bruto, us_id, us_activo,
         tipo, tipo_ok
  FROM srv
  UNION ALL
  SELECT CASE WHEN valida THEN 'C:' || clave ELSE 'F:' || id::text END, 'F',
         'core.firmante', id::text, nombre, activo, bruto, NULL::integer, NULL::boolean,
         NULL::text, NULL::boolean
  FROM frm
),
und AS (
  SELECT u, bool_or(u LIKE 'C:%') AS valida,
         count(*) FILTER (WHERE origen = 'S') AS n_s,
         count(*) FILTER (WHERE origen = 'S' AND activo) AS n_sa,
         count(*) FILTER (WHERE origen = 'S' AND us_id IS NOT NULL) AS n_us,
         count(*) FILTER (WHERE origen = 'S' AND us_activo) AS n_usa,
         count(*) FILTER (WHERE origen = 'F') AS n_f,
         count(*) FILTER (WHERE origen = 'F' AND activo) AS n_fa
  FROM miembro GROUP BY u
),
part AS (  -- idéntica a m0_agregado.sql
  SELECT u, CASE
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
srv_p AS (SELECT id, CASE WHEN valida THEN 'C:' || clave END AS p FROM srv),
frm_p AS (
  SELECT id, activo, cargo_id,
         CASE WHEN valida THEN 'C:' || clave ELSE 'F:' || id::text END AS u,
         CASE WHEN valida THEN 'C:' || clave END AS p
  FROM frm
),
norm AS (
  SELECT m.*, ltrim(regexp_replace(coalesce(m.bruto, ''), '[^0-9]', '', 'g'), '0') AS n FROM miembro m
),
c11 AS (
  SELECT n, dense_rank() OVER (ORDER BY n) AS grupo
  FROM norm WHERE n <> '' GROUP BY n HAVING count(DISTINCT u) >= 2
),
grupos_eq AS (
  SELECT g.ord AS g, btrim(x)::uuid AS cargo_id
  FROM unnest(string_to_array(coalesce(current_setting('sith_m0.cargos_equivalentes', true), ''), ';'))
         WITH ORDINALITY AS g(txt, ord)
  CROSS JOIN LATERAL unnest(string_to_array(g.txt, ',')) AS x
  WHERE btrim(x) <> ''
),
eq AS (
  SELECT c.id AS requerido, c.id AS habilitado FROM core.cargo c
  UNION
  SELECT a.cargo_id, b.cargo_id FROM grupos_eq a JOIN grupos_eq b ON a.g = b.g
),
paso AS (
  SELECT af.id, af.accion_id, af.cargo_id, ap.servidor_id AS benef
  FROM core.accion_firma af JOIN core.accion_personal ap ON ap.id = af.accion_id
  WHERE af.estado = 'PENDIENTE' AND af.rol_firma <> 'RECIBIDO' AND ap.estado IN ('BORRADOR', 'EN_FIRMA')
),
eleg AS (
  SELECT pa.id, pa.accion_id,
         count(DISTINCT coalesce(f.p, f.u)) FILTER (WHERE f.id IS NOT NULL) AS n_personas,
         coalesce(bool_or(f.p IS NOT NULL AND f.p = sp.p), false) AS incluye_benef
  FROM paso pa
  LEFT JOIN srv_p sp ON sp.id = pa.benef
  LEFT JOIN eq ON eq.requerido = pa.cargo_id
  LEFT JOIN frm_p f ON f.cargo_id = eq.habilitado AND f.activo
  GROUP BY pa.id, pa.accion_id
),
vac_paso AS (
  SELECT vs.id, vs.servidor_id, vs.estado,
         CASE vs.estado WHEN 'PENDIENTE_JEFE' THEN vs.jefe_firmante_id
                        WHEN 'PENDIENTE_GERENTE' THEN vs.gerente_id
                        WHEN 'PENDIENTE_UATH' THEN vs.uath_id END AS titular
  FROM core.vacacion_solicitud vs
  WHERE vs.estado IN ('PENDIENTE_JEFE', 'PENDIENTE_GERENTE', 'PENDIENTE_UATH')
),
lista (categoria, tabla, ref, identificacion, nombre, activo, detalle) AS (
  SELECT p.cat, m.tabla, m.ref, quote_nullable(m.bruto), m.nombre, m.activo,
         CASE WHEN p.cat = 'C25' THEN
           CASE WHEN m.tipo_ok THEN 'NUMERO_NO_VALIDO' ELSE 'TIPO_NO_ADMITIDO' END || '; tipo ' || quote_nullable(m.tipo)
         END
  FROM part p JOIN miembro m ON m.u = p.u
  WHERE p.cat IN ('C00', 'C09', 'C10', 'C12', 'C25')
  UNION ALL
  SELECT 'C11', n.tabla, n.ref, quote_nullable(n.bruto), n.nombre, n.activo,
         'grupo ' || c.grupo || CASE WHEN n.origen = 'S' THEN '; tipo ' || quote_nullable(n.tipo) ELSE '' END
  FROM c11 c JOIN norm n ON n.n = c.n
  UNION ALL
  SELECT 'C20', 'core.accion_personal', ap.id::text, quote_nullable(s.numero_identificacion), s.nombres, NULL::boolean,
         'estado ' || ap.estado || '; paso que solo podría firmar el beneficiario'
  FROM (SELECT DISTINCT accion_id FROM eleg WHERE n_personas = 1 AND incluye_benef) x
  JOIN core.accion_personal ap ON ap.id = x.accion_id
  JOIN core.servidor s ON s.id = ap.servidor_id
  UNION ALL
  SELECT 'C26', 'core.permiso_solicitud', ps.id::text, quote_nullable(s.numero_identificacion), s.nombres, NULL::boolean,
         'estado ' || ps.estado || CASE WHEN ps.jefe_firmante_id IS NULL THEN '; sin jefe' ELSE '; jefe inactivo' END
  FROM core.permiso_solicitud ps
  JOIN core.servidor s ON s.id = ps.servidor_id
  LEFT JOIN core.firmante f ON f.id = ps.jefe_firmante_id
  WHERE ps.estado = 'PENDIENTE' AND (f.id IS NULL OR NOT f.activo)
  UNION ALL
  SELECT 'C26', 'core.vacacion_solicitud', v.id::text, quote_nullable(s.numero_identificacion), s.nombres, NULL::boolean,
         'estado ' || v.estado || CASE WHEN v.titular IS NULL THEN '; sin titular' ELSE '; titular inactivo' END
  FROM vac_paso v
  JOIN core.servidor s ON s.id = v.servidor_id
  LEFT JOIN core.firmante f ON f.id = v.titular
  WHERE f.id IS NULL OR NOT f.activo
  UNION ALL
  SELECT 'C26', 'core.accion_personal', ap.id::text, quote_nullable(s.numero_identificacion), s.nombres, NULL::boolean,
         'estado ' || ap.estado || '; paso sin titular activo'
  FROM (SELECT DISTINCT accion_id FROM eleg WHERE n_personas = 0) x
  JOIN core.accion_personal ap ON ap.id = x.accion_id
  JOIN core.servidor s ON s.id = ap.servidor_id
  UNION ALL
  SELECT 'C27', 'core.unidad_organica', uo.id::text, NULL, uo.nombre, uo.activo,
         CASE WHEN uo.jefe_id IS NULL THEN 'JEFE_NULO'
              WHEN NOT fj.activo THEN 'JEFE_INACTIVO'
              ELSE 'SUPERIOR_INACTIVO' END
  FROM core.unidad_organica uo
  LEFT JOIN core.firmante fj ON fj.id = uo.jefe_id
  LEFT JOIN core.firmante fs ON fs.id = uo.jefe_superior_id
  WHERE uo.activo AND (uo.jefe_id IS NULL OR NOT fj.activo
                       OR (NOT uo.omitir_jefe_superior AND fs.id IS NOT NULL AND NOT fs.activo))
  UNION ALL
  SELECT 'K03', 'pg_roles', r.oid::text, NULL, r.rolname, r.rolcanlogin,
         CASE WHEN r.rolsuper THEN 'SUPERUSUARIO' ELSE 'escritura en tablas protegidas' END
         || CASE WHEN r.rolcanlogin THEN '; LOGIN' ELSE '; NOLOGIN' END
  FROM pg_roles r
  WHERE r.rolname !~ '^pg_'
    AND (r.rolsuper OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['core.firmante', 'core.usuario_servidor', 'core.servidor', 'core.sesion',
                                 'core.unidad_organica', 'core.asignacion_puesto']) t
      WHERE to_regclass(t) IS NOT NULL
        AND (has_table_privilege(r.oid, to_regclass(t), 'INSERT, UPDATE, DELETE, TRUNCATE')
             OR has_any_column_privilege(r.oid, to_regclass(t), 'INSERT, UPDATE'))))
),
chk AS (
  SELECT
    CASE WHEN p.autorizadas <> 'si'
         THEN ('M0 ABORTADO: listas de resolucion no autorizadas (sith_m0.listas_autorizadas = ' || p.autorizadas || ')')::int ELSE 0 END
  + CASE WHEN p.bd_esperada IS NOT NULL AND p.bd_esperada <> current_database()
         THEN ('M0 ABORTADO: la base conectada no es la declarada en sith_m0.bd_esperada (' || p.bd_esperada || ')')::int ELSE 0 END
  + CASE WHEN current_setting('transaction_read_only') <> 'on'
         THEN ('M0 ABORTADO: la transaccion no es de solo lectura ' || p.autorizadas)::int ELSE 0 END
    AS ok
  FROM param p
)
SELECT 'LISTA_RESOLUCION_CUSTODIA_UATH' AS marca, l.categoria, l.tabla, l.ref, l.identificacion, l.nombre, l.activo, l.detalle
FROM lista l, chk
WHERE chk.ok = 0
ORDER BY l.categoria, l.detalle NULLS FIRST, l.tabla, l.nombre, l.ref;

ROLLBACK;
