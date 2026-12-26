import { Router } from "express";
import {
  requireAuth,
  requireFirmante,
} from "../../../shared/middleware/auth.middleware.js";
import {
  listarFirmasAccion,
  firmaPendienteAccion,
} from "./firmas.controller.js";
import { firmarPdfAccionConP12 } from "../../../shared/utils/firmarPdf.service.js";
import { esPkcs12 } from "../../../shared/utils/formatoPkcs12.js";
import { conManejoErrorMulter } from "../../../shared/middleware/manejarErrorMulter.middleware.js";
import { cedulaDeUsuario } from "../../../shared/utils/certificadoFirma.js";
import { generarPdfAccionBuffer } from "../accionesPdf.controller.js";
import { requireAccesoAccionRecurso } from "../acciones.routes.js";
import { avisoNotificacionFirma } from "./firmaNotificacion.controller.js";
import multer from "multer";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { pool } from "../../../db.js";
import { notifyCargoId, notifyServidorId } from "../../../shared/utils/sseManager.js";
import { cargoIdsEquivalentes } from "../../../shared/constants/cargos.js";
import { resolverServidorPropio } from "../../../shared/utils/resolverServidorPropio.js";
import { notificarRecepcionPendiente } from "../../../shared/utils/notificarRecepcion.js";
import {
  obtenerCodigoRegimen,
  firmaEsObligatoria,
} from "../../../shared/utils/regimenLaboral.js";
import {
  versionAccion,
  publicarFirma,
  esReintentableBd,
  firmaPreviaPendiente,
  cuerpoFirmaFueraDeOrden,
} from "./publicacionFirma.js";
import { RespuestaControlada } from "../../../shared/autorizacion/jerarquiaCuentas.js";
import { verificarSesionEnTransaccion, responderSesionNoValida } from "../../../shared/autorizacion/sesiones.js";
import {
  descartarNoPublicado,
  nombreUnico,
  confirmarTransaccion,
  responderResultadoIncierto,
} from "../../../shared/utils/publicacionArchivos.js";
import { actorDe, registrarAuditoria } from "../../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../../shared/constants/auditoria.js";

const router = Router();
// 01B.4B (D-07, SEC-10): las firmas de una acción, con el mismo acceso que la
// acción; ajena o inexistente → 404 uniforme (P4-05). El alcance por unidad y
// participación (D-06) llega con 01B.4A a través de la regla común.
router.get("/acciones/:accionId", requireAuth, requireAccesoAccionRecurso, listarFirmasAccion);
router.get("/acciones/:accionId/pendiente", requireAuth, requireAccesoAccionRecurso, firmaPendienteAccion);

//RUTAS NUEVAS (certificado p12)
// El certificado propio aplica tanto a firmantes institucionales
// (core.firmante) como, desde la firma de recepción, a servidores
// (core.servidor) — mismas columnas p12_path/p12_activo en ambas tablas.
// tabla/columna id según quién esté autenticado, sin bifurcar el resto
// de la lógica (multer, validaciones, mensajes) que ya estaba probada.
const tablaCertificado = (req) =>
  req.user.tipo_usuario === "SERVIDOR"
    ? { tabla: "core.servidor", id: req.user.servidor_id }
    : { tabla: "core.firmante", id: req.user.firmante_id };

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.resolve(
      process.env.UPLOADS_DIR || "uploads",
      "certificados",
    );
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  // 01B.3 (CA-2, F-01.1): la subida se escribe con un nombre temporal
  // (`<id>.subida-<uuid>.p12`) en el directorio protegido (certificados/,
  // .p12). Solo dentro de la transacción, con la cuenta bloqueada y la sesión
  // revalidada, pasa a ser una VERSIÓN inmutable `<id>.v-<uuid>.p12`, que
  // nadie usa hasta que el COMMIT la convierte en la referencia vigente.
  filename: (req, file, cb) => {
    const { id } = tablaCertificado(req);
    cb(null, `${id}.subida-${crypto.randomUUID()}.p12`);
  },
});

// N-15: un .p12 ocupa unos pocos KB; 1 MB deja margen para cadenas largas.
const TAMANO_MAXIMO_P12 = 1024 * 1024;

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith(".p12")) {
      return cb(new Error("Solo se permiten archivos .p12"));
    }
    cb(null, true);
  },
  limits: { fileSize: TAMANO_MAXIMO_P12, files: 1 },
});

