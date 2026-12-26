import { Router } from "express";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireServidor,
} from "../../shared/middleware/auth.middleware.js";
import { notifyCargoId } from "../../shared/utils/sseManager.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import { enviarCorreo } from "../../shared/utils/email.service.js";
import { calcularHorasPermiso } from "../../shared/utils/calcularHorasPermiso.js";
import {
  faltaEvidenciaParaPermiso,
  filtroArchivoEvidencia,
  nombreArchivoEvidencia,
  TAMANO_MAXIMO_EVIDENCIA,
} from "../../shared/utils/evidenciaUpload.js";
import { conManejoErrorMulter } from "../../shared/middleware/manejarErrorMulter.middleware.js";
import { bloquearSaldo, faltaSaldoParaPermiso } from "../../shared/utils/saldoVacaciones.js";
import { actorDe, copiaDeRegistro, registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";

const router = Router();

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const servidor_id =
      req.user?.servidor_id || req.user?.firmante_id || "unknown";
    const dir = path.resolve(
      process.env.UPLOADS_DIR || "uploads",
      "evidencias",
      `servidor_${servidor_id}`,
    );
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, nombreArchivoEvidencia(file));
  },
});

const upload = multer({
  storage,
  fileFilter: filtroArchivoEvidencia,
  limits: { fileSize: TAMANO_MAXIMO_EVIDENCIA },
});

// GET /api/permisos/mis-permisos
router.get("/mis-permisos", requireAuth, requireServidor, async (req, res) => {
  const { servidor_id } = req.user;
  try {
    const { rows } = await pool.query(
      `
      SELECT
        ps.id, ps.fecha, ps.hora_salida, ps.hora_regreso,
        ps.horas_solicitadas, ps.motivo, ps.estado,
        ps.observacion_jefe, ps.fecha_respuesta, ps.created_at,
        pt.nombre AS tipo_permiso
      FROM core.permiso_solicitud ps
      JOIN core.permiso_tipo pt ON pt.id = ps.permiso_tipo_id
      WHERE ps.servidor_id = $1
      ORDER BY ps.created_at DESC;
    `,
      [servidor_id],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo permisos:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo permisos" });
  }
});

// POST /api/permisos/solicitar
router.post(
  "/solicitar",
  requireAuth,
  requireServidor,
  conManejoErrorMulter(upload.single("archivo_evidencia")),
  async (req, res) => {
    const { servidor_id, unidad_organica_id } = req.user;
    const { permiso_tipo_id, fecha, hora_salida, hora_regreso, motivo } =
      req.body;

    if (!permiso_tipo_id || !fecha || !hora_salida || !hora_regreso) {
      return res
        .status(400)
        .json({ message: "Todos los campos son requeridos" });
    }

    const { horasBrutas, horasNetas } = calcularHorasPermiso(
      hora_salida,
      hora_regreso,
    );

    if (horasBrutas <= 0) {
      return res
        .status(400)
        .json({ message: "La hora de regreso debe ser posterior" });
    }

    if (horasNetas <= 0) {
      return res.status(400).json({
        message:
          "El horario solicitado coincide completamente con el almuerzo y no genera horas de permiso",
      });
    }

    const horas_solicitadas = horasNetas;

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const { fecha, hora_salida, hora_regreso } = req.body;

      // La solicitud se asocia a la unidad del puesto vigente.
      if (!unidad_organica_id) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ message: "No tiene un puesto asignado. Contacte a UATH." });
      }

      await bloquearSaldo(client, servidor_id);
      const duplicadoR = await client.query(
        `
  SELECT id FROM core.permiso_solicitud
  WHERE servidor_id = $1
    AND fecha = $2
    AND estado NOT IN ('CANCELADO', 'RECHAZADO')
    AND hora_salida < $4
    AND hora_regreso > $3
  LIMIT 1
`,
        [servidor_id, fecha, hora_salida, hora_regreso],
      );

      if (duplicadoR.rows.length > 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message:
            "Ya tienes un permiso en ese horario. Los permisos no pueden solaparse.",
        });
      }
      const faltaEvidencia = await faltaEvidenciaParaPermiso(client, {
        permisoTipoId: permiso_tipo_id,
        archivo: req.file,
      });
      if (faltaEvidencia) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: faltaEvidencia });
      }

      const faltaSaldo = await faltaSaldoParaPermiso(client, {
        servidorId: servidor_id,
        permisoTipoId: permiso_tipo_id,
        horas: horas_solicitadas,
      });
      if (faltaSaldo) {
        await client.query("ROLLBACK");
        return res.status(400).json({ message: faltaSaldo });
      }

      const unidadR = await client.query(
        `SELECT jefe_id, nombre FROM core.unidad_organica WHERE id = $1`,
        [unidad_organica_id],
      );

      const jefe_firmante_id = unidadR.rows[0]?.jefe_id || null;
      let archivoEvidencia = null;
      if (req.file) {
        const uploadsBase = path.resolve(process.env.UPLOADS_DIR || "uploads");
        const rel = path
          .relative(uploadsBase, req.file.path)
          .replaceAll("\\", "/");
        archivoEvidencia = `/uploads/${rel}`;
      }

      const { rows } = await client.query(
        `
    INSERT INTO core.permiso_solicitud
      (servidor_id, permiso_tipo_id, unidad_organica_id, fecha,
       hora_salida, hora_regreso, horas_solicitadas, motivo, 
       jefe_firmante_id, archivo_evidencia)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    RETURNING *
  `,
        [
          servidor_id,
          permiso_tipo_id,
          unidad_organica_id,
          fecha,
          hora_salida,
          hora_regreso,
          horas_solicitadas,
          motivo || null,
          jefe_firmante_id,
          archivoEvidencia,
        ],
      );

      await client.query("COMMIT");

      if (jefe_firmante_id) {
        await pool.query(
          `INSERT INTO core.notificacion_permiso (solicitud_id, firmante_id, tipo)
            VALUES ($1, $2, 'NUEVA_SOLICITUD')`,
          [rows[0].id, jefe_firmante_id],
        );

        notifyCargoId(`permiso-firmante-${jefe_firmante_id}`, {
          tipo: "NUEVA_SOLICITUD",
          solicitud_id: rows[0].id,
          mensaje: "Tienes una nueva solicitud de permiso pendiente",
        });

        // ← Correo al jefe
        const jefeR = await pool.query(
          `SELECT f.nombre, f.email FROM core.firmante f WHERE f.id = $1`,
          [jefe_firmante_id],
        );

        const svR = await pool.query(
          `SELECT sv.nombres, sv.numero_identificacion FROM core.servidor sv WHERE sv.id = $1`,
          [servidor_id],
        );

        const tipoR = await pool.query(
          `SELECT nombre FROM core.permiso_tipo WHERE id = $1`,
          [permiso_tipo_id],
        );

        if (jefeR.rows[0]?.email) {
          await enviarCorreo(jefeR.rows[0].email, "nuevaSolicitudPermiso", {
            jefe_nombre: jefeR.rows[0].nombre,
            servidor_nombre: svR.rows[0]?.nombres || "",
            cedula: svR.rows[0]?.numero_identificacion || "",
            unidad: unidadR.rows[0]?.nombre || "",
            fecha: fecha,
            tipo: tipoR.rows[0]?.nombre || "",
            horario: `${hora_salida} - ${hora_regreso}`,
            horas: `${horas_solicitadas}h`,
            motivo: motivo || "",
          });
        }
      }

      return res.status(201).json(rows[0]);
    } catch (err) {
      console.error("Error creando solicitud:", err);
      await client.query("ROLLBACK");
      return res
        .status(500)
        .json({ message: "Error creando solicitud" });
    } finally {
      client.release();
    }
  },
);

