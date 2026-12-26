// Jerarquía de cuentas para la administración de firmantes y cuentas
// (01B.1 — SEC-02 / SEC-12; decisiones D-01, D-02 y D-03 del PO).
//
// Las operaciones administrativas quedan reservadas al Administrador del
// Sistema y al Responsable UATH. Sobre la CUENTA OBJETIVO se aplica:
//
//   rango 3  Administrador del Sistema
//   rango 2  Responsable UATH y Gerente (cuentas "superiores" para el RESP)
//   rango 1  resto de firmantes
//
// - El administrador actúa sobre cualquier otra cuenta.
// - El Responsable UATH solo sobre cuentas de rango 1: no administra a otro
//   Responsable, al Gerente ni al administrador (decisión del PO).
// - Nadie altera su propio cargo o estado ni restablece su propia
//   contraseña por la vía administrativa.
// - Solo el administrador asigna cargos privilegiados (ADM, RESP, Gerente,
//   Asistente UATH y equivalentes).
//
// B-01 (revisión Codex): los cargos protegidos se identifican EXCLUSIVAMENTE
// por identificadores estables, nunca por su nombre visible:
//   - Administrador y Gerente: el cargo marcado en core.cargo.rol_sistema.
//   - Responsable UATH / Asistentes: constantes de src/shared/constants/cargos.js.
// Las marcas se leen en la MISMA transacción que la escritura. Si no puede
// determinarse la jerarquía (un rol sin cargo, o el Responsable inexistente),
// las operaciones del Responsable que dependen de ella se DENIEGAN. Las del
// administrador no dependen de ella. Un índice único impide que dos cargos
// tengan el mismo rol.
import { requireCargo } from "../middleware/requireCargo.middleware.js";
import { CARGO_IDS, cargoIdsEquivalentes, CARGO_NOMBRES, idDeCargo, sqlEsCargo } from "../constants/cargos.js";
import { cargarRolesCargo } from "./rolesCargo.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const esUuid = (v) => typeof v === "string" && UUID_RE.test(v);

/** Middleware (filtro previo, sin bloqueo): ADM (bypass explícito) o RESP según la BD. */
export const requireAdministracionUath = requireCargo([CARGO_IDS.RESPONSABLE_UATH]);

export const RANGO = Object.freeze({ ADMIN: 3, SUPERIOR: 2, BASE: 1 });

const IDS_ASISTENTE = cargoIdsEquivalentes(CARGO_IDS.ASISTENTE_UATH);

/** Administrador real: solo el cargo marcado con ese rol (como login y requireCargo). */
export function esCargoAdmin(cargoId) {
  const admin = idDeCargo("ADMINISTRADOR_SISTEMA");
  return esUuid(admin) && String(cargoId ?? "").toLowerCase() === admin;
}

export const esCargoResponsable = (cargoId) => cargoId === CARGO_IDS.RESPONSABLE_UATH;

/**
 * Carga y valida la jerarquía de cargos protegidos con la conexión dada
 * (normalmente, la transacción de la operación).
 */
export async function cargarJerarquia(db) {
  const { ADMINISTRADOR_SISTEMA: adminId, GERENTE: gerenteId } = await cargarRolesCargo(db);
  const respId = CARGO_IDS.RESPONSABLE_UATH;
  const problemas = [];
  if (!adminId) problemas.push("ningún cargo tiene el rol ADMINISTRADOR");
  if (!gerenteId) problemas.push("ningún cargo tiene el rol GERENTE");
  if ([adminId, gerenteId].some((id) => id === respId || IDS_ASISTENTE.includes(id))) {
    problemas.push("un cargo de la UATH tiene marcado el rol de Administrador o de Gerente");
  }
  const { rowCount } = await db.query(`SELECT 1 FROM core.cargo WHERE id = $1`, [respId]);
  if (!rowCount) problemas.push("no existe el cargo de Responsable de la UATH");

  const valida = problemas.length === 0;
  const norm = (c) => String(c ?? "").toLowerCase();
  const rango = (cargoId) => {
    const c = norm(cargoId);
    if ((esUuid(adminId) && c === adminId) || c === CARGO_IDS.ADMINISTRADOR_SISTEMA) return RANGO.ADMIN;
    if (c === respId || (esUuid(gerenteId) && c === gerenteId)) return RANGO.SUPERIOR;
    return RANGO.BASE;
  };
  return {
    valida,
    motivo: valida ? null : problemas.join("; "),
    rango,
    esAdmin: (cargoId) => esUuid(adminId) && norm(cargoId) === adminId,
    esResponsable: (cargoId) => norm(cargoId) === respId,
    esPrivilegiado: (cargoId) => rango(cargoId) >= RANGO.SUPERIOR || IDS_ASISTENTE.includes(norm(cargoId)),
  };
}

