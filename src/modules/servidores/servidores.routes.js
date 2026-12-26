import { Router } from "express";
import { perfilDeAlcance } from "../../shared/autorizacion/alcance.js";
import { pool } from "../../db.js";
import { resetPasswordServidor } from "./servidores.controller.js";
import {
  ConflictoReintentable,
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import { RespuestaControlada, esUuid } from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  requireAuth,
  requireFirmante,
} from "../../shared/middleware/auth.middleware.js";
import { requireCargo } from "../../shared/middleware/requireCargo.middleware.js";
import { CARGO_IDS } from "../../shared/constants/cargos.js";
import { requireAdministracionUath } from "../../shared/autorizacion/jerarquiaCuentas.js";
import { bloquearIdentificaciones } from "../../shared/autorizacion/identificaciones.js";
import { cancelarBorradoServidor, encolarBorradoServidor } from "../biometricos/biometricos.service.js";

const router = Router();
// GET /api/servidores/:cedula/situacion-actual
// Sin auth, cualquiera (sin login) podía consultar nombre, puesto, unidad
// y RMU (remuneración) de cualquier cédula del hospital, solo adivinando
// el número. Mismo patrón de lectura que "Servidores actuales" de una
// unidad (requireFirmante, no el requireCargo más estricto, porque es
// de solo lectura y la usa cualquier firmante al crear una Acción).
router.get(
  "/:cedula/situacion-actual",
  requireAuth,
  requireFirmante,
  async (req, res) => {
  const { cedula } = req.params;

  const sql = `
    SELECT
      sv.id AS servidor_id,
      p.id AS puesto_id,

      sv.numero_identificacion AS cedula,
      sv.nombres,
      sv.canton AS lugar_trabajo,

      p.partida_individual,
      p.estado_puesto,
      p.grado,
      p.rmu_puesto,

      u.id AS unidad_organica_id,
      u.nombre AS unidad_organica,

      d.id AS denominacion_puesto_id,
      d.nombre AS denominacion_puesto,

      eo.id AS escala_ocupacional_id,
      eo.nombre AS grupo_ocupacional,

      p.nivel_gestion_id,
      ng.nombre AS nivel_gestion

    FROM core.servidor sv
    JOIN core.asignacion_puesto ap
      ON ap.servidor_id = sv.id
     AND ap.estado = 'ACTIVA'
    JOIN core.puesto p
      ON p.id = ap.puesto_id
    JOIN core.unidad_organica u
      ON u.id = p.unidad_organica_id
    JOIN core.denominacion_puesto d
      ON d.id = p.denominacion_puesto_id
    LEFT JOIN core.escala_ocupacional eo
      ON eo.id = p.escala_ocupacional_id

    LEFT JOIN core.nivel_gestion ng
      ON ng.id = p.nivel_gestion_id

    WHERE sv.numero_identificacion = $1
      AND ($2::boolean OR u.id = ANY($3::uuid[]))
    ORDER BY ap.fecha_inicio DESC NULLS LAST
    LIMIT 1;
  `;

    // 01B.4A (D-06; P4-02, P4-03, P4-05): consulta global para ADM, RESP,
    // ASIS y Gerente; un jefe, solo servidores de sus unidades (unidad de la
    // asignación ACTIVA). Fuera de alcance → la misma respuesta 404.
    const alcance = await perfilDeAlcance(pool, req.user);
    const { rows } = await pool.query(sql, [
      cedula,
      alcance.global || alcance.esGerente,
      alcance.unidades,
    ]);
    if (!rows.length)
      return res.status(404).json({ message: "Servidor no encontrado" });
    res.json(rows[0]);
  },
);

