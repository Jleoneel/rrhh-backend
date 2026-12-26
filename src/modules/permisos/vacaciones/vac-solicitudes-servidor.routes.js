import { Router } from "express";
import path from "path";
import { pool } from "../../../db.js";
import {
  requireAuth,
  requireServidor,
} from "../../../shared/middleware/auth.middleware.js";
import { notifyCargoId } from "../../../shared/utils/sseManager.js";
import { enviarCorreo } from "../../../shared/utils/email.service.js";
import { firmarPdfConP12 } from "../../../shared/utils/firmarPdf.service.js";
import { cedulaDeUsuario } from "../../../shared/utils/certificadoFirma.js";
import { generarPdfVacacionBuffer } from "./vacacionesPdf.controller.js";
import { guardarPdfFirmado } from "./vac-firmas.routes.js";
import { bloquearSaldo, diasCalendario, reingresarSaldoSiYaDescontado } from "../../../shared/utils/saldoVacaciones.js";
import {
  obtenerCodigoRegimen,
  firmaEsObligatoria,
  MENSAJE_FIRMA_OBLIGATORIA,
} from "../../../shared/utils/regimenLaboral.js";
import { actorDe, copiaDeRegistro, registrarAuditoria } from "../../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../../shared/constants/auditoria.js";

const router = Router();

// GET /api/permisos/mis-vacaciones
router.get(
  "/mis-vacaciones",
  requireAuth,
  requireServidor,
  async (req, res) => {
    const { servidor_id } = req.user;
    try {
      const { rows } = await pool.query(
        `
      SELECT
        vs.id, vs.tipo, vs.dias_solicitados, vs.estado,
        vs.observacion_jefe, vs.observacion_gerente, vs.observacion_uath,
        TO_CHAR(vs.fecha_solicitud, 'YYYY-MM-DD') AS fecha_solicitud,
        TO_CHAR(vs.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
        TO_CHAR(vs.fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
        vs.created_at,
        vs.archivo_solicitante, vs.archivo_jefe, vs.archivo_superior, vs.archivo_uath,
        jf.nombre AS jefe_nombre, ge.nombre AS gerente_nombre, ua.nombre AS uath_nombre
      FROM core.vacacion_solicitud vs
      LEFT JOIN core.firmante jf ON jf.id = vs.jefe_firmante_id
      LEFT JOIN core.firmante ge ON ge.id = vs.gerente_id
      LEFT JOIN core.firmante ua ON ua.id = vs.uath_id
      WHERE vs.servidor_id = $1
      ORDER BY vs.created_at DESC
    `,
        [servidor_id],
      );
      return res.json(rows);
    } catch (err) {
      console.error("Error obteniendo vacaciones:", err);
      return res
        .status(500)
        .json({ message: "Error obteniendo vacaciones" });
    }
  },
);

