import { Router } from "express";
import { pool } from "../../../db.js";
import { requireAuth } from "../../../shared/middleware/auth.middleware.js";
import { abrirStream } from "../../../shared/utils/sseManager.js";
import { resolverServidorPropio } from "../../../shared/utils/resolverServidorPropio.js";

const router = Router();

// SSE — conexión en tiempo real para el servidor "propio" del usuario
// autenticado (servidor puro, o firmante que también existe como
// servidor con la misma cédula).
router.get("/stream", requireAuth, async (req, res) => {
  const { servidorId } = await resolverServidorPropio(req);
  if (!servidorId) return res.status(204).end();

  abrirStream(req, res, `recepcion-${servidorId}`);
});

// GET /api/recepcion-notificaciones — notificaciones no leídas
router.get("/", requireAuth, async (req, res) => {
  const { servidorId } = await resolverServidorPropio(req);
  if (!servidorId) return res.json([]);

  try {
    const { rows } = await pool.query(
      `
      SELECT
        nr.id, nr.accion_id, nr.leida,
        TO_CHAR(nr.creada_en, 'YYYY-MM-DD HH24:MI:SS') AS creada_en,
        ap.codigo_elaboracion,
        ta.nombre AS tipo_accion
      FROM core.notificacion_recibido_servidor nr
      JOIN core.accion_personal ap ON ap.id = nr.accion_id
      JOIN core.tipo_accion ta ON ta.id = ap.tipo_accion_id
      WHERE nr.servidor_id = $1 AND nr.leida = false
      ORDER BY nr.creada_en DESC
      `,
      [servidorId],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo notificaciones de recepción:", err);
    return res.status(500).json({ message: "Error" });
  }
});

// PATCH /api/recepcion-notificaciones/:id/leer
router.patch("/:id/leer", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { servidorId } = await resolverServidorPropio(req);
  // 01B.4B (P4-05): ajena, inexistente o identificador inválido → la misma
  // respuesta 404 (antes: 200 aunque no se marcara nada, o 500 con un id no
  // numérico). El control de destinatario no cambia.
  const NO_ENCONTRADA = { message: "Notificación no encontrada" };
  if (!servidorId || !/^[1-9]\d{0,9}$/.test(String(id)) || Number(id) > 2147483647) {
    return res.status(404).json(NO_ENCONTRADA);
  }

  try {
    const { rowCount } = await pool.query(
      `UPDATE core.notificacion_recibido_servidor
       SET leida = true WHERE id = $1 AND servidor_id = $2`,
      [Number(id), servidorId],
    );
    if (!rowCount) return res.status(404).json(NO_ENCONTRADA);
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error marcando notificación de recepción como leída:", err);
    return res.status(500).json({ message: "Error" });
  }
});

// PATCH /api/recepcion-notificaciones/leer-todas
router.patch("/leer-todas", requireAuth, async (req, res) => {
  const { servidorId } = await resolverServidorPropio(req);
  if (!servidorId) return res.json({ ok: true });

  try {
    await pool.query(
      `UPDATE core.notificacion_recibido_servidor
       SET leida = true WHERE servidor_id = $1 AND leida = false`,
      [servidorId],
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error marcando notificaciones de recepción como leídas:", err);
    return res.status(500).json({ message: "Error" });
  }
});

export default router;