// POST /api/servidores/manual
// Registra un servidor que NO consta en el distributivo (origen='MANUAL'),
// junto con un puesto sintético y su asignación activa, para poder crear
// una Acción de Personal sin depender de que exista previamente en el
// Excel institucional. A partir de aquí el servidor se comporta igual que
// uno del distributivo: GET /:cedula/situacion-actual lo encuentra por el
// mismo JOIN, y POST /api/acciones no requiere ningún cambio.
router.post(
  "/manual",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const numeroIdentificacion = String(
      req.body?.numero_identificacion ?? "",
    ).trim();
    const nombres = String(req.body?.nombres ?? "").trim();
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const fechaIngreso = req.body?.fecha_ingreso
      ? String(req.body.fecha_ingreso).trim()
      : null;
    const regimenLaboralId = req.body?.regimen_laboral_id || null;
    const unidadOrganicaId = req.body?.unidad_organica_id || null;
    const denominacionPuestoId = req.body?.denominacion_puesto_id || null;
    const canton = req.body?.canton
      ? String(req.body.canton).trim()
      : null;
    const escalaOcupacionalId = req.body?.escala_ocupacional_id || null;
    const grado = req.body?.grado ? String(req.body.grado).trim() : null;
    const partidaIndividual = String(
      req.body?.partida_individual ?? "",
    ).trim();
    // rmu_puesto NUNCA se toma del body: se deriva server-side desde
    // escala + grado (misma fuente que GET /catalogos/rmu), igual que en
    // el formulario normal, donde el campo es de solo lectura.

    if (!/^\d{9,10}$/.test(numeroIdentificacion)) {
      return res
        .status(400)
        .json({ message: "La cédula debe tener 9 o 10 dígitos numéricos" });
    }
    if (!nombres) {
      return res.status(400).json({ message: "Los nombres son requeridos" });
    }
    // email y fecha_ingreso son obligatorios aquí porque, a diferencia de
    // un servidor que llega por el distributivo oficial (que siempre trae
    // ambos), un servidor MANUAL no tiene ninguna otra vía para
    // completarlos después — y de ellos dependen, respectivamente, todo
    // el envío de correos de notificación y el cron de acumulación
    // mensual de saldo de permisos (que excluye en silencio a cualquier
    // servidor con fecha_ingreso NULL).
    if (!email || !email.includes("@")) {
      return res
        .status(400)
        .json({ message: "El correo institucional es requerido" });
    }
    if (!fechaIngreso || !/^\d{4}-\d{2}-\d{2}$/.test(fechaIngreso)) {
      return res
        .status(400)
        .json({ message: "La fecha de ingreso es requerida" });
    }
    if (!canton) {
      return res.status(400).json({
        message: "El lugar de trabajo / cantón es requerido",
      });
    }
    if (!regimenLaboralId) {
      return res
        .status(400)
        .json({ message: "El régimen laboral es requerido" });
    }
    if (!unidadOrganicaId) {
      return res
        .status(400)
        .json({ message: "La unidad administrativa es requerida" });
    }
    if (!denominacionPuestoId) {
      return res
        .status(400)
        .json({ message: "La denominación de puesto es requerida" });
    }
    if (!partidaIndividual) {
      return res
        .status(400)
        .json({ message: "La partida individual es requerida" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // 01B.1: participa en la serialización de identificaciones
      // (identificaciones.js) — una cédula nueva no puede aparecer mientras
      // otra operación decide sobre cuentas vinculadas a ella.
      await bloquearIdentificaciones(client, [numeroIdentificacion]);

      const dup = await client.query(
        `SELECT id FROM core.servidor WHERE numero_identificacion = $1 LIMIT 1`,
        [numeroIdentificacion],
      );
      if (dup.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message:
            "Ya existe un servidor registrado con esta cédula. Utilice la opción 'Servidor registrado en distributivo'.",
        });
      }

      const [regimenR, unidadR, denomR] = await Promise.all([
        client.query(`SELECT id FROM core.regimen_laboral WHERE id = $1`, [
          regimenLaboralId,
        ]),
        client.query(`SELECT id FROM core.unidad_organica WHERE id = $1`, [
          unidadOrganicaId,
        ]),
        client.query(
          `SELECT id FROM core.denominacion_puesto WHERE id = $1`,
          [denominacionPuestoId],
        ),
      ]);
      if (!regimenR.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({ message: "El régimen laboral seleccionado no existe" });
      }
      if (!unidadR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "La unidad administrativa seleccionada no existe",
        });
      }
      if (!denomR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "La denominación de puesto seleccionada no existe",
        });
      }
      if (escalaOcupacionalId) {
        const escalaR = await client.query(
          `SELECT id FROM core.escala_ocupacional WHERE id = $1`,
          [escalaOcupacionalId],
        );
        if (!escalaR.rows.length) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            message: "La escala ocupacional seleccionada no existe",
          });
        }
      }

      // RMU: igual que /catalogos/rmu, se calcula desde escala+grado sobre
      // los puestos ya existentes. Si la combinación no tiene precedente,
      // queda NULL (no se inventa un valor ni se confía en el del cliente).
      let rmuPuesto = null;
      if (escalaOcupacionalId && grado) {
        const rmuR = await client.query(
          `
          SELECT MAX(rmu_puesto) AS rmu
          FROM core.puesto
          WHERE escala_ocupacional_id = $1
            AND grado = $2
            AND rmu_puesto IS NOT NULL;
          `,
          [escalaOcupacionalId, grado],
        );
        rmuPuesto = rmuR.rows[0]?.rmu ?? null;
      }

      const servidorR = await client.query(
        `
        INSERT INTO core.servidor
          (tipo_identificacion, numero_identificacion, nombres, estado_servidor, origen, canton, email, fecha_ingreso)
        VALUES ('Cedula', $1, $2, 'ACTIVO', 'MANUAL', $3, $4, $5)
        RETURNING id;
        `,
        [numeroIdentificacion, nombres, canton, email, fechaIngreso],
      );
      const servidorId = servidorR.rows[0].id;

      const puestoR = await client.query(
        `
        INSERT INTO core.puesto
          (regimen_laboral_id, codigo_modalidad_laboral, partida_individual,
           unidad_organica_id, denominacion_puesto_id, escala_ocupacional_id,
           grado, rmu_puesto, origen)
        VALUES ($1, 'MANUAL', $2, $3, $4, $5, $6, $7, 'MANUAL')
        RETURNING id;
        `,
        [
          regimenLaboralId,
          partidaIndividual,
          unidadOrganicaId,
          denominacionPuestoId,
          escalaOcupacionalId,
          grado,
          rmuPuesto,
        ],
      );
      const puestoId = puestoR.rows[0].id;

      await client.query(
        `
        INSERT INTO core.asignacion_puesto (puesto_id, servidor_id, fecha_inicio, estado)
        VALUES ($1, $2, CURRENT_DATE, 'ACTIVA');
        `,
        [puestoId, servidorId],
      );

      await client.query("COMMIT");

      return res.status(201).json({
        message: "Servidor registrado correctamente",
        servidor_id: servidorId,
        puesto_id: puestoId,
        numero_identificacion: numeroIdentificacion,
        nombres,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505") {
        return res.status(409).json({
          message:
            "Ya existe un registro con estos datos (cédula o partida individual duplicada).",
        });
      }
      console.error("Error registrando servidor manual:", error);
      return res
        .status(500)
        .json({ message: "No se pudo registrar el servidor" });
    } finally {
      client.release();
    }
  },
);