// POST /api/permisos/solicitar-vacacion
router.post(
  "/solicitar-vacacion",
  requireAuth,
  requireServidor,
  async (req, res) => {
    const { servidor_id, unidad_organica_id } = req.user;
    const {
      tipo,
      fecha_inicio,
      fecha_fin,
      telefono_domicilio,
      telefono_movil,
      password,
    } = req.body;

    if (!tipo || !fecha_inicio || !fecha_fin)
      return res
        .status(400)
        .json({ message: "Todos los campos son requeridos" });
    if (!["VACACION_PROGRAMADA", "PERMISO_CON_CARGO"].includes(tipo))
      return res.status(400).json({ message: "Tipo de solicitud inválido" });
    if (new Date(fecha_fin) < new Date(fecha_inicio))
      return res
        .status(400)
        .json({ message: "La fecha fin debe ser posterior a la fecha inicio" });
    // N-06: los días los calcula el servidor; el valor que mande el navegador
    // no se usa.
    const dias_solicitados = diasCalendario(fecha_inicio, fecha_fin);
    if (dias_solicitados === null)
      return res.status(400).json({ message: "Las fechas indicadas no son válidas" });
    // Firmar electrónicamente es opcional para la mayoría — el servidor
    // decide si firma con su P12 (manda password) o envía sin firmar, para
    // que la firmen los jefes en la cadena normal — EXCEPTO para el
    // régimen LOSEP/Servicio Civil Público, donde es obligatorio (ver
    // regimenLaboral.js). El aviso en el login es solo un recordatorio;
    // esta es la validación real que bloquea el envío.
    const codigoRegimen = await obtenerCodigoRegimen(servidor_id);
    if (firmaEsObligatoria(codigoRegimen) && !password) {
      return res.status(400).json({ message: MENSAJE_FIRMA_OBLIGATORIA });
    }

    let p12Info = null;
    if (password) {
      const p12R = await pool.query(
        `SELECT p12_path, p12_activo, nombres FROM core.servidor WHERE id = $1`,
        [servidor_id],
      );
      if (!p12R.rows[0]?.p12_path || !p12R.rows[0]?.p12_activo) {
        return res.status(400).json({
          message:
            "No tienes un certificado digital registrado. Ve a Mi Certificado para poder firmar tu solicitud.",
        });
      }
      p12Info = p12R.rows[0];
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await bloquearSaldo(client, servidor_id);
      const pendienteR = await client.query(
        `
      SELECT id FROM core.vacacion_solicitud
      WHERE servidor_id = $1 AND estado NOT IN ('APROBADO', 'NEGADO') LIMIT 1
    `,
        [servidor_id],
      );

      if (pendienteR.rows.length > 0) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({
            message:
              "Tienes una solicitud de vacaciones en proceso. Espera la respuesta antes de solicitar otra.",
          });
      }

      const solapamientoR = await client.query(
        `
      SELECT id FROM core.vacacion_solicitud
      WHERE servidor_id = $1 AND estado NOT IN ('NEGADO')
        AND fecha_inicio <= $3 AND fecha_fin >= $2 LIMIT 1
    `,
        [servidor_id, fecha_inicio, fecha_fin],
      );

      if (solapamientoR.rows.length > 0) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({
            message:
              "Ya tienes vacaciones aprobadas o en proceso en ese período de fechas.",
          });
      }

      const saldoR = await client.query(
        `
      SELECT horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1
    `,
        [servidor_id],
      );

      if (!saldoR.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({ message: "No tiene saldo asignado. Contacte a UATH." });
      }

      const horas_solicitadas = parseFloat(dias_solicitados) * 8;
      const disponibles =
        saldoR.rows[0].horas_totales - saldoR.rows[0].horas_usadas;

      if (horas_solicitadas > disponibles) {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({
            message: `Saldo insuficiente. Disponible: ${(disponibles / 8).toFixed(1)} días, Solicitado: ${dias_solicitados} días`,
          });
      }

      const unidadR = await client.query(
        `
      SELECT jefe_id, jefe_superior_id, omitir_jefe_superior, nombre
      FROM core.unidad_organica WHERE id = $1
    `,
        [unidad_organica_id],
      );

      const jefe_firmante_id = unidadR.rows[0]?.jefe_id || null;
      // Si la unidad tiene marcado "omitir jefe superior" (disposición
      // temporal, no reglamentaria), o si el jefe superior configurado es
      // la MISMA persona que el jefe inmediato (jefe repetido — misma
      // persona no puede firmar dos pasos del mismo flujo, ver
      // confirmar-firma-gerente en vac-firmas.routes.js), la solicitud
      // nace sin gerente_id y el flujo salta directo a UATH al firmar el
      // jefe — mismo mecanismo que ya existe para unidades sin jefe
      // superior asignado.
      const jefeSuperior = unidadR.rows[0]?.jefe_superior_id || null;
      const gerente_id =
        unidadR.rows[0]?.omitir_jefe_superior || jefeSuperior === jefe_firmante_id
          ? null
          : jefeSuperior;

      const { rows } = await client.query(
        `
      INSERT INTO core.vacacion_solicitud
        (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados,
         jefe_firmante_id, gerente_id, telefono_domicilio, telefono_movil)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `,
        [
          servidor_id,
          tipo,
          fecha_inicio,
          fecha_fin,
          dias_solicitados,
          jefe_firmante_id,
          gerente_id,
          telefono_domicilio || null,
          telefono_movil || null,
        ],
      );

      await client.query("COMMIT");

      const nuevaSolicitud = rows[0];

      // Firmar la solicitud recién creada con el certificado del propio
      // servidor (línea "f)." de la plantilla) — solo si eligió hacerlo
      // (mandó password). Si no, queda sin firmar y sigue el flujo normal:
      // el jefe la firma con generarPdfVacacionBuffer como base (ver
      // confirmar-firma-jefe). Si la firma falla (ej. contraseña
      // incorrecta), se deshace la solicitud en vez de dejarla a medias o
      // notificar al jefe de algo sin firmar.
      if (p12Info) {
        try {
          const pdfBuffer = await generarPdfVacacionBuffer(nuevaSolicitud.id);
          const p12FullPath = path.resolve(
            process.env.UPLOADS_DIR || "uploads",
            p12Info.p12_path.replace("/uploads/", ""),
          );
          const signedPdf = await firmarPdfConP12({
            pdfInputBuffer: pdfBuffer,
            p12Path: p12FullPath,
            p12Password: password,
            cedulaTitular: await cedulaDeUsuario(req.user),
            firmante: p12Info.nombres,
            cargo: "Solicitante",
            posicion: "solicitante",
          });
          const archivoPath = guardarPdfFirmado(
            signedPdf,
            nuevaSolicitud.id,
            "solicitante",
          );
          await pool.query(
            `UPDATE core.vacacion_solicitud SET archivo_solicitante = $1 WHERE id = $2`,
            [archivoPath, nuevaSolicitud.id],
          );
          nuevaSolicitud.archivo_solicitante = archivoPath;
        } catch (err) {
          await pool.query(
            `DELETE FROM core.vacacion_solicitud WHERE id = $1`,
            [nuevaSolicitud.id],
          );
          const msg =
            err.tipoFirma === "contrasena_incorrecta"
              ? "Contraseña del certificado incorrecta"
              : err.tipoFirma === "certificado_invalido"
                ? err.mensajeUsuario ?? "Tu certificado digital (.p12) parece estar dañado o no es válido. Vuelve a subirlo en Mi Certificado."
                : err.tipoFirma === "certificado_no_encontrado"
                  ? "No se encontró tu certificado digital en el servidor. Vuelve a subirlo en Mi Certificado."
                  : "Error firmando la solicitud: " + err.message;
          return res.status(400).json({ message: msg });
        }
      }

      if (jefe_firmante_id) {
        await pool.query(
          `
    INSERT INTO core.notificacion_permiso (vacacion_solicitud_id, firmante_id, tipo)
    VALUES ($1, $2, 'NUEVA_SOLICITUD')
  `,
          [rows[0].id, jefe_firmante_id],
        );

        notifyCargoId(`permiso-firmante-${jefe_firmante_id}`, {
          tipo: "NUEVA_SOLICITUD",
          vacacion_id: rows[0].id,
          mensaje: "Nueva solicitud de vacaciones pendiente",
          es_vacacion: true,
        });

        // ← Correo al jefe
        const jefeR = await pool.query(
          `
    SELECT f.nombre, f.email FROM core.firmante f WHERE f.id = $1
  `,
          [jefe_firmante_id],
        );

        const svR = await pool.query(
          `
    SELECT sv.nombres, sv.numero_identificacion FROM core.servidor sv WHERE sv.id = $1
  `,
          [servidor_id],
        );

        if (jefeR.rows[0]?.email) {
          await enviarCorreo(jefeR.rows[0].email, "nuevaSolicitudVacacion", {
            jefe_nombre: jefeR.rows[0].nombre,
            servidor_nombre: svR.rows[0]?.nombres || "",
            cedula: svR.rows[0]?.numero_identificacion || "",
            unidad: unidadR.rows[0]?.nombre || "",
            fecha_inicio,
            fecha_fin,
            dias: dias_solicitados,
            tipo,
          });
        }
      }

      return res.status(201).json(nuevaSolicitud);
    } catch (err) {
      console.error("Error creando solicitud de vacaciones:", err);
      await client.query("ROLLBACK");
      return res
        .status(500)
        .json({ message: "Error creando solicitud" });
    } finally {
      client.release();
    }
  },
);

