import { Router } from "express";
import fs from "fs";
import path from "path";
import { pool } from "../../db.js";
import * as anexosCtrl from "../acciones/accionesAnexos.controller.js";
import {
  requireAuth,
  requireAdmin,
  requireFirmante,
} from "../../shared/middleware/auth.middleware.js";
import { uploadAnexo } from "../../shared/utils/upload.js";
import { requireCargo } from "../../shared/middleware/requireCargo.middleware.js";
import { CARGO_IDS } from "../../shared/constants/cargos.js";
import { conManejoErrorMulter } from "../../shared/middleware/manejarErrorMulter.middleware.js";
import { lockTimeoutMs } from "../../shared/autorizacion/transaccionAdministrativa.js";
import { RespuestaControlada, esUuid } from "../../shared/autorizacion/jerarquiaCuentas.js";
import { verificarSesionEnTransaccion, responderSesionNoValida } from "../../shared/autorizacion/sesiones.js";
import {
  CARGOS_ELABORACION,
  CARGOS_EDICION,
  CODIGO,
  bloquearActor,
  camposPropuestaPresentes,
  ejecutarEdicionAccion,
  guardarPropuestaParcial,
  responderErrorAccion,
} from "./autoriaAccion.js";
import { ACCION_NO_ENCONTRADA, predicadoAlcanceAccion, puedeVerAccion } from "./alcanceAccion.js";
import { perfilDeAlcance, parametros } from "../../shared/autorizacion/alcance.js";
import { actorDe, copiaDeAccion, registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";

const router = Router();
const CARGO_ASISTENTE_UATH = CARGO_IDS.ASISTENTE_UATH;
const uploadAnx = uploadAnexo();

// Estados de accion_personal desde los cuales se permite la eliminación
// definitiva. Nunca incluir APROBADO ni INSUBSISTENTE aquí.
const ESTADOS_ELIMINABLES = ["BORRADOR", "EN_FIRMA"];

// Cargos autorizados para configurar la numeración de elaboración.
const CARGOS_CONFIG_NUMERACION = [
  CARGO_IDS.RESPONSABLE_UATH,
  CARGO_IDS.ADMINISTRADOR_SISTEMA,
];

async function getProximoNumeroElaboracion(client) {
  const seqR = await client.query(
    `SELECT last_value, is_called FROM core.seq_accion_numero_elaboracion;`,
  );
  const incR = await client.query(
    `SELECT increment_by FROM pg_sequences
     WHERE schemaname = 'core' AND sequencename = 'seq_accion_numero_elaboracion';`,
  );
  const { last_value, is_called } = seqR.rows[0];
  const incrementBy = incR.rows[0]?.increment_by ?? 1;
  const proximo = is_called
    ? Number(last_value) + Number(incrementBy)
    : Number(last_value);
  return proximo;
}

// GET /api/acciones/numeracion/proximo
router.get(
  "/numeracion/proximo",
  requireAuth,
  requireCargo(CARGOS_CONFIG_NUMERACION),
  async (req, res) => {
    try {
      const proximo = await getProximoNumeroElaboracion(pool);
      return res.json({ proximo_numero_elaboracion: proximo });
    } catch (error) {
      console.error("Error consultando numeración:", error);
      return res
        .status(500)
        .json({ message: "No se pudo consultar la numeración actual" });
    }
  },
);

router.put(
  "/numeracion",
  requireAuth,
  requireCargo(CARGOS_CONFIG_NUMERACION),
  async (req, res) => {
    const raw = req.body?.restart_with;

    // Validación de formato: entero positivo, sin decimales, sin strings.
    // El tipo real de la secuencia es bigint (min 1, max ~9.2e18); nos
    // limitamos a Number.MAX_SAFE_INTEGER porque JS no puede representar
    // con precisión valores mayores, y ningún número de elaboración real
    // se acercará jamás a ese rango.
    const restartWith = Number(raw);
    const formatoValido =
      raw !== null &&
      raw !== undefined &&
      raw !== "" &&
      typeof raw !== "boolean" &&
      Number.isInteger(restartWith) &&
      restartWith >= 1 &&
      restartWith <= Number.MAX_SAFE_INTEGER;

    if (!formatoValido) {
      return res
        .status(400)
        .json({ message: "Ingrese un número de elaboración válido" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Bloquea la tabla frente a inserciones concurrentes mientras se
      // comprueba disponibilidad y se altera la secuencia, para que una
      // creación de Acción (nextval + INSERT) no pueda intercalarse entre
      // el chequeo de "¿existe ya este número?" y el ALTER SEQUENCE.
      await client.query(
        "LOCK TABLE core.accion_personal IN SHARE ROW EXCLUSIVE MODE",
      );

      const anteriorProximo = await getProximoNumeroElaboracion(client);

      const ocupado = await client.query(
        `SELECT id, codigo_elaboracion FROM core.accion_personal WHERE numero_elaboracion = $1 LIMIT 1;`,
        [restartWith],
      );
      if (ocupado.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: `El número de elaboración ${restartWith} ya está utilizado por una Acción de Personal (${ocupado.rows[0].codigo_elaboracion}). Elimine esa Acción antes de reutilizar este número.`,
        });
      }

      // ALTER SEQUENCE no admite parámetros bind ($1); el valor ya fue
      // validado arriba como entero seguro, por lo que la interpolación
      // no introduce riesgo de inyección.
      await client.query(
        `ALTER SEQUENCE core.seq_accion_numero_elaboracion RESTART WITH ${restartWith};`,
      );

      // No confiar en que restartWith == próximo número: se vuelve a leer
      // el estado real de la secuencia tras el ALTER, dentro de la misma
      // transacción.
      const nuevoProximo = await getProximoNumeroElaboracion(client);

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.NUMERACION_CONFIGURADA,
        ...actorDe(req),
        recursoTipo: "numeracion",
        detalle: { anterior: anteriorProximo, nuevo: nuevoProximo },
        descripcion: `Próximo número de elaboración: de ${anteriorProximo} a ${nuevoProximo}`,
      });
      await client.query("COMMIT");

      console.log(
        `[CONFIG_NUMERACION] usuario=${req.user.firmante_id} cargo=${req.user.cargo_id} valor_anterior=${anteriorProximo} valor_nuevo=${nuevoProximo} fecha=${new Date().toISOString()}`,
      );

      return res.json({
        message: "Numeración configurada correctamente",
        proximo_numero_elaboracion: nuevoProximo,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error configurando numeración:", error);
      return res
        .status(500)
        .json({ message: "No se pudo configurar la numeración" });
    } finally {
      client.release();
    }
  },
);

// Función para interpretar valores booleanos de forma flexible
const parseBoolean = (value) => {
  if (value === undefined || value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase().trim();
    if (
      lower === "true" ||
      lower === "si" ||
      lower === "sí" ||
      lower === "yes" ||
      lower === "1" ||
      lower === "verdadero"
    ) {
      return true;
    }
    if (
      lower === "false" ||
      lower === "no" ||
      lower === "0" ||
      lower === "falso"
    ) {
      return false;
    }
    return Boolean(value);
  }
  if (typeof value === "number") return value === 1;
  return Boolean(value);
};

// POST /api/acciones
// Crea una acción de personal (BORRADOR)
router.post(
  "/",
  requireAuth,
  requireCargo(CARGOS_ELABORACION),
  async (req, res) => {
    const {
      cedula,
      puestoId,
      tipoAccionNombre,
      tipoAccionOtroDetalle,
      rigeDesde,
      rigeHasta,
      motivo,
      presentoDeclaracionJurada,
      procesoInstitucionalId,
      nivelGestionId,
    } = req.body;

    // Validaciones mínimas
    if (!cedula || !String(cedula).trim()) {
      return res.status(400).json({ message: "cedula es requerida" });
    }
    if (!tipoAccionNombre || !String(tipoAccionNombre).trim()) {
      return res.status(400).json({ message: "tipoAccionNombre es requerido" });
    }
    if (!rigeDesde) {
      return res.status(400).json({ message: "rigeDesde es requerido" });
    }
    if (tipoAccionNombre === "Otro") {
      if (!tipoAccionOtroDetalle || !String(tipoAccionOtroDetalle).trim()) {
        return res.status(400).json({
          message:
            "tipoAccionOtroDetalle es requerido cuando tipoAccionNombre es 'Otro'",
        });
      }
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs()}ms`]);

      // 0) 01B.2 (D-04): el elaborador es el firmante autenticado, releído y
      // bloqueado en esta transacción (activo y con cargo de elaboración
      // vigente; el ADM por bypass explícito). requireCargo fue el filtro previo.
      const elaborador = await bloquearActor(client, req.user?.firmante_id, CARGOS_ELABORACION, req);

      // 1) Resolver servidor + puesto ACTIVO por cédula
      const baseQ = `
          SELECT
            sv.id AS servidor_id,
            sv.activo AS servidor_activo,
            ap.id AS asignacion_puesto_id,
            p.id AS puesto_activo_id
          FROM core.servidor sv
          JOIN core.asignacion_puesto ap
            ON ap.servidor_id = sv.id
          AND ap.estado = 'ACTIVA'
          JOIN core.puesto p
            ON p.id = ap.puesto_id
          WHERE sv.numero_identificacion = $1
          ORDER BY ap.fecha_inicio DESC NULLS LAST
          LIMIT 1;
        `;
      const base = await client.query(baseQ, [String(cedula).trim()]);
      if (!base.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(404)
          .json({ message: "Servidor no encontrado o sin asignación activa" });
      }
      if (!base.rows[0].servidor_activo) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          message:
            "Este servidor fue dado de baja — no se pueden crear Acciones de Personal para él",
        });
      }
      const { servidor_id, puesto_activo_id } = base.rows[0];
      const puesto_id = puestoId || puesto_activo_id;

      // 2) Resolver tipo_accion_id por nombre
      const taQ = `
          SELECT id
          FROM core.tipo_accion
          WHERE nombre = $1 AND activo = true
          LIMIT 1;
        `;

      const ta = await client.query(taQ, [String(tipoAccionNombre).trim()]);
      if (!ta.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "Tipo de acción no existe o está inactivo",
        });
      }

      const tipo_accion_id = ta.rows[0].id;

      // 3) Crear accion_personal (BORRADOR) + campos extra
      const accQ = `
      INSERT INTO core.accion_personal
        (tipo_accion_id, servidor_id, puesto_id, motivo, estado, rige_desde, rige_hasta, tipo_accion_otro_detalle, presento_declaracion_jurada, proceso_institucional_id,nivel_gestion_id, elaborado_por)
      VALUES
        ($1, $2, $3, $4, 'BORRADOR', $5::date, $6::date, $7, $8, $9, $10, $11)
      RETURNING id, estado, numero_elaboracion, codigo_elaboracion;
  `;
      const acc = await client.query(accQ, [
        tipo_accion_id,
        servidor_id,
        puesto_id,
        motivo,
        rigeDesde,
        rigeHasta || null,
        tipoAccionNombre === "Otro"
          ? String(tipoAccionOtroDetalle).trim()
          : null,
        parseBoolean(presentoDeclaracionJurada),
        procesoInstitucionalId || null,
        nivelGestionId || null,
        elaborador.id,
      ]);

      // 4) Clonar firmas desde plantilla
      const accion_id = acc.rows[0].id;
      const cloneQ = `
          INSERT INTO core.accion_firma
            (accion_id, rol_firma, orden, cargo_id, estado)
          SELECT
            $1,
            taf.rol_firma,
            taf.orden,
            taf.cargo_id,
            'PENDIENTE'
          FROM core.tipo_accion_firma taf
          WHERE taf.tipo_accion_id = $2
            AND taf.activo = true
          ORDER BY taf.orden;
        `;
      await client.query(cloneQ, [accion_id, tipo_accion_id]);

      // 4b) Paso final: recepción del servidor público. No viene de
      // tipo_accion_firma (no es "por cargo": es específicamente el
      // servidor al que pertenece esta acción), así que se agrega aparte,
      // con el orden siguiente al último paso institucional clonado.
      const recibidoQ = `
          INSERT INTO core.accion_firma
            (accion_id, rol_firma, orden, servidor_id, estado)
          SELECT
            $1,
            'RECIBIDO',
            COALESCE(MAX(af.orden), 0) + 1,
            $2,
            'PENDIENTE'
          FROM core.accion_firma af
          WHERE af.accion_id = $1;
        `;
      await client.query(recibidoQ, [accion_id, servidor_id]);

      // 5) Crear propuesta por defecto (para Step 3)
      const propuestaQ = `
          INSERT INTO core.accion_situacion_propuesta (accion_id)
          VALUES ($1)
          ON CONFLICT (accion_id) DO NOTHING;
        `;
      await client.query(propuestaQ, [accion_id]);

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.ACCION_CREADA,
        ...actorDe(req),
        servidorAfectadoId: servidor_id,
        recursoTipo: "accion_personal",
        recursoId: accion_id,
        detalle: { codigo: acc.rows[0].codigo_elaboracion, tipo: String(tipoAccionNombre).trim() },
        descripcion: `Acción de Personal ${acc.rows[0].codigo_elaboracion} creada`,
      });
      await client.query("COMMIT");

      return res.status(201).json({
        accion_id,
        estado: acc.rows[0].estado,
        numero_elaboracion: acc.rows[0].numero_elaboracion,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") {
        return res.status(409).json({
          message:
            "El número de elaboración generado ya está en uso. Intente nuevamente.",
        });
      }
      return responderErrorAccion(res, error, "la creación de la acción");
    } finally {
      client.release();
    }
  },
);
// GET /api/acciones
// Lista + filtros — solo firmantes (jefes/UATH/admin): antes bastaba con
// estar logueado, así que cualquier SERVIDOR (empleado raso) podía listar
// las Acciones de Personal de TODO el hospital (cédulas, motivos, estado).
// Ningún flujo de servidor usa esta ruta — "Mis Acciones de Personal" pasa
// por /api/firmas/recepciones, que ya filtra por su propio servidor_id.
// 01B.4A (D-06; Q-D2-1 y Q-D2-2, ratificadas): el listado aplica la MISMA
// regla que el detalle y sus documentos (alcanceAccion.js): global para ADM,
// RESP y ASIS; para el resto, propias, elaboradas, en las que participa (paso
// vigente o firma histórica) y, para el jefe, las de sus unidades.
router.get("/", requireAuth, requireFirmante, async (req, res) => {
  const { estado, tipo_accion, desde, hasta, cedula, fecha, busqueda } =
    req.query;

  try {
    const alcance = await perfilDeAlcance(pool, req.user);
    let sql = `
        SELECT 
          ap.id, 
          ap.numero_elaboracion,
          ap.codigo_elaboracion,
          ap.fecha_elaboracion,
          s.numero_identificacion AS cedula,
          s.nombres AS servidor,
          ta.nombre AS tipo_accion,
          ap.estado
        FROM core.accion_personal ap
        JOIN core.servidor s ON s.id = ap.servidor_id
        JOIN core.tipo_accion ta ON ta.id = ap.tipo_accion_id
        WHERE 1=1
      `;

    const values = [];
    let i = 1;

    if (estado) {
      sql += ` AND ap.estado = $${i++}`;
      values.push(estado);
    }

    if (tipo_accion) {
      sql += ` AND ta.nombre = $${i++}`;
      values.push(tipo_accion);
    }

    if (cedula) {
      sql += ` AND s.numero_identificacion = $${i++}`;
      values.push(cedula);
    }

    // Búsqueda combinada por cédula o apellidos/nombres desde la barra de
    // filtros de "Acciones de Personal" (reemplaza al filtro de fecha).
    if (busqueda) {
      sql += ` AND (s.numero_identificacion ILIKE $${i} OR s.nombres ILIKE $${i})`;
      values.push(`%${busqueda.trim()}%`);
      i++;
    }

    if (desde) {
      sql += ` AND ap.fecha_elaboracion::date >= $${i++}::date`;
      values.push(desde);
    }

    if (hasta) {
      sql += ` AND ap.fecha_elaboracion::date <= $${i++}::date`;
      values.push(hasta);
    }

    if (fecha) {
      sql += ` AND ap.fecha_elaboracion::date = $${i++}::date`;
      values.push(fecha);
    }

    sql += ` AND ${predicadoAlcanceAccion(alcance, req.user, parametros(values))}`;
    sql += ` ORDER BY ap.fecha_elaboracion DESC`;

    const { rows } = await pool.query(sql, values);
    return res.json(rows);
  } catch (error) {
    console.error("Error obteniendo acciones de personal:", error);
    return res.status(500).json({
      message: "Error obteniendo acciones de personal",
    });
  }
});

// GET /api/acciones/:id  (detalle completo)
// requireAccesoAccion se declara más abajo en este archivo, pero las
// funciones de función son hoisted — utilizable aquí sin problema.
router.get("/:id", requireAuth, requireAccesoAccion, async (req, res) => {
  const { id } = req.params;

  try {
    const accQ = `
      SELECT
        ap.id,
        ap.estado,
        ap.motivo,
        ap.rige_desde,
        ap.rige_hasta,
        ap.tipo_accion_id,
        ap.tipo_accion_otro_detalle,
        ap.presento_declaracion_jurada,
        ap.numero_elaboracion,
        ap.codigo_elaboracion,
        ap.fecha_elaboracion,
        ap.proceso_institucional_id,
        ap.nivel_gestion_id,
        ap.archivo_elabora, 
        ap.archivo_registra, 
        ap.archivo_revisa,
        ap.archivo_aprueba_th,
        ap.archivo_aprueba_autoridad,
        ap.archivo_recibido,
        ap.elaborado_por,
        s.numero_identificacion AS cedula,
        s.nombres AS servidor_nombre,
        ta.nombre AS tipo_accion_nombre,
        ta.requiere_propuesta
      FROM core.accion_personal ap
      JOIN core.servidor s ON s.id = ap.servidor_id
      JOIN core.tipo_accion ta ON ta.id = ap.tipo_accion_id
      WHERE ap.id = $1
      LIMIT 1;
    `;

    const accR = await pool.query(accQ, [id]);
    if (!accR.rows.length) {
      return res.status(404).json({ message: "Acción no encontrada" });
    }

    const propuestaQ = `
      SELECT
        accion_id,
        proceso_institucional_id,
        nivel_gestion_id,
        unidad_organica_id,
        denominacion_puesto_id,
        escala_ocupacional_id,
        lugar_trabajo,
        grado,
        rmu_puesto,
        partida_individual
      FROM core.accion_situacion_propuesta
      WHERE accion_id = $1
      LIMIT 1;
    `;
    const propR = await pool.query(propuestaQ, [id]);

    return res.json({
      accion: accR.rows[0],
      propuesta: propR.rows[0] || null,
    });
  } catch (e) {
    console.error("Error cargando el detalle de la acción:", e);
    return res
      .status(500)
      .json({ message: "Error cargando detalle" });
  }
});

router.delete(
  "/:id",
  requireAuth,
  requireCargo([CARGO_IDS.RESPONSABLE_UATH, CARGO_IDS.ADMINISTRADOR_SISTEMA]),
  async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    let accionEliminada = null;

    try {
      await client.query("BEGIN");
      // 01B.3 (CA-2): sesión del actor revalidada bajo bloqueo (cuenta → sesión → acción).
      await verificarSesionEnTransaccion(client, req);

      const accionR = await client.query(
        `
        SELECT id, estado, codigo_elaboracion, numero_elaboracion, servidor_id
        FROM core.accion_personal
        WHERE id = $1
        FOR UPDATE;
        `,
        [id],
      );

      if (!accionR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          message: "La Acción de Personal no existe o ya fue eliminada",
        });
      }

      const accion = accionR.rows[0];

      if (!ESTADOS_ELIMINABLES.includes(accion.estado)) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: "No se puede eliminar una Acción de Personal completada",
        });
      }

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.ACCION_ELIMINADA,
        ...actorDe(req),
        servidorAfectadoId: accion.servidor_id,
        recursoTipo: "accion_personal",
        recursoId: id,
        detalle: await copiaDeAccion(client, id),
        descripcion: `Acción de Personal ${accion.codigo_elaboracion} eliminada (estaba en ${accion.estado})`,
      });

      // Dependencias sin ON DELETE CASCADE hacia core.accion_personal.
      // (accion_firma, accion_personal_anexo y accion_situacion_propuesta
      // sí tienen CASCADE y se eliminan automáticamente junto con la
      // acción).
      await client.query(
        `DELETE FROM core.notificacion_firma WHERE accion_id = $1;`,
        [id],
      );

      await client.query(`DELETE FROM core.accion_personal WHERE id = $1;`, [
        id,
      ]);

      await client.query("COMMIT");
      accionEliminada = accion;
    } catch (error) {
      await client.query("ROLLBACK");
      if (responderSesionNoValida(error, res)) return;
      console.error("Error eliminando acción de personal:", error);
      return res.status(500).json({
        message: "No se pudo eliminar la Acción de Personal",
      });
    } finally {
      client.release();
    }

    console.log(
      `[ELIMINACION_ACCION] usuario=${req.user.firmante_id} cargo=${req.user.cargo_id} accion=${accionEliminada.id} numero_elaboracion=${accionEliminada.numero_elaboracion} codigo=${accionEliminada.codigo_elaboracion} estado_anterior=${accionEliminada.estado} fecha=${new Date().toISOString()}`,
    );

    // La transacción de BD ya confirmó. El sistema de archivos no
    // participa de esa transacción, así que el borrado físico se hace
    // después y de forma tolerante a fallos: si algo queda huérfano en
    // disco, se registra pero no se revierte la eliminación en BD.
    if (accionEliminada.codigo_elaboracion) {
      try {
        const baseUploads = path.resolve(process.env.UPLOADS_DIR || "uploads");
        const dirAccion = path.join(
          baseUploads,
          "acciones",
          accionEliminada.codigo_elaboracion,
        );
        await fs.promises.rm(dirAccion, { recursive: true, force: true });
      } catch (fsError) {
        console.error(
          `[ELIMINACION_ACCION] No se pudieron eliminar los archivos físicos de ${accionEliminada.codigo_elaboracion}:`,
          fsError,
        );
      }
    }

    return res.json({
      message: "Acción de Personal eliminada correctamente",
      numero_elaboracion: accionEliminada.numero_elaboracion,
    });
  },
);

// PUT /api/acciones/:id  (editar acción completa)
// 01B.2 (D-04): solo el ELABORADOR, con cargo autorizado vigente, en BORRADOR,
// decidido en la transacción con el actor y la acción bloqueados
// (autoriaAccion.js). Los campos omitidos se conservan: solo se escriben las
// claves presentes en el cuerpo (tipoAccionNombre y rigeDesde siguen siendo
// obligatorios). `propuesta` ausente o null deja la propuesta como está; si
// llega un objeto, se actualizan solo sus claves presentes.
const tiene = (obj, clave) => Object.prototype.hasOwnProperty.call(obj, clave);

router.put(
  "/:id",
  requireAuth,
  requireCargo(CARGOS_EDICION),
  async (req, res) => {
    const { id } = req.params;
    const cuerpo = req.body && typeof req.body === "object" ? req.body : {};
    const {
      tipoAccionNombre,
      tipoAccionOtroDetalle,
      rigeDesde,
      propuesta,
    } = cuerpo;

    try {
      const resultado = await ejecutarEdicionAccion(req, id, async ({ client, accion }) => {
        // Validación del cuerpo tras la decisión de autorización: un actor
        // no autorizado recibe 403/409 sin importar el contenido. Todo error
        // se lanza como RespuestaControlada: la transacción se revierte.
        if (!tipoAccionNombre || !String(tipoAccionNombre).trim()) {
          throw new RespuestaControlada(400, "tipoAccionNombre es requerido");
        }
        if (!rigeDesde) throw new RespuestaControlada(400, "rigeDesde es requerido");
        const esOtro = String(tipoAccionNombre).trim() === "Otro";
        if (esOtro && (!tipoAccionOtroDetalle || !String(tipoAccionOtroDetalle).trim())) {
          throw new RespuestaControlada(400, "tipoAccionOtroDetalle es requerido si tipoAccionNombre es 'Otro'");
        }
        if (propuesta !== undefined && propuesta !== null && (typeof propuesta !== "object" || Array.isArray(propuesta))) {
          throw new RespuestaControlada(400, "propuesta debe ser un objeto");
        }

        const oldTipoId = accion.tipo_accion_id;

        // 2) resolver nuevo tipo_accion_id
        const taR = await client.query(
          `SELECT id, requiere_propuesta FROM core.tipo_accion WHERE nombre=$1 AND activo=true LIMIT 1`,
          [String(tipoAccionNombre).trim()],
        );
        if (!taR.rows.length) {
          throw new RespuestaControlada(400, "Tipo de acción no existe o está inactivo");
        }
        const newTipoId = taR.rows[0].id;
        const requierePropuesta = taR.rows[0].requiere_propuesta;

        // 3) update accion_personal: columnas de una lista fija; las
        // opcionales solo si su clave llega en el cuerpo.
        const sets = [
          ["tipo_accion_id", newTipoId],
          ["rige_desde", rigeDesde, "::date"],
          // El detalle solo tiene sentido para el tipo "Otro" (como antes).
          ["tipo_accion_otro_detalle", esOtro ? String(tipoAccionOtroDetalle).trim() : null],
        ];
        if (tiene(cuerpo, "motivo")) sets.push(["motivo", cuerpo.motivo ?? null]);
        if (tiene(cuerpo, "rigeHasta")) sets.push(["rige_hasta", cuerpo.rigeHasta || null, "::date"]);
        if (tiene(cuerpo, "presentoDeclaracionJurada")) {
          sets.push(["presento_declaracion_jurada", parseBoolean(cuerpo.presentoDeclaracionJurada)]);
        }
        if (tiene(cuerpo, "procesoInstitucionalId")) {
          sets.push(["proceso_institucional_id", cuerpo.procesoInstitucionalId || null]);
        }
        if (tiene(cuerpo, "nivelGestionId")) sets.push(["nivel_gestion_id", cuerpo.nivelGestionId || null]);

        const updAccR = await client.query(
          `UPDATE core.accion_personal
              SET ${sets.map(([c, , cast = ""], i) => `${c} = $${i + 2}${cast}`).join(", ")}
            WHERE id = $1
        RETURNING id, estado, numero_elaboracion`,
          [id, ...sets.map(([, v]) => v)],
        );

        // 4) si cambió tipo -> re-clonar firmas. En BORRADOR ninguna firma
        // debería estar registrada (la primera firma pasa la acción a
        // EN_FIRMA); si la hubiera, no se borra: 409 sin cambios.
        if (String(oldTipoId) !== String(newTipoId)) {
          const firmadasR = await client.query(
            `SELECT count(*)::int AS n FROM core.accion_firma WHERE accion_id = $1 AND estado <> 'PENDIENTE'`,
            [id],
          );
          if (firmadasR.rows[0].n > 0) {
            throw new RespuestaControlada(409, "La acción tiene firmas registradas; no se puede cambiar su tipo", {
              codigo: CODIGO.CON_FIRMAS,
            });
          }

          await client.query(`DELETE FROM core.accion_firma WHERE accion_id=$1`, [
            id,
          ]);

          const cloneQ = `
          INSERT INTO core.accion_firma
            (accion_id, rol_firma, orden, cargo_id, estado)
          SELECT
            $1, taf.rol_firma, taf.orden, taf.cargo_id, 'PENDIENTE'
          FROM core.tipo_accion_firma taf
          WHERE taf.tipo_accion_id = $2 AND taf.activo = true
          ORDER BY taf.orden;
        `;
          await client.query(cloneQ, [id, newTipoId]);

          // Igual que en la creación: paso final de recepción del
          // servidor público, agregado aparte porque no viene de
          // tipo_accion_firma.
          await client.query(
            `
          INSERT INTO core.accion_firma
            (accion_id, rol_firma, orden, servidor_id, estado)
          SELECT
            $1,
            'RECIBIDO',
            (SELECT COALESCE(MAX(af.orden), 0) + 1
               FROM core.accion_firma af WHERE af.accion_id = $1),
            ap.servidor_id,
            'PENDIENTE'
          FROM core.accion_personal ap
          WHERE ap.id = $1;
          `,
            [id],
          );
        }

        // 5) propuesta (si aplica): solo las claves presentes (N-03).
        if (requierePropuesta && propuesta) {
          await guardarPropuestaParcial(client, id, camposPropuestaPresentes(propuesta));
        }

        return { message: "Acción actualizada", accion: updAccR.rows[0] };
      });
      return res.json(resultado);
    } catch (e) {
      return responderErrorAccion(res, e, "la edición de la acción");
    }
  },
);

// GET /api/acciones/:id/firma-pendiente
router.get("/:id/firma-pendiente", requireAuth, requireAccesoAccion, async (req, res) => {
  const { id } = req.params;

  const sql = `
      SELECT
        af.id,
        af.orden,
        af.rol_firma,
        af.cargo_id,
        c.nombre AS cargo_requerido,
        af.estado
      FROM core.accion_firma af
      JOIN core.cargo c ON c.id = af.cargo_id
      WHERE af.accion_id = $1
        AND af.estado = 'PENDIENTE'
      ORDER BY af.orden
      LIMIT 1;
    `;

  const { rows } = await pool.query(sql, [id]);

  if (!rows.length) {
    return res.json({ message: "No hay firmas pendientes" });
  }

  res.json(rows[0]);
});

// GET /api/acciones/:id/propuesta
router.get("/:id/propuesta", requireAuth, requireAccesoAccion, async (req, res) => {
  const { id } = req.params;

  const sql = `
      SELECT
        asp.*,
        u.nombre AS unidad_organica_nombre,
        d.nombre AS denominacion_puesto_nombre,
        eo.nombre AS escala_ocupacional_nombre
      FROM core.accion_situacion_propuesta asp
      LEFT JOIN core.unidad_organica u ON u.id = asp.unidad_organica_id
      LEFT JOIN core.denominacion_puesto d ON d.id = asp.denominacion_puesto_id
      LEFT JOIN core.escala_ocupacional eo ON eo.id = asp.escala_ocupacional_id
      WHERE asp.accion_id = $1
      LIMIT 1;
    `;

  const { rows } = await pool.query(sql, [id]);
  if (!rows.length) return res.json(null);
  return res.json(rows[0]);
});

// PUT /api/acciones/:id/propuesta
// 01B.2 (D-04, SEC-03, N-03): antes bastaba con cualquier sesión (FIRMANTE o
// SERVIDOR) y los campos omitidos se sobrescribían con NULL. Ahora: mismos
// cargos que la edición de la acción (filtro previo requireCargo) y, en la
// transacción con el actor y la acción bloqueados, solo el ELABORADOR en
// BORRADOR. Actualización parcial: solo se escriben las claves presentes.
// Contrato del cuerpo sin cambios: `proceso_institucional` y `nivel_gestion`
// (sin _id), el resto con el nombre de la columna.
const ALIAS_PROPUESTA = Object.freeze({
  proceso_institucional_id: "proceso_institucional",
  nivel_gestion_id: "nivel_gestion",
});

router.put("/:id/propuesta", requireAuth, requireCargo(CARGOS_EDICION), async (req, res) => {
  const { id } = req.params;
  try {
    const fila = await ejecutarEdicionAccion(req, id, ({ client }) =>
      guardarPropuestaParcial(client, id, camposPropuestaPresentes(req.body, ALIAS_PROPUESTA)),
    );
    return res.json(fila);
  } catch (e) {
    return responderErrorAccion(res, e, "la edición de la propuesta");
  }
});

// Ver/descargar anexos: el Administrador del Sistema siempre pasa, personal
// UATH/jefes (FIRMANTE) también, o el servidor dueño de esa Acción de
// Personal — antes solo exigía estar logueado (requireAuth a secas), así
// que cualquier empleado con usuario podía ver documentos ajenos. El
// chequeo de es_admin va explícito y primero (accesoGlobalUath). Subir/
// eliminar ya estaban bien: requireCargo(ASISTENTE_UATH) ya deja pasar
// admin igual de explícito.
//
// 01B.4A (D-06; Q-D2-1 y Q-D2-2, ratificadas por el PO el 2026-12-16): la
// REGLA de acceso a una acción es `puedeVerAccion` (alcanceAccion.js), la
// misma del listado y del tablero. Antes, cualquier FIRMANTE veía cualquier
// acción.

// 01B.4A (P4-05, ratificada): la acción y sus documentos (detalle, propuesta,
// firma pendiente, PDF y anexos) responden igual que sus firmas (01B.4B):
// acción ajena, inexistente o identificador inválido → la MISMA respuesta
// 404, sin revelar si existe.
export async function requireAccesoAccion(req, res, next) {
  return requireAccesoAccionRecurso(req, res, next);
}

// 01B.4B (D-07, SEC-10; P4-05) — Acceso a un recurso subordinado de la acción
// (sus firmas): la MISMA regla que la acción (`puedeVerAccion`), comprobando
// siempre que la acción exista. Acción ajena, inexistente o identificador
// inválido → la misma respuesta 404, sin revelar si existe.
export async function requireAccesoAccionRecurso(req, res, next) {
  const accionId = req.params.accionId || req.params.id;
  if (!esUuid(accionId)) return res.status(404).json(ACCION_NO_ENCONTRADA);
  try {
    if (!(await puedeVerAccion(req.user, accionId))) return res.status(404).json(ACCION_NO_ENCONTRADA);
    return next();
  } catch (err) {
    console.error("Error validando acceso a la acción:", err);
    return res.status(500).json({
      message: "Error validando acceso a la acción",
    });
  }
}

// Rutas para anexos
router.get(
  "/:accionId/anexos",
  requireAuth,
  requireAccesoAccion,
  anexosCtrl.listar,
);

// POST /api/acciones/:accionId/anexos  (subir nuevo anexo)
router.post(
  "/:accionId/anexos",
  requireAuth,
  requireCargo([CARGO_ASISTENTE_UATH]),
  conManejoErrorMulter(uploadAnx.single("file")),
  anexosCtrl.subir,
);

// GET /api/acciones/:accionId/anexos/:anexoId/descargar
router.get(
  "/:accionId/anexos/:anexoId/descargar",
  requireAuth,
  requireAccesoAccion,
  anexosCtrl.descargar,
);

// DELETE /api/acciones/:accionId/anexos/:anexoId
router.delete(
  "/:accionId/anexos/:anexoId",
  requireAuth,
  requireCargo([CARGO_ASISTENTE_UATH]),
  anexosCtrl.eliminar,
);

// PUT /api/acciones/:id/insubsistente → marcar acción como insubsistente
router.put(
  "/:id/insubsistente",
  requireAuth,
  requireAdmin,
  async (req, res) => {
    const { id } = req.params;
    const { motivo } = req.body;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // 01B.3 (CA-2): sesión del actor revalidada bajo bloqueo (cuenta → sesión → acción).
      await verificarSesionEnTransaccion(client, req);

      // Verificar que existe
      const accionR = await client.query(
        `SELECT id, estado, numero_elaboracion, codigo_elaboracion, servidor_id
           FROM core.accion_personal WHERE id = $1 FOR UPDATE`,
        [id],
      );

      if (!accionR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Acción no encontrada" });
      }

      const accion = accionR.rows[0];

      if (accion.estado === "INSUBSISTENTE") {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ message: "Esta acción ya está marcada como insubsistente" });
      }

      // Marcar como insubsistente
      await client.query(
        `
      UPDATE core.accion_personal
      SET estado = 'INSUBSISTENTE',
          motivo_insubsistente = $1
      WHERE id = $2
    `,
        [motivo || null, id],
      );

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.ACCION_INSUBSISTENTE,
        ...actorDe(req),
        servidorAfectadoId: accion.servidor_id,
        recursoTipo: "accion_personal",
        recursoId: id,
        detalle: { estado_anterior: accion.estado, motivo: motivo || null },
        descripcion: `Acción de Personal ${accion.codigo_elaboracion} marcada como insubsistente`,
      });
      await client.query("COMMIT");
      return res.json({
        message: `Acción ${accion.numero_elaboracion} marcada como insubsistente correctamente`,
      });
    } catch (err) {
      await client.query("ROLLBACK");
      if (responderSesionNoValida(err, res)) return;
      console.error("Error marcando acción como insubsistente:", err);
      return res
        .status(500)
        .json({ message: "Error procesando solicitud" });
    } finally {
      client.release();
    }
  },
);

export default router;
