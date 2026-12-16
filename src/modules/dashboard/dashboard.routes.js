import { Router } from "express";
import { pool } from "../../db.js";
import { requireAuth, requireFirmante } from "../../shared/middleware/auth.middleware.js";
import { perfilDeAlcance, parametros } from "../../shared/autorizacion/alcance.js";
import { predicadoAlcanceAccion } from "../acciones/alcanceAccion.js";

const router = Router();

/**
 * GET /api/dashboard/acciones-resumen
 * Devuelve conteo de acciones por estado
 *
 * 01B.4A (A-08 → P4-02, ratificada): los servidores no tienen tablero (403).
 * ADM, RESP, ASIS y Gerente: indicadores globales (P4-02).
 * Jefes y firmantes sin jefatura (Q-D2-1 y Q-D5-1, ratificadas el
 * 2026-12-16): los indicadores cuentan EXACTAMENTE las acciones de su
 * listado (`GET /api/acciones`), con la misma regla (alcanceAccion.js): sus
 * propios trámites, aquellos en los que participa y, para el jefe, los de sus
 * unidades. Así el tablero y el listado no divergen (CA4-5).
 */
router.get("/acciones-resumen", requireAuth, requireFirmante, async (req, res) => {
  try {
    const alcance = await perfilDeAlcance(pool, req.user);
    const values = [];
    const predicado =
      alcance.global || alcance.esGerente ? "TRUE" : predicadoAlcanceAccion(alcance, req.user, parametros(values));
    const sql = `
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE estado = 'BORRADOR') AS borrador,
        COUNT(*) FILTER (WHERE estado = 'EN_FIRMA') AS en_revision,
        COUNT(*) FILTER (WHERE estado = 'APROBADO') AS aprobadas,
        COUNT(*) FILTER (WHERE estado = 'INSUBSISTENTE') AS rechazadas
      FROM core.accion_personal ap
      WHERE ${predicado};
    `;

    const { rows } = await pool.query(sql, values);

    // rows[0] porque es una sola fila
    res.json(rows[0]);
  } catch (error) {
    console.error("Error dashboard acciones:", error);
    res.status(500).json({
      message: "Error obteniendo resumen del dashboard",
    });
  }
});

export default router;
