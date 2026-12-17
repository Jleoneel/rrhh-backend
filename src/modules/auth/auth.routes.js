import { Router } from "express";
import { loginByCedula, cambiarPassword, logout } from "./auth.controller.js";
import { requireAuth, requireAuthCambioPassword } from "../../shared/middleware/auth.middleware.js";
import {
  loginLimitPorCedula,
  loginLimitPorIp,
} from "../../shared/middleware/loginRateLimit.middleware.js";
import { hashNoEntregable } from "../../shared/autorizacion/credenciales.js";
import { tieneCuentaFirmante } from "../../shared/autorizacion/cuentasServidor.js";
import { pool } from "../../db.js";
import {
  RespuestaControlada,
  exigirActorAdministrativo,
  exigirJerarquiaDeterminable,
  puedeAdministrarCuenta,
  requireAdministracionUath,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";

const router = Router();

router.post("/login", loginLimitPorIp, loginLimitPorCedula, loginByCedula);

// 01B.4C (D-08): únicas rutas que admiten una sesión restringida (la cuenta
// debe cambiar su contraseña). Cualquier otra ruta la rechaza (requireAuth).
router.put("/cambiar-password", requireAuthCambioPassword, cambiarPassword);

// POST /api/auth/logout — 01B.3 (T3): revoca solo la sesión actual.
router.post("/logout", requireAuthCambioPassword, logout);

// POST /api/auth/crear-cuentas-masivo
// 01B.1 (SEC-02, D-02): solo Administrador del Sistema y Responsable UATH.
// - B-02: la lista de candidatos y los hashes bcrypt se calculan FUERA de la
//   transacción; dentro, el actor se revalida con su fila bloqueada y las
//   cuentas se insertan con ON CONFLICT (un servidor que obtuvo cuenta en
//   paralelo simplemente no se cuenta).
// - Cuentas vinculadas: se OMITEN los servidores cuya cédula corresponde a
//   una cuenta de firmante que el actor no puede administrar (propia o de
//   rango igual o superior); se informan en `omitidos_por_jerarquia`.
// - 01B.4C (D-08, Q-C1): la creación masiva NO emite credenciales (antes la
//   clave inicial era la cédula: SEC-09). Cada cuenta se crea PENDIENTE DE
//   ENTREGA: hash de un secreto aleatorio que se descarta, debe cambiar la
//   contraseña y sin vigencia (no puede iniciar sesión). La credencial temporal
//   se emite individualmente al entregarla («Generar credencial temporal»:
//   PATCH /api/servidores/:id/reset-password), y su vigencia de 72 h empieza
//   entonces.
// - 01B.4C, B-01 (I1): se OMITEN también las personas con cuenta de firmante
//   (activa o no): iniciarían sesión con ella, así que una cuenta de servidor
//   sería redundante. Se informan en `omitidos_con_cuenta_firmante`.
router.post(
  "/crear-cuentas-masivo",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    try {
      const candidatosR = await pool.query(`
        SELECT sv.id, sv.numero_identificacion
          FROM core.servidor sv
         WHERE NOT EXISTS (SELECT 1 FROM core.usuario_servidor us WHERE us.servidor_id = sv.id)
         ORDER BY sv.id`);
      if (!candidatosR.rows.length) {
        return res.json({ message: "Todos los servidores ya tienen cuenta", creados: 0 });
      }
      const candidatos = [];
      for (const sv of candidatosR.rows) {
        candidatos.push({ ...sv, hash: await hashNoEntregable() });
      }

      const resultado = await ejecutarAdministrativa(
        req,
        {
          autorizarActor: exigirActorAdministrativo,
          cedulas: candidatos.map((c) => c.numero_identificacion),
          identificaciones: "todas", // bloqueo global: estabiliza cédulas y vínculos (O-02)
        },
        async ({ client, jer, actor, firmantes }) => {
          exigirJerarquiaDeterminable(actor, jer);
          // O-02: la cédula (y con ella el vínculo con cuentas de firmante)
          // debe ser la misma versión que se leyó al preparar los candidatos.
          // Con el bloqueo global ya no puede cambiar; si cambió antes, no se
          // crea NINGUNA cuenta y se pide reintentar (candidatos frescos).
          const vigentes = await client.query(
            `SELECT id, numero_identificacion FROM core.servidor WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
            [candidatos.map((c) => c.id)],
          );
          const cedulaVigente = new Map(vigentes.rows.map((r) => [r.id, r.numero_identificacion]));
          if (candidatos.some((c) => cedulaVigente.has(c.id) && cedulaVigente.get(c.id) !== c.numero_identificacion)) {
            throw new RespuestaControlada(409,
              "La identificación de algún servidor cambió durante la operación; no se creó ninguna cuenta. Reintente.",
              { reintentable: true });
          }
          let creados = 0;
          let omitidos = 0;
          let omitidosFirmante = 0;
          for (const sv of candidatos) {
            const vinculadas = firmantes.porCedula.get(sv.numero_identificacion) ?? [];
            if (vinculadas.some((f) => !puedeAdministrarCuenta(actor, f, jer))) {
              omitidos++;
              continue;
            }
            if (tieneCuentaFirmante(firmantes, sv.numero_identificacion)) {
              omitidosFirmante++;
              continue;
            }
            const r = await client.query(
              `INSERT INTO core.usuario_servidor (servidor_id, password_hash, debe_cambiar_password, credencial_expira_en)
               SELECT $1, $2, true, NULL WHERE EXISTS (SELECT 1 FROM core.servidor WHERE id = $1)
               ON CONFLICT (servidor_id) DO NOTHING`,
              [sv.id, sv.hash],
            );
            creados += r.rowCount;
          }
          return { creados, omitidos, omitidosFirmante };
        },
      );
      const avisoFirmante = resultado.omitidosFirmante
        ? ` ${resultado.omitidosFirmante} servidores no recibieron cuenta porque ya tienen cuenta de firmante, con la que inician sesión.`
        : "";
      return res.json({
        message: `${resultado.creados} cuentas creadas, pendientes de entrega de credencial. Emita la credencial temporal de cada servidor al entregársela.${avisoFirmante}`,
        creados: resultado.creados,
        omitidos_por_jerarquia: resultado.omitidos,
        omitidos_con_cuenta_firmante: resultado.omitidosFirmante,
      });
    } catch (err) {
      return responderError(res, err, "la creación de cuentas");
    }
  },
);

export default router;
