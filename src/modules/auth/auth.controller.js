import bcrypt from "bcrypt";
import { pool } from "../../db.js";
import { ROLES_SISTEMA } from "../../shared/constants/cargos.js";
import { RespuestaControlada } from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  crearSesion,
  revocarSesion,
  verificarSesionEnTransaccion,
} from "../../shared/autorizacion/sesiones.js";
import { cerrarConexionesDeSesion } from "../../shared/utils/sseManager.js";
import {
  CODIGO_CREDENCIAL,
  hashNoEntregable,
  MENSAJE_CREDENCIAL,
  sqlCredencialCaducada,
} from "../../shared/autorizacion/credenciales.js";
import {
  cuerpoNoCumple,
  normalizarPassword,
  reglasDeForma,
  validarPasswordNueva,
} from "../../shared/autorizacion/politicaPassword.js";

// 01B.4C (D-08, P4-10): credencial temporal no vigente → sin sesión. Se
// comprueba DESPUÉS de validar la contraseña (no añade enumeración).
const credencialCaducada = (res) =>
  res.status(403).json({
    message: MENSAJE_CREDENCIAL[CODIGO_CREDENCIAL.CADUCADA],
    codigo: CODIGO_CREDENCIAL.CADUCADA,
  });

function esHashValido(hash) {
  return (
    hash?.startsWith("$2a$") ||
    hash?.startsWith("$2b$") ||
    hash?.startsWith("$2y$")
  );
}

// N-10: cédula sin cuenta, contraseña incorrecta y cuenta sin contraseña
// utilizable reciben la misma respuesta y tardan lo mismo (siempre se compara
// un hash). El estado de la cuenta (inactiva, baja, credencial no vigente) solo
// se informa a quien acertó la contraseña.
const credencialesIncorrectas = (res) =>
  res.status(401).json({
    message: "Cédula o contraseña incorrecta. Si no recuerda su contraseña, contacte a UATH.",
    code: "INVALID_CREDENTIALS",
  });

let hashDeRelleno;
async function passwordCorrecta(password, hashGuardado) {
  hashDeRelleno ??= hashNoEntregable();
  const relleno = await hashDeRelleno;
  const hash = hashGuardado?.trim();
  const utilizable = esHashValido(hash);
  const coincide = await bcrypt.compare(password.trim(), utilizable ? hash : relleno);
  return utilizable && coincide;
}

