import { Router } from "express";
import { requireAuth } from "../../shared/middleware/auth.middleware.js";
import { abrirStream } from "../../shared/utils/sseManager.js";
import { resolverServidorPropio } from "../../shared/utils/resolverServidorPropio.js";

const router = Router();

// SSE unificado: antes el cliente abría hasta 3 conexiones persistentes
// (firma, permisos y recepción) para un mismo usuario; el navegador limita a
// 6 por origen, y con 2 pestañas ya se agotaban. Esta UNA conexión queda
// registrada bajo todas las claves que le correspondan (sseManager admite
// varias por conexión), con el mismo criterio que antes decidía cuál de los
// 3 streams abrir en cada caso:
//  - FIRMANTE que no es Jefe de Área: también "firma-<cargo_id>" (los Jefes
//    de Área nunca reciben avisos de firma por cargo).
//  - Cualquier FIRMANTE: "permiso-firmante-<firmante_id>".
//  - SERVIDOR: "permiso-servidor-<servidor_id>".
//  - Cualquier sesión con un servidor propio (servidor puro, o firmante que
//    también existe como servidor con la misma cédula): "recepcion-<id>".
router.get("/stream", requireAuth, async (req, res) => {
  const { tipo_usuario, cargo_id, firmante_id, servidor_id, es_jefe_area } = req.user;
  const claves = [];

  if (tipo_usuario === "FIRMANTE") {
    if (!es_jefe_area && cargo_id) claves.push(`firma-${cargo_id}`);
    claves.push(`permiso-firmante-${firmante_id}`);
  } else if (tipo_usuario === "SERVIDOR") {
    claves.push(`permiso-servidor-${servidor_id}`);
  }

  const { servidorId } = await resolverServidorPropio(req);
  if (servidorId) claves.push(`recepcion-${servidorId}`);

  if (!claves.length) return res.status(204).end();
  abrirStream(req, res, claves);
});

export default router;
