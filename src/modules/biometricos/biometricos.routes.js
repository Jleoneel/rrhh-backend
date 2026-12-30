import { Router } from "express";
import { pool } from "../../db.js";
import { requireAuth } from "../../shared/middleware/auth.middleware.js";
import { requireCargo } from "../../shared/middleware/requireCargo.middleware.js";
import { CARGO_IDS } from "../../shared/constants/cargos.js";
import { cteAsistencia, FILTRO_ESTADO } from "./asistencia.query.js";

// API de consulta/gestión del módulo Biométricos (pantalla de UATH). La
// recepción desde los equipos vive aparte, en adms.routes.js (/iclock).

const router = Router();

// Administrador, Asistente UATH (y equivalentes) y Responsable UATH, según el
// cargo vigente en la base: las marcaciones de todo el hospital no se abren a
// jefes de área.
const requireBiometricos = requireCargo([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]);

const RE_FECHA = /^\d{4}-\d{2}-\d{2}$/;

function paginacion(req) {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 20));
  return { page, limit, offset: (page - 1) * limit };
}

// JOINs comunes: marcación → dispositivo → mapeo PIN → servidor → unidad
// de su asignación ACTIVA (a lo sumo una, por ux_asig_activa_servidor).
const FROM_MARCACIONES = `
  FROM core.biometrico_marcacion m
  JOIN core.biometrico_dispositivo d ON d.id = m.dispositivo_id
  LEFT JOIN core.biometrico_usuario bu
    ON bu.dispositivo_id = m.dispositivo_id AND bu.pin = m.pin
  LEFT JOIN core.servidor s ON s.id = bu.servidor_id
  LEFT JOIN core.asignacion_puesto ap
    ON ap.servidor_id = s.id AND ap.estado = 'ACTIVA'
  LEFT JOIN core.puesto p ON p.id = ap.puesto_id
  LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
`;

// Filtros de la vista de marcaciones crudas.
function filtrosMarcaciones(req) {
  const cond = [];
  const values = [];
  const add = (sql, v) => {
    values.push(v);
    cond.push(sql.replace("?", `$${values.length}`));
  };
  const { desde, hasta, dispositivo_id, unidad_organica_id, search, mapeo } = req.query;
  if (desde && RE_FECHA.test(desde)) add("m.fecha_hora >= ?::date", desde);
  if (hasta && RE_FECHA.test(hasta)) add("m.fecha_hora < (?::date + 1)", hasta);
  if (dispositivo_id) add("m.dispositivo_id = ?", dispositivo_id);
  if (unidad_organica_id) add("u.id = ?", unidad_organica_id);
  if (mapeo === "sin_mapear") cond.push("bu.servidor_id IS NULL");
  if (mapeo === "mapeado") cond.push("bu.servidor_id IS NOT NULL");
  if (search && String(search).trim()) {
    values.push(`%${String(search).trim()}%`);
    const i = values.length;
    cond.push(
      `(s.nombres ILIKE $${i} OR s.numero_identificacion ILIKE $${i}
        OR m.pin ILIKE $${i} OR bu.nombre_en_dispositivo ILIKE $${i})`,
    );
  }
  return { where: cond.length ? `WHERE ${cond.join(" AND ")}` : "", values };
}

