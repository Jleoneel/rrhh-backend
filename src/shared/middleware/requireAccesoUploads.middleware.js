import { pool } from "../../db.js";
import { perfilDeAlcance, parametros } from "../autorizacion/alcance.js";
import { predicadoAlcanceAccion } from "../../modules/acciones/alcanceAccion.js";
import { predicadoDocumentalVacacion } from "../../modules/permisos/vacaciones/accesoVacacion.js";
import { predicadoAlcancePermiso } from "../../modules/permisos/accesoPermiso.js";

// N-05 (CODEX-SEC-004): un archivo de /uploads solo se entrega a quien puede
// ver el registro al que pertenece, con la MISMA regla que usa el resto del
// sistema para ese registro. Todo lo demás se niega: carpetas sin regla y
// archivos que ningún registro referencia. Los certificados nunca llegan aquí
// (denegarCertificadosHttp, SEC-01).
//
// Cada regla recibe la ruta pública, los segmentos, el alcance y `p` (añade un
// parámetro y devuelve su marcador), y devuelve la consulta de comprobación.
const REGLAS = {
  // acciones/<codigo_elaboracion, o el id si no tiene>/…
  acciones: ({ segmentos, alcance, user, p }) => {
    const codigo = p(segmentos[1]);
    return `SELECT 1 FROM core.accion_personal ap
             WHERE (ap.codigo_elaboracion = ${codigo} OR ap.id::text = ${codigo})
               AND ${predicadoAlcanceAccion(alcance, user, p)} LIMIT 1`;
  },
  vacaciones: ({ ruta, alcance, p }) =>
    `SELECT 1 FROM core.vacacion_solicitud vs
      WHERE ${p(ruta)} IN (vs.archivo_solicitante, vs.archivo_jefe, vs.archivo_superior, vs.archivo_uath)
        AND ${predicadoDocumentalVacacion(alcance, p)} LIMIT 1`,
  evidencias: ({ ruta, alcance, p }) =>
    `SELECT 1 FROM core.permiso_solicitud ps
      WHERE ps.archivo_evidencia = ${p(ruta)} AND ${predicadoAlcancePermiso(alcance, p)} LIMIT 1`,
};

const NO_ENCONTRADO = { message: "No encontrado" };

/**
 * Segmentos decodificados de la ruta, o null si es ambigua. express.static
 * resuelve "..", así que `acciones/<propia>/../<ajena>/x.pdf` se autorizaría
 * con una acción y entregaría el archivo de otra.
 */
function segmentosDe(rutaCruda) {
  let ruta;
  try {
    ruta = decodeURIComponent(rutaCruda);
  } catch {
    return null;
  }
  if (/[\\\0]/.test(ruta)) return null;
  const segmentos = ruta.split("/").slice(1);
  return segmentos.some((s) => s === "" || s === "." || s === "..") ? null : segmentos;
}

export async function requireAccesoUploads(req, res, next) {
  const segmentos = segmentosDe(req.path);
  if (!segmentos) return res.status(404).json(NO_ENCONTRADO);

  // El Administrador del Sistema siempre pasa, explícito y primero.
  if (req.user?.es_admin === true) return next();

  const regla = Object.hasOwn(REGLAS, segmentos[0]) && segmentos.length > 2 ? REGLAS[segmentos[0]] : null;
  if (!regla) return res.status(404).json(NO_ENCONTRADO);

  try {
    const valores = [];
    const consulta = regla({
      segmentos,
      ruta: `/uploads/${segmentos.join("/")}`,
      alcance: await perfilDeAlcance(pool, req.user),
      user: req.user,
      p: parametros(valores),
    });
    const { rows } = await pool.query(consulta, valores);
    // Ajeno e inexistente se responden igual (P4-05).
    return rows.length ? next() : res.status(404).json(NO_ENCONTRADO);
  } catch (err) {
    console.error("Error validando acceso al archivo:", err);
    return res.status(500).json({ message: "Error validando acceso al archivo" });
  }
}
