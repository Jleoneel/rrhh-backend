import { Router } from "express";
import {
  listFirmantesUath,
  createFirmanteUath,
  updateFirmante,
  resetPasswordFirmante,
  revocarSesionesFirmante,
} from "./firmantes.controller.js";

import { requireAuth } from "../../shared/middleware/auth.middleware.js";
import { requireAdministracionUath } from "../../shared/autorizacion/jerarquiaCuentas.js";

const router = Router();

// 01B.1 (SEC-02 / SEC-12, D-01): la administración de firmantes queda
// reservada al Administrador del Sistema y al Responsable UATH, según el
// cargo VIGENTE en la BD (requireCargo), no según los claims del token.
// Antes bastaba requireFirmante (cualquier firmante, p. ej. un jefe de
// área, podía asignarse el cargo de administrador) y el reset de
// contraseña admitía al Asistente UATH sobre cualquier cuenta, incluida la
// del administrador. La jerarquía sobre la cuenta OBJETIVO (cuentas
// superiores, autoescalada, cargos privilegiados) se aplica en el
// controlador. El frontend no es un control de seguridad.
router.get("/uath", requireAuth, requireAdministracionUath, listFirmantesUath);
router.post("/uath", requireAuth, requireAdministracionUath, createFirmanteUath);
router.put("/:id", requireAuth, requireAdministracionUath, updateFirmante);
router.patch("/:id/reset-password", requireAuth, requireAdministracionUath, resetPasswordFirmante);
// 01B.3 (T9): revocación administrativa de las sesiones (D-01 en el controlador).
router.post("/:id/revocar-sesiones", requireAuth, requireAdministracionUath, revocarSesionesFirmante);

export default router;
