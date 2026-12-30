import { Router } from "express";
import { perfilDeAlcance, parametros } from "../../../shared/autorizacion/alcance.js";
import { predicadoDocumentalVacacion } from "./accesoVacacion.js";
import fs from "fs";
import path from "path";
import archiver from "archiver";
import { pool } from "../../../db.js";
import { requireAuth, requireFirmante } from "../../../shared/middleware/auth.middleware.js";
import { notifyCargoId } from "../../../shared/utils/sseManager.js";
import { enviarCorreo, formatearFecha } from "../../../shared/utils/email.service.js";
import { reingresarSaldoSiYaDescontado } from "../../../shared/utils/saldoVacaciones.js";
import { generarPdfVacacionBuffer } from "./vacacionesPdf.controller.js";
import { registrarAuditoria } from "../../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../../shared/constants/auditoria.js";
import { verificarSesionEnTransaccion, responderSesionNoValida } from "../../../shared/autorizacion/sesiones.js";

const router = Router();

// UATH (y equivalentes) y admin ven el reporte de TODO el hospital — un
// jefe de área o gerente normal solo debe ver (y ahora descargar en bloque)
// las solicitudes de su propia unidad. Mismo criterio que ya usa
// cronogramaVacaciones.routes.js (tieneAccesoTotal): antes este reporte no
// filtraba por nadie ("para todos" literal en el comentario del Sidebar),
// así que cualquier firmante podía ver y bajar las vacaciones de cualquier
// servidor del hospital con solo entrar a esta pantalla.
//
// 01B.4A (D-06; P4-03, ratificadas): el alcance sale de alcance.js (cargo y
// jefatura VIGENTES de la BD):
//   - ADM, RESP y ASIS y equivalentes: global;
//   - Gerente: SOLO solicitudes propias y aquellas en las que participa en el
//     flujo (jefe_firmante_id, gerente_id o uath_id); sin consulta global ni
//     por unidades aunque figure como jefe superior;
//   - jefe y demás firmantes: propias, participación y, si es jefe, las de
//     sus unidades (P4-03: jefe_id o jefe_superior_id, sin subunidades).
// La unidad de una solicitud es la de la asignación ACTIVA del servidor (la
// única relación que existe; misma regla que antes).
//
// B-01 (política documental ratificada por el PO el 2026-12-16): ese alcance
// es OPERATIVO (qué solicitudes se listan y cuentan). El alcance DOCUMENTAL
// (PDF y archivos firmados) es otro: global, propia o participación, nunca
// por unidad (`predicadoDocumentalVacacion`, accesoVacacion.js). Por eso:
//   - cada fila del reporte lleva `documento_disponible` y solo trae la ruta
//     del archivo firmado si ese acceso existe;
//   - el ZIP incluye solo las solicitudes filtradas CON acceso documental,
//     las mismas cuya descarga individual responde 200.

// El mismo WHERE del reporte (filtros de fecha de solicitud/estado/unidad/
// búsqueda + el scoping por unidad de quien consulta), extraído para que lo
// use también el ZIP masivo de PDFs sin duplicar esta lógica. El ZIP le añade
// el predicado documental (B-01): baja los documentos de las filas en pantalla
// marcadas con `documento_disponible`, ni más ni menos.
function construirFiltrosReporteVacaciones(query, alcance) {
  const { fecha, fecha_desde, fecha_hasta, estado, unidad_organica_id, search, todos } = query;
  const verDia = todos === "false" || todos === "0";

  let where = "WHERE 1=1";
  const values = [];
  let i = 1;

  if (!alcance.global) {
    where += ` AND (vs.servidor_id = ANY($${i}::uuid[])
                    OR vs.jefe_firmante_id = $${i + 1} OR vs.gerente_id = $${i + 1} OR vs.uath_id = $${i + 1}`;
    values.push(alcance.servidoresPropios, alcance.firmanteId);
    i += 2;
    if (!alcance.esGerente) {
      where += ` OR u.id = ANY($${i}::uuid[])`;
      values.push(alcance.unidades);
      i++;
    }
    where += ")";
  }
  if (verDia) {
    const hoy = new Date().toISOString().split("T")[0];
    const desde = fecha_desde || fecha || hoy;
    const hasta = fecha_hasta || fecha_desde || fecha || hoy;
    where += ` AND vs.fecha_solicitud BETWEEN $${i} AND $${i + 1}`;
    values.push(desde, hasta);
    i += 2;
  }
  if (estado === "PENDIENTE") {
    // Agrupa las 3 etapas de pendiente — usado por la tarjeta "Pendientes"
    // del resumen, que no distingue en qué paso del flujo está cada una.
    where += ` AND vs.estado IN ('PENDIENTE_JEFE', 'PENDIENTE_GERENTE', 'PENDIENTE_UATH')`;
  } else if (estado && estado !== "TODOS") {
    where += ` AND vs.estado = $${i}`;
    values.push(estado);
    i++;
  }
  if (unidad_organica_id) {
    where += ` AND u.id = $${i}`;
    values.push(unidad_organica_id);
    i++;
  }
  if (search) {
    where += ` AND (sv.nombres ILIKE $${i} OR sv.numero_identificacion ILIKE $${i})`;
    values.push(`%${search}%`);
    i++;
  }
  return { where, values };
}