// Temporales de subida (`<id>.subida-<uuid>.p12`) con más antigüedad que
// esta se consideran restos de una subida interrumpida (p. ej. reinicio del
// proceso): nunca están referenciados por la BD. Supuesto operativo: una
// petición en curso no mantiene su temporal durante tanto tiempo.
const ANTIGUEDAD_TEMPORAL_MS = 60 * 60 * 1000;

function limpiarTemporalesAntiguos(dir, id, propio) {
  const prefijo = `${id}.subida-`;
  let nombres = [];
  try {
    nombres = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of nombres) {
    if (!n.startsWith(prefijo) || !n.endsWith(".p12")) continue;
    const ruta = path.join(dir, n);
    if (ruta === propio) continue;
    try {
      if (Date.now() - fs.statSync(ruta).mtimeMs > ANTIGUEDAD_TEMPORAL_MS) descartarNoPublicado(ruta);
    } catch {
      /* desaparecido entretanto */
    }
  }
}

// 01B.3 (F-01.1) — Certificados VERSIONADOS. Cada carga crea un archivo nuevo
// e inmutable `<id>.v-<uuid>.p12`; nunca se escribe sobre un archivo que una
// fila confirmada referencie. La referencia vigente es solo `p12_path`
// confirmado, y todos los consumidores de firma resuelven el archivo a partir
// de él, así que una versión no confirmada no es visible para la firma.
// Compatibilidad: las filas con el nombre fijo anterior (`<id>.p12`) siguen
// siendo válidas; ese archivo se trata como una versión más del titular.
const nombreVersion = (id) => `${id}.v-${crypto.randomUUID()}.p12`;
const rutaPublica = (uploadsBase, archivo) =>
  `/uploads/${path.relative(uploadsBase, archivo).replaceAll("\\", "/")}`;