// PUT /api/permisos/:id/cancelar-vacacion
router.put(
  "/:id/cancelar-vacacion",
  requireAuth,
  requireServidor,
  async (req, res) => {
    const { servidor_id } = req.user;
    const { id } = req.params;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const solicitudR = await client.query(
        `
      SELECT id, estado, servidor_id, dias_solicitados, fecha_respuesta_jefe
      FROM core.vacacion_solicitud WHERE id = $1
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
      if (solicitud.estado === "APROBADO") {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ message: "No se puede cancelar una solicitud ya aprobada" });
      }
      // Negada: el saldo ya se devolvió al negarla (o nunca se descontó).
      if (solicitud.estado === "NEGADO") {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ message: "No se puede cancelar una solicitud ya negada" });
      }

      // Si el jefe inmediato ya había aprobado (cancelando mientras está
      // en PENDIENTE_GERENTE/PENDIENTE_UATH), ya se le había descontado
      // el saldo — reingresarlo antes de borrar la fila, dentro de esta
      // misma transacción (ver nota en vac-bandeja.routes.js, mismo bug).
      await reingresarSaldoSiYaDescontado(client, solicitud, {
        creadoPor: null,
        descripcion: `Vacación #${id} cancelada por el propio servidor tras la aprobación del jefe inmediato — se reingresan las horas ya descontadas`,
      });

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.VACACION_CANCELADA,
        ...actorDe(req),
        servidorAfectadoId: solicitud.servidor_id,
        recursoTipo: "vacacion_solicitud",
        recursoId: id,
        detalle: { registro: await copiaDeRegistro(client, "vacacion_solicitud", id) },
        descripcion: `Vacación #${id} cancelada por quien la solicitó`,
      });

      await client.query(
        `DELETE FROM core.notificacion_permiso WHERE vacacion_solicitud_id = $1`,
        [id],
      );
      await client.query(`DELETE FROM core.vacacion_solicitud WHERE id = $1`, [
        id,
      ]);

      await client.query("COMMIT");
      return res.json({ message: "Solicitud cancelada correctamente" });
    } catch (err) {
      console.error("Error cancelando solicitud de vacaciones:", err);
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
