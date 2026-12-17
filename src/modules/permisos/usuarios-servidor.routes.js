import { Router } from "express";
import { pool } from "../../db.js";
import { requireAuth } from "../../shared/middleware/auth.middleware.js";
import {
  RespuestaControlada,
  esUuid,
  exigirActorAdministrativo,
  requireAdministracionUath,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ConflictoReintentable,
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import {
  exigirVinculadasAdministrables,
  rechazarAltaVinculada,
} from "../../shared/autorizacion/cuentasServidor.js";
import {
  SQL_EXPIRA,
  auditarEmisionCredencial,
  credencialEmitida,
  prepararCredencial,
  rechazarPasswordAportada,
  responderConCredencial,
  sqlEstadoCredencial,
  traePassword,
} from "../../shared/autorizacion/credenciales.js";

const cedulaDeServidor = async (client, servidorId) =>
  (await client.query(`SELECT numero_identificacion FROM core.servidor WHERE id = $1`, [servidorId]))
    .rows.map((r) => r.numero_identificacion);

// 01B.1 (SEC-02, D-02): la consulta y administración de cuentas de
// servidores queda reservada al Administrador del Sistema y al Responsable
// UATH (cargo vigente en BD). Antes bastaba requireFirmante.

const router = Router();

// GET /api/permisos/usuarios-servidor
router.get(
  "/usuarios-servidor",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    const {
      page = 1,
      limit = 10,
      search = "",
      filtro = "todos",
      todas = "false",
    } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    try {
      // Condiciones de filtro
      let whereClause = `WHERE 1=1`;
      const values = [];
      let i = 1;

      if (todas !== "true") {
        whereClause += ` AND sv.activo = true`;
      }

      if (search) {
        whereClause += ` AND (sv.nombres ILIKE $${i} OR sv.numero_identificacion ILIKE $${i})`;
        values.push(`%${search}%`);
        i++;
      }

      if (filtro === "con_usuario") {
        whereClause += ` AND us.id IS NOT NULL`;
      } else if (filtro === "sin_usuario") {
        whereClause += ` AND us.id IS NULL`;
      }

      // Total para paginación
      const countResult = await pool.query(
        `
      SELECT COUNT(*) AS total
      FROM core.servidor sv
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      LEFT JOIN core.denominacion_puesto d ON d.id = p.denominacion_puesto_id
      LEFT JOIN core.usuario_servidor us ON us.servidor_id = sv.id
      ${whereClause}
    `,
        values,
      );

      const total = parseInt(countResult.rows[0].total);

      // Desglose con/sin usuario sobre la misma base de "activo/todas" +
      // "search", pero SIN el filtro con_usuario/sin_usuario — si se
      // calculara con ese filtro ya aplicado, el número sería siempre el
      // 100% de lo que se está viendo (circular). Antes esto se calculaba
      // en el frontend contando solo la página actual (10 filas), lo que
      // daba un desglose falso en cuanto hubiera más de una página.
      let whereBase = `WHERE 1=1`;
      const valuesBase = [];
      let j = 1;
      if (todas !== "true") whereBase += ` AND sv.activo = true`;
      if (search) {
        whereBase += ` AND (sv.nombres ILIKE $${j} OR sv.numero_identificacion ILIKE $${j})`;
        valuesBase.push(`%${search}%`);
        j++;
      }
      const desgloseResult = await pool.query(
        `
      SELECT
        COUNT(*) FILTER (WHERE us.id IS NOT NULL) AS con_usuario,
        COUNT(*) FILTER (WHERE us.id IS NULL) AS sin_usuario
      FROM core.servidor sv
      LEFT JOIN core.usuario_servidor us ON us.servidor_id = sv.id
      ${whereBase}
    `,
        valuesBase,
      );
      const conUsuario = parseInt(desgloseResult.rows[0].con_usuario);
      const sinUsuario = parseInt(desgloseResult.rows[0].sin_usuario);

      // Datos paginados
      const { rows } = await pool.query(
        `
      SELECT
        sv.id AS servidor_id,
        sv.nombres,
        sv.numero_identificacion AS cedula,
        sv.origen,
        sv.activo,
        u.nombre AS unidad_organica,
        d.nombre AS denominacion_puesto,
        us.id AS usuario_id,
        us.activo AS usuario_activo,
        ${sqlEstadoCredencial("us")} AS estado_credencial,
        TO_CHAR(us.credencial_expira_en AT TIME ZONE 'America/Guayaquil', 'YYYY-MM-DD HH24:MI') AS credencial_expira_en,
        sv.email,
        TO_CHAR(sv.fecha_ingreso, 'YYYY-MM-DD') AS fecha_ingreso
      FROM core.servidor sv
      LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      LEFT JOIN core.denominacion_puesto d ON d.id = p.denominacion_puesto_id
      LEFT JOIN core.usuario_servidor us ON us.servidor_id = sv.id
      ${whereClause}
      ORDER BY sv.nombres ASC
      LIMIT $${i} OFFSET $${i + 1}
    `,
        [...values, parseInt(limit), offset],
      );

      return res.json({
        data: rows,
        total,
        con_usuario: conUsuario,
        sin_usuario: sinUsuario,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.ceil(total / parseInt(limit)),
      });
    } catch (err) {
      console.error("Error obteniendo servidores:", err);
      return res
        .status(500)
        .json({ message: "Error obteniendo servidores" });
    }
  },
);