/** Archivos de certificado del titular: sus versiones y el nombre fijo anterior. */
function versionesDelTitular(dir, id) {
  let nombres = [];
  try {
    nombres = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return nombres
    .filter((n) => n === `${id}.p12` || (n.startsWith(`${id}.v-`) && n.endsWith(".p12")))
    .map((n) => path.join(dir, n));
}

/**
 * Retira los archivos indicados que NINGUNA fila (firmante ni servidor)
 * referencia. Si la consulta falla, no retira nada (se conserva el material).
 */
async function retirarSinReferencia(db, uploadsBase, archivos) {
  if (!archivos.length) return;
  const rutas = archivos.map((a) => rutaPublica(uploadsBase, a));
  const { rows } = await db.query(
    `SELECT p12_path FROM core.firmante WHERE p12_path = ANY($1::text[])
     UNION SELECT p12_path FROM core.servidor WHERE p12_path = ANY($1::text[])`,
    [rutas],
  );
  const referenciadas = new Set(rows.map((r) => r.p12_path));
  archivos.forEach((a, i) => {
    if (!referenciadas.has(rutas[i])) descartarNoPublicado(a);
  });
}

// POST /api/firmas/subir-p12
// 01B.3 (F-01.1) — Publicación versionada del certificado:
//   1. Transacción: cuenta del titular FOR NO KEY UPDATE (serializa las
//      cargas de la misma cuenta; orden cuenta → sesión), que devuelve la
//      referencia vigente CONFIRMADA; sesión revalidada.
//   2. Conciliación bajo bloqueo: las versiones del titular distintas de la
//      vigente y sin ninguna referencia son restos de cargas fallidas, de
//      resultado incierto ya resuelto o interrumpidas, y se retiran. Con la
//      cuenta bloqueada ninguna otra carga puede estar creando una versión.
//   3. El temporal pasa a ser una versión nueva (renombrado a un nombre único
//      en el mismo directorio) y el UPDATE la referencia.
//   4. COMMIT confirmado → la versión anterior se retira si nadie la
//      referencia (equivale a la sustitución previa a 01B.3).
//      Fallo antes del COMMIT → ROLLBACK y se descarta solo la versión nueva:
//      el vigente no se tocó en ningún momento.
//      COMMIT incierto → no se borra nada: la versión que la BD referencie,
//      sea cual sea, existe en disco; 500 RESULTADO_INCIERTO. La siguiente
//      carga concilia el resto (paso 2).
// No es atómico entre disco y BD; la garantía es que la firma solo puede usar
// una versión que la BD confirmó como vigente (§0c del informe).
router.post(
  "/subir-p12",
  requireAuth,
  conManejoErrorMulter(upload.single("file")),
  async (req, res) => {
    const { tabla, id } = tablaCertificado(req);
    const temporal = req.file?.path ?? null;
    if (!id) {
      descartarNoPublicado(temporal);
      return res.status(403).json({ message: "Usuario no reconocido" });
    }
    if (!req.file)
      return res.status(400).json({ message: "Archivo .p12 requerido" });
    if (!esPkcs12(fs.readFileSync(temporal))) {
      descartarNoPublicado(temporal);
      return res.status(400).json({ message: "El archivo no es un certificado .p12 válido" });
    }

    const uploadsBase = path.resolve(process.env.UPLOADS_DIR || "uploads");
    const dir = path.dirname(temporal);

    let client = null;
    let version = null; // ruta de la versión nueva, una vez creada
    let anterior = null; // archivo de la versión vigente antes de la carga
    let enCommit = false;
    let incierto = false; // COMMIT fallido: la conexión no vuelve al pool
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const cuenta = await client.query(
        `SELECT p12_path FROM ${tabla} WHERE id = $1 FOR NO KEY UPDATE`,
        [id],
      );
      await verificarSesionEnTransaccion(client, req);
      const vigente = cuenta.rows[0]?.p12_path ?? null;
      const propias = versionesDelTitular(dir, id);
      anterior = propias.find((a) => rutaPublica(uploadsBase, a) === vigente) ?? null;

      limpiarTemporalesAntiguos(dir, id, temporal);
      await retirarSinReferencia(client, uploadsBase, propias.filter((a) => a !== anterior));

      const nueva = path.join(dir, nombreVersion(id));
      fs.renameSync(temporal, nueva);
      version = nueva;
      const p12Path = rutaPublica(uploadsBase, version);
      await client.query(
        `UPDATE ${tabla} SET p12_path = $1, p12_activo = true WHERE id = $2`,
        [p12Path, id],
      );
      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.CERTIFICADO_REGISTRADO,
        ...actorDe(req),
        recursoTipo: "certificado",
        recursoId: id,
        detalle: { reemplaza_anterior: vigente !== null },
        descripcion: vigente ? "Certificado de firma reemplazado" : "Certificado de firma registrado",
      });
      enCommit = true;
      await confirmarTransaccion(client);
      if (anterior) {
        // Fuera de la transacción: una versión sustituida nunca vuelve a ser
        // referenciada, así que basta comprobar que nadie la referencia.
        await retirarSinReferencia(pool, uploadsBase, [anterior]).catch((e) =>
          console.error("No se pudo retirar la versión anterior del certificado; se conserva:", e?.code),
        );
      }
      return res.json({
        message: "Certificado subido correctamente",
        p12_path: p12Path,
      });
    } catch (err) {
      if (enCommit) {
        incierto = true;
        console.error(
          "Resultado incierto al registrar el certificado; se conservan la versión nueva y la anterior:",
          err?.code,
          path.basename(version),
        );
        return responderResultadoIncierto(
          res,
          "No se pudo confirmar si el certificado quedó registrado. El certificado anterior se conservó; vuelva a subir el certificado para asegurarse.",
        );
      }
      // Fallo seguro (antes del COMMIT): la versión nueva nunca fue vigente.
      if (client) await client.query("ROLLBACK").catch(() => {});
      descartarNoPublicado(version ?? temporal);
      if (responderSesionNoValida(err, res)) return;
      console.error("Error guardando certificado:", err);
      return res
        .status(500)
        .json({ message: "Error guardando certificado" });
    } finally {
      client?.release(incierto || undefined);
    }
  },
);

