import {
  CODIGO_SESION,
  MENSAJE_SESION,
  SesionNoVerificable,
  verificarSesion,
} from "../autorizacion/sesiones.js";
import { CODIGO_CREDENCIAL, MENSAJE_CREDENCIAL } from "../autorizacion/credenciales.js";

// 01B.3 (D-05): el token solo identifica una sesión de la BD. En CADA petición
// se exige que la sesión no esté revocada ni expirada, que la cuenta siga
// activa con la misma versión de sesión, y req.user se construye con el
// estado vigente de la BD (cargo, administrador, jefatura, unidad). Sin caché.
// Si la verificación no puede completarse → 503 (fallo seguro).
//
// N-07: el token solo se acepta en la cabecera Authorization. En la URL quedaba
// en el historial del navegador y en los registros del proxy.
async function autenticar(req, res) {
  const header = req.headers.authorization || "";
  const [type, token] = header.split(" ");

  if (type !== "Bearer" || !token) {
    res.status(401).json({ message: "Token requerido" });
    return false;
  }

  let resultado;
  try {
    resultado = await verificarSesion(token);
  } catch (err) {
    if (!(err instanceof SesionNoVerificable)) console.error("[AUTH] Error verificando la sesión:", err);
    else console.error(`[AUTH] Sesión no verificable (${err.causa ?? "sin detalle"})`);
    res.set("Retry-After", "5");
    res.status(503).json({
      message: "No se pudo verificar la sesión. Intente nuevamente en unos momentos.",
      codigo: CODIGO_SESION.NO_VERIFICABLE,
    });
    return false;
  }

  if (!resultado.ok) {
    res.status(401).json({ message: MENSAJE_SESION[resultado.codigo], codigo: resultado.codigo });
    return false;
  }
  req.user = resultado.user;
  req.sesion = resultado.sesion;
  return true;
}

// 01B.4C (D-08, N-05): DENEGACIÓN POR DEFECTO. Una sesión cuya cuenta debe
// cambiar la contraseña (restringida) no opera en ninguna ruta, incluidos los
// SSE y las descargas: 403 sin efectos ni datos. Solo las dos
// rutas montadas con requireAuthCambioPassword la admiten.
export async function requireAuth(req, res, next) {
  if (!(await autenticar(req, res))) return undefined;
  if (req.sesion.restringida !== false) {
    const codigo = req.sesion.credencialCaducada ? CODIGO_CREDENCIAL.CADUCADA : CODIGO_CREDENCIAL.CAMBIO_REQUERIDO;
    return res.status(403).json({ message: MENSAJE_CREDENCIAL[codigo], codigo });
  }
  return next();
}

// 01B.4C: variante que ADMITE la sesión restringida. Uso exclusivo en
// PUT /api/auth/cambiar-password y POST /api/auth/logout (lista cerrada,
// fijada por test/auth/matriz-rutas.test.js). La vigencia de la credencial
// temporal la decide cambiarPassword bajo bloqueo; el logout siempre se admite.
export async function requireAuthCambioPassword(req, res, next) {
  if (!(await autenticar(req, res))) return undefined;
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