export async function loginByCedula(req, res) {
  const { cedula, password } = req.body ?? {};

  if (!cedula || !password) {
    return res.status(400).json({ message: "Cédula y contraseña son requeridas" });
  }
  if (typeof cedula !== "string" || typeof password !== "string") {
    return res.status(400).json({ message: "Datos inválidos" });
  }

  try {
    // Buscar en firmantes
    const qFirmante = `
      SELECT
        f.id, f.numero_identificacion, f.nombre,
        f.cargo_id, f.activo, f.password_hash, f.debe_cambiar_password,
        f.version_sesion::text AS version_sesion,
        ${sqlCredencialCaducada("f")} AS credencial_caducada,
        c.nombre AS cargo_nombre, c.rol_sistema,
        EXISTS (SELECT 1 FROM core.tipo_accion_firma taf WHERE taf.cargo_id = f.cargo_id AND taf.activo) AS firma_acciones
      FROM core.firmante f
      LEFT JOIN core.cargo c ON c.id = f.cargo_id
      WHERE f.numero_identificacion = $1
      LIMIT 1;
    `;
    const rFirmante = await pool.query(qFirmante, [cedula.trim()]);

    if (rFirmante.rowCount > 0) {
      const firmante = rFirmante.rows[0];

      if (!(await passwordCorrecta(password, firmante.password_hash))) {
        return credencialesIncorrectas(res);
      }

      if (!firmante.activo) {
        return res.status(403).json({ message: "Usuario inactivo" });
      }

      if (firmante.credencial_caducada) return credencialCaducada(res);

      // Informativo para la interfaz; la autorización se recalcula con la BD
      // en cada petición (01B.3, T4) con la misma regla.
      const es_admin = firmante.rol_sistema === ROLES_SISTEMA.ADMINISTRADOR_SISTEMA;

      const jefeR = await pool.query(
        `SELECT id FROM core.unidad_organica 
         WHERE jefe_id = $1 OR jefe_superior_id = $1 LIMIT 1`,
        [firmante.id]
      );
      const es_jefe = jefeR.rowCount > 0;

      // 01B.3: sesión individual en la BD; el token solo la identifica. La
      // versión es la leída junto con el hash: un cambio concurrente de
      // contraseña o estado deja esta sesión inválida desde su primer uso.
      const { token } = await crearSesion({
        tipo: "FIRMANTE",
        cuentaId: firmante.id,
        version: firmante.version_sesion,
        claims: { sub: firmante.id, tipo_usuario: "FIRMANTE" },
      });

      return res.json({
        token,
        firmante: {
          id: firmante.id,
          nombre: firmante.nombre,
          cedula: firmante.numero_identificacion,
          cargo_id: firmante.cargo_id,
          cargo_nombre: firmante.cargo_nombre,
          es_admin,
          tipo_usuario: "FIRMANTE",
          es_jefe,
          es_gerente: firmante.rol_sistema === ROLES_SISTEMA.GERENTE,
          es_jefe_area: firmante.rol_sistema === ROLES_SISTEMA.JEFE_AREA,
          // Su cargo consta en la línea de firmas de algún tipo de acción.
          firma_acciones: firmante.firma_acciones,
          debe_cambiar_password: firmante.debe_cambiar_password,
        },
      });
    }

    //Buscar en servidores
    const qServidor = `
      SELECT
        us.id, us.password_hash, us.activo, us.debe_cambiar_password,
        us.version_sesion::text AS version_sesion,
        ${sqlCredencialCaducada("us")} AS credencial_caducada,
        sv.id AS servidor_id, sv.activo AS servidor_activo,
        sv.nombres, sv.numero_identificacion,
        u.id AS unidad_organica_id,
        u.nombre AS unidad_organica,
        d.nombre AS denominacion_puesto
      FROM core.usuario_servidor us
      JOIN core.servidor sv ON sv.id = us.servidor_id
      LEFT JOIN core.asignacion_puesto ap 
        ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
      LEFT JOIN core.puesto p ON p.id = ap.puesto_id
      LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
      LEFT JOIN core.denominacion_puesto d ON d.id = p.denominacion_puesto_id
      WHERE sv.numero_identificacion = $1
      LIMIT 1;
    `;
    const rServidor = await pool.query(qServidor, [cedula.trim()]);

    const servidor = rServidor.rows[0];
    if (!(await passwordCorrecta(password, servidor?.password_hash))) {
      return credencialesIncorrectas(res);
    }

    if (!servidor.activo) {
      return res.status(403).json({ message: "Usuario inactivo" });
    }

    if (!servidor.servidor_activo) {
      return res.status(403).json({
        message: "Este servidor fue dado de baja del sistema",
      });
    }

    if (servidor.credencial_caducada) return credencialCaducada(res);

    const { token } = await crearSesion({
      tipo: "SERVIDOR",
      cuentaId: servidor.id,
      version: servidor.version_sesion,
      claims: { sub: servidor.id, servidor_id: servidor.servidor_id, tipo_usuario: "SERVIDOR" },
    });

    return res.json({
      token,
      firmante: {
        id: servidor.id,
        nombre: servidor.nombres,
        cedula: servidor.numero_identificacion,
        cargo_id: null,
        cargo_nombre: servidor.denominacion_puesto,
        es_admin: false,
        tipo_usuario: "SERVIDOR",
        unidad_organica_id: servidor.unidad_organica_id,
        unidad_organica: servidor.unidad_organica,
        debe_cambiar_password: servidor.debe_cambiar_password,
      },
    });

  } catch (error) {
    console.error("Error en login:", error);
    return res.status(500).json({
      message: "Error interno del servidor",
      code: "SERVER_ERROR",
    });
  }
}