// Misma regla que el botón "PDF" de cada fila en el reporte: qué archivo ya
// firmado corresponde a la etapa actual (ver handleDescargarPdf en
// ReporteVacaciones.jsx) — NEGADO no tiene PDF que ofrecer, así que esas
// solicitudes se excluyen del ZIP, igual que no tienen botón en pantalla.
const COLUMNA_POR_ESTADO = {
  PENDIENTE_JEFE: "archivo_solicitante",
  PENDIENTE_GERENTE: "archivo_jefe",
  PENDIENTE_UATH: "archivo_superior",
  APROBADO: "archivo_uath",
};

// Participación propia del firmante: toda solicitud en la que ya participó
// (ya respondió en su paso) o que está esperando su turno ahora mismo, sin
// importar qué pasó después en pasos posteriores — igual que
// bandeja.routes.js (permisos por horas), que no filtra por estado, solo
// por jefe_firmante_id. Es la base FIJA de la bandeja (nunca se quita);
// los filtros de pantalla (estado/unidad/fecha/búsqueda) se agregan encima.
const PARTICIPACION_PROPIA = `(
  (vs.jefe_firmante_id = $1 AND (vs.estado = 'PENDIENTE_JEFE' OR vs.fecha_respuesta_jefe IS NOT NULL)) OR
  (vs.gerente_id = $1 AND (vs.estado = 'PENDIENTE_GERENTE' OR vs.fecha_respuesta_gerente IS NOT NULL)) OR
  (vs.uath_id = $1 AND (vs.estado = 'PENDIENTE_UATH' OR vs.fecha_respuesta_uath IS NOT NULL))
)`;

