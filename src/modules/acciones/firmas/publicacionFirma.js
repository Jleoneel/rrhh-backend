// 01B.2 / B2-01 — Coordinación entre la firma de una Acción de Personal y su
// edición (D-04).
//
// Problema: la firma genera (o lee) el PDF y lo firma FUERA de cualquier
// transacción; si mientras tanto la acción, su propuesta o sus firmas cambian
// (edición del elaborador, cambio de tipo con re-clonado, otra firma), el
// documento publicado podía no corresponder a los datos finales.
//
// Protocolo (concurrencia optimista; ninguna transacción abierta durante la
// generación ni la operación criptográfica):
//   1. ANTES de leer datos o documentos, la firma toma la VERSIÓN de la acción:
//      el `xmin` de la fila de core.accion_personal, de su propuesta y de cada
//      fila de core.accion_firma. Toda escritura confirmada sobre esas filas
//      (aunque reponga los mismos valores) crea una versión nueva con otro
//      `xmin`; los bloqueos de fila (FOR UPDATE/SHARE) y las operaciones
//      rechazadas o revertidas no la cambian.
//   2. Genera/lee el PDF y lo firma; escribe el archivo con un nombre nuevo
//      (nunca sobrescribe documentos existentes). El archivo NO está publicado
//      hasta que la BD lo referencia.
//   3. PUBLICACIÓN en una transacción corta: bloquea la acción (FOR UPDATE, el
//      mismo bloqueo que la edición de 01B.2) y la firma; exige que la firma
//      siga PENDIENTE y que la versión sea idéntica a la del paso 1; registra
//      archivo, firma y estado; COMMIT.
//   4. Si la publicación no procede, ROLLBACK (la BD queda como estaba) y el
//      archivo no publicado se descarta. Si el fallo ocurre en el propio
//      COMMIT (resultado incierto), el archivo se CONSERVA: un archivo huérfano
//      es inocuo; una referencia a un archivo borrado, no.
//
// Garantía: una firma solo se publica si ninguna escritura sobre la acción, su
// propuesta o sus firmas se confirmó entre el paso 1 y la publicación; por
// tanto el documento firmado se generó con exactamente los datos vigentes al
// publicarse. Tras la primera firma la acción queda EN_FIRMA y D-04 impide
// editarla. Orden de bloqueo: acción → firma (el mismo de la edición y del
// re-clonado), sin ciclos.
import { actorDe, registrarAuditoria } from "../../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../../shared/constants/auditoria.js";
import { pool } from "../../../db.js";
import { lockTimeoutMs, INTENTOS } from "../../../shared/autorizacion/transaccionAdministrativa.js";
import { RespuestaControlada } from "../../../shared/autorizacion/jerarquiaCuentas.js";
import { verificarSesionEnTransaccion } from "../../../shared/autorizacion/sesiones.js";

export const CODIGO_FIRMA = {
  ACCION_MODIFICADA: "ACCION_MODIFICADA_DURANTE_FIRMA",
  FIRMA_NO_PENDIENTE: "FIRMA_NO_PENDIENTE",
  FUERA_DE_ORDEN: "FIRMA_FUERA_DE_ORDEN",
};

// Columnas de documento que puede publicar una firma institucional (lista fija;
// nunca se toma del cuerpo de la petición).
const COLUMNAS_DOCUMENTO = new Set([
  "archivo_elabora",
  "archivo_registra",
  "archivo_revisa",
  "archivo_aprueba_th",
  "archivo_aprueba_autoridad",
]);

const REINTENTABLES = new Set(["40P01", "40001", "55P03"]);

/**
 * Versión de los datos de la acción que intervienen en su documento y en su
 * cadena de firmas. `null` si la acción no existe.
 */
export async function versionAccion(db, accionId) {
  const { rows } = await db.query(
    `SELECT ap.xmin::text AS accion,
            (SELECT p.xmin::text FROM core.accion_situacion_propuesta p WHERE p.accion_id = ap.id) AS propuesta,
            (SELECT string_agg(af.id::text || ':' || af.xmin::text, ',' ORDER BY af.id)
               FROM core.accion_firma af WHERE af.accion_id = ap.id) AS firmas
       FROM core.accion_personal ap
      WHERE ap.id = $1`,
    [accionId],
  );
  if (!rows.length) return null;
  const v = rows[0];
  return `${v.accion}|${v.propuesta ?? "-"}|${v.firmas ?? "-"}`;
}

/** N-04: primer paso anterior a `orden` que sigue sin firmar, o null. */
export async function firmaPreviaPendiente(db, accionId, orden) {
  const { rows } = await db.query(
    `SELECT cargo_id
       FROM core.accion_firma
      WHERE accion_id = $1 AND orden < $2 AND rol_firma <> 'RECIBIDO' AND estado <> 'FIRMADO'
      ORDER BY orden, id
      LIMIT 1`,
    [accionId, orden],
  );
  if (!rows.length) return null;
  const cargo = await db.query(`SELECT nombre FROM core.cargo WHERE id = $1`, [rows[0].cargo_id]);
  return { cargo: cargo.rows[0]?.nombre ?? null };
}

