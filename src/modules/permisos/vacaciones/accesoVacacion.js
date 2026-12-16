// 01B.4A (D-06; P4-05) — Acceso a UNA solicitud de vacaciones (PDF generado y
// archivos firmados). Regla sin cambios respecto a la vigente:
//   - servidor: solo la suya;
//   - ADM, RESP y ASIS y equivalentes (cargo vigente): cualquiera;
//   - resto de firmantes (jefes, Gerente…): solo si es propia (misma cédula)
//     o participa en el flujo (jefe_firmante_id, gerente_id o uath_id).
//     El cronograma global del Gerente NO concede PDF ajenos.
// Lo nuevo (P4-05, ratificada): solicitud ajena, inexistente o identificador
// inválido → la MISMA respuesta 404, sin revelar si existe.
//
// B-01 (política documental ratificada por el PO el 2026-12-16): el acceso
// DOCUMENTAL es solo global, propia o participación. La pertenencia a una
// unidad NO concede documentos: el jefe ve las solicitudes de sus unidades en
// el reporte (alcance OPERATIVO), pero sus documentos solo si es dueño o
// participa. `predicadoDocumentalVacacion` es la ÚNICA definición del acceso
// documental: la usan las descargas individuales (puedeVerVacacion), la marca
// `documento_disponible` del reporte y el ZIP, para que no puedan divergir.
import { pool } from "../../../db.js";
import { perfilDeAlcance, parametros } from "../../../shared/autorizacion/alcance.js";

const ID_VALIDO = /^[1-9]\d{0,9}$/;
export const NO_ENCONTRADA = Object.freeze({ message: "Solicitud no encontrada" });

/**
 * Predicado SQL del acceso DOCUMENTAL sobre la fila de
 * `core.vacacion_solicitud` con alias `a`. `p` añade un parámetro y devuelve
 * su marcador (alcance.js `parametros`). Nunca usa las unidades del alcance.
 */
export function predicadoDocumentalVacacion(alcance, p, a = "vs") {
  if (alcance.global) return "TRUE";
  if (alcance.tipo === "NINGUNO") return "FALSE";
  const partes = [`${a}.servidor_id = ANY(${p(alcance.servidoresPropios ?? [])}::uuid[])`];
  if (alcance.firmanteId) {
    const yo = p(alcance.firmanteId);
    partes.push(`${a}.jefe_firmante_id = ${yo}::uuid`, `${a}.gerente_id = ${yo}::uuid`, `${a}.uath_id = ${yo}::uuid`);
  }
  // COALESCE: con columnas NULL en el flujo (p. ej. sin gerente) el OR daría
  // NULL; el resultado es siempre booleano (marca `documento_disponible`).
  return `COALESCE((${partes.join(" OR ")}), false)`;
}

/** ¿Puede `user` ver la solicitud `id`? false también si no existe o el id no es válido. */
export async function puedeVerVacacion(user, id) {
  const texto = String(id ?? "");
  if (!ID_VALIDO.test(texto) || Number(texto) > 2147483647) return false;
  const alcance = await perfilDeAlcance(pool, user);
  const values = [Number(texto)];
  const predicado = predicadoDocumentalVacacion(alcance, parametros(values));
  const { rows } = await pool.query(
    `SELECT 1 FROM core.vacacion_solicitud vs WHERE vs.id = $1 AND ${predicado}`,
    values,
  );
  return rows.length === 1;
}