// GET /api/servidores/manual/:servidorId
// Devuelve los datos editables (servidor + puesto activo) de un servidor
// registrado manualmente, para prellenar el formulario de edición. Los
// servidores con origen='EXCEL' (provenientes del distributivo) nunca son
// editables por esta vía.
router.get(
  "/manual/:servidorId",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const { servidorId } = req.params;
    try {
      const servidorR = await pool.query(
        `SELECT id, numero_identificacion, nombres, canton, email, origen,
                TO_CHAR(fecha_ingreso, 'YYYY-MM-DD') AS fecha_ingreso
         FROM core.servidor WHERE id = $1`,
        [servidorId],
      );
      if (!servidorR.rows.length) {
        return res.status(404).json({ message: "Servidor no encontrado" });
      }
      const servidor = servidorR.rows[0];
      if (servidor.origen !== "MANUAL") {
        return res.status(403).json({
          message:
            "Solo se pueden editar servidores registrados manualmente (origen MANUAL)",
        });
      }

      const puestoR = await pool.query(
        `
        SELECT p.id AS puesto_id, p.regimen_laboral_id, p.unidad_organica_id,
               p.denominacion_puesto_id, p.escala_ocupacional_id, p.grado,
               p.rmu_puesto, p.partida_individual
        FROM core.asignacion_puesto ap
        JOIN core.puesto p ON p.id = ap.puesto_id
        WHERE ap.servidor_id = $1 AND ap.estado = 'ACTIVA'
        ORDER BY ap.fecha_inicio DESC NULLS LAST
        LIMIT 1;
        `,
        [servidorId],
      );

      return res.json({
        servidor_id: servidor.id,
        numero_identificacion: servidor.numero_identificacion,
        nombres: servidor.nombres,
        canton: servidor.canton,
        email: servidor.email,
        fecha_ingreso: servidor.fecha_ingreso,
        ...(puestoR.rows[0] || {}),
      });
    } catch (error) {
      console.error("Error obteniendo servidor manual:", error);
      return res.status(500).json({ message: "No se pudo obtener el servidor" });
    }
  },
);