export const cuerpoFirmaFueraDeOrden = ({ cargo }) => ({
  message: `Todavía no es tu turno: antes debe firmar ${cargo ?? "el paso anterior"}.`,
  codigo: CODIGO_FIRMA.FUERA_DE_ORDEN,
});

/**
 * Publica una firma ya producida (paso 3). Devuelve el estado resultante de la
 * acción. Lanza RespuestaControlada (404/409) o el error de BD; en ese caso no
 * se escribió nada. `err.commitIncierto = true` si falló el COMMIT.
 * 01B.3: antes de bloquear la acción se bloquean la cuenta del firmante y su
 * sesión (`req`), que deben seguir vigentes (orden firmante → sesión → acción
 * → firma); una sesión revocada antes no publica nada (401).
 */
export async function publicarFirma({ accionId, firmaId, firmanteId, columna, archivoPath, version, req }) {
  if (!COLUMNAS_DOCUMENTO.has(columna)) throw new Error(`Columna de documento no admitida: ${columna}`);

  for (let intento = 1; ; intento++) {
    const client = await pool.connect();
    let enCommit = false;
    let conexionDudosa = false;
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs()}ms`]);
      await verificarSesionEnTransaccion(client, req);

      const accion = await client.query(
        `SELECT id, servidor_id, codigo_elaboracion FROM core.accion_personal WHERE id = $1 FOR UPDATE`,
        [accionId],
      );
      if (!accion.rowCount) throw new RespuestaControlada(404, "Acción no encontrada");

      const firma = await client.query(
        `SELECT estado, orden, rol_firma FROM core.accion_firma WHERE id = $1 AND accion_id = $2 FOR UPDATE`,
        [firmaId, accionId],
      );
      if (!firma.rowCount || firma.rows[0].estado !== "PENDIENTE") {
        throw new RespuestaControlada(
          409,
          "La firma ya no está pendiente (fue registrada o la cadena de firmas cambió). No se registró ningún cambio.",
          { codigo: CODIGO_FIRMA.FIRMA_NO_PENDIENTE },
        );
      }

      const previa = await firmaPreviaPendiente(client, accionId, firma.rows[0].orden);
      if (previa) {
        const { message, codigo } = cuerpoFirmaFueraDeOrden(previa);
        throw new RespuestaControlada(409, message, { codigo });
      }

      if ((await versionAccion(client, accionId)) !== version) {
        throw new RespuestaControlada(
          409,
          "La acción cambió mientras se firmaba; no se registró la firma. Vuelva a firmar para generar el documento con los datos vigentes.",
          { codigo: CODIGO_FIRMA.ACCION_MODIFICADA, reintentable: true },
        );
      }

      await client.query(`UPDATE core.accion_personal SET ${columna} = $1 WHERE id = $2`, [archivoPath, accionId]);
      await client.query(
        `UPDATE core.accion_firma
            SET estado = 'FIRMADO', firmado_en = NOW(), firmante_id = $1
          WHERE id = $2`,
        [firmanteId, firmaId],
      );
      // Mismo cálculo de estado que antes (el paso RECIBIDO no cuenta).
      const estado = await client.query(
        `UPDATE core.accion_personal ap
            SET estado = CASE
              WHEN NOT EXISTS (
                SELECT 1 FROM core.accion_firma af
                 WHERE af.accion_id = ap.id
                   AND af.estado = 'PENDIENTE'
                   AND af.rol_firma != 'RECIBIDO'
              ) THEN 'APROBADO'
              ELSE 'EN_FIRMA'
            END
          WHERE ap.id = $1
          RETURNING estado`,
        [accionId],
      );
      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.ACCION_FIRMADA,
        ...actorDe(req),
        servidorAfectadoId: accion.rows[0].servidor_id,
        recursoTipo: "accion_personal",
        recursoId: accionId,
        detalle: { paso: firma.rows[0].rol_firma, archivo: archivoPath, estado: estado.rows[0]?.estado },
        descripcion: `Acción de Personal ${accion.rows[0].codigo_elaboracion} firmada (${firma.rows[0].rol_firma})`,
      });
      enCommit = true;
      await client.query("COMMIT");
      return estado.rows[0]?.estado;
    } catch (err) {
      if (enCommit) {
        err.commitIncierto = true;
        conexionDudosa = true;
        throw err;
      }
      await client.query("ROLLBACK").catch(() => {});
      if (REINTENTABLES.has(err?.code) && intento < INTENTOS) continue;
      throw err;
    } finally {
      // Tras un COMMIT fallido la conexión no se devuelve al pool.
      client.release(conexionDudosa || undefined);
    }
  }
}

export const esReintentableBd = (err) => REINTENTABLES.has(err?.code);
