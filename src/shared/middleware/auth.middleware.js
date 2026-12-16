import {
  CODIGO_SESION,
  MENSAJE_SESION,
  SesionNoVerificable,
  verificarSesion,
} from "../autorizacion/sesiones.js";

// 01B.3 (D-05): el token solo identifica una sesión de la BD. En CADA petición
// se exige que la sesión no esté revocada ni expirada, que la cuenta siga
// activa con la misma versión de sesión, y req.user se construye con el
// estado vigente de la BD (cargo, administrador, jefatura, unidad). Sin caché.
// Si la verificación no puede completarse → 503 (fallo seguro).
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const [type, token] = header.split(" ");
  const finalToken = type === "Bearer" && token ? token : req.query.token;

  if (!finalToken) {
    return res.status(401).json({ message: "Token requerido" });
  }

  let resultado;
  try {
    resultado = await verificarSesion(finalToken);
  } catch (err) {
    if (!(err instanceof SesionNoVerificable)) console.error("[AUTH] Error verificando la sesión:", err);
    else console.error(`[AUTH] Sesión no verificable (${err.causa ?? "sin detalle"})`);
    res.set("Retry-After", "5");
    return res.status(503).json({
      message: "No se pudo verificar la sesión. Intente nuevamente en unos momentos.",
      codigo: CODIGO_SESION.NO_VERIFICABLE,
    });
  }

  if (!resultado.ok) {
    return res.status(401).json({ message: MENSAJE_SESION[resultado.codigo], codigo: resultado.codigo });
  }
  req.user = resultado.user;
  req.sesion = resultado.sesion;
  return next();
}

// Solo firmantes UATH y jefes pueden acceder
export function requireFirmante(req, res, next) {
  if (req.user?.tipo_usuario === "FIRMANTE") {
    return next();
  }
  return res
    .status(403)
    .json({ message: "Acceso restringido al personal UATH" });
}

// Solo servidores pueden acceder
export function requireServidor(req, res, next) {
  if (req.user?.tipo_usuario === "SERVIDOR") {
    return next();
  }
  return res.status(403).json({ message: "Acceso restringido a servidores" });
}

export function requireAdmin(req, res, next) {
  if (req.user?.es_admin === true) {
    return next();
  }
  return res.status(403).json({ message: "No autorizado (admin requerido)" });
}