// GET /api/permisos/bandeja-vacaciones?estado=&unidad_organica_id=&search=&fecha_desde=&fecha_hasta=&page=&limit=
//
// Fase de rendimiento (2026-12-29): antes traía TODA la participación
// histórica del firmante sin paginar ni filtrar en el backend (el filtrado
// y la paginación eran 100% en el cliente, sobre el array completo). Para
// quien pasa por UATH esto crece con cada solicitud de vacaciones del
// hospital que llega a su paso, para siempre. Ahora pagina y filtra en el
// servidor, igual que /reporte-vacaciones.
router.get("/bandeja-vacaciones", requireAuth, requireFirmante, async (req, res) => {
  const { firmante_id } = req.user;
  const { estado, unidad_organica_id, search, fecha_desde, fecha_hasta, page = 1, limit = 20 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);

  try {
    // Resumen: sobre TODA la participación propia, sin los demás filtros de
    // pantalla — así las tarjetas de arriba no cambian al filtrar la lista.
    const resumenResult = await pool.query(
      `SELECT
         CASE WHEN vs.estado LIKE 'PENDIENTE%' THEN 'PENDIENTE' ELSE vs.estado END AS grupo,
         COUNT(*) AS n
       FROM core.vacacion_solicitud vs
       WHERE ${PARTICIPACION_PROPIA}
       GROUP BY grupo`,
      [firmante_id],
    );
    const resumen = { total: 0, PENDIENTE: 0, APROBADO: 0, NEGADO: 0 };
    for (const r of resumenResult.rows) {
      resumen[r.grupo] = parseInt(r.n);
      resumen.total += parseInt(r.n);
    }

    // Unidades para el filtro de pantalla: las de TODA la participación
    // propia (no solo la página actual), para no esconder opciones que
    // existen en páginas que todavía no se cargaron.
    const unidadesResult = await pool.query(
      `SELECT DISTINCT u.id, u.nombre
       FROM core.vacacion_solicitud vs
       JOIN core.servidor sv ON sv.id = vs.servidor_id
       JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
       JOIN core.puesto p ON p.id = ap.puesto_id
       JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
       WHERE ${PARTICIPACION_PROPIA}
       ORDER BY u.nombre`,
      [firmante_id],
    );

    const values = [firmante_id];
    let where = `WHERE ${PARTICIPACION_PROPIA}`;
    let i = 2;
    if (estado === "PENDIENTE") {
      where += ` AND vs.estado LIKE 'PENDIENTE%'`;
    } else if (estado && estado !== "TODOS") {
      where += ` AND vs.estado = $${i}`;
      values.push(estado);
      i++;
    }
    if (fecha_desde && fecha_hasta) {
      where += ` AND vs.fecha_solicitud BETWEEN $${i} AND $${i + 1}`;
      values.push(fecha_desde, fecha_hasta);
      i += 2;
    }
    if (unidad_organica_id) {
      where += ` AND u.id = $${i}`;
      values.push(unidad_organica_id);
      i++;
    }
    if (search) {
      where += ` AND (sv.nombres ILIKE $${i} OR sv.numero_identificacion ILIKE $${i})`;
      values.push(`%${search}%`);
      i++;
    }

    const countResult = await pool.query(
      `SELECT COUNT(*) AS total
       FROM core.vacacion_solicitud vs
       JOIN core.servidor sv ON sv.id = vs.servidor_id
       JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
       JOIN core.puesto p ON p.id = ap.puesto_id
       JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
       ${where}`,
      values,
    );
    const total = parseInt(countResult.rows[0].total);
    const limite = parseInt(limit);

    const { rows } = await pool.query(
      `SELECT
         vs.id, vs.tipo, vs.dias_solicitados, vs.estado, vs.created_at,
         vs.archivo_solicitante, vs.archivo_jefe, vs.archivo_superior, vs.archivo_uath,
         vs.observacion_jefe, vs.observacion_gerente, vs.observacion_uath,
         (
           (vs.jefe_firmante_id = $1 AND vs.estado = 'PENDIENTE_JEFE') OR
           (vs.gerente_id = $1 AND vs.estado = 'PENDIENTE_GERENTE') OR
           (vs.uath_id = $1 AND vs.estado = 'PENDIENTE_UATH')
         ) AS es_mi_turno,
         TO_CHAR(vs.fecha_solicitud, 'YYYY-MM-DD') AS fecha_solicitud,
         TO_CHAR(vs.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
         TO_CHAR(vs.fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
         sv.nombres AS servidor_nombre,
         sv.numero_identificacion AS cedula,
         u.id AS unidad_organica_id,
         u.nombre AS unidad_organica
       FROM core.vacacion_solicitud vs
       JOIN core.servidor sv ON sv.id = vs.servidor_id
       JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
       JOIN core.puesto p ON p.id = ap.puesto_id
       JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
       ${where}
       ORDER BY
         CASE WHEN vs.estado IN ('PENDIENTE_JEFE', 'PENDIENTE_GERENTE', 'PENDIENTE_UATH') THEN 1 ELSE 2 END,
         vs.created_at DESC
       LIMIT $${i} OFFSET $${i + 1}`,
      [...values, limite, offset],
    );

    return res.json({
      data: rows,
      resumen,
      unidades: unidadesResult.rows,
      total,
      page: parseInt(page),
      limit: limite,
      totalPages: Math.max(1, Math.ceil(total / limite)),
    });
  } catch (err) {
    console.error("Error obteniendo bandeja:", err);
    return res.status(500).json({ message: "Error obteniendo bandeja" });
  }
});