/** Error que se traduce en una respuesta HTTP controlada (sin efectos: se hace ROLLBACK). */
export class RespuestaControlada extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.cuerpo = { message, ...extra };
  }
}
export const denegar = (message) => new RespuestaControlada(403, message);

let avisoConfiguracion = null;
function jerarquiaIndeterminable(jer) {
  if (avisoConfiguracion !== jer.motivo) {
    avisoConfiguracion = jer.motivo;
    console.error(`[AUTORIZACION] Jerarquía de cargos indeterminable (${jer.motivo}): se deniegan las operaciones del Responsable UATH que dependen de ella.`);
  }
  return denegar("Configuración de cargos protegidos no verificable: operación denegada");
}

/** El actor (fila BLOQUEADA en la transacción) debe seguir activo y ser ADM o RESP. */
export function exigirActorAdministrativo(actor, jer) {
  if (!actor || !actor.activo || !(jer.esAdmin(actor.cargo_id) || jer.esResponsable(actor.cargo_id))) {
    throw denegar("No autorizado para realizar esta operación");
  }
}

/** Para operaciones del Responsable que dependen de la jerarquía. */
export function exigirJerarquiaDeterminable(actor, jer) {
  if (!jer.esAdmin(actor.cargo_id) && !jer.valida) throw jerarquiaIndeterminable(jer);
}

/** ¿Puede el actor administrar la cuenta de firmante objetivo (otra persona)? */
export function puedeAdministrarCuenta(actor, objetivo, jer) {
  if (!actor || !objetivo || actor.id === objetivo.id) return false;
  if (jer.esAdmin(actor.cargo_id)) return true;
  if (!jer.valida) return false;
  return jer.rango(actor.cargo_id) > jer.rango(objetivo.cargo_id);
}

/** Lanza 403 si el actor no puede administrar la cuenta objetivo. */
export function exigirAdministrable(actor, objetivo, jer, mensaje) {
  if (actor.id === objetivo.id) throw denegar(mensaje.propia);
  exigirJerarquiaDeterminable(actor, jer);
  if (!puedeAdministrarCuenta(actor, objetivo, jer)) throw denegar(mensaje.superior);
}

/** Solo el administrador asigna cargos privilegiados. */
export function exigirCargoAsignable(actor, cargoId, jer) {
  if (jer.esAdmin(actor.cargo_id)) return;
  exigirJerarquiaDeterminable(actor, jer);
  if (jer.esPrivilegiado(cargoId)) {
    throw denegar("Solo el Administrador del Sistema asigna cargos administrativos privilegiados");
  }
}

/** Cargo activo por nombre del catálogo (entrada del formulario), devuelto por id. */
export async function cargoPorNombre(db, nombre) {
  // N-18: un cargo conocido se busca por su identificador, aunque se renombre.
  const clave = Object.keys(CARGO_NOMBRES).find((k) => CARGO_NOMBRES[k] === nombre);
  const params = [];
  const condicion = clave && idDeCargo(clave)
    ? sqlEsCargo("c", clave, params)
    : `UPPER(c.nombre) = UPPER($${params.push(nombre)})`;
  const { rows } = await db.query(
    `SELECT c.id AS cargo_id FROM core.cargo c WHERE ${condicion} AND c.activo = true ORDER BY c.id LIMIT 2`,
    params,
  );
  if (rows.length !== 1) return null; // ausente o ambiguo
  return rows[0].cargo_id;
}
