import { Router } from "express";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireFirmante,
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
    const dir = path.resolve(
      process.env.UPLOADS_DIR || "uploads",
      "evidencias",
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

// GET /api/permisos/mis-permisos-firmante
router.get(
  "/mis-permisos-firmante",
  requireAuth,
  requireFirmante,
  async (req, res) => {
    const { firmante_id } = req.user;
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
      JOIN core.servidor sv ON sv.id = ps.servidor_id
      JOIN core.firmante f ON f.numero_identificacion = sv.numero_identificacion
      WHERE f.id = $1
      ORDER BY ps.created_at DESC
    `,
        [firmante_id],
      );
      return res.json(rows);
    } catch (err) {
      console.error("Error obteniendo permisos:", err);
      return res
        .status(500)
        .json({ message: "Error obteniendo permisos" });
    }
  },
);

// POST /api/permisos/solicitar-firmante
router.post(
  "/solicitar-firmante",
  requireAuth,
  requireFirmante,
  conManejoErrorMulter(upload.single("archivo_evidencia")),
  async (req, res) => {
    const { firmante_id } = req.user;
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

      // Obtener servidor vinculado
      const svR = await client.query(
        `
      SELECT sv.id AS servidor_id, p.unidad_organica_id
      FROM core.firmante f
      JOIN core.servidor sv ON sv.numero_identificacion = f.numero_identificacion
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      WHERE f.id = $1
      LIMIT 1
    `,
        [firmante_id],
      );

      if (!svR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          message: "No se encontró servidor vinculado. Contacte a UATH.",
        });
      }

      const { servidor_id, unidad_organica_id } = svR.rows[0];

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
        `SELECT jefe_id, jefe_superior_id, nombre FROM core.unidad_organica WHERE id = $1`,
        [unidad_organica_id],
      );

      // Si el firmante que solicita ES el jefe de su área, se escala al jefe
      // superior (para evitar que se autoapruebe). Si no lo es (ej. firmante
      // por otro cargo, como Administrador del Sistema), su jefe inmediato
      // real es el jefe_id de su unidad, igual que en la ruta de servidor.
      const esJefeDeSuArea = unidadR.rows[0]?.jefe_id === firmante_id;
      const jefe_firmante_id = esJefeDeSuArea
        ? unidadR.rows[0]?.jefe_superior_id || null
        : unidadR.rows[0]?.jefe_id || null;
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
          `
    INSERT INTO core.notificacion_permiso (solicitud_id, firmante_id, tipo)
    VALUES ($1, $2, 'NUEVA_SOLICITUD')
  `,
          [rows[0].id, jefe_firmante_id],
        );

        notifyCargoId(`permiso-firmante-${jefe_firmante_id}`, {
          tipo: "NUEVA_SOLICITUD",
          solicitud_id: rows[0].id,
          mensaje: "Tienes una nueva solicitud de permiso pendiente",
        });

        // ← Correo al jefe
        const jefeR = await pool.query(
          `
    SELECT f.nombre, f.email FROM core.firmante f WHERE f.id = $1
  `,
          [jefe_firmante_id],
        );

        const tipoR = await pool.query(
          `SELECT nombre FROM core.permiso_tipo WHERE id = $1`,
          [permiso_tipo_id],
        );

        const firmanteSvR = await pool.query(
          `
    SELECT sv.nombres, sv.numero_identificacion FROM core.servidor sv
    JOIN core.firmante f ON f.numero_identificacion = sv.numero_identificacion
    WHERE f.id = $1
  `,
          [firmante_id],
        );

        if (jefeR.rows[0]?.email) {
          await enviarCorreo(jefeR.rows[0].email, "nuevaSolicitudPermiso", {
            jefe_nombre: jefeR.rows[0].nombre,
            servidor_nombre: firmanteSvR.rows[0]?.nombres || "",
            cedula: firmanteSvR.rows[0]?.numero_identificacion || "",
            unidad: unidadR.rows[0]?.nombre || "",
            fecha,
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

// PUT /api/permisos/:id/cancelar-firmante
router.put(
  "/:id/cancelar-firmante",
  requireAuth,
  requireFirmante,
  async (req, res) => {
    const { firmante_id } = req.user;
    const { id } = req.params;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Obtener servidor vinculado al firmante
      const svR = await client.query(
        `
      SELECT sv.id AS servidor_id
      FROM core.firmante f
      JOIN core.servidor sv ON sv.numero_identificacion = f.numero_identificacion
      WHERE f.id = $1
      LIMIT 1
    `,
        [firmante_id],
      );

      if (!svR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Servidor no encontrado" });
      }

      const { servidor_id } = svR.rows[0];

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

      if (solicitud.servidor_id !== servidor_id) {
        await client.query("ROLLBACK");
        return res.status(403).json({ message: "No autorizado" });
      }

      if (solicitud.estado !== "PENDIENTE") {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ message: "Solo se pueden cancelar solicitudes PENDIENTE" });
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
        .json({ message: "Error cancelando" });
    } finally {
      client.release();
    }
  },
);

export default router;
