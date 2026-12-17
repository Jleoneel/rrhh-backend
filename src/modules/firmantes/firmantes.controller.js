import { pool } from "../../db.js";
import { CARGO_NOMBRES } from "../../shared/constants/cargos.js";
import {
  RespuestaControlada,
  cargoPorNombre,
  exigirActorAdministrativo,
  exigirAdministrable,
  exigirCargoAsignable,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import {
  SQL_EXPIRA,
  auditarEmisionCredencial,
  credencialEmitida,
  prepararCredencial,
  rechazarPasswordAportada,
  responderConCredencial,
  traePassword,
} from "../../shared/autorizacion/credenciales.js";

// 01B.1 (B-02): toda escritura se decide y persiste en UNA transacción con
// las filas del actor y del objetivo bloqueadas y revalidadas
// (transaccionAdministrativa.js). Los hashes bcrypt se calculan ANTES de
// abrirla para no prolongar los bloqueos.
// 01B.4C (D-08, P4-08): el operador ya no elige la contraseña. El alta y el
// restablecimiento emiten una credencial temporal aleatoria (72 h), que se
// devuelve UNA vez (no-store) y se audita sin su valor (Q-C5).
const MENSAJES_CUENTA = {
  propia: "No puede modificar su propio cargo ni su estado",
  superior: "No puede modificar una cuenta de rango igual o superior",
};
const MENSAJES_RESET = {
  propia: "Use el cambio de contraseña para su propia cuenta",
  superior: "No puede restablecer la contraseña de una cuenta de rango igual o superior",
};

const CARGOS_PERMITIDOS = [
  CARGO_NOMBRES.ASISTENTE_UATH,
  CARGO_NOMBRES.AUXILIAR_UATH,
  CARGO_NOMBRES.ANALISTA_TALENTO_HUMANO,
  "RESPONSABLE DE LA UATH",
  "JEFE DE AREA",
  "ADMINISTRADOR DEL SISTEMA",
  "GERENTE HOSPITALARIO ENCARGADO",
];

export async function listFirmantesUath(req, res) {
  try {
    const { rows } = await pool.query(
      `
      SELECT 
        f.id, f.numero_identificacion AS cedula,
        f.nombre, f.activo, f.cargo_id,
        c.nombre AS cargo_nombre
      FROM core.firmante f
      LEFT JOIN core.cargo c ON c.id = f.cargo_id
      WHERE c.nombre = ANY($1)
      ORDER BY c.nombre, f.nombre ASC;
    `,
      [CARGOS_PERMITIDOS],
    );
    return res.json(rows);
  } catch (error) {
    return responderError(res, error, "el listado de firmantes");
  }
}

export async function createFirmanteUath(req, res) {
  if (traePassword(req.body)) return rechazarPasswordAportada(res);
  const { cedula, nombre, cargo } = req.body ?? {};

  if (!cedula || !nombre || !cargo) {
    return res
      .status(400)
      .json({ message: "cedula, nombre y cargo son requeridos" });
  }

  if (!CARGOS_PERMITIDOS.includes(cargo)) {
    return res.status(400).json({ message: "Cargo no permitido" });
  }

  const cleanCedula = String(cedula).trim();
  if (!/^\d{10}$/.test(cleanCedula)) {
    return res.status(400).json({ message: "La cédula debe tener 10 dígitos" });
  }

  try {
    const credencial = await prepararCredencial();
    // La cédula nueva se bloquea (identificaciones.js): ninguna operación
    // sobre cuentas vinculadas a ella puede decidir a la vez que el alta.
    const firmante = await ejecutarAdministrativa(req, { autorizarActor: exigirActorAdministrativo, cedulas: [cleanCedula] }, async ({ client, jer, actor }) => {
      const cargoId = await cargoPorNombre(client, cargo);
      if (!cargoId) throw new RespuestaControlada(400, `No existe (o no es único) el cargo '${cargo}'`);
      // D-01: solo el administrador asigna cargos privilegiados.
      exigirCargoAsignable(actor, cargoId, jer);

      const existe = await client.query(
        `SELECT 1 FROM core.firmante WHERE numero_identificacion = $1 LIMIT 1`,
        [cleanCedula],
      );
      if (existe.rowCount > 0) throw new RespuestaControlada(409, "Ya existe un firmante con esa cédula");

      const { rows } = await client.query(
        `
        INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash,
                                   debe_cambiar_password, credencial_expira_en)
        VALUES ($1, $2, true, $3, $4, true, ${SQL_EXPIRA})
        RETURNING id, numero_identificacion AS cedula, nombre, activo, cargo_id, credencial_expira_en
      `,
        [cleanCedula, String(nombre).trim(), cargoId, credencial.hash],
      );
      const { credencial_expira_en: expiraEn, ...fila } = rows[0];
      await auditarEmisionCredencial(client, {
        actorId: actor.id, cuenta: { tipo: "FIRMANTE", id: fila.id }, operacion: "ALTA", expiraEn,
      });
      return { fila, expiraEn };
    });
    return responderConCredencial(res, 201, {
      message: "Firmante creado. Entregue la credencial temporal por el canal institucional.",
      firmante: firmante.fila,
      credencial_temporal: credencialEmitida(credencial.valor, firmante.expiraEn),
    });
  } catch (error) {
    return responderError(res, error, "la creación del firmante");
  }
}

export async function updateFirmante(req, res) {
  const { id } = req.params;
  const { nombre, activo, cargo } = req.body;

  if (nombre == null && activo == null && cargo == null) {
    return res
      .status(400)
      .json({ message: "Debe enviar nombre, activo y/o cargo" });
  }
  if (cargo != null && !CARGOS_PERMITIDOS.includes(cargo)) {
    return res.status(400).json({ message: "Cargo no permitido" });
  }

  try {
    const firmante = await ejecutarAdministrativa(
      req,
      { autorizarActor: exigirActorAdministrativo, firmantes: [id] },
      async ({ client, jer, actor, firmantes }) => {
        const objetivo = firmantes.porId.get(id);
        if (!objetivo) throw new RespuestaControlada(404, "Firmante no encontrado");

        let cargoNuevo = null;
        if (cargo != null) {
          cargoNuevo = await cargoPorNombre(client, cargo);
          if (!cargoNuevo) throw new RespuestaControlada(400, `No existe (o no es único) el cargo '${cargo}'`);
        }
        const cambiaCargo = cargoNuevo != null && cargoNuevo !== objetivo.cargo_id;
        const cambiaActivo = typeof activo === "boolean" && activo !== objetivo.activo;

        if (actor.id === objetivo.id) {
          // D-01: autoescalada — nadie altera su propio cargo ni su estado.
          if (cambiaCargo || cambiaActivo) throw new RespuestaControlada(403, MENSAJES_CUENTA.propia);
        } else {
          // D-01: cuentas superiores (RESP solo administra cuentas inferiores).
          exigirAdministrable(actor, objetivo, jer, MENSAJES_CUENTA);
        }
        // D-01: solo el administrador asigna cargos privilegiados.
        if (cambiaCargo) exigirCargoAsignable(actor, cargoNuevo, jer);

        const { rows } = await client.query(
          `
          UPDATE core.firmante
          SET
            nombre = COALESCE($2, nombre),
            activo = COALESCE($3, activo),
            cargo_id = COALESCE($4, cargo_id)
          WHERE id = $1
          RETURNING id,
                    numero_identificacion AS cedula,
                    nombre,
                    activo,
                    cargo_id
          `,
          [
            objetivo.id,
            nombre?.trim?.() ?? null,
            typeof activo === "boolean" ? activo : null,
            cargoNuevo,
          ],
        );
        return rows[0];
      },
    );
    return res.json({ message: "Firmante actualizado", firmante });
  } catch (error) {
    return responderError(res, error, "la actualización del firmante");
  }
}

const MENSAJE_CUENTA_INACTIVA =
  "La cuenta de firmante está inactiva y no puede iniciar sesión: no se emite ninguna credencial. " +
  "Reactívela primero, si corresponde institucionalmente, y genere después la credencial temporal.";

export async function resetPasswordFirmante(req, res) {
  const { id } = req.params;
  if (traePassword(req.body)) return rechazarPasswordAportada(res);

  try {
    const credencial = await prepararCredencial();
    const firmante = await ejecutarAdministrativa(
      req,
      { autorizarActor: exigirActorAdministrativo, firmantes: [id] },
      async ({ client, jer, actor, firmantes }) => {
        const objetivo = firmantes.porId.get(id);
        if (!objetivo) throw new RespuestaControlada(404, "Firmante no encontrado");
        // SEC-12 / D-01: nunca la propia ni la de una cuenta de rango igual o superior.
        exigirAdministrable(actor, objetivo, jer, MENSAJES_RESET);
        // 01B.4C, B-01: una cuenta inactiva no puede iniciar sesión; su
        // credencial sería inutilizable (409 sin efectos).
        if (objetivo.activo !== true) {
          throw new RespuestaControlada(409, MENSAJE_CUENTA_INACTIVA, { codigo: "CUENTA_INACTIVA" });
        }
        const { rows } = await client.query(
          `
          UPDATE core.firmante
             SET password_hash = $2, debe_cambiar_password = true, credencial_expira_en = ${SQL_EXPIRA}
           WHERE id = $1
          RETURNING id, numero_identificacion AS cedula, nombre, credencial_expira_en
        `,
          [objetivo.id, credencial.hash],
        );
        const { credencial_expira_en: expiraEn, ...fila } = rows[0];
        await auditarEmisionCredencial(client, {
          actorId: actor.id, cuenta: { tipo: "FIRMANTE", id: fila.id }, operacion: "RESTABLECIMIENTO", expiraEn,
        });
        return { fila, expiraEn };
      },
    );
    return responderConCredencial(res, 200, {
      message: "Credencial temporal emitida. Entregue la credencial por el canal institucional.",
      firmante: firmante.fila,
      credencial_temporal: credencialEmitida(credencial.valor, firmante.expiraEn),
    });
  } catch (error) {
    return responderError(res, error, "el restablecimiento de contraseña");
  }
}

// 01B.3 (T9): revocación administrativa de TODAS las sesiones de un firmante.
// Solo Administrador del Sistema y Responsable UATH, con la jerarquía D-01
// (nunca la propia ni la de una cuenta de rango igual o superior). Incrementa
// version_sesion en 1 (el trigger solo admite +1).
const MENSAJES_REVOCAR = {
  propia: "Use «Cerrar sesión» para su propia cuenta",
  superior: "No puede revocar las sesiones de una cuenta de rango igual o superior",
};

export async function revocarSesionesFirmante(req, res) {
  const { id } = req.params;
  try {
    const firmante = await ejecutarAdministrativa(
      req,
      { autorizarActor: exigirActorAdministrativo, firmantes: [id] },
      async ({ client, jer, actor, firmantes }) => {
        const objetivo = firmantes.porId.get(id);
        if (!objetivo) throw new RespuestaControlada(404, "Firmante no encontrado");
        exigirAdministrable(actor, objetivo, jer, MENSAJES_REVOCAR);
        const { rows } = await client.query(
          `UPDATE core.firmante SET version_sesion = version_sesion + 1 WHERE id = $1
           RETURNING id, nombre`,
          [objetivo.id],
        );
        return rows[0];
      },
    );
    return res.json({ message: "Sesiones revocadas", firmante });
  } catch (error) {
    return responderError(res, error, "la revocación de sesiones");
  }
}