// PUT /api/permisos/solicitar/:id/cancelar
router.put("/:id/cancelar", requireAuth, requireServidor, async (req, res) => {
  const { servidor_id } = req.user;
  const { id } = req.params;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const solicitudR = await client.query(
      `
      SELECT id, estado, servidor_id 
      FROM core.permiso_solicitud 
      WHERE id = $1
      FOR UPDATE
    `,
      [id],
    );

    if (!solicitudR.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Solicitud no encontrada" });
    }

    const solicitud = solicitudR.rows[0];

    // Verificar que es el dueño
    if (solicitud.servidor_id !== servidor_id) {
      await client.query("ROLLBACK");
      return res.status(403).json({ message: "No autorizado" });
    }

    // Solo PENDIENTE puede cancelarse
    if (solicitud.estado !== "PENDIENTE") {
      await client.query("ROLLBACK");
      return res.status(409).json({
        message: "Solo se pueden cancelar solicitudes en estado PENDIENTE",
      });
    }

    await registrarAuditoria(client, {
      accion: ACCION_AUDITORIA.PERMISO_CANCELADO,
      ...actorDe(req),
      servidorAfectadoId: solicitud.servidor_id,
      recursoTipo: "permiso_solicitud",
      recursoId: id,
      detalle: { registro: await copiaDeRegistro(client, "permiso_solicitud", id) },
      descripcion: `Permiso #${id} cancelado por quien lo solicitó`,
    });

    await client.query(
      `DELETE FROM core.notificacion_permiso WHERE solicitud_id = $1`,
      [id],
    );

    await client.query(`DELETE FROM core.permiso_solicitud WHERE id = $1`, [
      id,
    ]);

    await client.query("COMMIT");
    return res.json({ message: "Solicitud cancelada correctamente" });
  } catch (err) {
    console.error("Error cancelando solicitud:", err);
    await client.query("ROLLBACK");
    return res
      .status(500)
      .json({ message: "Error cancelando solicitud" });
  } finally {
    client.release();
  }
});

export default router;
