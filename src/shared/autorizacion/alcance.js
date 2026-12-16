// 01B.4A (D-06) — Alcance de la información por cargo: módulo común.
//
// Sustituye a las copias locales de `tieneAccesoTotal` y concentra los datos
// con los que cada dominio construye su predicado SQL. Solo contiene reglas
// RATIFICADAS por el PO; las cuestiones abiertas se resuelven en cada dominio
// conservando el comportamiento vigente (ver los informes de 01B.4A).
//
// - Siempre con `req.user` leído de la BD en cada petición (01B.3), nunca con
//   los datos del token. Sin caché: un cambio de cargo o de jefatura cambia el
//   alcance en la siguiente petición (CA4-10).
// - Global (ADM, RESP, ASIS y equivalentes): `accesoGlobalUath`. El bypass del
//   administrador es explícito y va primero.
// - Unidades del jefe (P4-03, ratificada): SOLO las unidades donde figura
//   expresamente como jefe (`jefe_id`) o jefe superior (`jefe_superior_id`);
//   sin herencia a subunidades. Es la misma regla que `es_jefe`.
// - Propias: servidores con la misma cédula que el firmante (vínculo vigente
//   de `resolverServidorPropio`).
// - Gerente: `GERENTE_CARGO_ID` ATESTADO (`cargarJerarquia`, 01B.1). Si la
//   jerarquía no es válida, nadie se identifica como Gerente (falla de forma
//   segura: alcance más restrictivo).
import { CARGO_IDS, cargoPuedeActuarComo } from "../constants/cargos.js";
import { cargarJerarquia, RANGO } from "./jerarquiaCuentas.js";

/** ADM, RESP y ASIS (y equivalentes) con el cargo VIGENTE de la BD. */
export function accesoGlobalUath(user) {
  if (user?.es_admin === true) return true;
  if (user?.tipo_usuario !== "FIRMANTE") return false;
  return (
    cargoPuedeActuarComo(user.cargo_id, CARGO_IDS.ASISTENTE_UATH) ||
    user.cargo_id === CARGO_IDS.RESPONSABLE_UATH
  );
}

/**
 * Perfil de alcance de quien consulta.
 * @returns {Promise<{
 *   tipo: "GLOBAL" | "FIRMANTE" | "SERVIDOR" | "NINGUNO",
 *   global: boolean, firmanteId: string|null, servidorId: string|null,
 *   unidades: string[], servidoresPropios: string[], esGerente: boolean, esJefe: boolean }>}
 */
export async function perfilDeAlcance(db, user) {
  const base = {
    global: false,
    firmanteId: null,
    servidorId: null,
    unidades: [],
    servidoresPropios: [],
    esGerente: false,
    esJefe: false,
  };
  if (user?.es_admin === true || accesoGlobalUath(user)) {
    return { ...base, tipo: "GLOBAL", global: true, firmanteId: user.firmante_id ?? null };
  }
  if (user?.tipo_usuario === "SERVIDOR" && user.servidor_id) {
    return { ...base, tipo: "SERVIDOR", servidorId: user.servidor_id, servidoresPropios: [user.servidor_id] };
  }
  if (user?.tipo_usuario !== "FIRMANTE" || !user.firmante_id) return { ...base, tipo: "NINGUNO" };

  const { rows } = await db.query(
    `SELECT
       ARRAY(SELECT u.id FROM core.unidad_organica u
              WHERE u.jefe_id = $1 OR u.jefe_superior_id = $1 ORDER BY u.id) AS unidades,
       ARRAY(SELECT sv.id FROM core.servidor sv
               JOIN core.firmante f ON f.numero_identificacion = sv.numero_identificacion
              WHERE f.id = $1 ORDER BY sv.id) AS propios`,
    [user.firmante_id],
  );
  const jer = await cargarJerarquia(db);
  const esGerente =
    jer.valida && jer.rango(user.cargo_id) === RANGO.SUPERIOR && !jer.esResponsable(user.cargo_id);
  const unidades = rows[0]?.unidades ?? [];
  return {
    ...base,
    tipo: "FIRMANTE",
    firmanteId: user.firmante_id,
    unidades,
    servidoresPropios: rows[0]?.propios ?? [],
    esGerente,
    esJefe: unidades.length > 0,
  };
}

/**
 * Añade parámetros a una lista de valores y devuelve sus marcadores.
 * Uso: `const p = parametros(values); sql += ` … = ANY(${p(arr)}::uuid[])`;`
 */
export function parametros(values) {
  return (v) => {
    values.push(v);
    return `$${values.length}`;
  };
}