// GET /api/biometricos/marcaciones — marcaciones crudas, más recientes primero.
router.get("/marcaciones", requireAuth, requireBiometricos, async (req, res) => {
  const { page, limit, offset } = paginacion(req);
  const f = filtrosMarcaciones(req);
  try {
    const resumen = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(DISTINCT bu.servidor_id)::int AS personas,
              COUNT(*) FILTER (WHERE bu.servidor_id IS NULL)::int AS sin_mapear,
              COUNT(DISTINCT m.dispositivo_id)::int AS dispositivos
       ${FROM_MARCACIONES} ${f.where}`,
      f.values,
    );
    const n = f.values.length;
    const { rows } = await pool.query(
      `SELECT m.id, m.pin,
              to_char(m.fecha_hora, 'YYYY-MM-DD"T"HH24:MI:SS') AS fecha_hora,
              m.estado_crudo, m.verificacion, m.recibido_en,
              d.id AS dispositivo_id,
              COALESCE(d.nombre, d.numero_serie) AS dispositivo,
              d.ubicacion,
              bu.nombre_en_dispositivo,
              s.id AS servidor_id, s.nombres, s.numero_identificacion AS cedula,
              u.nombre AS unidad_organica
       ${FROM_MARCACIONES} ${f.where}
       ORDER BY m.fecha_hora DESC, m.id DESC
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...f.values, limit, offset],
    );
    const total = resumen.rows[0].total;
    return res.json({
      data: rows,
      resumen: resumen.rows[0],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error("Error listando marcaciones:", err);
    return res.status(500).json({ message: "Error listando marcaciones" });
  }
});

// Columnas de salida de una fila de asistencia (sobre la CTE "asis").
const COLUMNAS_ASISTENCIA = `
  to_char(fecha, 'YYYY-MM-DD') AS fecha, servidor_id, nombres, cedula,
  unidad_organica_id, unidad_organica,
  to_char(entrada, 'HH24:MI') AS entrada, to_char(salida, 'HH24:MI') AS salida,
  marcaciones, dispositivos, dia_habil, laborable, estado,
  atraso_min, salida_anticipada_min, minutos_trabajados, minutos_despues_salida,
  to_char(entrada_esperada, 'HH24:MI') AS entrada_esperada,
  to_char(salida_esperada, 'HH24:MI') AS salida_esperada,
  permisos, minutos_permiso, permiso_no_utilizado, marco_en_vacaciones,
  to_char(alm_ini, 'HH24:MI') AS almuerzo_salida, to_char(alm_fin, 'HH24:MI') AS almuerzo_regreso,
  almuerzo_minutos, almuerzo_excedido_min, alm_al_final AS salida_no_marcada_tras_almuerzo,
  marcaciones_dia,
  vacacion_tipo, vacacion_pendiente_tipo`;

// Totales sobre todas las filas de "asis" (no solo una página).
const RESUMEN_ASISTENCIA = `
  SELECT COUNT(*)::int AS registros,
         COUNT(DISTINCT servidor_id)::int AS personas,
         COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.puntual})::int AS puntuales,
         COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.atraso})::int AS atrasos,
         COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.salida_anticipada})::int AS salidas_anticipadas,
         COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.incompleta})::int AS incompletas,
         COALESCE(SUM(atraso_min), 0)::int AS minutos_atraso
  FROM asis`;

