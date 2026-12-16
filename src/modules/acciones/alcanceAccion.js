// 01B.4A (D-06) — Alcance de las Acciones de Personal: regla ÚNICA para el
// listado, el detalle y sus documentos (propuesta, firma pendiente, PDF,
// anexos), las firmas de la acción (01B.4B) y los indicadores del tablero.
// Un solo predicado SQL para que listados, objetos y recuentos no diverjan
// (CA4-5): nada aparece en un listado que no se pueda abrir, ni al revés.
//
// Decisiones del PO (ratificadas el 2026-12-16):
// - Global: ADM, RESP, ASIS y equivalentes (P4-01, `accesoGlobalUath`).
// - Q-D2-1: una acción pertenece a la unidad del PUESTO registrado en la
//   acción (`accion_personal.puesto_id → puesto.unidad_organica_id`) y a la
//   unidad de su SITUACIÓN PROPUESTA (`accion_situacion_propuesta.
//   unidad_organica_id`). NO se usa la asignación actual del servidor: un
//   documento histórico no cambia de unidad porque el servidor se traslade.
//   Solo cuentan para el jefe (P4-03: unidades donde figura como jefe o jefe
//   superior, sin herencia). El Gerente no suma unidades (planificación §2.1:
//   «propias y en las que participa»).
// - Q-D2-2 (P4-04): participa quien firmó un paso (firmante histórico,
//   `accion_firma.firmante_id` de un paso ya no PENDIENTE) y el titular del
//   cargo del paso VIGENTE: el primer paso institucional PENDIENTE (menor
//   `orden`, sin el paso RECIBIDO, que es del servidor), con el cargo
//   comparado por equivalencias igual que la firma (`cargoIdsEquivalentes`).
//   Los titulares de pasos posteriores aún no vigentes NO obtienen acceso.
//   Una acción INSUBSISTENTE no tiene paso vigente (su flujo terminó); sus
//   firmantes históricos conservan el acceso.
// - Propias: acciones de un servidor con la misma cédula que el firmante.
// - «No restringir otros permisos legítimos de consulta»: el ELABORADOR
//   registrado (`elaborado_por`, autoría D-04) conserva la consulta de las
//   acciones que elaboró aunque su cargo cambie.
// - SERVIDOR: solo las suyas (sin cambios). Otros: nada.
//
// Siempre con `req.user` leído de la BD en cada petición (01B.3) y sin caché
// (CA4-10): un cambio de cargo, de jefatura o del paso vigente cambia el
// alcance en la siguiente petición.
import { pool } from "../../db.js";
import { perfilDeAlcance, parametros } from "../../shared/autorizacion/alcance.js";
import { cargoIdsEquivalentes } from "../../shared/constants/cargos.js";
import { esUuid } from "../../shared/autorizacion/jerarquiaCuentas.js";

/** Respuesta uniforme para lo ajeno, inexistente o mal identificado (P4-05). */
export const ACCION_NO_ENCONTRADA = Object.freeze({ message: "Acción no encontrada" });

/**
 * Predicado SQL del alcance sobre la fila de `core.accion_personal` con alias
 * `a`. `p` añade un parámetro y devuelve su marcador (alcance.js
 * `parametros`). Devuelve "TRUE" para el alcance global y "FALSE" si no hay
 * ninguno.
 */
export function predicadoAlcanceAccion(alcance, user, p, a = "ap") {
  if (alcance.global) return "TRUE";
  if (alcance.tipo === "SERVIDOR") return `${a}.servidor_id = ${p(alcance.servidorId)}::uuid`;
  if (alcance.tipo !== "FIRMANTE" || !alcance.firmanteId) return "FALSE";

  const yo = p(alcance.firmanteId);
  const cargos = p(user?.cargo_id ? cargoIdsEquivalentes(user.cargo_id) : []);
  const partes = [
    // Propias.
    `${a}.servidor_id = ANY(${p(alcance.servidoresPropios)}::uuid[])`,
    // Elaborador registrado (autoría D-04).
    `${a}.elaborado_por = ${yo}::uuid`,
    // Firmante histórico (P4-04).
    `EXISTS (SELECT 1 FROM core.accion_firma fh
              WHERE fh.accion_id = ${a}.id AND fh.firmante_id = ${yo}::uuid AND fh.estado <> 'PENDIENTE')`,
    // Titular del cargo del paso VIGENTE (Q-D2-2).
    `(${a}.estado <> 'INSUBSISTENTE' AND EXISTS (
        SELECT 1 FROM core.accion_firma fv
         WHERE fv.accion_id = ${a}.id AND fv.estado = 'PENDIENTE' AND fv.rol_firma <> 'RECIBIDO'
           AND fv.cargo_id = ANY(${cargos}::uuid[])
           AND fv.orden = (SELECT MIN(fm.orden) FROM core.accion_firma fm
                            WHERE fm.accion_id = ${a}.id AND fm.estado = 'PENDIENTE' AND fm.rol_firma <> 'RECIBIDO')))`,
  ];
  if (!alcance.esGerente && alcance.unidades.length > 0) {
    // Unidades del jefe (P4-03) sobre la unidad del puesto y la propuesta (Q-D2-1).
    const unidades = p(alcance.unidades);
    partes.push(
      `EXISTS (SELECT 1 FROM core.puesto pa
                WHERE pa.id = ${a}.puesto_id AND pa.unidad_organica_id = ANY(${unidades}::uuid[]))`,
      `EXISTS (SELECT 1 FROM core.accion_situacion_propuesta sp
                WHERE sp.accion_id = ${a}.id AND sp.unidad_organica_id = ANY(${unidades}::uuid[]))`,
    );
  }
  return `(${partes.join("\n      OR ")})`;
}

/** ¿Puede `user` consultar la acción `accionId`? Falso si no existe o el id no es válido. */
export async function puedeVerAccion(user, accionId, db = pool) {
  if (!esUuid(String(accionId ?? ""))) return false;
  const alcance = await perfilDeAlcance(db, user);
  const values = [accionId];
  const p = parametros(values);
  const { rows } = await db.query(
    `SELECT 1 FROM core.accion_personal ap WHERE ap.id = $1 AND ${predicadoAlcanceAccion(alcance, user, p)}`,
    values,
  );
  return rows.length > 0;
}
