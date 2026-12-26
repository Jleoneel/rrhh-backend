import { actorDe, registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";
import fs from "fs";
import path from "path";
import { pool } from "../../db.js";
import { verificarSesionEnTransaccion, responderSesionNoValida } from "../../shared/autorizacion/sesiones.js";
import {
  descartarNoPublicado,
  confirmarTransaccion,
  responderResultadoIncierto,
} from "../../shared/utils/publicacionArchivos.js";

const baseUploads = path.resolve(process.env.UPLOADS_DIR || "uploads");

// Estados de accion_personal en los que se permite agregar/eliminar anexos.
// APROBADO e INSUBSISTENTE quedan en solo lectura (los anexos siguen
// siendo consultables vía listar/descargar en cualquier estado).
const ESTADOS_ANEXOS_EDITABLES = ["BORRADOR", "EN_FIRMA"];

// Listar anexos: disponible para cualquier estado de la acción
export const listar = async (req, res) => {
  const { accionId } = req.params;
  const { rows } = await pool.query(
    `
    SELECT 
      a.id, 
      a.nombre_original, 
      a.nombre_archivo, 
      a.mime_type, 
      a.tamano_bytes, 
      a.ruta_relativa, 
      a.created_at,
      ap.codigo_elaboracion
    FROM core.accion_personal_anexo a
    JOIN core.accion_personal ap ON ap.id = a.accion_personal_id
    WHERE a.accion_personal_id = $1
    ORDER BY a.created_at DESC
    `,
    [accionId]
  );

  res.json(rows);
};

// Subir anexo: solo si la acción está en BORRADOR o EN_FIRMA
export const subir = async (req, res) => {
  const { accionId } = req.params;

  if (!req.file) {
    return res.status(400).json({ message: "Archivo requerido" });
  }

  // 01B.3 (F-02), criterio de publicacionArchivos.js (01B.2): el anexo llega
  // con un nombre único (upload.js); fallo antes del COMMIT → ROLLBACK y se
  // descarta; COMMIT incierto → se CONSERVA (puede estar referenciado).
  let client = null;
  let enCommit = false;
  let incierto = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // 01B.3 (CA-2): sesión del actor revalidada bajo bloqueo antes de registrar el anexo.
    await verificarSesionEnTransaccion(client, req);

    const { rows: accion } = await client.query(
      `SELECT estado, codigo_elaboracion, servidor_id FROM core.accion_personal WHERE id = $1`,
      [accionId]
    );

    if (!accion.length) throw new Error("Acción no existe");
    if (!ESTADOS_ANEXOS_EDITABLES.includes(accion[0].estado))
      throw new Error(
        "No se pueden subir anexos en el estado actual de la acción",
      );

    const codigo = accion[0].codigo_elaboracion;
    const rutaRelativa = `/uploads/acciones/${codigo}/anexos/${req.file.filename}`;

    const { rows } = await client.query(
      `
      INSERT INTO core.accion_personal_anexo
        (accion_personal_id, nombre_original, nombre_archivo, mime_type, tamano_bytes, ruta_relativa)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
      `,
      [
        accionId,
        req.file.originalname,
        req.file.filename,
        req.file.mimetype,
        req.file.size,
        rutaRelativa,
      ]
    );

    await registrarAuditoria(client, {
      accion: ACCION_AUDITORIA.ACCION_ANEXO_AGREGADO,
      ...actorDe(req),
      servidorAfectadoId: accion[0].servidor_id,
      recursoTipo: "accion_personal",
      recursoId: accionId,
      detalle: { anexo: rows[0] },
      descripcion: `Anexo agregado a la Acción de Personal ${accion[0].codigo_elaboracion}`,
    });
    enCommit = true;
    await confirmarTransaccion(client);
    res.status(201).json({
      ...rows[0],
      codigo_elaboracion: codigo 
    });
  } catch (e) {
    if (enCommit) {
      incierto = true;
      console.error("Resultado incierto al registrar el anexo; se conserva el archivo:", e?.code);
      return responderResultadoIncierto(
        res,
        "No se pudo confirmar si el anexo quedó registrado. Consulte los anexos de la acción antes de volver a subirlo.",
      );
    }
    if (client) await client.query("ROLLBACK").catch(() => {});
    descartarNoPublicado(req.file.path);
    if (responderSesionNoValida(e, res)) return;
    res.status(400).json({ message: e.message });
  } finally {
    client?.release(incierto || undefined);
  }
};