// POST /api/permisos/usuarios-servidor
// 01B.1: transacción administrativa (actor revalidado con su fila bloqueada)
// y protección de la cuenta de FIRMANTE vinculada (misma cédula).
// 01B.4C (D-08, P4-08): el operador ya no elige la contraseña; se emite una
// credencial temporal (72 h) devuelta una sola vez y auditada sin su valor.
router.post(
  "/usuarios-servidor",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    if (traePassword(req.body)) return rechazarPasswordAportada(res);
    const { servidor_id } = req.body ?? {};

    if (!servidor_id) {
      return res.status(400).json({ message: "servidor_id es requerido" });
    }
    if (!esUuid(String(servidor_id))) {
      return res.status(404).json({ message: "Servidor no encontrado" });
    }

    try {
      const credencial = await prepararCredencial();
      const cuenta = await ejecutarAdministrativa(
        req,
        { autorizarActor: exigirActorAdministrativo, cedulas: (client) => cedulaDeServidor(client, servidor_id) },
        async ({ client, jer, actor, firmantes, cedulas }) => {
          const sv = await client.query(
            `SELECT id, numero_identificacion FROM core.servidor WHERE id = $1 FOR UPDATE`,
            [servidor_id],
          );
          if (!sv.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");
          const cedula = sv.rows[0].numero_identificacion;
          if (!cedulas.includes(cedula)) throw new ConflictoReintentable("la cédula del servidor cambió");
          // Jerarquía primero (403 para la cuenta propia o de rango igual o superior).
          const vinculadas = exigirVinculadasAdministrables(actor, jer, firmantes, cedula);

          const existe = await client.query(
            `SELECT id FROM core.usuario_servidor WHERE servidor_id = $1`,
            [servidor_id],
          );
          if (existe.rowCount > 0) throw new RespuestaControlada(409, "Este servidor ya tiene usuario creado");
          // 01B.4C, B-01 (I1): sin cuenta redundante ni credencial inutilizable
          // para una persona con cuenta de firmante (409 sin efectos).
          rechazarAltaVinculada(vinculadas);

          const { rows } = await client.query(
            `INSERT INTO core.usuario_servidor (servidor_id, password_hash, debe_cambiar_password, credencial_expira_en)
             VALUES ($1, $2, true, ${SQL_EXPIRA}) RETURNING id, servidor_id, activo, created_at, credencial_expira_en`,
            [servidor_id, credencial.hash],
          );
          const { credencial_expira_en: expiraEn, ...fila } = rows[0];
          await auditarEmisionCredencial(client, {
            actorId: actor.id,
            cuenta: { tipo: "USUARIO_SERVIDOR", id: fila.id, servidorId: fila.servidor_id },
            operacion: "ALTA",
            expiraEn,
          });
          return { fila, expiraEn };
        },
      );
      return responderConCredencial(res, 201, {
        ...cuenta.fila,
        credencial_temporal: credencialEmitida(credencial.valor, cuenta.expiraEn),
      });
    } catch (err) {
      return responderError(res, err, "la creación del usuario");
    }
  },
);