// GET /api/permisos/reporte-vacaciones
router.get("/reporte-vacaciones", requireAuth, requireFirmante, async (req, res) => {
  const { page = 1, limit = 10 } = req.query;

  // A diferencia del reporte de permisos, aquí "todos" es el modo por
  // defecto: una solicitud de vacaciones no es algo que se revise "por
  // día" como un permiso puntual, así que solo se filtra por fecha de
  // solicitud (no por el período de vacación, que ya se ve en la columna
  // "Período") si el usuario explícitamente pide ver un rango de días en
  // que se hicieron las solicitudes. `fecha` se mantiene por compatibilidad
  // (filtro de un solo día); si viene `fecha_desde`/`fecha_hasta` se usa
  // como rango, y si solo viene una punta se usa como día único.
  // (ver construirFiltrosReporteVacaciones)
  const offset = (parseInt(page) - 1) * parseInt(limit);

  try {
    const alcance = await perfilDeAlcance(pool, req.user);
    const { where, values } = construirFiltrosReporteVacaciones(req.query, alcance);

    const countResult = await pool.query(
      `
      SELECT COUNT(*) AS total
      FROM core.vacacion_solicitud vs
      JOIN core.servidor sv ON sv.id = vs.servidor_id
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      ${where}
    `,
      values,
    );
    const total = parseInt(countResult.rows[0].total);

    const resumenResult = await pool.query(
      `
      SELECT
        CASE WHEN vs.estado LIKE 'PENDIENTE%' THEN 'PENDIENTE' ELSE vs.estado END AS grupo,
        COUNT(*) AS n
      FROM core.vacacion_solicitud vs
      JOIN core.servidor sv ON sv.id = vs.servidor_id
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      ${where}
      GROUP BY grupo
    `,
      values,
    );
    const resumen = { PENDIENTE: 0, APROBADO: 0, NEGADO: 0 };
    for (const r of resumenResult.rows) {
      resumen[r.grupo] = parseInt(r.n);
    }

    // B-01: la marca documental y la ruta del archivo firmado salen del mismo
    // predicado que las descargas individuales y el ZIP.
    const valoresFilas = [...values];
    const p = parametros(valoresFilas);
    const documental = predicadoDocumentalVacacion(alcance, p);
    const limite = p(parseInt(limit));
    const desplazamiento = p(offset);
    const { rows } = await pool.query(`
      SELECT
        vs.id, vs.tipo, vs.dias_solicitados, vs.estado,
        (${documental}) AS documento_disponible,
        CASE WHEN ${documental} THEN vs.archivo_uath END AS archivo_uath,
        TO_CHAR(vs.fecha_solicitud, 'YYYY-MM-DD') AS fecha_solicitud,
        TO_CHAR(vs.fecha_inicio, 'YYYY-MM-DD') AS fecha_inicio,
        TO_CHAR(vs.fecha_fin, 'YYYY-MM-DD') AS fecha_fin,
        sv.nombres AS servidor_nombre,
        sv.numero_identificacion AS cedula,
        u.nombre AS unidad_organica,
        fj.nombre AS jefe_nombre,
        COALESCE(vs.observacion_jefe, vs.observacion_gerente, vs.observacion_uath) AS observacion
      FROM core.vacacion_solicitud vs
      JOIN core.servidor sv ON sv.id = vs.servidor_id
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      LEFT JOIN core.firmante fj ON fj.id = vs.jefe_firmante_id
      ${where}
      ORDER BY vs.created_at DESC
      LIMIT ${limite} OFFSET ${desplazamiento}
    `, valoresFilas);

    return res.json({
      data: rows,
      total,
      resumen,
      page: parseInt(page),
      limit: parseInt(limit),
      totalPages: Math.max(1, Math.ceil(total / parseInt(limit))),
    });
  } catch (err) {
    console.error("Error obteniendo reporte:", err);
    return res.status(500).json({ message: "Error obteniendo reporte" });
  }
});