// Eliminar anexo: solo si la acción está en BORRADOR o EN_FIRMA
export const eliminar = async (req, res) => {
  const { accionId, anexoId } = req.params;

  // 01B.3 (CA-2): mismas lecturas y reglas que antes, ahora en una transacción
  // con la sesión del actor revalidada bajo bloqueo; el archivo se borra
  // solo después del COMMIT.
  // 01B.3 (F-02): el archivo solo se borra tras un COMMIT confirmado; ante un
  // COMMIT incierto se conserva (la fila pudo no borrarse).
  const client = await pool.connect();
  let accion;
  let rows;
  let enCommit = false;
  let incierto = false;
  try {
    await client.query("BEGIN");
    await verificarSesionEnTransaccion(client, req);

    ({ rows: accion } = await client.query(
      `SELECT estado, codigo_elaboracion, servidor_id FROM core.accion_personal WHERE id = $1`,
      [accionId]
    ));

    if (!accion.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Acción no existe" });
    }

    if (!ESTADOS_ANEXOS_EDITABLES.includes(accion[0].estado)) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        message: "No se pueden eliminar anexos en el estado actual de la acción",
      });
    }

    ({ rows } = await client.query(
      `
      DELETE FROM core.accion_personal_anexo
      WHERE id = $1 AND accion_personal_id = $2
      RETURNING *
      `,
      [anexoId, accionId]
    ));

    if (!rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Anexo no encontrado" });
    }
    await registrarAuditoria(client, {
      accion: ACCION_AUDITORIA.ACCION_ANEXO_ELIMINADO,
      ...actorDe(req),
      servidorAfectadoId: accion[0].servidor_id,
      recursoTipo: "accion_personal",
      recursoId: accionId,
      detalle: { anexo: rows[0] },
      descripcion: `Anexo eliminado de la Acción de Personal ${accion[0].codigo_elaboracion}`,
    });
    enCommit = true;
    await confirmarTransaccion(client);
  } catch (e) {
    if (enCommit) {
      incierto = true;
      console.error("Resultado incierto al eliminar el anexo; se conserva el archivo:", e?.code);
      return responderResultadoIncierto(
        res,
        "No se pudo confirmar si el anexo quedó eliminado. Consulte los anexos de la acción.",
      );
    }
    await client.query("ROLLBACK").catch(() => {});
    if (responderSesionNoValida(e, res)) return;
    throw e;
  } finally {
    client.release(incierto || undefined);
  }

  try {
    const anexosDir = path.join(baseUploads, "acciones", accion[0].codigo_elaboracion, "anexos");
    fs.unlinkSync(path.join(anexosDir, rows[0].nombre_archivo));
  } catch (_) {}

  res.json({ ok: true });
};

// Descargar anexo: disponible para cualquier estado de la acción
export const descargar = async (req, res) => {
  const { accionId, anexoId } = req.params;

  const { rows } = await pool.query(
    `
    SELECT 
      a.nombre_original, 
      a.nombre_archivo,
      ap.codigo_elaboracion
    FROM core.accion_personal_anexo a
    JOIN core.accion_personal ap ON ap.id = a.accion_personal_id
    WHERE a.id = $1 AND a.accion_personal_id = $2
    `,
    [anexoId, accionId]
  );

  if (!rows.length) return res.status(404).json({ message: "Archivo no encontrado" });

  const filePath = path.join(
    baseUploads, 
    "acciones", 
    rows[0].codigo_elaboracion, 
    "anexos", 
    rows[0].nombre_archivo
  );
  
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ message: "Archivo no existe en disco" });
  }

  res.download(filePath, rows[0].nombre_original);
};