// GET /api/firmas/mi-certificado
router.get("/mi-certificado", requireAuth, async (req, res) => {
  const { tabla, id } = tablaCertificado(req);
  if (!id) return res.status(403).json({ message: "Usuario no reconocido" });
  try {
    const { rows } = await pool.query(
      `SELECT p12_path, p12_activo FROM ${tabla} WHERE id = $1`,
      [id],
    );
    // El régimen laboral (LOSEP/Servicio Civil Público obligatorio, el
    // resto opcional) vive en el puesto del SERVIDOR, no del firmante —
    // resolverServidorPropio cruza por cédula cuando quien consulta es un
    // firmante. Mismo criterio que usan las rutas de solicitar vacación.
    const { servidorId } = await resolverServidorPropio(req);
    const codigoRegimen = await obtenerCodigoRegimen(servidorId);
    return res.json({
      tiene_certificado: !!rows[0]?.p12_path,
      p12_activo: rows[0]?.p12_activo || false,
      firma_obligatoria: firmaEsObligatoria(codigoRegimen),
    });
  } catch (err) {
    console.error("Error obteniendo certificado:", err);
    return res.status(500).json({ message: "Error" });
  }
});

// POST /api/firmas/acciones/:accionId/firmar
router.post(
  "/acciones/:accionId/firmar",
  requireAuth,
  requireFirmante,
  async (req, res) => {
    const { accionId } = req.params;
    const { firmante_id, cargo_id } = req.user;
    const { password } = req.body;

    if (!password)
      return res
        .status(400)
        .json({ message: "Contraseña del token requerida" });

    try {
      // 1. Obtener la firma pendiente del firmante actual
      const firmaR = await pool.query(
        `
      SELECT af.*, taf.rol_firma, taf.orden
      FROM core.accion_firma af
      JOIN core.tipo_accion_firma taf ON taf.tipo_accion_id = (
        SELECT tipo_accion_id FROM core.accion_personal WHERE id = $1
      ) AND taf.rol_firma = af.rol_firma AND taf.orden = af.orden
      WHERE af.accion_id = $1
        AND af.cargo_id = ANY($2)
        AND af.estado = 'PENDIENTE'
      ORDER BY af.orden ASC
      LIMIT 1
    `,
        [accionId, cargoIdsEquivalentes(cargo_id)],
      );

      if (!firmaR.rows.length)
        return res
          .status(404)
          .json({ message: "No tienes una firma pendiente en esta acción" });

      const firma = firmaR.rows[0];

      // N-04: la cadena se firma en orden. publicarFirma lo vuelve a comprobar
      // con la acción bloqueada; aquí se evita generar y firmar en vano.
      const previa = await firmaPreviaPendiente(pool, accionId, firma.orden);
      if (previa) return res.status(409).json(cuerpoFirmaFueraDeOrden(previa));

      const rolFirma = firma.rol_firma.toLowerCase();

      // B2-01: versión de la acción ANTES de leer sus datos o documentos; la
      // publicación (paso 8) solo procede si sigue siendo la misma.
      const version = await versionAccion(pool, accionId);
      if (!version)
        return res.status(404).json({ message: "Acción no encontrada" });

      // 2. Mapear rol a posición y columna
      const rolMap = {
        elabora: { posicion: "elabora", columna: "archivo_elabora" },
        registra_controla: {
          posicion: "registra_controla",
          columna: "archivo_registra",
        },
        revisa: { posicion: "revisa", columna: "archivo_revisa" },
        aprueba_th: { posicion: "aprueba_th", columna: "archivo_aprueba_th" },
        aprueba_autoridad: {
          posicion: "aprueba_autoridad",
          columna: "archivo_aprueba_autoridad",
        },
      };

      const mapeo = rolMap[rolFirma];
      if (!mapeo)
        return res
          .status(400)
          .json({ message: `Rol desconocido: ${rolFirma}` });

      // 3. Verificar que tiene p12
      const p12R = await pool.query(
        `SELECT p12_path, p12_activo FROM core.firmante WHERE id = $1`,
        [firmante_id],
      );
      if (!p12R.rows[0]?.p12_path || !p12R.rows[0]?.p12_activo)
        return res.status(400).json({
          message:
            "No tienes un certificado digital registrado. Ve a Configuración > Mi Certificado",
        });

      const p12FullPath = path.resolve(
        process.env.UPLOADS_DIR || "uploads",
        p12R.rows[0].p12_path.replace("/uploads/", ""),
      );

      // 4. Obtener datos del firmante
      const firmanteR = await pool.query(
        `
      SELECT f.nombre, c.nombre AS cargo
      FROM core.firmante f
      JOIN core.cargo c ON c.id = f.cargo_id
      WHERE f.id = $1
    `,
        [firmante_id],
      );

      const { nombre, cargo } = firmanteR.rows[0];

      // 5. Obtener PDF base — tomar el último archivo firmado disponible
      const accionR = await pool.query(
        `
      SELECT archivo_elabora, archivo_registra, archivo_revisa,
             archivo_aprueba_th, archivo_aprueba_autoridad
      FROM core.accion_personal WHERE id = $1
    `,
        [accionId],
      );

      // B2-01: la acción pudo eliminarse mientras tanto (antes: 500).
      if (!accionR.rows.length)
        return res.status(404).json({ message: "Acción no encontrada" });
      const accion = accionR.rows[0];
      const uploadsBase = path.resolve(process.env.UPLOADS_DIR || "uploads");

      // Tomar el PDF del paso anterior como base
      const ordenArchivos = [
        accion.archivo_aprueba_th,
        accion.archivo_revisa,
        accion.archivo_registra,
        accion.archivo_elabora,
      ];

      let pdfBuffer;
      const archivoBase = ordenArchivos.find((a) => !!a);

      if (archivoBase) {
        const filePath = path.resolve(
          uploadsBase,
          archivoBase.replace("/uploads/", ""),
        );
        pdfBuffer = fs.readFileSync(filePath);
      } else {
        // Primer paso — generar PDF base
        pdfBuffer = await generarPdfAccionBuffer(accionId, firmante_id);
      }

      // 6. Firmar con p12
      let signedPdf;
      try {
        signedPdf = await firmarPdfAccionConP12({
          pdfInputBuffer: pdfBuffer,
          p12Path: p12FullPath,
          p12Password: password,
          cedulaTitular: await cedulaDeUsuario(req.user),
          firmante: nombre,
          cargo,
          posicion: mapeo.posicion,
        });
      } catch (err) {
        if (err.tipoFirma === "contrasena_incorrecta")
          return res
            .status(400)
            .json({ message: "Contraseña del token incorrecta" });
        if (err.tipoFirma === "certificado_invalido")
          return res.status(400).json({
            message:
              err.mensajeUsuario ?? "Tu certificado digital (.p12) parece estar dañado o no es válido. Vuelve a subirlo en Mi Certificado.",
          });
        if (err.tipoFirma === "certificado_no_encontrado")
          return res.status(400).json({
            message:
              "No se encontró tu certificado digital en el servidor. Vuelve a subirlo en Mi Certificado.",
          });
        throw err;
      }

      // 7. Guardar PDF firmado
      const codigoR = await pool.query(
        `SELECT codigo_elaboracion FROM core.accion_personal WHERE id = $1`,
        [accionId],
      );
      const codigo = codigoR.rows[0]?.codigo_elaboracion || accionId;
      const dir = path.resolve(
        uploadsBase,
        "acciones",
        codigo,
        "firmas",
        rolFirma,
      );
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // B2-01: nombre único y escritura exclusiva ("wx"). Antes, dos firmas en
      // el mismo milisegundo compartían ruta y una sobrescribía el documento
      // de la otra; con el descarte de documentos no publicados, eso podía
      // borrar el documento ya publicado. Nunca se sobrescribe un archivo.
      const filename = `firmado_${Date.now()}_${crypto.randomUUID()}.pdf`;
      const filePath = path.join(dir, filename);
      fs.writeFileSync(filePath, signedPdf, { flag: "wx" });
      const archivoPath = `/uploads/${path.relative(uploadsBase, filePath).replaceAll("\\", "/")}`;

      // 8–9. Publicar (B2-01, publicacionFirma.js): en UNA transacción con la
      // acción y la firma bloqueadas, comprobar que la firma sigue PENDIENTE y
      // que la acción no cambió desde que se tomó su versión; registrar el
      // archivo, la firma y el estado (mismo cálculo que antes: el paso
      // RECIBIDO no cuenta, ver /firmar-recepcion). Si no procede, nada se
      // registra y el documento no publicado se descarta.
      let estadoFinal;
      try {
        estadoFinal = await publicarFirma({
          accionId,
          firmaId: firma.id,
          firmanteId: firmante_id,
          columna: mapeo.columna,
          archivoPath,
          version,
          req,
        });
      } catch (err) {
        if (!err?.commitIncierto) descartarNoPublicado(filePath);
        if (err instanceof RespuestaControlada)
          return res.status(err.status).json(err.cuerpo);
        if (esReintentableBd(err))
          return res.status(409).json({
            message:
              "Operación en conflicto con otra concurrente; no se registró la firma. Reintente.",
            reintentable: true,
          });
        throw err;
      }

      // 9b. Si con esta firma la cadena institucional quedó completa,
      // avisar al servidor (correo + SSE) de que ya puede firmar su
      // recepción — no bloquea la respuesta si algo falla aquí.
      if (estadoFinal === "APROBADO") {
        notificarRecepcionPendiente(accionId);
      }

      // 10. Notificar al siguiente firmante. El paso RECIBIDO no es "por
      // cargo" (cargo_id es NULL), así que no aplica esta notificación por
      // SSE/cargo — el servidor ve su acción pendiente al entrar a "Mis
      // Acciones de Personal".
      const siguienteR = await pool.query(
        `SELECT af.cargo_id, af.orden, af.rol_firma
          FROM core.accion_firma af
        WHERE af.accion_id = $1 AND af.estado = 'PENDIENTE'
          AND af.rol_firma != 'RECIBIDO'
          ORDER BY af.orden ASC
        LIMIT 1`,
        [accionId],
      );

      if (siguienteR.rows.length > 0) {
        const siguiente = siguienteR.rows[0];

        // Insertar notificación
        const notifR = await pool.query(
          `INSERT INTO core.notificacion_firma (accion_id, cargo_id, rol_firma, orden)
            VALUES ($1, $2, $3, $4)
            RETURNING id`,
          [accionId, siguiente.cargo_id, siguiente.rol_firma, siguiente.orden],
        );

        // Notificar por SSE (01B.4B, B-01): el aviso es la notificación
        // persistida (id y datos de presentación), no un mensaje suelto.
        // La firma ya está confirmada: un fallo al preparar el aviso no la
        // convierte en error (la notificación persiste y se ve al recargar).
        const aviso = await avisoNotificacionFirma(notifR.rows[0].id).catch((err) => {
          console.error("Error preparando el aviso de firma:", err);
          return null;
        });
        if (aviso) notifyCargoId(`firma-${siguiente.cargo_id}`, aviso);
      }

      return res.json({
        message: "Acción firmada digitalmente",
        archivo: archivoPath,
        rol: rolFirma,
      });
    } catch (err) {
      console.error("Error firmando acción:", err);
      return res
        .status(500)
        .json({ message: "Error firmando acción" });
    }
  },
);

