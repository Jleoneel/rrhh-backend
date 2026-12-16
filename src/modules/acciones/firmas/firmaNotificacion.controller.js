import { pool } from "../../../db.js";
import { abrirStream } from "../../../shared/utils/sseManager.js";
import { cargoIdsEquivalentes } from "../../../shared/constants/cargos.js";
import { esUuid } from "../../../shared/autorizacion/jerarquiaCuentas.js";

// 01B.4B (D-07) — Notificaciones de firma dirigidas a un CARGO.
// Destinatarios: los titulares VIGENTES del cargo o de sus equivalentes
// (A-10): firmantes cuyo cargo, leído de la BD en cada petición (01B.3),
// es equivalente al de la notificación. Una sesión de SERVIDOR no es titular
// de ningún cargo.
// Lectura INDIVIDUAL (P4-06): cada titular marca su propia lectura en
// core.notificacion_firma_lectura; que uno la lea no la oculta a los demás.
// La columna histórica `leida` (lectura compartida anterior a la migración
// 0003) ya no se escribe: una notificación marcada así antes de la migración
// sigue leída para todos.
// Notificación ajena o inexistente → 404 uniforme (P4-05).

const titular = (req) =>
  req.user?.tipo_usuario === "FIRMANTE" && esUuid(req.user.firmante_id) && req.user.cargo_id
    ? { firmanteId: req.user.firmante_id, cargos: cargoIdsEquivalentes(req.user.cargo_id) }
    : null;

const NO_ENCONTRADA = { message: "Notificación no encontrada" };

// Columnas de una notificación tal como la presenta el cliente; las mismas en
// el listado y en el aviso en tiempo real (01B.4B, B-01).
const COLUMNAS = `nf.id, nf.accion_id, nf.rol_firma, nf.orden, false AS leida,
         nf.creada_en, ap.codigo_elaboracion`;

// Aviso SSE de una notificación ya PERSISTIDA (01B.4B, B-01): lleva su `id`
// para que cada titular registre SU lectura (P4-06) y los datos que se
// muestran (paso, rol, código). Se publica solo en la clave del cargo
// destinatario (y sus equivalentes, sseManager.notifyCargoId).
export async function avisoNotificacionFirma(id) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNAS}
       FROM core.notificacion_firma nf
       JOIN core.accion_personal ap ON ap.id = nf.accion_id
      WHERE nf.id = $1`,
    [id],
  );
  if (!rows.length) return null;
  return {
    ...rows[0],
    tipo: "NUEVA_FIRMA",
    mensaje: "Tienes una nueva acción de personal pendiente de firma",
  };
}

// SSE de avisos de firma. La publicación usa la clave `firma-<cargo>` (y la de
// cada cargo equivalente, sseManager.notifyCargoId); antes de 01B.4B la
// suscripción usaba `<cargo>` y los avisos en tiempo real no llegaban.
// (01B.3: ligada a la sesión; ping, expiración y revalidación en sseManager)
export function stream(req, res) {
  const t = titular(req);
  if (!t) return res.status(204).end();
  abrirStream(req, res, `firma-${req.user.cargo_id}`);
}

// GET /api/firma-notificaciones — no leídas POR ESTE titular
export async function listar(req, res) {
  const t = titular(req);
  if (!t) return res.json([]);

  try {
    const { rows } = await pool.query(
      `SELECT ${COLUMNAS}
       FROM core.notificacion_firma nf
       JOIN core.accion_personal ap ON ap.id = nf.accion_id
       WHERE nf.cargo_id = ANY($1)
         AND nf.leida = false
         AND NOT EXISTS (
           SELECT 1 FROM core.notificacion_firma_lectura l
            WHERE l.notificacion_id = nf.id AND l.firmante_id = $2
         )
       ORDER BY nf.creada_en DESC;`,
      [t.cargos, t.firmanteId],
    );

    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo notificaciones:", err);
    return res.status(500).json({
      message: "Error obteniendo notificaciones",
    });
  }
}

// PATCH /api/firma-notificaciones/:id/leer — lectura propia (idempotente)
export async function marcarLeida(req, res) {
  const { id } = req.params;
  const t = titular(req);
  if (!t || !esUuid(id)) return res.status(404).json(NO_ENCONTRADA);

  try {
    const { rowCount } = await pool.query(
      `INSERT INTO core.notificacion_firma_lectura (notificacion_id, firmante_id)
       SELECT nf.id, $2 FROM core.notificacion_firma nf
        WHERE nf.id = $1 AND nf.cargo_id = ANY($3)
       ON CONFLICT (notificacion_id, firmante_id)
         DO UPDATE SET leida_en = core.notificacion_firma_lectura.leida_en
       RETURNING notificacion_id;`,
      [id, t.firmanteId, t.cargos],
    );
    if (!rowCount) return res.status(404).json(NO_ENCONTRADA);

    return res.json({ ok: true });
  } catch (err) {
    console.error("Error marcando notificación como leída:", err);
    return res.status(500).json({
      message: "Error marcando notificación como leída",
    });
  }
}

// PATCH /api/firma-notificaciones/leer-todas — todas las propias pendientes
export async function marcarTodasLeidas(req, res) {
  const t = titular(req);
  if (!t) return res.json({ ok: true });

  try {
    await pool.query(
      `INSERT INTO core.notificacion_firma_lectura (notificacion_id, firmante_id)
       SELECT nf.id, $2 FROM core.notificacion_firma nf
        WHERE nf.cargo_id = ANY($1) AND nf.leida = false
       ON CONFLICT (notificacion_id, firmante_id) DO NOTHING;`,
      [t.cargos, t.firmanteId],
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error("Error marcando notificaciones como leídas:", err);
    return res.status(500).json({
      message: "Error marcando notificaciones como leídas",
    });
  }
}