// PUT /api/servidores/manual/:servidorId
// Actualiza los datos de un servidor + puesto registrados manualmente
// (mismos campos y validaciones que POST /manual). Verifica en el
// servidor, no solo en el frontend, que tanto el servidor como su puesto
// activo tengan origen='MANUAL' antes de permitir cualquier cambio.
router.put(
  "/manual/:servidorId",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const { servidorId } = req.params;
    const numeroIdentificacion = String(
      req.body?.numero_identificacion ?? "",
    ).trim();
    const nombres = String(req.body?.nombres ?? "").trim();
    const email = String(req.body?.email ?? "").trim().toLowerCase();
    const fechaIngreso = req.body?.fecha_ingreso
      ? String(req.body.fecha_ingreso).trim()
      : null;
    const regimenLaboralId = req.body?.regimen_laboral_id || null;
    const unidadOrganicaId = req.body?.unidad_organica_id || null;
    const denominacionPuestoId = req.body?.denominacion_puesto_id || null;
    const canton = req.body?.canton ? String(req.body.canton).trim() : null;
    const escalaOcupacionalId = req.body?.escala_ocupacional_id || null;
    const grado = req.body?.grado ? String(req.body.grado).trim() : null;
    const partidaIndividual = String(
      req.body?.partida_individual ?? "",
    ).trim();

    if (!/^\d{9,10}$/.test(numeroIdentificacion)) {
      return res
        .status(400)
        .json({ message: "La cédula debe tener 9 o 10 dígitos numéricos" });
    }
    if (!nombres) {
      return res.status(400).json({ message: "Los nombres son requeridos" });
    }
    if (!email || !email.includes("@")) {
      return res
        .status(400)
        .json({ message: "El correo institucional es requerido" });
    }
    if (!fechaIngreso || !/^\d{4}-\d{2}-\d{2}$/.test(fechaIngreso)) {
      return res
        .status(400)
        .json({ message: "La fecha de ingreso es requerida" });
    }
    if (!canton) {
      return res.status(400).json({
        message: "El lugar de trabajo / cantón es requerido",
      });
    }
    if (!regimenLaboralId) {
      return res
        .status(400)
        .json({ message: "El régimen laboral es requerido" });
    }
    if (!unidadOrganicaId) {
      return res
        .status(400)
        .json({ message: "La unidad administrativa es requerida" });
    }
    if (!denominacionPuestoId) {
      return res
        .status(400)
        .json({ message: "La denominación de puesto es requerida" });
    }
    if (!partidaIndividual) {
      return res
        .status(400)
        .json({ message: "La partida individual es requerida" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // 01B.1: participa en la serialización de identificaciones
      // (identificaciones.js): bloquea la cédula actual y la nueva antes de
      // cambiarla, para que ninguna operación sobre cuentas vinculadas
      // decida con un vínculo que está cambiando.
      const cedulaLeida = (await client.query(
        `SELECT numero_identificacion FROM core.servidor WHERE id = $1`,
        [servidorId],
      )).rows[0]?.numero_identificacion;
      await bloquearIdentificaciones(client, [numeroIdentificacion, cedulaLeida]);

      const servidorR = await client.query(
        `SELECT id, origen, numero_identificacion FROM core.servidor WHERE id = $1 FOR UPDATE`,
        [servidorId],
      );
      if (!servidorR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ message: "Servidor no encontrado" });
      }
      if (servidorR.rows[0].numero_identificacion !== cedulaLeida) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: "La identificación del servidor cambió durante la operación; no se aplicó ningún cambio. Reintente.",
          reintentable: true,
        });
      }
      if (servidorR.rows[0].origen !== "MANUAL") {
        await client.query("ROLLBACK");
        return res.status(403).json({
          message:
            "Solo se pueden editar servidores registrados manualmente (origen MANUAL)",
        });
      }

      const puestoActualR = await client.query(
        `
        SELECT p.id, p.origen
        FROM core.asignacion_puesto ap
        JOIN core.puesto p ON p.id = ap.puesto_id
        WHERE ap.servidor_id = $1 AND ap.estado = 'ACTIVA'
        ORDER BY ap.fecha_inicio DESC NULLS LAST
        LIMIT 1;
        `,
        [servidorId],
      );
      if (
        !puestoActualR.rows.length ||
        puestoActualR.rows[0].origen !== "MANUAL"
      ) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          message: "El puesto activo de este servidor no es editable",
        });
      }
      const puestoId = puestoActualR.rows[0].id;

      const dup = await client.query(
        `SELECT id FROM core.servidor WHERE numero_identificacion = $1 AND id <> $2 LIMIT 1`,
        [numeroIdentificacion, servidorId],
      );
      if (dup.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          message: "Ya existe otro servidor registrado con esta cédula.",
        });
      }

      const [regimenR, unidadR, denomR] = await Promise.all([
        client.query(`SELECT id FROM core.regimen_laboral WHERE id = $1`, [
          regimenLaboralId,
        ]),
        client.query(`SELECT id FROM core.unidad_organica WHERE id = $1`, [
          unidadOrganicaId,
        ]),
        client.query(
          `SELECT id FROM core.denominacion_puesto WHERE id = $1`,
          [denominacionPuestoId],
        ),
      ]);
      if (!regimenR.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(400)
          .json({ message: "El régimen laboral seleccionado no existe" });
      }
      if (!unidadR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "La unidad administrativa seleccionada no existe",
        });
      }
      if (!denomR.rows.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          message: "La denominación de puesto seleccionada no existe",
        });
      }
      if (escalaOcupacionalId) {
        const escalaR = await client.query(
          `SELECT id FROM core.escala_ocupacional WHERE id = $1`,
          [escalaOcupacionalId],
        );
        if (!escalaR.rows.length) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            message: "La escala ocupacional seleccionada no existe",
          });
        }
      }

      // RMU: misma lógica que en el registro (MAX sobre precedentes con
      // igual escala+grado). No se toma del body.
      let rmuPuesto = null;
      if (escalaOcupacionalId && grado) {
        const rmuR = await client.query(
          `
          SELECT MAX(rmu_puesto) AS rmu
          FROM core.puesto
          WHERE escala_ocupacional_id = $1
            AND grado = $2
            AND rmu_puesto IS NOT NULL;
          `,
          [escalaOcupacionalId, grado],
        );
        rmuPuesto = rmuR.rows[0]?.rmu ?? null;
      }

      await client.query(
        `UPDATE core.servidor
         SET numero_identificacion = $1, nombres = $2, canton = $3, email = $4, fecha_ingreso = $5
         WHERE id = $6;`,
        [numeroIdentificacion, nombres, canton, email, fechaIngreso, servidorId],
      );

      await client.query(
        `
        UPDATE core.puesto
        SET regimen_laboral_id = $1,
            partida_individual = $2,
            unidad_organica_id = $3,
            denominacion_puesto_id = $4,
            escala_ocupacional_id = $5,
            grado = $6,
            rmu_puesto = $7
        WHERE id = $8;
        `,
        [
          regimenLaboralId,
          partidaIndividual,
          unidadOrganicaId,
          denominacionPuestoId,
          escalaOcupacionalId,
          grado,
          rmuPuesto,
          puestoId,
        ],
      );

      await client.query("COMMIT");

      return res.json({
        message: "Servidor actualizado correctamente",
        servidor_id: servidorId,
        puesto_id: puestoId,
        numero_identificacion: numeroIdentificacion,
        nombres,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505") {
        return res.status(409).json({
          message:
            "Ya existe un registro con estos datos (cédula o partida individual duplicada).",
        });
      }
      console.error("Error actualizando servidor manual:", error);
      return res
        .status(500)
        .json({ message: "No se pudo actualizar el servidor" });
    } finally {
      client.release();
    }
  },
);