// PUT /api/permisos/usuarios-servidor/:id
// 01B.1 (complemento del PO): el cambio de estado de una cuenta de servidor
// vinculada a un firmante de rango igual o superior (o al propio actor) se
// deniega, igual que el restablecimiento de contraseña.
router.put(
  "/usuarios-servidor/:id",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    const { id } = req.params;
    const { activo } = req.body;

    if (typeof activo !== "boolean") {
      return res.status(400).json({ message: "El campo activo debe ser booleano" });
    }
    if (!/^\d+$/.test(String(id))) {
      return res.status(404).json({ message: "Usuario no encontrado" });
    }

    try {
      const cuenta = await ejecutarAdministrativa(
        req,
        {
          autorizarActor: exigirActorAdministrativo,
          cedulas: async (client) =>
            (await client.query(
              `SELECT sv.numero_identificacion FROM core.usuario_servidor us
                 JOIN core.servidor sv ON sv.id = us.servidor_id WHERE us.id = $1`,
              [id],
            )).rows.map((r) => r.numero_identificacion),
        },
        async ({ client, jer, actor, firmantes, cedulas }) => {
          const r = await client.query(
            `SELECT us.id, sv.numero_identificacion
               FROM core.usuario_servidor us
               JOIN core.servidor sv ON sv.id = us.servidor_id
              WHERE us.id = $1
                FOR UPDATE OF sv, us`,
            [id],
          );
          if (!r.rows.length) throw new RespuestaControlada(404, "Usuario no encontrado");
          const cedula = r.rows[0].numero_identificacion;
          if (!cedulas.includes(cedula)) throw new ConflictoReintentable("la cédula del servidor cambió");
          exigirVinculadasAdministrables(actor, jer, firmantes, cedula);

          const { rows } = await client.query(
            `UPDATE core.usuario_servidor SET activo = $1 WHERE id = $2 RETURNING id, servidor_id, activo, debe_cambiar_password, created_at`,
            [activo, id],
          );
          return rows[0];
        },
      );
      return res.json(cuenta);
    } catch (err) {
      return responderError(res, err, "la actualización del usuario");
    }
  },
);

// POST /api/permisos/usuarios-servidor/:id/revocar-sesiones
// 01B.3 (T9): revoca TODAS las sesiones de la cuenta de servidor. Mismo
// patrón y jerarquía (D-01, cuentas vinculadas) que PUT /usuarios-servidor/:id.
router.post(
  "/usuarios-servidor/:id/revocar-sesiones",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    const { id } = req.params;
    if (!/^\d+$/.test(String(id))) {
      return res.status(404).json({ message: "Usuario no encontrado" });
    }
    try {
      const cuenta = await ejecutarAdministrativa(
        req,
        {
          autorizarActor: exigirActorAdministrativo,
          cedulas: async (client) =>
            (await client.query(
              `SELECT sv.numero_identificacion FROM core.usuario_servidor us
                 JOIN core.servidor sv ON sv.id = us.servidor_id WHERE us.id = $1`,
              [id],
            )).rows.map((r) => r.numero_identificacion),
        },
        async ({ client, jer, actor, firmantes, cedulas }) => {
          const r = await client.query(
            `SELECT us.id, sv.numero_identificacion
               FROM core.usuario_servidor us
               JOIN core.servidor sv ON sv.id = us.servidor_id
              WHERE us.id = $1
                FOR UPDATE OF sv, us`,
            [id],
          );
          if (!r.rows.length) throw new RespuestaControlada(404, "Usuario no encontrado");
          const cedula = r.rows[0].numero_identificacion;
          if (!cedulas.includes(cedula)) throw new ConflictoReintentable("la cédula del servidor cambió");
          exigirVinculadasAdministrables(actor, jer, firmantes, cedula);
          const { rows } = await client.query(
            `UPDATE core.usuario_servidor SET version_sesion = version_sesion + 1 WHERE id = $1 RETURNING id, servidor_id`,
            [id],
          );
          return rows[0];
        },
      );
      return res.json({ message: "Sesiones revocadas", cuenta });
    } catch (err) {
      return responderError(res, err, "la revocación de sesiones");
    }
  },
);

export default router;