// GET /api/permisos/reporte-vacaciones/zip
//
// Descarga de una sola vez, en un .zip, el PDF de cada solicitud que
// cumple los MISMOS filtros que el reporte en pantalla (sin paginar, igual
// que "Exportar Excel") Y a cuyo documento tiene acceso quien la pide
// (B-01: predicado documental común con la descarga individual) — evita que el navegador tenga que disparar un
// request por fila. Si el filtro dice "todos los estados", el zip trae
// TODOS los estados, incluido NEGADO (a diferencia del botón individual
// por fila, que no ofrece PDF para NEGADO): por cada solicitud se arma el
// archivo ya firmado de la última etapa (jefe/superior/uath) cuando existe,
// y si no (etapa sin firma aún, o NEGADO, que no tiene columna de archivo
// propia) se usa el PDF simple generado al vuelo, igual que el fallback
// del botón individual.
router.get("/reporte-vacaciones/zip", requireAuth, requireFirmante, async (req, res) => {
  try {
    const alcance = await perfilDeAlcance(pool, req.user);
    const { where, values } = construirFiltrosReporteVacaciones(req.query, alcance);
    const documental = predicadoDocumentalVacacion(alcance, parametros(values));

    const { rows } = await pool.query(
      `
      SELECT
        vs.id, vs.estado,
        vs.archivo_solicitante, vs.archivo_jefe, vs.archivo_superior, vs.archivo_uath,
        sv.nombres AS servidor_nombre,
        sv.numero_identificacion AS cedula
      FROM core.vacacion_solicitud vs
      JOIN core.servidor sv ON sv.id = vs.servidor_id
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      ${where} AND ${documental}
      ORDER BY vs.created_at DESC
      `,
      values,
    );

    if (!rows.length) {
      return res.status(404).json({
        message: "No hay documentos disponibles para los filtros aplicados",
      });
    }

    const uploadsBase = path.resolve(process.env.UPLOADS_DIR || "uploads");
    const limpiarNombre = (texto = "") =>
      texto.toString().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="vacaciones_pdfs_${new Date().toISOString().split("T")[0]}.zip"`,
    );

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (err) => {
      console.error("Error armando el zip de vacaciones:", err);
      // Los headers ya se enviaron (es un stream) — no se puede mandar un
      // JSON de error a esta altura, solo cortar la conexión.
      res.destroy();
    });
    archive.pipe(res);

    for (const sol of rows) {
      const col = COLUMNA_POR_ESTADO[sol.estado];
      let buffer = null;

      const archivo = col ? sol[col] : null;
      if (archivo) {
        const filePath = path.join(uploadsBase, archivo.replace("/uploads/", ""));
        if (fs.existsSync(filePath)) {
          buffer = fs.readFileSync(filePath);
        }
      }

      if (!buffer) {
        try {
          buffer = await generarPdfVacacionBuffer(sol.id);
        } catch (err) {
          console.error(`No se pudo generar el PDF de la solicitud ${sol.id}:`, err);
          continue; // una solicitud con error no debe tumbar todo el zip
        }
      }

      const nombreArchivo = `${String(sol.id).padStart(4, "0")}_${limpiarNombre(sol.cedula)}_${limpiarNombre(sol.servidor_nombre)}.pdf`;
      archive.append(buffer, { name: nombreArchivo });
    }

    await archive.finalize();
  } catch (err) {
    console.error("Error generando el zip de vacaciones:", err);
    if (!res.headersSent) {
      return res.status(500).json({ message: "Error generando el zip de PDFs" });
    }
    res.destroy();
  }
});

// PUT /api/permisos/:id/responder-vacacion
router.put("/:id/responder-vacacion", requireAuth, requireFirmante, async (req, res) => {
  const { id } = req.params;
  const { aprobado, observacion } = req.body;
  const { firmante_id, nombre: firmante_nombre } = req.user;

  if (aprobado) {
    return res.status(400).json({
      message:
        "La aprobación de vacaciones se realiza firmando la solicitud con tu certificado digital.",
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 01B.3 (CA-2): sesión del actor revalidada bajo bloqueo (cuenta → sesión → solicitud).
    await verificarSesionEnTransaccion(client, req);

    const solicitudR = await client.query(`SELECT * FROM core.vacacion_solicitud WHERE id = $1 FOR UPDATE`, [id]);

    if (!solicitudR.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Solicitud no encontrada" });
    }

    const solicitud = solicitudR.rows[0];
    const esJefe = solicitud.jefe_firmante_id === firmante_id && solicitud.estado === "PENDIENTE_JEFE";
    const esGerente = solicitud.gerente_id === firmante_id && solicitud.estado === "PENDIENTE_GERENTE";
    const esUath = solicitud.uath_id === firmante_id && solicitud.estado === "PENDIENTE_UATH";

    if (!esJefe && !esGerente && !esUath) {
      await client.query("ROLLBACK");
      return res.status(403).json({ message: "No autorizado para responder esta solicitud" });
    }

    if (esGerente && solicitud.jefe_firmante_id === firmante_id) {
      await client.query("ROLLBACK");
      return res.status(403).json({ message: "No puedes aprobar en dos pasos del mismo flujo" });
    }

    await client.query(`
      UPDATE core.vacacion_solicitud
      SET estado = 'NEGADO',
          observacion_jefe = CASE WHEN $2 THEN $3 ELSE observacion_jefe END,
          observacion_gerente = CASE WHEN $4 THEN $3 ELSE observacion_gerente END,
          observacion_uath = CASE WHEN $5 THEN $3 ELSE observacion_uath END,
          fecha_respuesta_jefe = CASE WHEN $2 THEN NOW() ELSE fecha_respuesta_jefe END,
          fecha_respuesta_gerente = CASE WHEN $4 THEN NOW() ELSE fecha_respuesta_gerente END,
          fecha_respuesta_uath = CASE WHEN $5 THEN NOW() ELSE fecha_respuesta_uath END
      WHERE id = $1
    `, [id, esJefe, observacion || null, esGerente, esUath]);

    // Si el jefe inmediato ya había aprobado (negado en la etapa de
    // gerente o UATH), ya se le había descontado el saldo a este
    // servidor — sin esto, la vacación queda NEGADA pero las horas
    // siguen "gastadas" para siempre, lo que hasta ahora obligaba a
    // corregirlo a mano por base de datos. Reingresa las mismas horas
    // dentro de esta misma transacción (no se toca si negó el propio
    // jefe: ahí nunca se había descontado nada).
    const etapa = esGerente ? "del jefe superior" : esUath ? "de UATH" : "";
    await reingresarSaldoSiYaDescontado(client, solicitud, {
      creadoPor: firmante_id,
      descripcion: `Vacación #${id} negada en la etapa ${etapa} tras la aprobación del jefe inmediato — se reingresan las horas ya descontadas`,
    });

    const etapaAuditoria = esJefe ? "jefe inmediato" : esGerente ? "jefe superior" : "UATH";
    await registrarAuditoria(client, {
      accion: ACCION_AUDITORIA.VACACION_NEGADA,
      firmanteId: firmante_id,
      servidorAfectadoId: solicitud.servidor_id,
      recursoTipo: "vacacion_solicitud",
      recursoId: id,
      detalle: { etapa: etapaAuditoria, observacion: observacion || null },
      descripcion: `Negó la vacación #${id} en la etapa de ${etapaAuditoria}`,
    });

    await client.query("COMMIT");

    const firmanteVinculadoR = await pool.query(`
      SELECT f.id AS firmante_id
      FROM core.firmante f
      JOIN core.servidor sv ON sv.numero_identificacion = f.numero_identificacion
      WHERE sv.id = $1 LIMIT 1
    `, [solicitud.servidor_id]);

    const firmanteVinculado = firmanteVinculadoR.rows[0]?.firmante_id || null;

    // Notificación persistente (igual que el camino APROBADO en
    // vac-firmas.routes.js) — antes solo se emitía el push SSE, que se
    // pierde si el servidor no está conectado en ese instante: quedaba sin
    // registro alguno de que su solicitud fue negada.
    if (firmanteVinculado) {
      await pool.query(
        `INSERT INTO core.notificacion_permiso (vacacion_solicitud_id, firmante_id, tipo) VALUES ($1, $2, 'NEGADO')`,
        [id, firmanteVinculado],
      );
      notifyCargoId(`permiso-firmante-${firmanteVinculado}`, {
        tipo: "NEGADO",
        vacacion_id: id,
        mensaje: "Tu solicitud de vacaciones fue negada",
        es_vacacion: true,
      });
    } else {
      await pool.query(
        `INSERT INTO core.notificacion_permiso (vacacion_solicitud_id, servidor_id, tipo) VALUES ($1, $2, 'NEGADO')`,
        [id, solicitud.servidor_id],
      );
      notifyCargoId(`permiso-servidor-${solicitud.servidor_id}`, {
        tipo: "NEGADO",
        vacacion_id: id,
        mensaje: "Tu solicitud de vacaciones fue negada",
        es_vacacion: true,
      });
    }

    // ← Correo al servidor (antes este camino no enviaba ninguno)
    const svEmailR = await pool.query(
      `
    SELECT sv.nombres, sv.email, sv.numero_identificacion, u.nombre AS unidad_organica
    FROM core.servidor sv
    LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
    LEFT JOIN core.puesto p ON p.id = ap.puesto_id
    LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
    WHERE sv.id = $1
  `,
      [solicitud.servidor_id],
    );

    if (svEmailR.rows[0]?.email) {
      await enviarCorreo(svEmailR.rows[0].email, "solicitudNegada", {
        servidor_nombre: svEmailR.rows[0].nombres,
        tipo: solicitud.tipo === "VACACION_PROGRAMADA" ? "Vacación Programada" : "Permiso con Cargo",
        unidad: svEmailR.rows[0]?.unidad_organica || "",
        periodo: `${formatearFecha(solicitud.fecha_inicio)} → ${formatearFecha(solicitud.fecha_fin)}`,
        observacion: observacion || "",
        negado_por: firmante_nombre || "",
      });
    }

    return res.json({ message: "Solicitud procesada correctamente" });
  } catch (err) {
    await client.query("ROLLBACK");
    if (responderSesionNoValida(err, res)) return;
    console.error("Error procesando solicitud de vacaciones:", err);
    return res.status(500).json({ message: "Error procesando solicitud" });
  } finally {
    client.release();
  }
});

export default router;
