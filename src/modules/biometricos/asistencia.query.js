import {
  ALMUERZO_INICIO,
  ALMUERZO_FIN,
} from "../../shared/constants/horario.js";

const RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;

// Construye la CTE "asis": una fila por servidor y día con entrada,
// salida, atraso, etc., calculados contra el HORARIO TEMPORAL
// (core.biometrico_horario_config). Solo entran servidores mapeados cuyo
// puesto activo es del régimen configurado (LOSEP) — el resto no cuenta.
//
// Reglas (todas parametrizadas en la config, nada fijo aquí):
// - entrada = primera marcación del día, salida = última.
// - Si todas las marcaciones del día caen dentro de margen_duplicado_min
//   se toman como UNA sola: antes de la mitad de la jornada cuenta como
//   entrada (falta salida), desde la mitad como salida (falta entrada).
// - Jornada en curso (el día de HOY antes de hora_salida): la primera
//   marcación es la entrada y todavía no hay salida — una marcación a media
//   mañana no es la salida del día. Pasada hora_salida aplican las reglas
//   normales.
// - Permisos por horas APROBADOS (core.permiso_solicitud): los del mismo
//   día se fusionan en bloques continuos. Un bloque que cubre hora_entrada
//   (empieza antes de hora_entrada + tolerancia) corre la ENTRADA ESPERADA
//   a su fin; uno que cubre hora_salida adelanta la SALIDA ESPERADA a su
//   inicio. Los PENDIENTES solo se informan, no justifican nada.
// - atraso: entrada después de entrada_esperada + tolerancia; los minutos
//   se cuentan desde entrada_esperada.
// - salida anticipada: salida antes de salida_esperada.
// - minutos trabajados: salida − entrada, descontando el almuerzo
//   institucional (mismas constantes que usan los permisos) y el tiempo
//   de permiso aprobado dentro de ese lapso.
// - Vacaciones / permiso con cargo APROBADOS (core.vacacion_solicitud) o
//   un permiso que cubre toda la jornada: día justificado — no cuenta
//   como laborable para puntualidad, atrasos ni incompletos.
// - estado (completitud del día): NO_LABORABLE, VACACIONES,
//   PERMISO_JORNADA, SIN_ENTRADA, EN_JORNADA (hoy, aún sin salida),
//   SIN_SALIDA o COMPLETA. Atraso y salida anticipada van aparte
//   (atraso_min / salida_anticipada_min) porque pueden darse junto con
//   cualquiera de esos estados.
// - permiso_no_utilizado: tenía permiso al inicio (o al final) de la
//   jornada pero marcó a la hora normal — informativo para UATH.
// - marco_en_vacaciones: día hábil con vacaciones (o permiso con cargo)
//   APROBADAS y con marcación — informativo para UATH.
//
// filtros: { desde, hasta, unidad_organica_id, search, servidor_id }
// Devuelve { cte, values } — values ya incluye los parámetros de la CTE;
// quien la use agrega los suyos desde values.length + 1.
export function cteAsistencia(filtros = {}) {
  const hoy = new Date().toLocaleDateString("en-CA");
  const desde = RE_FECHA.test(filtros.desde || "") ? filtros.desde : hoy;
  const hasta = RE_FECHA.test(filtros.hasta || "") ? filtros.hasta : hoy;

  const values = [desde, hasta, ALMUERZO_INICIO, ALMUERZO_FIN];
  const cond = [];
  if (filtros.unidad_organica_id) {
    values.push(filtros.unidad_organica_id);
    cond.push(`u.id = $${values.length}`);
  }
  if (filtros.servidor_id) {
    values.push(filtros.servidor_id);
    cond.push(`s.id = $${values.length}`);
  }
  if (filtros.search && String(filtros.search).trim()) {
    values.push(`%${String(filtros.search).trim()}%`);
    cond.push(`(s.nombres ILIKE $${values.length} OR s.numero_identificacion ILIKE $${values.length})`);
  }

  const cte = `
  WITH cfg AS (
    SELECT hora_entrada, hora_salida, tolerancia_min, margen_duplicado_min,
           dias_laborables, regimen_laboral_id,
           hora_entrada + (hora_salida - hora_entrada) / 2 AS mitad
    FROM core.biometrico_horario_config
    WHERE id = 1
  ),
  dia AS (
    SELECT m.fecha_hora::date AS fecha, bu.servidor_id,
           MIN(m.fecha_hora) AS primera, MAX(m.fecha_hora) AS ultima,
           COUNT(*)::int AS marcaciones,
           string_agg(DISTINCT COALESCE(d.nombre, d.numero_serie), ', ') AS dispositivos
    FROM core.biometrico_marcacion m
    JOIN core.biometrico_dispositivo d ON d.id = m.dispositivo_id
    JOIN core.biometrico_usuario bu
      ON bu.dispositivo_id = m.dispositivo_id AND bu.pin = m.pin
    WHERE bu.servidor_id IS NOT NULL
      AND m.fecha_hora >= $1::date AND m.fecha_hora < ($2::date + 1)
    GROUP BY 1, 2
  ),
  -- Permisos por horas del rango (aprobados y pendientes; solo los
  -- aprobados justifican, los pendientes se informan).
  perm AS (
    SELECT ps.servidor_id, ps.fecha, ps.hora_salida AS p_ini, ps.hora_regreso AS p_fin,
           ps.estado, pt.nombre AS tipo
    FROM core.permiso_solicitud ps
    JOIN core.permiso_tipo pt ON pt.id = ps.permiso_tipo_id
    WHERE ps.estado IN ('APROBADO', 'PENDIENTE')
      AND ps.fecha BETWEEN $1::date AND $2::date
  ),
  -- Permisos aprobados fusionados en bloques continuos por servidor y día
  -- (8–10 + 10–12 = 8–12): técnica de "islas" con el máximo fin previo.
  perm_orden AS (
    SELECT servidor_id, fecha, p_ini, p_fin,
           MAX(p_fin) OVER (PARTITION BY servidor_id, fecha ORDER BY p_ini, p_fin
                            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS fin_previo
    FROM perm WHERE estado = 'APROBADO'
  ),
  perm_isla AS (
    SELECT *, SUM(CASE WHEN fin_previo IS NULL OR p_ini > fin_previo THEN 1 ELSE 0 END)
                OVER (PARTITION BY servidor_id, fecha ORDER BY p_ini, p_fin) AS isla
    FROM perm_orden
  ),
  bloques AS (
    SELECT servidor_id, fecha, MIN(p_ini) AS ini, MAX(p_fin) AS fin
    FROM perm_isla GROUP BY servidor_id, fecha, isla
  ),
  -- Vacaciones / permiso con cargo que tocan el rango (NEGADO no cuenta).
  vac AS (
    SELECT servidor_id, tipo, estado, fecha_inicio, fecha_fin
    FROM core.vacacion_solicitud
    WHERE estado <> 'NEGADO'
      AND fecha_inicio <= $2::date AND fecha_fin >= $1::date
  ),
  base0 AS (
    SELECT dia.*, s.nombres, s.numero_identificacion AS cedula,
           u.id AS unidad_organica_id, u.nombre AS unidad_organica,
           cfg.hora_entrada, cfg.hora_salida, cfg.tolerancia_min,
           EXTRACT(ISODOW FROM dia.fecha)::int = ANY (cfg.dias_laborables) AS dia_habil,
           (dia.ultima - dia.primera) < make_interval(mins => cfg.margen_duplicado_min) AS unica,
           COALESCE(pe.fin, cfg.hora_entrada) AS entrada_esperada,
           COALESCE(psal.ini, cfg.hora_salida) AS salida_esperada,
           pj.permisos,
           va.tipo AS vacacion_tipo,
           vp.tipo AS vacacion_pendiente_tipo
    FROM dia
    CROSS JOIN cfg
    JOIN core.servidor s ON s.id = dia.servidor_id
    JOIN core.asignacion_puesto ap ON ap.servidor_id = s.id AND ap.estado = 'ACTIVA'
    JOIN core.puesto p ON p.id = ap.puesto_id AND p.regimen_laboral_id = cfg.regimen_laboral_id
    LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
    -- Bloque de permiso que cubre la hora de entrada → nueva entrada esperada.
    LEFT JOIN LATERAL (
      SELECT MAX(b.fin) AS fin FROM bloques b
      WHERE b.servidor_id = dia.servidor_id AND b.fecha = dia.fecha
        AND b.ini <= cfg.hora_entrada + make_interval(mins => cfg.tolerancia_min)
        AND b.fin > cfg.hora_entrada
    ) pe ON true
    -- Bloque de permiso que cubre la hora de salida → nueva salida esperada.
    LEFT JOIN LATERAL (
      SELECT MIN(b.ini) AS ini FROM bloques b
      WHERE b.servidor_id = dia.servidor_id AND b.fecha = dia.fecha
        AND b.ini < cfg.hora_salida AND b.fin >= cfg.hora_salida
    ) psal ON true
    LEFT JOIN LATERAL (
      SELECT json_agg(json_build_object(
               'tipo', pr.tipo, 'estado', pr.estado,
               'inicio', to_char(pr.p_ini, 'HH24:MI'), 'fin', to_char(pr.p_fin, 'HH24:MI'))
             ORDER BY pr.p_ini) AS permisos
      FROM perm pr
      WHERE pr.servidor_id = dia.servidor_id AND pr.fecha = dia.fecha
    ) pj ON true
    LEFT JOIN LATERAL (
      SELECT v.tipo FROM vac v
      WHERE v.servidor_id = dia.servidor_id AND v.estado = 'APROBADO'
        AND dia.fecha BETWEEN v.fecha_inicio AND v.fecha_fin
      LIMIT 1
    ) va ON true
    LEFT JOIN LATERAL (
      SELECT v.tipo FROM vac v
      WHERE v.servidor_id = dia.servidor_id AND v.estado <> 'APROBADO'
        AND dia.fecha BETWEEN v.fecha_inicio AND v.fecha_fin
      LIMIT 1
    ) vp ON true
    ${cond.length ? `WHERE ${cond.join(" AND ")}` : ""}
  ),
  base AS (
    SELECT base0.*,
           entrada_esperada >= salida_esperada AS permiso_jornada,
           -- "laborable" = el día cuenta para puntualidad / atrasos /
           -- incompletos: día hábil sin vacaciones ni permiso de jornada.
           dia_habil AND vacacion_tipo IS NULL AND entrada_esperada < salida_esperada AS laborable,
           entrada_esperada + (salida_esperada - entrada_esperada) / 2 AS mitad,
           (fecha = CURRENT_DATE AND LOCALTIME < salida_esperada) AS en_curso
    FROM base0
  ),
  es AS (
    SELECT base.*,
           CASE WHEN en_curso THEN primera::time
                WHEN unica AND primera::time >= mitad THEN NULL
                ELSE primera::time END AS entrada,
           CASE WHEN en_curso THEN NULL
                WHEN NOT unica THEN ultima::time
                WHEN primera::time >= mitad THEN primera::time END AS salida
    FROM base
  ),
  calc AS (
    SELECT es.*,
           CASE WHEN laborable AND entrada > entrada_esperada + make_interval(mins => tolerancia_min)
                THEN floor(extract(epoch FROM entrada - entrada_esperada) / 60)::int
                ELSE 0 END AS atraso_min,
           CASE WHEN laborable AND salida IS NOT NULL AND salida < salida_esperada
                THEN ceil(extract(epoch FROM salida_esperada - salida) / 60)::int
                ELSE 0 END AS salida_anticipada_min,
           CASE WHEN entrada IS NOT NULL AND salida IS NOT NULL
                THEN round(extract(epoch FROM salida - entrada) / 60
                     - GREATEST(0, extract(epoch FROM LEAST(salida, $4::time)
                                                    - GREATEST(entrada, $3::time)) / 60)
                     - COALESCE(pt.min_en_presencia, 0))::int
                END AS minutos_trabajados,
           COALESCE(pjor.min_en_jornada, 0)::int AS minutos_permiso,
           CASE WHEN salida > hora_salida
                THEN floor(extract(epoch FROM salida - hora_salida) / 60)::int
                ELSE 0 END AS minutos_despues_salida,
           (laborable AND (
              (entrada_esperada > hora_entrada AND entrada IS NOT NULL
               AND entrada <= hora_entrada + make_interval(mins => tolerancia_min))
              OR (salida_esperada < hora_salida AND salida IS NOT NULL AND salida >= hora_salida)
           )) AS permiso_no_utilizado,
           (dia_habil AND vacacion_tipo IS NOT NULL) AS marco_en_vacaciones
    FROM es
    -- Minutos de permiso aprobado A MITAD de jornada dentro de [entrada,
    -- salida], sin el almuerzo (que ya se descuenta aparte). Los bloques
    -- de inicio o fin de jornada no se restan: ahí la marcación misma ya
    -- refleja cuándo llegó o se fue (si llegó antes de que empiece su
    -- permiso, estuvo presente).
    LEFT JOIN LATERAL (
      SELECT SUM(
               GREATEST(0, extract(epoch FROM LEAST(b.fin, es.salida) - GREATEST(b.ini, es.entrada)) / 60)
             - GREATEST(0, extract(epoch FROM LEAST(b.fin, es.salida, $4::time)
                                            - GREATEST(b.ini, es.entrada, $3::time)) / 60)
             ) AS min_en_presencia
      FROM bloques b
      WHERE b.servidor_id = es.servidor_id AND b.fecha = es.fecha
        AND es.entrada IS NOT NULL AND es.salida IS NOT NULL
        AND NOT (b.ini <= es.hora_entrada + make_interval(mins => es.tolerancia_min)
                 AND b.fin > es.hora_entrada)
        AND NOT (b.ini < es.hora_salida AND b.fin >= es.hora_salida)
    ) pt ON true
    -- Minutos de permiso aprobado dentro de la jornada, sin el almuerzo.
    LEFT JOIN LATERAL (
      SELECT SUM(
               GREATEST(0, extract(epoch FROM LEAST(b.fin, es.hora_salida) - GREATEST(b.ini, es.hora_entrada)) / 60)
             - GREATEST(0, extract(epoch FROM LEAST(b.fin, es.hora_salida, $4::time)
                                            - GREATEST(b.ini, es.hora_entrada, $3::time)) / 60)
             ) AS min_en_jornada
      FROM bloques b
      WHERE b.servidor_id = es.servidor_id AND b.fecha = es.fecha
    ) pjor ON true
  ),
  asis AS (
    SELECT calc.*,
           CASE WHEN NOT dia_habil THEN 'NO_LABORABLE'
                WHEN vacacion_tipo IS NOT NULL THEN 'VACACIONES'
                WHEN permiso_jornada THEN 'PERMISO_JORNADA'
                WHEN entrada IS NULL THEN 'SIN_ENTRADA'
                WHEN salida IS NULL AND fecha = CURRENT_DATE THEN 'EN_JORNADA'
                WHEN salida IS NULL THEN 'SIN_SALIDA'
                ELSE 'COMPLETA' END AS estado
    FROM calc
  )`;

  return { cte, values, desde, hasta };
}

// Condición SQL (sobre "asis") para el filtro de estado de la pantalla.
export const FILTRO_ESTADO = {
  puntual: `laborable AND entrada IS NOT NULL AND atraso_min = 0 AND salida_anticipada_min = 0
            AND estado IN ('COMPLETA', 'EN_JORNADA')`,
  atraso: "atraso_min > 0",
  salida_anticipada: "salida_anticipada_min > 0",
  incompleta: "estado IN ('SIN_ENTRADA', 'SIN_SALIDA')",
  no_laborable: "estado = 'NO_LABORABLE'",
  justificado: "estado IN ('VACACIONES', 'PERMISO_JORNADA')",
  marco_en_vacaciones: "marco_en_vacaciones",
  con_permiso:
    "(permisos IS NOT NULL OR vacacion_tipo IS NOT NULL OR vacacion_pendiente_tipo IS NOT NULL)",
};
