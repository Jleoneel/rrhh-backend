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
// - atraso: entrada después de hora_entrada + tolerancia; los minutos se
//   cuentan desde hora_entrada.
// - salida anticipada: salida antes de hora_salida.
// - minutos trabajados: salida − entrada, descontando el almuerzo
//   institucional (mismas constantes que usan los permisos).
// - estado (completitud del día): NO_LABORABLE, SIN_ENTRADA, EN_JORNADA
//   (hoy, aún sin salida), SIN_SALIDA o COMPLETA. Atraso y salida
//   anticipada van aparte (atraso_min / salida_anticipada_min) porque
//   pueden darse junto con cualquiera de esos estados.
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
  base AS (
    SELECT dia.*, s.nombres, s.numero_identificacion AS cedula,
           u.id AS unidad_organica_id, u.nombre AS unidad_organica,
           cfg.hora_entrada, cfg.hora_salida, cfg.tolerancia_min, cfg.mitad,
           EXTRACT(ISODOW FROM dia.fecha)::int = ANY (cfg.dias_laborables) AS laborable,
           (dia.ultima - dia.primera) < make_interval(mins => cfg.margen_duplicado_min) AS unica,
           (dia.fecha = CURRENT_DATE AND LOCALTIME < cfg.hora_salida) AS en_curso
    FROM dia
    CROSS JOIN cfg
    JOIN core.servidor s ON s.id = dia.servidor_id
    JOIN core.asignacion_puesto ap ON ap.servidor_id = s.id AND ap.estado = 'ACTIVA'
    JOIN core.puesto p ON p.id = ap.puesto_id AND p.regimen_laboral_id = cfg.regimen_laboral_id
    LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
    ${cond.length ? `WHERE ${cond.join(" AND ")}` : ""}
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
           CASE WHEN laborable AND entrada > hora_entrada + make_interval(mins => tolerancia_min)
                THEN floor(extract(epoch FROM entrada - hora_entrada) / 60)::int
                ELSE 0 END AS atraso_min,
           CASE WHEN laborable AND salida IS NOT NULL AND salida < hora_salida
                THEN ceil(extract(epoch FROM hora_salida - salida) / 60)::int
                ELSE 0 END AS salida_anticipada_min,
           CASE WHEN entrada IS NOT NULL AND salida IS NOT NULL
                THEN round(extract(epoch FROM salida - entrada) / 60
                     - GREATEST(0, extract(epoch FROM LEAST(salida, $4::time)
                                                    - GREATEST(entrada, $3::time)) / 60))::int
                END AS minutos_trabajados,
           CASE WHEN salida > hora_salida
                THEN floor(extract(epoch FROM salida - hora_salida) / 60)::int
                ELSE 0 END AS minutos_despues_salida
    FROM es
  ),
  asis AS (
    SELECT calc.*,
           CASE WHEN NOT laborable THEN 'NO_LABORABLE'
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
};
