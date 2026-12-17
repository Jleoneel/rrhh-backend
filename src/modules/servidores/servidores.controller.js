import {
  RespuestaControlada,
  esUuid,
  exigirActorAdministrativo,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ConflictoReintentable,
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import {
  exigirVinculadasActivas,
  exigirVinculadasAdministrables,
} from "../../shared/autorizacion/cuentasServidor.js";
import {
  SQL_EXPIRA,
  auditarEmisionCredencial,
  credencialEmitida,
  prepararCredencial,
  rechazarPasswordAportada,
  responderConCredencial,
  traePassword,
} from "../../shared/autorizacion/credenciales.js";

const cedulaDeServidor = async (client, servidorId) =>
  (await client.query(`SELECT numero_identificacion FROM core.servidor WHERE id = $1`, [servidorId]))
    .rows.map((r) => r.numero_identificacion);

// 01B.4C (D-08, P4-08, P4-09): «Generar credencial temporal». El operador ya
// no elige la contraseña (antes la pantalla enviaba la cédula: C-H1). Se emite
// una credencial aleatoria con vigencia de 72 h, la MISMA para la cuenta de
// firmante vinculada (comportamiento de 01B.1), devuelta una sola vez
// (no-store) y auditada por cuenta sin su valor (Q-C5). También es la forma de
// entregar la credencial de una cuenta creada por la creación masiva (Q-C1).
// 01B.4C, B-01 (I1): la credencial debe servir para iniciar sesión.
//   - Con alguna cuenta de firmante vinculada INACTIVA → 409 sin efectos
//     (el login se detendría en ella).
//   - Persona con cuenta de firmante y SIN cuenta de servidor (el alta se
//     rechaza desde I1) → la credencial se emite solo para su cuenta de
//     firmante, que es con la que inicia sesión; no se crea cuenta de servidor.
//     Es el procedimiento de recuperación de acceso que indica el 409 del alta.
export async function resetPasswordServidor(req, res) {
  const { id } = req.params;
  if (traePassword(req.body)) return rechazarPasswordAportada(res);
  if (!esUuid(id)) {
    return res.status(404).json({ message: "Servidor no encontrado" });
  }

  try {
    const credencial = await prepararCredencial();
    // Toda la operación es atómica (una transacción, filas bloqueadas en
    // orden: firmantes [actor + vinculados] → cuenta de servidor): si la
    // cuenta vinculada no puede restablecerse, no cambia NINGUNA (SEC-12).
    const resultado = await ejecutarAdministrativa(
      req,
      { autorizarActor: exigirActorAdministrativo, cedulas: (client) => cedulaDeServidor(client, id) },
      async ({ client, jer, actor, firmantes, cedulas }) => {
        const cuentaR = await client.query(
          `SELECT us.servidor_id, sv.numero_identificacion
             FROM core.usuario_servidor us
             JOIN core.servidor sv ON sv.id = us.servidor_id
            WHERE us.servidor_id = $1
              FOR UPDATE OF sv, us`,
          [id],
        );
        // Sin cuenta de servidor: solo se admite si la persona tiene cuenta
        // de firmante (recuperación de B-01); si no, 404 como antes.
        const sinCuenta = !cuentaR.rows.length;
        let cedula;
        if (sinCuenta) {
          const svR = await client.query(
            `SELECT numero_identificacion FROM core.servidor WHERE id = $1 FOR UPDATE`,
            [id],
          );
          if (!svR.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");
          cedula = svR.rows[0].numero_identificacion;
        } else {
          cedula = cuentaR.rows[0].numero_identificacion;
        }
        // La cédula bloqueada (identificaciones + firmantes vinculados) debe
        // seguir siendo la vigente del servidor; si cambió antes del bloqueo,
        // se repite con la nueva. Después ya no puede cambiar hasta el COMMIT.
        if (!cedulas.includes(cedula)) throw new ConflictoReintentable("la cédula del servidor cambió");

        // El login revisa la tabla firmante PRIMERO (auth.controller.js), así
        // que el reset se propaga a la cuenta de firmante vinculada; esa
        // cuenta se somete a la misma jerarquía que el reset directo (D-01).
        const vinculadas = exigirVinculadasAdministrables(actor, jer, firmantes, cedula);
        if (sinCuenta && !vinculadas.length) throw new RespuestaControlada(404, "Servidor no encontrado");
        // B-01: con una cuenta de firmante inactiva ninguna credencial serviría.
        exigirVinculadasActivas(vinculadas);

        if (sinCuenta) {
          const firmanteR = await client.query(
            `UPDATE core.firmante
                SET password_hash = $1, debe_cambiar_password = true, credencial_expira_en = ${SQL_EXPIRA}
              WHERE id = ANY($2::uuid[])
            RETURNING id, credencial_expira_en`,
            [credencial.hash, vinculadas.map((f) => f.id)],
          );
          const expiraEn = firmanteR.rows[0].credencial_expira_en;
          for (const f of firmanteR.rows) {
            await auditarEmisionCredencial(client, {
              actorId: actor.id,
              cuenta: { tipo: "FIRMANTE", id: f.id },
              operacion: "RESTABLECIMIENTO",
              expiraEn,
              propagadaDesde: "SERVIDOR_SIN_CUENTA",
            });
          }
          return { servidor_id: id, tambien_firmante: true, solo_firmante: true, expiraEn };
        }

        const { rows } = await client.query(
          `UPDATE core.usuario_servidor
              SET password_hash = $2, debe_cambiar_password = true, credencial_expira_en = ${SQL_EXPIRA}
            WHERE servidor_id = $1
          RETURNING id, servidor_id, credencial_expira_en`,
          [id, credencial.hash],
        );
        const cuenta = rows[0];
        await auditarEmisionCredencial(client, {
          actorId: actor.id,
          cuenta: { tipo: "USUARIO_SERVIDOR", id: cuenta.id, servidorId: cuenta.servidor_id },
          operacion: "RESTABLECIMIENTO",
          expiraEn: cuenta.credencial_expira_en,
        });
        let tambienFirmante = false;
        if (vinculadas.length) {
          // Misma credencial y misma vigencia que la cuenta de servidor.
          const firmanteR = await client.query(
            `UPDATE core.firmante
                SET password_hash = $1, debe_cambiar_password = true, credencial_expira_en = $3
              WHERE id = ANY($2::uuid[])
            RETURNING id`,
            [credencial.hash, vinculadas.map((f) => f.id), cuenta.credencial_expira_en],
          );
          for (const f of firmanteR.rows) {
            await auditarEmisionCredencial(client, {
              actorId: actor.id,
              cuenta: { tipo: "FIRMANTE", id: f.id },
              operacion: "RESTABLECIMIENTO",
              expiraEn: cuenta.credencial_expira_en,
              propagadaDesde: "USUARIO_SERVIDOR",
            });
          }
          tambienFirmante = firmanteR.rowCount > 0;
        }
        return { servidor_id: cuenta.servidor_id, tambien_firmante: tambienFirmante, solo_firmante: false, expiraEn: cuenta.credencial_expira_en };
      },
    );
    return responderConCredencial(res, 200, {
      message: resultado.solo_firmante
        ? "Credencial temporal emitida para su cuenta de firmante, con la que inicia sesión (no tiene cuenta de servidor). Entréguela por el canal institucional."
        : resultado.tambien_firmante
          ? "Credencial temporal emitida (también para su cuenta de firmante vinculada). Entréguela por el canal institucional."
          : "Credencial temporal emitida. Entréguela por el canal institucional.",
      servidor_id: resultado.servidor_id,
      tambien_firmante: resultado.tambien_firmante,
      solo_firmante: resultado.solo_firmante,
      credencial_temporal: credencialEmitida(credencial.valor, resultado.expiraEn),
    });
  } catch (err) {
    return responderError(res, err, "la actualización de contraseña");
  }
}