// GET /api/biometricos/asistencia — una fila por servidor (LOSEP) y día,
// calculada contra el horario temporal. Ver asistencia.query.js.
router.get("/asistencia", requireAuth, requireBiometricos, async (req, res) => {
  const { page, limit, offset } = paginacion(req);
  const { cte, values, desde, hasta } = cteAsistencia(req.query);
  const filtroEstado = FILTRO_ESTADO[req.query.estado];
  const where = filtroEstado ? `WHERE ${filtroEstado}` : "";
  try {
    const resumen = await pool.query(`${cte} ${RESUMEN_ASISTENCIA}`, values);
    const countR = await pool.query(
      `${cte} SELECT COUNT(*)::int AS total FROM asis ${where}`,
      values,
    );
    const n = values.length;
    const { rows } = await pool.query(
      `${cte} SELECT ${COLUMNAS_ASISTENCIA} FROM asis ${where}
       ORDER BY fecha DESC, nombres ASC
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...values, limit, offset],
    );
    const total = countR.rows[0].total;
    return res.json({
      desde,
      hasta,
      data: rows,
      resumen: resumen.rows[0],
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error("Error calculando asistencia:", err);
    return res.status(500).json({ message: "Error calculando asistencia" });
  }
});

// Tope de filas por exportación — evita que un rango enorme tumbe el
// servidor o el navegador; si se supera se pide acotar el filtro.
const LIMITE_EXPORTACION = 100000;

// GET /api/biometricos/asistencia/exportar — mismas filas que la pantalla
// (sin paginar) + resumen por servidor del período. El resumen ignora el
// filtro de estado: siempre es el panorama completo de cada persona.
router.get("/asistencia/exportar", requireAuth, requireBiometricos, async (req, res) => {
  const { cte, values, desde, hasta } = cteAsistencia(req.query);
  const filtroEstado = FILTRO_ESTADO[req.query.estado];
  const where = filtroEstado ? `WHERE ${filtroEstado}` : "";
  try {
    const { rows } = await pool.query(
      `${cte} SELECT ${COLUMNAS_ASISTENCIA} FROM asis ${where}
       ORDER BY fecha ASC, nombres ASC
       LIMIT ${LIMITE_EXPORTACION + 1}`,
      values,
    );
    if (rows.length > LIMITE_EXPORTACION) {
      return res.status(400).json({
        message: `Demasiados registros (más de ${LIMITE_EXPORTACION}). Acota el rango de fechas o la unidad.`,
      });
    }
    const resumen = await pool.query(
      `${cte}
       SELECT servidor_id, nombres, cedula, unidad_organica,
              COUNT(*) FILTER (WHERE laborable)::int AS dias_laborables,
              COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.puntual})::int AS dias_puntuales,
              COUNT(*) FILTER (WHERE atraso_min > 0)::int AS dias_atraso,
              COALESCE(SUM(atraso_min), 0)::int AS minutos_atraso,
              COUNT(*) FILTER (WHERE salida_anticipada_min > 0)::int AS dias_salida_anticipada,
              COALESCE(SUM(salida_anticipada_min), 0)::int AS minutos_salida_anticipada,
              COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.incompleta})::int AS dias_incompletos,
              COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.justificado})::int AS dias_justificados,
              COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.no_laborable})::int AS dias_no_laborables,
              COALESCE(SUM(minutos_permiso), 0)::int AS minutos_permiso,
              COUNT(*) FILTER (WHERE permiso_no_utilizado)::int AS permisos_no_utilizados,
              COUNT(*) FILTER (WHERE marco_en_vacaciones)::int AS dias_marco_en_vacaciones,
              COALESCE(SUM(minutos_trabajados), 0)::int AS minutos_trabajados
       FROM asis
       GROUP BY servidor_id, nombres, cedula, unidad_organica
       ORDER BY nombres ASC`,
      values,
    );
    return res.json({ desde, hasta, data: rows, resumen_servidores: resumen.rows });
  } catch (err) {
    console.error("Error exportando asistencia:", err);
    return res.status(500).json({ message: "Error exportando asistencia" });
  }
});

// GET /api/biometricos/marcaciones/exportar — marcaciones crudas filtradas,
// sin paginar, en orden cronológico.
router.get("/marcaciones/exportar", requireAuth, requireBiometricos, async (req, res) => {
  const f = filtrosMarcaciones(req);
  try {
    const { rows } = await pool.query(
      `SELECT to_char(m.fecha_hora, 'YYYY-MM-DD') AS fecha,
              to_char(m.fecha_hora, 'HH24:MI:SS') AS hora,
              m.pin, bu.nombre_en_dispositivo,
              s.numero_identificacion AS cedula, s.nombres,
              u.nombre AS unidad_organica,
              COALESCE(d.nombre, d.numero_serie) AS dispositivo, d.numero_serie, d.ubicacion,
              m.verificacion, m.estado_crudo,
              to_char(m.recibido_en, 'YYYY-MM-DD HH24:MI:SS') AS recibido_en
       ${FROM_MARCACIONES} ${f.where}
       ORDER BY m.fecha_hora ASC, m.id ASC
       LIMIT ${LIMITE_EXPORTACION + 1}`,
      f.values,
    );
    if (rows.length > LIMITE_EXPORTACION) {
      return res.status(400).json({
        message: `Demasiadas marcaciones (más de ${LIMITE_EXPORTACION}). Acota el rango de fechas o los filtros.`,
      });
    }
    return res.json({ data: rows });
  } catch (err) {
    console.error("Error exportando marcaciones:", err);
    return res.status(500).json({ message: "Error exportando marcaciones" });
  }
});

// GET /api/biometricos/panel?desde&hasta&unidad_organica_id — datos del
// Panel: totales del período y series para gráficos.
router.get("/panel", requireAuth, requireBiometricos, async (req, res) => {
  const periodo = cteAsistencia(req.query);
  const q = (sql) => pool.query(`${periodo.cte} ${sql}`, periodo.values);
  try {
    const [resumenR, porDiaR, unidadesR, personasR] =
      await Promise.all([
        q(RESUMEN_ASISTENCIA),
        // Categorías EXCLUYENTES (para barras apiladas): incompleta manda,
        // luego atraso, luego solo salida anticipada; el resto es puntual.
        q(`SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha,
                  COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.puntual})::int AS puntuales,
                  COUNT(*) FILTER (WHERE NOT (${FILTRO_ESTADO.incompleta})
                                     AND ${FILTRO_ESTADO.atraso})::int AS atrasos,
                  COUNT(*) FILTER (WHERE NOT (${FILTRO_ESTADO.incompleta})
                                     AND atraso_min = 0
                                     AND ${FILTRO_ESTADO.salida_anticipada})::int AS salidas_anticipadas,
                  COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.incompleta})::int AS incompletas
           FROM asis WHERE laborable
           GROUP BY fecha ORDER BY fecha`),
        // Puntualidad por unidad: % de días puntuales sobre los días
        // laborables con marcación (mismo criterio que la puntualidad
        // general) — compara unidades de distinto tamaño de forma justa,
        // a diferencia de un conteo de atrasos. Peor primero.
        q(`SELECT unidad_organica,
                  COUNT(*)::int AS registros,
                  COUNT(DISTINCT servidor_id)::int AS personas,
                  COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.puntual})::int AS puntuales,
                  COUNT(*) FILTER (WHERE atraso_min > 0)::int AS atrasos,
                  COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.incompleta})::int AS incompletas,
                  round(100.0 * COUNT(*) FILTER (WHERE ${FILTRO_ESTADO.puntual}) / COUNT(*))::int
                    AS porcentaje_puntual
           FROM asis WHERE laborable
           GROUP BY unidad_organica
           ORDER BY porcentaje_puntual ASC, registros DESC`),
        q(`SELECT servidor_id, nombres, cedula, unidad_organica,
                  COUNT(*)::int AS atrasos, SUM(atraso_min)::int AS minutos
           FROM asis WHERE atraso_min > 0
           GROUP BY servidor_id, nombres, cedula, unidad_organica
           ORDER BY atrasos DESC, minutos DESC LIMIT 10`),
      ]);
    return res.json({
      desde: periodo.desde,
      hasta: periodo.hasta,
      resumen: resumenR.rows[0],
      por_dia: porDiaR.rows,
      unidades: unidadesR.rows,
      personas: personasR.rows,
    });
  } catch (err) {
    console.error("Error en panel de biométricos:", err);
    return res.status(500).json({ message: "Error cargando el panel" });
  }
});

// GET /api/biometricos/horario — horario temporal vigente.
router.get("/horario", requireAuth, requireBiometricos, async (req, res) => {
  try {
    // Primera consulta en una base nueva: horario por defecto para LOSEP.
    await pool.query(
      `INSERT INTO core.biometrico_horario_config (id, regimen_laboral_id)
       SELECT 1, (SELECT id FROM core.regimen_laboral WHERE codigo = '1' ORDER BY id LIMIT 1)
        WHERE NOT EXISTS (SELECT 1 FROM core.biometrico_horario_config)
       ON CONFLICT (id) DO NOTHING`,
    );
    const { rows } = await pool.query(
      `SELECT to_char(h.hora_entrada, 'HH24:MI') AS hora_entrada,
              to_char(h.hora_salida, 'HH24:MI') AS hora_salida,
              h.tolerancia_min, h.margen_duplicado_min, h.dias_laborables,
              h.almuerzo_min, h.almuerzo_max_min,
              to_char(h.almuerzo_desde, 'HH24:MI') AS almuerzo_desde,
              to_char(h.almuerzo_hasta, 'HH24:MI') AS almuerzo_hasta,
              h.regimen_laboral_id, r.nombre AS regimen_laboral, h.updated_at,
              f.nombre AS actualizado_por
       FROM core.biometrico_horario_config h
       LEFT JOIN core.regimen_laboral r ON r.id = h.regimen_laboral_id
       LEFT JOIN core.firmante f ON f.id = h.updated_by
       WHERE h.id = 1`,
    );
    if (!rows.length) {
      return res.status(404).json({ message: "Horario temporal no configurado" });
    }
    return res.json(rows[0]);
  } catch (err) {
    console.error("Error leyendo horario temporal:", err);
    return res.status(500).json({ message: "Error leyendo el horario" });
  }
});

// PUT /api/biometricos/horario
router.put("/horario", requireAuth, requireBiometricos, async (req, res) => {
  const b = req.body || {};
  const RE_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
  const entero = (v) => (Number.isInteger(v) && v >= 0 && v <= 240 ? v : null);
  const dias = Array.isArray(b.dias_laborables)
    ? [...new Set(b.dias_laborables)].filter((d) => Number.isInteger(d) && d >= 1 && d <= 7).sort()
    : [];
  if (!RE_HORA.test(b.hora_entrada || "") || !RE_HORA.test(b.hora_salida || "")) {
    return res.status(400).json({ message: "Horas inválidas (formato HH:MM)" });
  }
  if (b.hora_salida <= b.hora_entrada) {
    return res.status(400).json({ message: "La salida debe ser posterior a la entrada" });
  }
  if (
    [b.tolerancia_min, b.margen_duplicado_min, b.almuerzo_min, b.almuerzo_max_min]
      .some((v) => entero(v) === null)
  ) {
    return res.status(400).json({ message: "Minutos inválidos (0 a 240)" });
  }
  if (b.almuerzo_max_min < 1) {
    return res.status(400).json({ message: "La separación máxima del almuerzo debe ser mayor a 0" });
  }
  if (!RE_HORA.test(b.almuerzo_desde || "") || !RE_HORA.test(b.almuerzo_hasta || "")) {
    return res.status(400).json({ message: "Franja de almuerzo inválida (formato HH:MM)" });
  }
  if (b.almuerzo_hasta <= b.almuerzo_desde) {
    return res.status(400).json({ message: "La franja de almuerzo debe terminar después de empezar" });
  }
  if (!dias.length) {
    return res.status(400).json({ message: "Selecciona al menos un día laborable" });
  }
  if (!b.regimen_laboral_id) {
    return res.status(400).json({ message: "Selecciona el régimen laboral" });
  }
  try {
    await pool.query(
      `INSERT INTO core.biometrico_horario_config AS h
         (id, hora_entrada, hora_salida, tolerancia_min, margen_duplicado_min, dias_laborables,
          regimen_laboral_id, updated_by, almuerzo_min, almuerzo_max_min, almuerzo_desde, almuerzo_hasta)
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         hora_entrada = EXCLUDED.hora_entrada, hora_salida = EXCLUDED.hora_salida,
         tolerancia_min = EXCLUDED.tolerancia_min, margen_duplicado_min = EXCLUDED.margen_duplicado_min,
         dias_laborables = EXCLUDED.dias_laborables, regimen_laboral_id = EXCLUDED.regimen_laboral_id,
         updated_by = EXCLUDED.updated_by, almuerzo_min = EXCLUDED.almuerzo_min,
         almuerzo_max_min = EXCLUDED.almuerzo_max_min, almuerzo_desde = EXCLUDED.almuerzo_desde,
         almuerzo_hasta = EXCLUDED.almuerzo_hasta, updated_at = now()`,
      [
        b.hora_entrada,
        b.hora_salida,
        b.tolerancia_min,
        b.margen_duplicado_min,
        dias,
        b.regimen_laboral_id,
        req.user.firmante_id,
        b.almuerzo_min,
        b.almuerzo_max_min,
        b.almuerzo_desde,
        b.almuerzo_hasta,
      ],
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error guardando horario temporal:", err);
    return res.status(500).json({ message: "Error guardando el horario" });
  }
});

// GET /api/biometricos/dispositivos
router.get("/dispositivos", requireAuth, requireBiometricos, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT d.id, d.numero_serie, d.nombre, d.ubicacion, d.unidad_organica_id,
              u.nombre AS unidad_organica, d.modelo, d.firmware, d.ip_ultima,
              d.ultima_conexion, d.autorizado, d.activo, d.created_at,
              (SELECT COUNT(*)::int FROM core.biometrico_marcacion m
                WHERE m.dispositivo_id = d.id) AS total_marcaciones,
              (SELECT COUNT(*)::int FROM core.biometrico_usuario bu
                WHERE bu.dispositivo_id = d.id AND bu.servidor_id IS NULL) AS pines_sin_mapear
       FROM core.biometrico_dispositivo d
       LEFT JOIN core.unidad_organica u ON u.id = d.unidad_organica_id
       ORDER BY d.autorizado ASC, COALESCE(d.nombre, d.numero_serie)`,
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error listando dispositivos:", err);
    return res.status(500).json({ message: "Error listando dispositivos" });
  }
});