// PATCH /api/servidores/:id/reset-password
// 01B.1 (SEC-12, D-02): las cuentas de servidores las administran solo el
// Administrador del Sistema y el Responsable UATH (cargo vigente en BD).
// El Asistente UATH, que antes estaba admitido, podía por esta vía tomar
// la cuenta de FIRMANTE vinculada de un superior; la jerarquía sobre esa
// cuenta vinculada se aplica en el controlador.
router.patch(
  "/:id/reset-password",
  requireAuth,
  requireAdministracionUath,
  resetPasswordServidor,
);

// PATCH /api/servidores/:id/activo
// Da de baja (o reactiva) a un servidor — independiente de
// estado_servidor (viene del distributivo oficial) y de
// usuario_servidor.activo (solo aplica a quien tiene cuenta creada). Un
// servidor inactivo no puede iniciar sesión (ver auth.controller.js) ni
// se le pueden crear nuevas Acciones de Personal (ver POST /api/acciones).
router.patch(
  "/:id/activo",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const { id } = req.params;
    const { activo } = req.body;

    if (typeof activo !== "boolean") {
      return res.status(400).json({ message: "El campo activo debe ser booleano" });
    }
    if (!esUuid(id)) {
      return res.status(404).json({ message: "Servidor no encontrado" });
    }

    // 01B.3 (R6, consistencia): el cambio de `activo` dispara la revocación de
    // la cuenta de servidor y de la de firmante vinculada (T5, trigger
    // servidor → usuario_servidor → firmante). Para no invertir el orden de
    // bloqueo de las transacciones administrativas (firmantes → sesión →
    // servidor/cuenta; p. ej. el restablecimiento de contraseña) y evitar el
    // interbloqueo, la baja corre en la misma transacción administrativa:
    // identificación → firmantes vinculados (y actor) → sesión del actor →
    // servidor; interbloqueos y esperas agotadas se reintentan y, si
    // persisten, 409 sin efectos. La regla de acceso no cambia: la decide
    // requireCargo antes del handler, y un cambio posterior del cargo o del
    // estado del actor revoca su sesión, que se comprueba aquí bajo bloqueo.
    try {
      const fila = await ejecutarAdministrativa(
        req,
        {
          autorizarActor: () => {},
          cedulas: async (client) =>
            (await client.query(`SELECT numero_identificacion FROM core.servidor WHERE id = $1`, [id]))
              .rows.map((r) => r.numero_identificacion),
        },
        async ({ client, cedulas }) => {
          const actual = await client.query(
            `SELECT numero_identificacion FROM core.servidor WHERE id = $1 FOR UPDATE`,
            [id],
          );
          if (!actual.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");
          if (!cedulas.includes(actual.rows[0].numero_identificacion)) {
            throw new ConflictoReintentable("la cédula del servidor cambió");
          }
          const { rows } = await client.query(
            `UPDATE core.servidor SET activo = $1 WHERE id = $2 RETURNING id, activo`,
            [activo, id],
          );
          return rows[0];
        },
      );

      // Baja: se pide a los relojes borrar su huella y rostro (tienen un cupo
      // de usuarios). Reactivación: se anula lo que aún no se haya entregado.
      // Un fallo aquí no deshace la baja, que ya está confirmada.
      try {
        if (activo) await cancelarBorradoServidor(pool, id);
        else await encolarBorradoServidor(pool, id, "Servidor dado de baja");
      } catch (err) {
        console.error("Error al preparar el borrado en los relojes:", err.message);
      }

      return res.json({
        message: activo
          ? "Servidor reactivado"
          : "Servidor dado de baja — ya no podrá iniciar sesión ni tener nuevas Acciones de Personal",
        ...fila,
      });
    } catch (err) {
      return responderError(res, err, "la actualización del estado del servidor");
    }
  },
);

export default router;
