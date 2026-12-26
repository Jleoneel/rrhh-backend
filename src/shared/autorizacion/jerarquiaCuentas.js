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
//   - Administrador: ADMIN_CARGO_ID (misma fuente que login y requireCargo)
//     y, además, la constante CARGO_IDS.ADMINISTRADOR_SISTEMA.
//   - Responsable UATH / Asistentes: constantes de src/shared/constants/cargos.js.
//   - Gerente: GERENTE_CARGO_ID (configuración de despliegue) ATESTADO por
//     GERENTE_CARGO_NOMBRE (cierre de O-01, revisión final de Codex).
// La configuración se valida contra core.cargo en la MISMA transacción que
// la escritura. Si no puede determinarse inequívocamente (variable ausente,
// UUID inválido, cargo inexistente, identificadores repetidos o atestación
// que no corresponde), las operaciones del Responsable que dependen de la
// jerarquía se DENIEGAN. Las del administrador no dependen de ella.
//
// Atestación (O-01): un identificador sintácticamente válido de OTRO cargo
// existente no puede distinguirse del correcto mirando solo el id. El
// despliegue declara, además del id, la denominación institucional del
// cargo protegido; la jerarquía solo es válida si el cargo con ese id lleva
// HOY esa denominación y ningún otro cargo la comparte. El nombre NO
// identifica (la protección sigue siendo por id): solo VERIFICA la
// correspondencia. Así, un id equivocado → discrepancia → denegación; un
// renombre legítimo → discrepancia → denegación al RESP (el cargo sigue
// protegido por id) hasta que el responsable institucional actualice la
// atestación. Ningún fallo de configuración deja de proteger una cuenta.
import { requireCargo } from "../middleware/requireCargo.middleware.js";
import { CARGO_IDS, cargoIdsEquivalentes, CARGO_NOMBRES, idDeCargo, sqlEsCargo } from "../constants/cargos.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const esUuid = (v) => typeof v === "string" && UUID_RE.test(v);

/** Middleware (filtro previo, sin bloqueo): ADM (bypass explícito) o RESP según la BD. */
export const requireAdministracionUath = requireCargo([CARGO_IDS.RESPONSABLE_UATH]);

export const RANGO = Object.freeze({ ADMIN: 3, SUPERIOR: 2, BASE: 1 });

const IDS_ASISTENTE = cargoIdsEquivalentes(CARGO_IDS.ASISTENTE_UATH);
const leerId = (nombre) => String(process.env[nombre] ?? "").trim().toLowerCase();

/** Administrador real: solo por ADMIN_CARGO_ID válido (como login y requireCargo). */
export function esCargoAdmin(cargoId) {
  const admin = leerId("ADMIN_CARGO_ID");
  return esUuid(admin) && String(cargoId ?? "").toLowerCase() === admin;
}

export const esCargoResponsable = (cargoId) => cargoId === CARGO_IDS.RESPONSABLE_UATH;

/** Denominación normalizada para comparar atestaciones (no para identificar). */
export const normalizarDenominacion = (v) =>
  String(v ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleUpperCase("es");

// Cargos protegidos configurados en el despliegue y atestados por su
// denominación institucional. Reutilizable: otro cargo protegido por
// configuración se añade aquí con su par de variables.
const CARGOS_ATESTADOS = [
  { rol: "Gerente", varId: "GERENTE_CARGO_ID", varDenominacion: "GERENTE_CARGO_NOMBRE" },
];

/**
 * Carga y valida la jerarquía de cargos protegidos con la conexión dada
 * (normalmente, la transacción de la operación).
 */
export async function cargarJerarquia(db) {
  const adminId = leerId("ADMIN_CARGO_ID");
  const gerenteId = leerId("GERENTE_CARGO_ID");
  const respId = CARGO_IDS.RESPONSABLE_UATH;
  const problemas = [];

  if (!esUuid(adminId)) problemas.push("ADMIN_CARGO_ID ausente o inválido");
  if (!esUuid(gerenteId)) problemas.push("GERENTE_CARGO_ID ausente o inválido");
  const ids = [adminId, gerenteId, respId];
  if (new Set(ids).size !== ids.length) problemas.push("identificadores de cargos protegidos repetidos");
  if (IDS_ASISTENTE.includes(adminId) || IDS_ASISTENTE.includes(gerenteId)) {
    problemas.push("un cargo protegido coincide con un cargo de Asistente UATH");
  }
  for (const c of CARGOS_ATESTADOS) {
    if (!normalizarDenominacion(process.env[c.varDenominacion])) problemas.push(`${c.varDenominacion} ausente`);
  }
  if (!problemas.length) {
    // El catálogo de cargos es pequeño: se lee completo para verificar
    // existencia y atestaciones con una sola consulta.
    const { rows } = await db.query(`SELECT id::text AS id, nombre FROM core.cargo`);
    const porId = new Map(rows.map((r) => [r.id.toLowerCase(), r]));
    for (const [nombre, id] of [["ADMIN_CARGO_ID", adminId], ["GERENTE_CARGO_ID", gerenteId], ["RESPONSABLE_UATH", respId]]) {
      if (!porId.has(id)) problemas.push(`${nombre} no corresponde a un cargo existente`);
    }
    for (const c of CARGOS_ATESTADOS) {
      const id = leerId(c.varId);
      const atestada = normalizarDenominacion(process.env[c.varDenominacion]);
      const actual = porId.get(id);
      if (actual && normalizarDenominacion(actual.nombre) !== atestada) {
        problemas.push(`${c.varId} no corresponde a la denominación atestada en ${c.varDenominacion}`);
      }
      const conEsaDenominacion = rows.filter((r) => normalizarDenominacion(r.nombre) === atestada).length;
      if (conEsaDenominacion > 1) problemas.push(`denominación atestada del cargo ${c.rol} ambigua (${conEsaDenominacion} cargos)`);
    }
  }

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
