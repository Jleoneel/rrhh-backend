import { Router } from "express";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireFirmante,
} from "../../shared/middleware/auth.middleware.js";
import { notifyCargoId } from "../../shared/utils/sseManager.js";
import { enviarCorreo, formatearFecha } from "../../shared/utils/email.service.js";
import { registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";
import { verificarSesionEnTransaccion, responderSesionNoValida } from "../../shared/autorizacion/sesiones.js";

const router = Router();

// GET /api/permisos/bandeja
router.get("/bandeja", requireAuth, requireFirmante, async (req, res) => {
  const { firmante_id } = req.user;
  try {
    const { rows } = await pool.query(
      `
      SELECT
        ps.id, ps.fecha, ps.hora_salida, ps.hora_regreso,
        ps.horas_solicitadas, ps.motivo, ps.estado,
        ps.observacion_jefe, ps.fecha_respuesta, ps.created_at,
        pt.nombre AS tipo_permiso,
        sv.nombres AS servidor_nombre,
        sv.numero_identificacion AS cedula,
        u.nombre AS unidad_organica,
        ps.archivo_evidencia
      FROM core.permiso_solicitud ps
      JOIN core.permiso_tipo pt ON pt.id = ps.permiso_tipo_id
      JOIN core.servidor sv ON sv.id = ps.servidor_id
      JOIN core.unidad_organica u ON u.id = ps.unidad_organica_id
      WHERE ps.jefe_firmante_id = $1
      ORDER BY 
        CASE ps.estado WHEN 'PENDIENTE' THEN 1 WHEN 'APROBADO' THEN 2 ELSE 3 END,
        ps.created_at DESC;
    `,
      [firmante_id],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo bandeja:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo bandeja" });
  }
});

// PUT /api/permisos/:id/responder
router.put("/:id/responder", requireAuth, requireFirmante, async (req, res) => {
  const { id } = req.params;
  const { estado, observacion } = req.body;
  const { firmante_id, nombre: firmante_nombre } = req.user;

  if (!["APROBADO", "RECHAZADO"].includes(estado)) {
    return res
      .status(400)
      .json({ message: "Estado debe ser APROBADO o RECHAZADO" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 01B.3 (CA-2): sesión del actor revalidada bajo bloqueo (cuenta → sesión → solicitud).
    await verificarSesionEnTransaccion(client, req);

    const solicitudR = await client.query(
      `SELECT * FROM core.permiso_solicitud WHERE id = $1 AND jefe_firmante_id = $2 FOR UPDATE`,
      [id, firmante_id],
    );

    if (!solicitudR.rows.length) {
      await client.query("ROLLBACK");
      return res
        .status(404)
        .json({ message: "Solicitud no encontrada o no autorizado" });
    }

    const solicitud = solicitudR.rows[0];

    if (solicitud.estado !== "PENDIENTE") {
      await client.query("ROLLBACK");
      return res
        .status(409)
        .json({ message: "Esta solicitud ya fue procesada" });
    }

    await client.query(
      `
      UPDATE core.permiso_solicitud
      SET estado = $1, observacion_jefe = $2, fecha_respuesta = NOW()
      WHERE id = $3
    `,
      [estado, observacion || null, id],
    );

    if (estado === "APROBADO") {
      const tipoR = await client.query(
        `SELECT nombre FROM core.permiso_tipo WHERE id = $1`,
        [solicitud.permiso_tipo_id],
      );

      const tipoNombre = tipoR.rows[0]?.nombre || "";

      if (tipoNombre === "Personal") {
        await client.query(
          `
          UPDATE core.saldo_permiso
          SET horas_usadas = horas_usadas + $1, updated_at = NOW()
          WHERE servidor_id = $2
        `,
          [solicitud.horas_solicitadas, solicitud.servidor_id],
        );

        await client.query(
          `
          INSERT INTO core.permiso_movimiento
            (servidor_id, solicitud_id, horas, tipo, descripcion, creado_por)
          VALUES ($1, $2, $3, 'DESCUENTO', 'Permiso personal aprobado', $4)
            `,
          [solicitud.servidor_id, id, solicitud.horas_solicitadas, firmante_id],
        );
      }
    }

    await registrarAuditoria(client, {
      accion:
        estado === "APROBADO"
          ? ACCION_AUDITORIA.PERMISO_APROBADO
          : ACCION_AUDITORIA.PERMISO_RECHAZADO,
      firmanteId: firmante_id,
      servidorAfectadoId: solicitud.servidor_id,
      recursoTipo: "permiso_solicitud",
      recursoId: id,
      detalle: {
        horas_solicitadas: solicitud.horas_solicitadas,
        fecha: solicitud.fecha,
        observacion: observacion || null,
      },
      descripcion: `${estado === "APROBADO" ? "Aprobó" : "Rechazó"} el permiso #${id}`,
    });

    await client.query("COMMIT");

    // Buscar si el servidor tiene firmante vinculado
    const firmanteR = await pool.query(
      `
  SELECT f.id AS firmante_id
  FROM core.firmante f
  JOIN core.servidor sv ON sv.numero_identificacion = f.numero_identificacion
  WHERE sv.id = $1
  LIMIT 1
`,
      [solicitud.servidor_id],
    );

    const firmanteVinculado = firmanteR.rows[0]?.firmante_id || null;

    if (firmanteVinculado) {
      await pool.query(
        `
    INSERT INTO core.notificacion_permiso (solicitud_id, firmante_id, tipo)
    VALUES ($1, $2, $3)
  `,
        [id, firmanteVinculado, estado],
      );

      notifyCargoId(`permiso-firmante-${firmanteVinculado}`, {
        tipo: estado,
        solicitud_id: id,
        mensaje:
          estado === "APROBADO"
            ? "Tu permiso fue aprobado"
            : "Tu permiso fue rechazado",
      });
    } else {
      await pool.query(
        `
    INSERT INTO core.notificacion_permiso (solicitud_id, servidor_id, tipo)
    VALUES ($1, $2, $3)
  `,
        [id, solicitud.servidor_id, estado],
      );

      notifyCargoId(`permiso-servidor-${solicitud.servidor_id}`, {
        tipo: estado,
        solicitud_id: id,
        mensaje:
          estado === "APROBADO"
            ? "Tu permiso fue aprobado"
            : "Tu permiso fue rechazado",
      });
    }

    // ← AGREGAR correo al servidor
    const svEmailR = await pool.query(
      `
  SELECT sv.nombres, sv.numero_identificacion, sv.email FROM core.servidor sv WHERE sv.id = $1
`,
      [solicitud.servidor_id],
    );

    const tipoPermisoR = await pool.query(
      `
  SELECT nombre FROM core.permiso_tipo WHERE id = $1
`,
      [solicitud.permiso_tipo_id],
    );

    const unidadPermisoR = await pool.query(
      `SELECT nombre FROM core.unidad_organica WHERE id = $1`,
      [solicitud.unidad_organica_id],
    );

    const horarioPermiso = `${solicitud.hora_salida} - ${solicitud.hora_regreso}`;

    if (svEmailR.rows[0]?.email) {
      if (estado === "APROBADO") {
        await enviarCorreo(svEmailR.rows[0].email, "permisoAprobado", {
          servidor_nombre: svEmailR.rows[0].nombres,
          cedula: svEmailR.rows[0].numero_identificacion || "",
          tipo: tipoPermisoR.rows[0]?.nombre || "",
          fecha: solicitud.fecha,
          horario: horarioPermiso,
          horas: `${solicitud.horas_solicitadas}h`,
          aprobado_por: firmante_nombre || "",
        });
      } else {
        await enviarCorreo(svEmailR.rows[0].email, "solicitudNegada", {
          servidor_nombre: svEmailR.rows[0].nombres,
          tipo: tipoPermisoR.rows[0]?.nombre || "Permiso",
          unidad: unidadPermisoR.rows[0]?.nombre || "",
          periodo: `${formatearFecha(solicitud.fecha)} · ${horarioPermiso}`,
          observacion: observacion || "",
          negado_por: firmante_nombre || "",
        });
      }
    }

    // Norma institucional: el permiso por horas aprobado se notifica,
    // además de al servidor, a un destinatario fijo configurado por UATH —
    // pero SOLO cuando el servidor es médico (general o especialista,
    // incluye subespecialistas). Se identifica por denominacion_puesto.nombre
    // empezando con "MEDICO"/"MEDICO/A" (cubre "MEDICO GENERAL", "MEDICO/A
    // ESPECIALISTA EN...", "MEDICO/A SUBESPECIALISTA EN...", etc. — y NO
    // mezcla roles como "TECNOLOGO MEDICO DE LABORATORIO", que no empiezan
    // con esa palabra). Se toma el puesto ACTIVO del servidor al momento de
    // la aprobación. Ver core.configuracion_notificaciones.
    if (estado === "APROBADO") {
      const puestoR = await pool.query(
        `SELECT d.nombre, uo.notificar_aprobaciones
         FROM core.asignacion_puesto ap
         JOIN core.puesto p ON p.id = ap.puesto_id
         JOIN core.denominacion_puesto d ON d.id = p.denominacion_puesto_id
         JOIN core.unidad_organica uo ON uo.id = p.unidad_organica_id
         WHERE ap.servidor_id = $1 AND ap.estado = 'ACTIVA'
         LIMIT 1`,
        [solicitud.servidor_id],
      );
      const esMedico = /^medico(\/a)?\b/i.test(puestoR.rows[0]?.nombre || "");
      // Además de ser médico, su unidad debe tener notificar_aprobaciones
      // = true (se puede excluir unidades puntuales desde Jefes por
      // Unidad) — si no hay puesto activo (caso raro), se asume true
      // para no cambiar el comportamiento previo a este filtro.
      const unidadNotifica = puestoR.rows[0]?.notificar_aprobaciones !== false;

      const configR = esMedico && unidadNotifica
        ? await pool.query(
            `SELECT email_notificacion_permisos FROM core.configuracion_notificaciones WHERE id = 1`,
          )
        : { rows: [] };
      const correoNotificacion = configR.rows[0]?.email_notificacion_permisos;
      if (correoNotificacion) {
        await enviarCorreo(correoNotificacion, "permisoAprobadoTerceros", {
          servidor_nombre: svEmailR.rows[0]?.nombres || "",
          cedula: svEmailR.rows[0]?.numero_identificacion || "",
          tipo: tipoPermisoR.rows[0]?.nombre || "",
          unidad: unidadPermisoR.rows[0]?.nombre || "",
          fecha: solicitud.fecha,
          horario: horarioPermiso,
          horas: `${solicitud.horas_solicitadas}h`,
          aprobado_por: firmante_nombre || "",
        });
      }
    }

    return res.json({
      message: `Permiso ${estado.toLowerCase()} correctamente`,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    if (responderSesionNoValida(err, res)) return;
    console.error("Error procesando solicitud de permiso:", err);
    return res
      .status(500)
      .json({ message: "Error procesando solicitud" });
  } finally {
    client.release();
  }
});

export default router;
