import bcrypt from "bcrypt";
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
  exigirVinculadasAdministrables,
} from "../../shared/autorizacion/cuentasServidor.js";

const cedulaDeServidor = async (client, servidorId) =>
  (await client.query(`SELECT numero_identificacion FROM core.servidor WHERE id = $1`, [servidorId]))
    .rows.map((r) => r.numero_identificacion);

export async function resetPasswordServidor(req, res) {
  const { id } = req.params;
  const { password } = req.body;

  if (!password) {
    return res.status(400).json({ message: "password es requerido" });
  }
  if (!esUuid(id)) {
    return res.status(404).json({ message: "Servidor no encontrado" });
  }

  try {
    const hash = await bcrypt.hash(String(password), 10);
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
        if (!cuentaR.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");
        const cedula = cuentaR.rows[0].numero_identificacion;
        // La cédula bloqueada (identificaciones + firmantes vinculados) debe
        // seguir siendo la vigente del servidor; si cambió antes del bloqueo,
        // se repite con la nueva. Después ya no puede cambiar hasta el COMMIT.
        if (!cedulas.includes(cedula)) throw new ConflictoReintentable("la cédula del servidor cambió");

        // El login revisa la tabla firmante PRIMERO (auth.controller.js), así
        // que el reset se propaga a la cuenta de firmante vinculada; esa
        // cuenta se somete a la misma jerarquía que el reset directo (D-01).
        const vinculadas = exigirVinculadasAdministrables(actor, jer, firmantes, cedula);

        const { rows } = await client.query(
          `UPDATE core.usuario_servidor
              SET password_hash = $2, debe_cambiar_password = true
            WHERE servidor_id = $1
          RETURNING servidor_id`,
          [id, hash],
        );
        let tambienFirmante = false;
        if (vinculadas.length) {
          const firmanteR = await client.query(
            `UPDATE core.firmante
                SET password_hash = $1, debe_cambiar_password = true
              WHERE id = ANY($2::uuid[])
            RETURNING id`,
            [hash, vinculadas.map((f) => f.id)],
          );
          tambienFirmante = firmanteR.rowCount > 0;
        }
        return { servidor_id: rows[0].servidor_id, tambien_firmante: tambienFirmante };
      },
    );
    return res.json({
      message: resultado.tambien_firmante
        ? "Contraseña actualizada correctamente (también se reseteó su cuenta de firmante, con la misma cédula)"
        : "Contraseña actualizada correctamente",
      ...resultado,
    });
  } catch (err) {
    return responderError(res, err, "la actualización de contraseña");
  }
}
