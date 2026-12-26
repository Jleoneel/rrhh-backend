// Autoría e integridad de las Acciones de Personal (01B.2 — decisión D-04 del
// PO; aclaración A-03; hallazgos SEC-03 y N-03).
//
// D-04: solo el ELABORADOR, con cargo autorizado vigente, edita su acción y su
// propuesta en BORRADOR; se conservan los campos omitidos.
//
// - El elaborador se registra al crear la acción (core.accion_personal.
//   elaborado_por, migración 0001), tras releer al actor en la transacción.
// - La edición se decide en UNA transacción con el actor y la acción
//   bloqueados (orden: firmante → acción, como en las transacciones
//   administrativas de 01B.1): ni un cambio concurrente del cargo/estado del
//   actor ni otra edición o eliminación de la acción pueden intercalarse entre
//   la decisión y la escritura. requireCargo queda como filtro previo.
// - Orden de las respuestas (I-02): 404 acción inexistente → 403 actor no
//   autorizado o no elaborador → 409 estado distinto de BORRADOR → 409 acción
//   sin autoría verificable. La autoría precede al estado.
//
// Registros históricos (elaborado_por = NULL): NO se infiere ninguna autoría.
// D-04 solo permite editar al elaborador; si no hay un elaborador verificable,
// nadie cumple la condición y la edición se rechaza con 409 y un código
// explícito. Cualquier excepción (asignación institucional de autoría,
// edición por el ADM o por la UATH) requiere una decisión del PO (pendiente;
// ver el informe 01B.2). La eliminación de borradores (RESP/ADM) no cambia.
//
// Administrador del Sistema: se comprueba EXPLÍCITAMENTE y primero en la
// autorización de cargo (como requireCargo). Para la AUTORÍA rige D-04 tal
// como está aprobada: el ADM edita las acciones que él elaboró. Si el ADM
// edita acciones ajenas es una decisión pendiente (A-03); mientras tanto no se
// le concede.
import { actorDe, cambiosEntre, copiaDeAccion, registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";
import { pool } from "../../db.js";
import { CARGO_IDS, cargoPuedeActuarComo } from "../../shared/constants/cargos.js";
import { RespuestaControlada, esUuid, esCargoAdmin } from "../../shared/autorizacion/jerarquiaCuentas.js";
import { INTENTOS, lockTimeoutMs, responderError } from "../../shared/autorizacion/transaccionAdministrativa.js";
import { verificarSesionEnTransaccion } from "../../shared/autorizacion/sesiones.js";

/** Cargos que elaboran (crean) acciones: Asistente UATH y equivalentes; el ADM por bypass explícito. */
export const CARGOS_ELABORACION = Object.freeze([CARGO_IDS.ASISTENTE_UATH]);
/** Cargos que pueden editar, siempre que sean el elaborador (mismos que antes de 01B.2 en PUT /acciones/:id). */
export const CARGOS_EDICION = Object.freeze([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]);

export const CODIGO = Object.freeze({
  NO_ELABORADOR: "ACCION_NO_ELABORADOR",
  SIN_AUTORIA: "ACCION_SIN_AUTORIA_VERIFICABLE",
  NO_BORRADOR: "ACCION_NO_BORRADOR",
  CON_FIRMAS: "ACCION_CON_FIRMAS_REGISTRADAS",
});

const CODIGOS_REINTENTABLES = new Set(["40P01", "40001", "55P03"]);

/** El ADM se reconoce explícitamente y primero; después, la lista de cargos (con equivalencias). */
export function cargoAutorizado(cargoId, cargos) {
  if (esCargoAdmin(cargoId)) return true;
  return cargos.some((c) => cargoPuedeActuarComo(cargoId, c));
}

/**
 * Relee y bloquea (FOR SHARE) al actor dentro de la transacción: debe ser un
 * firmante activo con cargo autorizado. Un cambio concurrente de su cargo o
 * estado espera a que esta transacción termine.
 * 01B.3: con el actor bloqueado, su sesión (`req.sesion`) debe seguir vigente
 * (orden de bloqueo: firmante → sesión → acción).
 */
export async function bloquearActor(client, actorId, cargos, req) {
  const noAutorizado = new RespuestaControlada(403, "No autorizado para realizar esta operación");
  if (!esUuid(actorId)) throw noAutorizado;
  const { rows } = await client.query(
    `SELECT id, activo, cargo_id FROM core.firmante WHERE id = $1 FOR SHARE`,
    [actorId],
  );
  await verificarSesionEnTransaccion(client, req);
  const actor = rows[0];
  if (!actor || actor.activo !== true) throw new RespuestaControlada(403, "Firmante no válido");
  if (!cargoAutorizado(actor.cargo_id, cargos)) throw noAutorizado;
  return actor;
}

/** Decisión D-04 sobre una acción ya bloqueada. Lanza RespuestaControlada si no procede. */
export function decidirEdicion(accion, actorId) {
  if (accion.elaborado_por !== null && accion.elaborado_por !== actorId) {
    throw new RespuestaControlada(403, "Solo el elaborador de la acción puede editarla", { codigo: CODIGO.NO_ELABORADOR });
  }
  if (accion.estado !== "BORRADOR") {
    throw new RespuestaControlada(409, "Solo se puede editar en BORRADOR", { codigo: CODIGO.NO_BORRADOR });
  }
  if (accion.elaborado_por === null) {
    throw new RespuestaControlada(409, "Esta acción no tiene un elaborador registrado y no puede editarse", {
      codigo: CODIGO.SIN_AUTORIA,
    });
  }
}

/**
 * Ejecuta `fn({ client, accion, actor })` en una transacción con el actor
 * (FOR SHARE) y la acción (FOR UPDATE) bloqueados y la decisión D-04 ya
 * tomada. Interbloqueos y esperas agotadas se reintentan con la transacción
 * completa; si persisten, 409 reintentable sin efectos.
 */
export async function ejecutarEdicionAccion(req, accionId, fn) {
  if (!esUuid(accionId)) throw new RespuestaControlada(404, "Acción no encontrada");
  for (let intento = 1; ; intento++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs()}ms`]);
      const actor = await bloquearActor(client, req.user?.firmante_id, CARGOS_EDICION, req);
      const { rows } = await client.query(
        `SELECT id, estado, tipo_accion_id, elaborado_por FROM core.accion_personal WHERE id = $1 FOR UPDATE`,
        [accionId],
      );
      if (!rows.length) throw new RespuestaControlada(404, "Acción no encontrada");
      decidirEdicion(rows[0], actor.id);
      const antes = await copiaDeAccion(client, accionId);
      const resultado = await fn({ client, accion: rows[0], actor });
      const despues = await copiaDeAccion(client, accionId);
      const cambios = {
        ...cambiosEntre(antes.accion, despues.accion),
        ...cambiosEntre(antes.propuesta, despues.propuesta),
      };
      if (Object.keys(cambios).length) {
        await registrarAuditoria(client, {
          accion: ACCION_AUDITORIA.ACCION_EDITADA,
          ...actorDe(req),
          servidorAfectadoId: despues.accion.servidor_id,
          recursoTipo: "accion_personal",
          recursoId: accionId,
          detalle: { cambios },
          descripcion: `Acción de Personal ${despues.accion.codigo_elaboracion} editada`,
        });
      }
      await client.query("COMMIT");
      return resultado;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      if (CODIGOS_REINTENTABLES.has(e?.code) && intento < INTENTOS) continue;
      throw e;
    } finally {
      client.release();
    }
  }
}

/** Respuesta HTTP coherente: datos inválidos o referencias inexistentes → 400; el resto como en 01B.1. */
export function responderErrorAccion(res, err, contexto) {
  if (err?.code === "22P02" || err?.code === "22007" || err?.code === "22008" || err?.code === "22003") {
    return res.status(400).json({ message: "Datos con formato inválido" });
  }
  if (err?.code === "23503") {
    return res.status(400).json({ message: "Referencia a un catálogo inexistente" });
  }
  return responderError(res, err, contexto);
}

// ── Integridad de la propuesta (N-03): actualización parcial ─────────────
// Solo se escriben las columnas cuyas claves llegan en el cuerpo; las
// omitidas conservan su valor. Una clave presente con null o "" borra el
// valor (comportamiento previo para campos enviados). Las columnas salen de
// esta lista fija (nunca del cuerpo).
const vacioANull = (v) => (v === undefined || v === null || v === "" ? null : v);
const CAMPOS_PROPUESTA = [
  ["proceso_institucional_id", vacioANull],
  ["nivel_gestion_id", vacioANull],
  ["unidad_organica_id", vacioANull],
  ["denominacion_puesto_id", vacioANull],
  ["escala_ocupacional_id", vacioANull],
  ["lugar_trabajo", vacioANull],
  ["grado", vacioANull],
  ["rmu_puesto", vacioANull],
  ["partida_individual", vacioANull],
];

/**
 * Columnas presentes en `cuerpo`. `alias` traduce los nombres de clave que usa
 * cada endpoint (PUT /propuesta recibe `proceso_institucional` y
 * `nivel_gestion`, contrato vigente del frontend).
 */
export function camposPropuestaPresentes(cuerpo, alias = {}) {
  const fuente = cuerpo && typeof cuerpo === "object" && !Array.isArray(cuerpo) ? cuerpo : {};
  const presentes = [];
  for (const [columna, normalizar] of CAMPOS_PROPUESTA) {
    const clave = alias[columna] ?? columna;
    if (Object.prototype.hasOwnProperty.call(fuente, clave)) presentes.push([columna, normalizar(fuente[clave])]);
  }
  return presentes;
}

/** Inserta o actualiza SOLO las columnas presentes de la propuesta y devuelve la fila. */
export async function guardarPropuestaParcial(client, accionId, presentes) {
  if (presentes.length === 0) {
    await client.query(
      `INSERT INTO core.accion_situacion_propuesta (accion_id) VALUES ($1) ON CONFLICT (accion_id) DO NOTHING`,
      [accionId],
    );
  } else {
    const columnas = presentes.map(([c]) => c);
    const marcadores = columnas.map((_, i) => `$${i + 2}`);
    await client.query(
      `INSERT INTO core.accion_situacion_propuesta (accion_id, ${columnas.join(", ")})
       VALUES ($1, ${marcadores.join(", ")})
       ON CONFLICT (accion_id) DO UPDATE SET
         ${columnas.map((c) => `${c} = EXCLUDED.${c}`).join(", ")},
         updated_at = now()`,
      [accionId, ...presentes.map(([, v]) => v)],
    );
  }
  const { rows } = await client.query(`SELECT * FROM core.accion_situacion_propuesta WHERE accion_id = $1`, [accionId]);
  return rows[0];
}