// GET /api/firmas/recepciones — acciones de personal del servidor
// "propio" del usuario autenticado (ver resolverServidorPropio) que
// tienen (o ya tuvieron) el paso RECIBIDO, tanto pendientes como ya
// firmadas.
router.get("/recepciones", requireAuth, async (req, res) => {
  const { servidorId: servidor_id } = await resolverServidorPropio(req);
  if (!servidor_id) return res.json([]);
  try {
    const { rows } = await pool.query(
      `
      SELECT
        ap.id AS accion_id,
        ap.codigo_elaboracion,
        ap.estado AS estado_accion,
        ta.nombre AS tipo_accion,
        af.estado AS estado_recepcion,
        af.firmado_en,
        ap.archivo_aprueba_autoridad,
        ap.archivo_recibido
      FROM core.accion_firma af
      JOIN core.accion_personal ap ON ap.id = af.accion_id
      JOIN core.tipo_accion ta ON ta.id = ap.tipo_accion_id
      WHERE af.rol_firma = 'RECIBIDO' AND af.servidor_id = $1
      ORDER BY
        CASE WHEN af.estado = 'PENDIENTE' THEN 0 ELSE 1 END,
        ap.fecha_elaboracion DESC;
      `,
      [servidor_id],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo recepciones:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo recepciones" });
  }
});

// POST /api/firmas/acciones/:accionId/firmar-recepcion
// Paso final del flujo: el servidor público al que pertenece la acción
// (ya APROBADA por UATH + Gerente) firma como recibida, con su propio
// certificado P12. No modifica accion_personal.estado — la acción ya
// quedó aprobada en el paso anterior; esto solo registra la recepción.
router.post(
  "/acciones/:accionId/firmar-recepcion",
  requireAuth,
  async (req, res) => {
    const { accionId } = req.params;
    const { password } = req.body;

    if (!password)
      return res
        .status(400)
        .json({ message: "Contraseña del certificado requerida" });

    const { servidorId: servidor_id, viaFirmante } =
      await resolverServidorPropio(req);
    if (!servidor_id)
      return res.status(404).json({
        message: "No tienes una recepción pendiente para esta acción",
      });

    // 01B.3 (CA-2): todo el registro de la recepción corre en una transacción
    // que revalida la sesión del actor bajo bloqueo ANTES de leer, firmar o
    // escribir; los dos UPDATE se confirman juntos. Las reglas no cambian.
    // 01B.3 (F-02), criterio de publicacionArchivos.js (01B.2):
    //   - la acción y la firma RECIBIDO se bloquean (FOR UPDATE, orden acción →
    //     firma, el de 01B.2) antes de comprobar que sigue PENDIENTE: dos
    //     solicitudes simultáneas no pueden registrar dos recepciones;
    //   - el documento se escribe con un nombre único y en modo exclusivo;
    //   - fallo antes del COMMIT → ROLLBACK y se descarta el documento;
    //     COMMIT incierto → el documento se CONSERVA (puede estar referenciado).
    let client = null;
    let destPath = null;
    let confirmado = false;
    let enCommit = false;
    let incierto = false;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      await verificarSesionEnTransaccion(client, req);

      // 1. Firma pendiente de este servidor para esta acción (bloqueada)
      await client.query(
        `SELECT 1 FROM core.accion_personal WHERE id = $1 FOR UPDATE`,
        [accionId],
      );
      const firmaR = await client.query(
        `
        SELECT af.id, ap.estado AS estado_accion, ap.archivo_aprueba_autoridad,
               ap.codigo_elaboracion
        FROM core.accion_firma af
        JOIN core.accion_personal ap ON ap.id = af.accion_id
        WHERE af.accion_id = $1
          AND af.rol_firma = 'RECIBIDO'
          AND af.servidor_id = $2
          AND af.estado = 'PENDIENTE'
        LIMIT 1
        FOR UPDATE OF af
        `,
        [accionId, servidor_id],
      );

      if (!firmaR.rows.length)
        return res.status(404).json({
          message: "No tienes una recepción pendiente para esta acción",
        });

      const firma = firmaR.rows[0];

      // 2. La acción debe estar aprobada por UATH y Gerente antes de que
      // el servidor pueda firmar como recibido.
      if (firma.estado_accion !== "APROBADO") {
        return res.status(409).json({
          message:
            "Esta acción todavía no ha sido aprobada por todos los responsables",
        });
      }
      if (!firma.archivo_aprueba_autoridad) {
        return res.status(409).json({
          message: "La acción no tiene el documento aprobado disponible",
        });
      }

      // 3. Certificado propio. Si esta persona inició sesión como
      // FIRMANTE (tiene ambas identidades, ej. un Jefe de Área a quien
      // también se le hace una Acción de Personal), usa el mismo
      // certificado que ya gestiona como firmante — no tiene sentido
      // pedirle que suba un segundo P12 para la misma persona.
      const p12R = viaFirmante
        ? await pool.query(
            `SELECT p12_path, p12_activo, nombre AS nombres FROM core.firmante WHERE id = $1`,
            [req.user.firmante_id],
          )
        : await pool.query(
            `SELECT p12_path, p12_activo, nombres FROM core.servidor WHERE id = $1`,
            [servidor_id],
          );
      if (!p12R.rows[0]?.p12_path || !p12R.rows[0]?.p12_activo)
        return res.status(400).json({
          message:
            "No tienes un certificado digital registrado. Ve a Mi Certificado",
        });

      const p12FullPath = path.resolve(
        process.env.UPLOADS_DIR || "uploads",
        p12R.rows[0].p12_path.replace("/uploads/", ""),
      );
      const nombreServidor = p12R.rows[0].nombres;

      // 4. PDF base: el último aprobado por la autoridad (Gerente)
      const uploadsBase = path.resolve(process.env.UPLOADS_DIR || "uploads");
      const filePath = path.resolve(
        uploadsBase,
        firma.archivo_aprueba_autoridad.replace("/uploads/", ""),
      );
      const pdfBuffer = fs.readFileSync(filePath);

      // 5. Firmar con el P12 del servidor
      let signedPdf;
      try {
        signedPdf = await firmarPdfAccionConP12({
          pdfInputBuffer: pdfBuffer,
          p12Path: p12FullPath,
          p12Password: password,
          cedulaTitular: await cedulaDeUsuario(req.user),
          firmante: nombreServidor,
          cargo: "Servidor Público",
          posicion: "recibido",
        });
      } catch (err) {
        if (err.tipoFirma === "contrasena_incorrecta")
          return res
            .status(400)
            .json({ message: "Contraseña del certificado incorrecta" });
        if (err.tipoFirma === "certificado_invalido")
          return res.status(400).json({
            message:
              err.mensajeUsuario ?? "Tu certificado digital (.p12) parece estar dañado o no es válido. Vuelve a subirlo en Mi Certificado.",
          });
        if (err.tipoFirma === "certificado_no_encontrado")
          return res.status(400).json({
            message:
              "No se encontró tu certificado digital en el servidor. Vuelve a subirlo en Mi Certificado.",
          });
        throw err;
      }

      // 6. Guardar PDF firmado
      const codigo = firma.codigo_elaboracion || accionId;
      const dir = path.resolve(
        uploadsBase,
        "acciones",
        codigo,
        "firmas",
        "recibido",
      );
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const filename = nombreUnico("firmado", ".pdf");
      const ruta = path.join(dir, filename);
      fs.writeFileSync(ruta, signedPdf, { flag: "wx" });
      destPath = ruta; // solo si la escritura exclusiva lo creó
      const archivoPath = `/uploads/${path.relative(uploadsBase, destPath).replaceAll("\\", "/")}`;

      // 7. Actualizar BD — guardar archivo y marcar la recepción como
      // FIRMADO. accion_personal.estado NO se toca: la acción ya estaba
      // APROBADO y sigue así.
      await client.query(
        `UPDATE core.accion_personal SET archivo_recibido = $1 WHERE id = $2`,
        [archivoPath, accionId],
      );

      await client.query(
        `
        UPDATE core.accion_firma
        SET estado = 'FIRMADO', firmado_en = NOW()
        WHERE id = $1
        `,
        [firma.id],
      );

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.ACCION_RECEPCION_FIRMADA,
        ...actorDe(req),
        servidorAfectadoId: servidor_id,
        recursoTipo: "accion_personal",
        recursoId: accionId,
        detalle: { archivo: archivoPath },
        descripcion: `Recepción de la Acción de Personal ${codigo} firmada`,
      });
      enCommit = true;
      await confirmarTransaccion(client);
      confirmado = true;
      return res.json({
        message: "Recepción firmada digitalmente",
        archivo: archivoPath,
      });
    } catch (err) {
      confirmado = true; // revertida aquí o de resultado incierto
      if (enCommit) {
        incierto = true;
        console.error("Resultado incierto al registrar la recepción; se conserva el documento:", err?.code);
        return responderResultadoIncierto(
          res,
          "No se pudo confirmar si la recepción quedó registrada. Consulte el estado de la acción antes de volver a firmar.",
        );
      }
      if (client) await client.query("ROLLBACK").catch(() => {});
      descartarNoPublicado(destPath);
      if (responderSesionNoValida(err, res)) return;
      console.error("Error firmando recepción:", err);
      return res
        .status(500)
        .json({ message: "Error firmando recepción" });
    } finally {
      // Salidas tempranas (404/409/400) sin escritura: revertir antes de liberar.
      if (client && !confirmado) await client.query("ROLLBACK").catch(() => {});
      client?.release(incierto || undefined);
    }
  },
);

export default router;