// 01B.3 (T8): el cambio se aplica en una transacción con la cuenta bloqueada y
// la sesión revalidada; el trigger incrementa version_sesion y con ello revoca
// TODAS las sesiones de la cuenta, también la actual: se exige un nuevo inicio
// de sesión. No se emite token nuevo.
// 01B.4C (D-08): única operación (con el logout) que admite una sesión
// restringida. Política P4-10 + Q-C3 (politicaPassword.js). Una credencial
// temporal no vigente no sirve para fijar otra (403, sin cambios). Al
// completarse: debe_cambiar_password = false y credencial_expira_en = NULL.
export async function cambiarPassword(req, res) {
  const { passwordActual, passwordNueva } = req.body ?? {};

  if (!passwordActual || !passwordNueva) {
    return res.status(400).json({ message: "Todos los campos son requeridos" });
  }
  if (typeof passwordActual !== "string" || typeof passwordNueva !== "string") {
    return res.status(400).json({ message: "Datos inválidos" });
  }
  const deForma = reglasDeForma(passwordNueva);
  if (deForma.length) return res.status(400).json(cuerpoNoCumple(deForma));

  const esServidor = req.sesion?.tipo === "SERVIDOR";
  const tabla = esServidor ? "core.usuario_servidor" : "core.firmante";
  const cuentaId = req.sesion?.cuentaId;
  // El hash nuevo se calcula ANTES de abrir la transacción (no prolongar bloqueos).
  const nuevoHash = await bcrypt.hash(normalizarPassword(passwordNueva), 10);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '5s'");
    // Orden de bloqueo: cuenta → sesión (como el resto de escrituras críticas).
    const r = esServidor
      ? await client.query(
          `SELECT us.password_hash, sv.numero_identificacion AS cedula, ${sqlCredencialCaducada("us")} AS caducada
             FROM core.usuario_servidor us JOIN core.servidor sv ON sv.id = us.servidor_id
            WHERE us.id = $1 FOR UPDATE OF us`,
          [cuentaId],
        )
      : await client.query(
          `SELECT f.password_hash, f.numero_identificacion AS cedula, ${sqlCredencialCaducada("f")} AS caducada
             FROM core.firmante f WHERE f.id = $1 FOR UPDATE`,
          [cuentaId],
        );
    await verificarSesionEnTransaccion(client, req);
    if (r.rowCount === 0) throw new RespuestaControlada(404, "Usuario no encontrado");
    const cuenta = r.rows[0];
    if (cuenta.caducada) {
      throw new RespuestaControlada(403, MENSAJE_CREDENCIAL[CODIGO_CREDENCIAL.CADUCADA], { codigo: CODIGO_CREDENCIAL.CADUCADA });
    }
    const hash = cuenta.password_hash?.trim();
    const valida = hash ? await bcrypt.compare(passwordActual.trim(), hash) : false;
    if (!valida) throw new RespuestaControlada(401, "La contraseña actual es incorrecta", { codigo: "PASSWORD_ACTUAL_INCORRECTA" });
    const incumplidas = validarPasswordNueva(passwordNueva, { actual: passwordActual, cedula: cuenta.cedula });
    if (incumplidas.length) throw new RespuestaControlada(400, cuerpoNoCumple(incumplidas).message, cuerpoNoCumple(incumplidas));

    await client.query(
      `UPDATE ${tabla} SET password_hash = $1, debe_cambiar_password = false, credencial_expira_en = NULL WHERE id = $2`,
      [nuevoHash, cuentaId],
    );
    await client.query("COMMIT");
    return res.json({
      message: "Contraseña actualizada correctamente. Inicie sesión nuevamente.",
      reautenticacion_requerida: true,
    });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (error instanceof RespuestaControlada) return res.status(error.status).json(error.cuerpo);
    console.error("Error cambiando la contraseña:", error?.code ?? error?.message);
    if (error?.code === "55P03" || error?.code === "40P01") {
      return res.status(409).json({ message: "La cuenta está siendo modificada; intente nuevamente" });
    }
    return res.status(500).json({ message: "Error interno del servidor" });
  } finally {
    client?.release();
  }
}

// 01B.3 (T3): cierra ÚNICAMENTE la sesión actual; las de otros dispositivos
// siguen vigentes. Idempotente.
export async function logout(req, res) {
  try {
    await revocarSesion(req.sesion.sid, "LOGOUT");
    cerrarConexionesDeSesion(req.sesion.sid);
    return res.status(204).end();
  } catch (error) {
    console.error("Error cerrando la sesión:", error?.code ?? error?.message);
    return res.status(503).json({
      message: "No se pudo cerrar la sesión en el servidor. Intente nuevamente.",
      codigo: "SESION_NO_VERIFICABLE",
    });
  }
}
