import { Router } from "express";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireFirmante,
} from "../../shared/middleware/auth.middleware.js";
import {
  CARGO_IDS,
  cargoPuedeActuarComo,
} from "../../shared/constants/cargos.js";

// API de consulta/gestión del módulo Biométricos (pantalla de UATH). La
// recepción desde los equipos vive aparte, en adms.routes.js (/iclock).

const router = Router();

// v1: solo admin, UATH (y equivalentes) y Responsable UATH — las
// marcaciones de todo el hospital no se abren a jefes de área todavía.
// Admin se chequea explícito y primero.
function requireAccesoBiometricos(req, res, next) {
  const u = req.user;
  if (
    u?.es_admin === true ||
    cargoPuedeActuarComo(u?.cargo_id, CARGO_IDS.ASISTENTE_UATH) ||
    u?.cargo_id === CARGO_IDS.RESPONSABLE_UATH
  ) {
    return next();
  }
  return res
    .status(403)
    .json({ message: "Acceso restringido a UATH" });
}

router.use(requireAuth, requireFirmante, requireAccesoBiometricos);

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

// Filtros de la vista de marcaciones (lista y resumen diario).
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
router.get("/marcaciones", async (req, res) => {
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

// GET /api/biometricos/marcaciones/diario — una fila por persona y día con
// primera y última marcación. Entrada/salida se infiere por orden (primera
// = entrada, última = salida) porque el equipo no la define (estado 255)
// y aún no hay horarios. Un PIN sin mapear se agrupa por equipo + PIN.
router.get("/marcaciones/diario", async (req, res) => {
  const { page, limit, offset } = paginacion(req);
  const f = filtrosMarcaciones(req);
  const agrupado = `
    SELECT m.fecha_hora::date AS fecha,
           bu.servidor_id,
           CASE WHEN bu.servidor_id IS NULL THEN m.dispositivo_id END AS disp_sin_mapear,
           CASE WHEN bu.servidor_id IS NULL THEN m.pin END AS pin_sin_mapear,
           MAX(s.nombres) AS nombres,
           MAX(s.numero_identificacion) AS cedula,
           MAX(u.nombre) AS unidad_organica,
           MAX(bu.nombre_en_dispositivo) AS nombre_en_dispositivo,
           to_char(MIN(m.fecha_hora), 'HH24:MI:SS') AS primera,
           to_char(MAX(m.fecha_hora), 'HH24:MI:SS') AS ultima,
           COUNT(*)::int AS cantidad,
           string_agg(DISTINCT COALESCE(d.nombre, d.numero_serie), ', ') AS dispositivos
    ${FROM_MARCACIONES} ${f.where}
    GROUP BY 1, 2, 3, 4`;
  try {
    const countR = await pool.query(
      `SELECT COUNT(*)::int AS total FROM (${agrupado}) g`,
      f.values,
    );
    const n = f.values.length;
    const { rows } = await pool.query(
      `SELECT to_char(fecha, 'YYYY-MM-DD') AS fecha, servidor_id, pin_sin_mapear,
              nombres, cedula, unidad_organica, nombre_en_dispositivo,
              primera, ultima, cantidad, dispositivos
       FROM (${agrupado}) g
       ORDER BY fecha DESC, nombres ASC NULLS LAST, pin_sin_mapear
       LIMIT $${n + 1} OFFSET $${n + 2}`,
      [...f.values, limit, offset],
    );
    const total = countR.rows[0].total;
    return res.json({
      data: rows,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    console.error("Error en resumen diario de marcaciones:", err);
    return res.status(500).json({ message: "Error en resumen diario" });
  }
});

// GET /api/biometricos/dispositivos
router.get("/dispositivos", async (req, res) => {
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
router.put("/dispositivos/:id", async (req, res) => {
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

// GET /api/biometricos/usuarios?estado=sin_mapear|mapeado&dispositivo_id=&search=
// PINs vistos en los equipos con su mapeo actual.
router.get("/usuarios", async (req, res) => {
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
  try {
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
       ${cond.length ? `WHERE ${cond.join(" AND ")}` : ""}
       ORDER BY (bu.servidor_id IS NULL) DESC, dispositivo, bu.pin`,
      values,
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error listando usuarios de dispositivos:", err);
    return res.status(500).json({ message: "Error listando usuarios" });
  }
});

// PUT /api/biometricos/usuarios/:id  { servidor_id | null } — mapeo manual.
router.put("/usuarios/:id", async (req, res) => {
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
router.get("/servidores", async (req, res) => {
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

export default router;
