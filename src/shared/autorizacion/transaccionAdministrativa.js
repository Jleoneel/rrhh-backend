// Transacción administrativa (01B.1, B-02 de la revisión de Codex).
//
// Garantiza que la AUTORIZACIÓN VIGENTE y la ESCRITURA sean consistentes:
// dentro de una única transacción se bloquea la fila del actor (y las de los
// firmantes implicados), se revalidan su estado y su cargo, y solo después
// se escribe. requireCargo, antes del handler, queda como filtro previo
// rápido; la decisión que cuenta es la tomada aquí, con las filas bloqueadas.
//
// Semántica ante operaciones concurrentes (READ COMMITTED de PostgreSQL):
// - Un cambio del cargo/estado del actor CONFIRMADO antes de que la operación
//   obtenga el bloqueo del actor se ve al obtenerlo (PostgreSQL relee la
//   versión vigente de la fila bloqueada): la operación se deniega (403).
// - Una operación que YA tiene el bloqueo del actor se completa; el cambio
//   concurrente del cargo/estado del actor espera a que termine y se aplica
//   después (la operación queda ordenada antes del cambio).
// - Lo mismo vale para las filas objetivo (cargo/estado de la cuenta afectada).
//
// Orden determinista de bloqueos (todas las operaciones administrativas):
//   0. identificaciones (bloqueos consultivos, identificaciones.js): global
//      y, después, cédulas en orden de clave — estabiliza también los
//      vínculos que aún NO tienen fila (altas o cambios de cédula
//      concurrentes) hasta el COMMIT;
//   1. core.firmante — actor y firmantes implicados, en UNA sentencia
//      ordenada por id (FOR UPDATE).
//   1b. core.sesion — la sesión del actor (FOR SHARE; 01B.3).
//   2. core.servidor / core.usuario_servidor — ordenados por id.
//   3. core.unidad_organica — ordenadas por id.
//   4. core.saldo_permiso y resto de escrituras.
// Interbloqueos (40P01), fallos de serialización (40001) y esperas que
// superan lock_timeout (55P03) se reintentan con la transacción completa
// (todas las lecturas se repiten) hasta INTENTOS veces; si persisten, 409
// con `reintentable: true` y SIN efectos (ROLLBACK).
import { pool } from "../../db.js";
import {
  RespuestaControlada,
  cargarJerarquia,
  esUuid,
  denegar,
} from "./jerarquiaCuentas.js";
import { TODAS, bloquearIdentificaciones } from "./identificaciones.js";
import { verificarSesionEnTransaccion } from "./sesiones.js";

export const INTENTOS = 3;
const CODIGOS_REINTENTABLES = new Set(["40P01", "40001", "55P03"]);

/** Conflicto detectado por la propia operación (p. ej. el vínculo cambió): se reintenta. */
export class ConflictoReintentable extends Error {
  constructor(motivo) {
    super(motivo);
    this.code = "SITH_REINTENTO";
  }
}

export function lockTimeoutMs() {
  const n = Number.parseInt(process.env.ADMIN_TX_LOCK_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(n) && n >= 50 && n <= 60000 ? n : 5000;
}

const esReintentable = (e) => CODIGOS_REINTENTABLES.has(e?.code) || e?.code === "SITH_REINTENTO";

/**
 * Ejecuta `fn({ client, jer, actor, firmantes, cedulas })` en una transacción:
 * BEGIN → lock_timeout → jerarquía validada → bloqueo de identificaciones
 * (`cedulas` —lista o función(client)— por cédula; o global si
 * `identificaciones: "todas"`) → bloqueo ordenado de firmantes (actor +
 * `firmantes` por id + los de `cedulas`) → `autorizarActor(actor, jer)` →
 * fn → COMMIT. Reintenta según el encabezado.
 */
export async function ejecutarAdministrativa(req, { autorizarActor, firmantes = [], cedulas = [], identificaciones = "cedulas" }, fn) {
  const actorId = req.user?.firmante_id;
  if (!esUuid(actorId)) throw denegar("No autorizado para realizar esta operación");
  for (let intento = 1; ; intento++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs()}ms`]);
      const jer = await cargarJerarquia(client);
      // `cedulas` puede resolverse en cada intento (lectura sin bloqueo). Tras
      // bloquear esas identificaciones, ni el conjunto de firmantes con esa
      // cédula ni la cédula de un servidor pueden cambiar hasta el COMMIT; la
      // operación solo comprueba que la cédula leída sigue siendo la vigente
      // (si no, ConflictoReintentable y se repite con la nueva).
      const listaCedulas = typeof cedulas === "function" ? await cedulas(client) : cedulas;
      await bloquearIdentificaciones(client, identificaciones === "todas" ? TODAS : listaCedulas);
      const ids = [...new Set([actorId, ...firmantes.filter(esUuid)])];
      const bloqueados = await bloquearFirmantes(client, ids, listaCedulas.filter(Boolean));
      const actor = bloqueados.porId.get(actorId) ?? null;
      // 01B.3: con la cuenta del actor ya bloqueada, su sesión debe seguir
      // vigente (bloqueo de la sesión FOR SHARE; orden cuenta → sesión).
      await verificarSesionEnTransaccion(client, req);
      autorizarActor(actor, jer);
      const resultado = await fn({ client, jer, actor, firmantes: bloqueados, cedulas: listaCedulas });
      await client.query("COMMIT");
      return resultado;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (esReintentable(e) && intento < INTENTOS) continue;
      throw e;
    } finally {
      client.release();
    }
  }
}

/** Bloquea, en una sola sentencia y por orden de id, firmantes por id o por cédula. */
export async function bloquearFirmantes(client, ids, cedulas = []) {
  const { rows } = await client.query(
    `SELECT id, activo, cargo_id, numero_identificacion
       FROM core.firmante
      WHERE id = ANY($1::uuid[]) OR numero_identificacion = ANY($2::text[])
      ORDER BY id
        FOR UPDATE`,
    [ids, cedulas.map(String)],
  );
  const porId = new Map(rows.map((r) => [r.id, r]));
  const porCedula = new Map();
  for (const r of rows) {
    if (!porCedula.has(r.numero_identificacion)) porCedula.set(r.numero_identificacion, []);
    porCedula.get(r.numero_identificacion).push(r);
  }
  return { porId, porCedula, filas: rows };
}

/** Respuesta HTTP uniforme; nunca expone mensajes internos de error. */
export function responderError(res, err, contexto) {
  if (err instanceof RespuestaControlada) return res.status(err.status).json(err.cuerpo);
  if (esReintentable(err)) {
    return res.status(409).json({
      message: "Operación en conflicto con otra concurrente; no se aplicó ningún cambio. Reintente.",
      reintentable: true,
    });
  }
  if (err?.code === "23505") {
    return res.status(409).json({ message: "Ya existe un registro con esos datos" });
  }
  console.error(`Error en ${contexto}:`, err);
  return res.status(500).json({ message: `Error en ${contexto}` });
}