// PUT /api/biometricos/dispositivos/:id — nombre/ubicación/unidad y
// autorización. Autorizar es lo que habilita que el equipo registre datos.
router.put("/dispositivos/:id", requireAuth, requireBiometricos, async (req, res) => {
  const { nombre, ubicacion, unidad_organica_id, autorizado, activo } = req.body || {};
  const texto = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  try {
    const { rows } = await pool.query(
      `UPDATE core.biometrico_dispositivo
       SET nombre = $2, ubicacion = $3, unidad_organica_id = $4,
           autorizado = COALESCE($5, autorizado), activo = COALESCE($6, activo)
       WHERE id = $1
       RETURNING id`,
      [
        req.params.id,
        texto(nombre),
        texto(ubicacion),
        unidad_organica_id || null,
        typeof autorizado === "boolean" ? autorizado : null,
        typeof activo === "boolean" ? activo : null,
      ],
    );
    if (!rows.length) return res.status(404).json({ message: "Dispositivo no encontrado" });
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error actualizando dispositivo:", err);
    return res.status(500).json({ message: "Error actualizando dispositivo" });
  }
});

// GET /api/biometricos/usuarios?estado=sin_mapear|mapeado&dispositivo_id=&search=&page=&limit=
// PINs vistos en los equipos con su mapeo actual.
router.get("/usuarios", requireAuth, requireBiometricos, async (req, res) => {
  const { page, limit, offset } = paginacion(req);
  const cond = [];
  const values = [];
  if (req.query.estado === "sin_mapear") cond.push("bu.servidor_id IS NULL");
  if (req.query.estado === "mapeado") cond.push("bu.servidor_id IS NOT NULL");
  if (req.query.dispositivo_id) {
    values.push(req.query.dispositivo_id);
    cond.push(`bu.dispositivo_id = $${values.length}`);
  }
  if (req.query.search && String(req.query.search).trim()) {
    values.push(`%${String(req.query.search).trim()}%`);
    const i = values.length;
    cond.push(`(bu.pin ILIKE $${i} OR bu.nombre_en_dispositivo ILIKE $${i}
                OR s.nombres ILIKE $${i} OR s.numero_identificacion ILIKE $${i})`);
  }
  const where = cond.length ? `WHERE ${cond.join(" AND ")}` : "";
  try {
    const resumen = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM core.biometrico_usuario bu
       JOIN core.biometrico_dispositivo d ON d.id = bu.dispositivo_id
       LEFT JOIN core.servidor s ON s.id = bu.servidor_id
       ${where}`,
      values,
    );
    const n = values.length;
    const { rows } = await pool.query(
      `SELECT bu.id, bu.pin, bu.nombre_en_dispositivo, bu.mapeo_origen, bu.updated_at,
              d.id AS dispositivo_id, COALESCE(d.nombre, d.numero_serie) AS dispositivo,
              s.id AS servidor_id, s.nombres, s.numero_identificacion AS cedula,
              (SELECT COUNT(*)::int FROM core.biometrico_marcacion m
                WHERE m.dispositivo_id = bu.dispositivo_id AND m.pin = bu.pin) AS marcaciones,
              (SELECT to_char(MAX(m.fecha_hora), 'YYYY-MM-DD"T"HH24:MI:SS')
                 FROM core.biometrico_marcacion m
                WHERE m.dispositivo_id = bu.dispositivo_id AND m.pin = bu.pin) AS ultima_marcacion
       FROM core.biometrico_usuario bu
       JOIN core.biometrico_dispositivo d ON d.id = bu.dispositivo_id
       LEFT JOIN core.servidor s ON s.id = bu.servidor_id
       ${where}
       ORDER BY (bu.servidor_id IS NULL) DESC, dispositivo, bu.pin
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...values, limit, offset],
    );
    const total = resumen.rows[0].total;
    return res.json({
      data: rows,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error("Error listando usuarios de dispositivos:", err);
    return res.status(500).json({ message: "Error listando usuarios" });
  }
});

// PUT /api/biometricos/usuarios/:id  { servidor_id | null } — mapeo manual.
router.put("/usuarios/:id", requireAuth, requireBiometricos, async (req, res) => {
  const servidorId = req.body?.servidor_id || null;
  try {
    if (servidorId) {
      const s = await pool.query(
        `SELECT 1 FROM core.servidor WHERE id = $1 AND activo = true`,
        [servidorId],
      );
      if (!s.rows.length) return res.status(400).json({ message: "Servidor no válido" });
    }
    const { rows } = await pool.query(
      `UPDATE core.biometrico_usuario
       SET servidor_id = $2,
           mapeo_origen = CASE WHEN $2::uuid IS NULL THEN NULL ELSE 'MANUAL' END,
           mapeado_por = $3, updated_at = now()
       WHERE id = $1
       RETURNING id`,
      [req.params.id, servidorId, req.user.firmante_id],
    );
    if (!rows.length) return res.status(404).json({ message: "Registro no encontrado" });
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error mapeando usuario de dispositivo:", err);
    return res.status(500).json({ message: "Error guardando el mapeo" });
  }
});

// GET /api/biometricos/servidores?q= — buscador para el mapeo manual.
router.get("/servidores", requireAuth, requireBiometricos, async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json([]);
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.nombres, s.numero_identificacion AS cedula, u.nombre AS unidad_organica
       FROM core.servidor s
       LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = s.id AND ap.estado = 'ACTIVA'
       LEFT JOIN core.puesto p ON p.id = ap.puesto_id
       LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
       WHERE s.activo = true
         AND (s.nombres ILIKE $1 OR s.numero_identificacion ILIKE $1)
       ORDER BY s.nombres
       LIMIT 20`,
      [`%${q}%`],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error buscando servidores:", err);
    return res.status(500).json({ message: "Error buscando servidores" });
  }
});

// GET /api/biometricos/comandos — últimos comandos encolados hacia los
// equipos (borrado de usuario al dar de baja un servidor), para poder
// verificar en pantalla si el equipo real los recibe y confirma.
router.get("/comandos", requireAuth, requireBiometricos, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.pin, c.comando, c.motivo, c.estado,
              c.creado_en, c.enviado_en, c.confirmado_en, c.respuesta_cruda,
              COALESCE(d.nombre, d.numero_serie) AS dispositivo
       FROM core.biometrico_comando c
       JOIN core.biometrico_dispositivo d ON d.id = c.dispositivo_id
       ORDER BY c.creado_en DESC
       LIMIT 100`,
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error listando comandos biométricos:", err);
    return res.status(500).json({ message: "Error listando comandos" });
  }
});

export default router;
