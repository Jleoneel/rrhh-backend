// 01B.3 — Seguridad de sesiones (D-05; decisiones T1…T9 ratificadas por el PO).
//
// Modelo (migración 0002_sesiones.sql):
// - Sesión individual: fila en core.sesion; el token lleva su id (`sid`).
//   Vigencia absoluta de 8 h desde el inicio de sesión (T2), nunca ampliada.
//   El logout revoca solo esa fila (T3).
// - Revocación global por cuenta: `version_sesion` de la cuenta; la sesión es
//   válida solo si su `version_cuenta` coincide (triggers: estado, cargo,
//   contraseña, baja del servidor con su firmante vinculado, revocación
//   administrativa).
// - `req.user` se construye EXCLUSIVAMENTE con la BD en cada petición (T4):
//   cargo, administrador, jefatura y unidad vigentes (jefatura y unidad no
//   revocan: se recalculan). Los claims del token solo identifican la sesión;
//   nunca autorizan. Sin caché (T7).
// - Fallo seguro: si la verificación no puede completarse (BD caída, pool
//   saturado, tiempo agotado) la respuesta es 503; nunca se usan los claims.
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { pool } from "../../db.js";
import { RespuestaControlada } from "./jerarquiaCuentas.js";
import { ROLES_SISTEMA } from "../constants/cargos.js";
import { sqlCredencialCaducada } from "./credenciales.js";

export const SESION_HORAS = 8; // T2 (decisión definitiva del PO)
export const ALGORITMO = "HS256";

export const CODIGO_SESION = Object.freeze({
  REVOCADA: "SESION_REVOCADA",
  EXPIRADA: "SESION_EXPIRADA",
  INVALIDA: "SESION_INVALIDA",
  NO_VERIFICABLE: "SESION_NO_VERIFICABLE",
});

export const MENSAJE_SESION = Object.freeze({
  [CODIGO_SESION.REVOCADA]: "La sesión ya no es válida. Inicie sesión nuevamente.",
  [CODIGO_SESION.EXPIRADA]: "La sesión expiró. Inicie sesión nuevamente.",
  [CODIGO_SESION.INVALIDA]: "Token inválido o expirado",
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const esUuid = (v) => typeof v === "string" && UUID_RE.test(v);
const esEnteroPositivo = (v) => Number.isSafeInteger(v) && v > 0;

/** Tiempo máximo de la verificación de sesión (consulta y espera del pool). */
export function verificacionTimeoutMs() {
  const n = Number.parseInt(process.env.AUTH_VERIFICACION_TIMEOUT_MS ?? "", 10);
  return Number.isInteger(n) && n >= 100 && n <= 30000 ? n : 2000;
}

/** Error de verificación no concluyente (→ 503). */
export class SesionNoVerificable extends Error {
  constructor(causa) {
    super("verificación de sesión no concluyente");
    this.code = "SITH_SESION_NO_VERIFICABLE";
    this.causa = causa?.code ?? causa?.message;
  }
}

/** Ejecuta una consulta con límite de tiempo (incluye la espera de conexión del pool). */
export async function consultaConLimite(texto, valores, ms = verificacionTimeoutMs(), db = pool) {
  let temporizador;
  const limite = new Promise((_, rechazar) => {
    temporizador = setTimeout(() => rechazar(new SesionNoVerificable({ code: "TIMEOUT" })), ms);
  });
  try {
    return await Promise.race([db.query(texto, valores), limite]);
  } catch (err) {
    if (err instanceof SesionNoVerificable) throw err;
    throw new SesionNoVerificable(err);
  } finally {
    clearTimeout(temporizador);
  }
}

// Estado vigente de la sesión y de su cuenta, en UNA consulta. La unidad del
// servidor sale de su asignación ACTIVA → puesto → unidad (la misma relación
// que el login); con 0 asignaciones activas queda null y con más de una
// (anomalía: el índice único parcial lo impide en el baseline) también null,
// sin elegir una arbitrariamente. La jefatura es la misma regla del login.
// 01B.4C (D-08): también el estado de la credencial de la cuenta, leído en
// cada petición (T7): `debe_cambiar` restringe la sesión y `credencial_caducada`
// indica que su credencial temporal ya no está vigente.
const SQL_SESION = `
  SELECT s.id, s.tipo_usuario, s.firmante_id, s.usuario_servidor_id,
         s.version_cuenta::text AS version_cuenta, s.expira_en,
         s.revocada_en IS NOT NULL AS revocada,
         s.expira_en <= now() AS expirada,
         f.activo AS firmante_activo, f.cargo_id, c.rol_sistema AS cargo_rol, f.nombre AS firmante_nombre,
         f.version_sesion::text AS firmante_version,
         f.debe_cambiar_password AS firmante_debe_cambiar, ${sqlCredencialCaducada("f")} AS firmante_caducada,
         (f.id IS NOT NULL AND EXISTS (
            SELECT 1 FROM core.unidad_organica u WHERE u.jefe_id = f.id OR u.jefe_superior_id = f.id)) AS es_jefe,
         us.activo AS cuenta_servidor_activa, us.version_sesion::text AS servidor_version, us.servidor_id,
         us.debe_cambiar_password AS servidor_debe_cambiar, ${sqlCredencialCaducada("us")} AS servidor_caducada,
         sv.activo AS servidor_activo, sv.nombres AS servidor_nombre,
         asig.n AS asignaciones_activas, asig.unidad AS unidad_organica_id
    FROM core.sesion s
    LEFT JOIN core.firmante f ON f.id = s.firmante_id
    LEFT JOIN core.cargo c ON c.id = f.cargo_id
    LEFT JOIN core.usuario_servidor us ON us.id = s.usuario_servidor_id
    LEFT JOIN core.servidor sv ON sv.id = us.servidor_id
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS n,
             CASE WHEN count(*) = 1 THEN min(p.unidad_organica_id::text)::uuid END AS unidad
        FROM core.asignacion_puesto ap
        JOIN core.puesto p ON p.id = ap.puesto_id
       WHERE sv.id IS NOT NULL AND ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
    ) asig ON true
   WHERE s.id = $1`;

/** Claims estrictos: identifican la sesión; cualquier forma inesperada → null. */
export function claimsValidos(payload) {
  if (!payload || typeof payload !== "object") return null;
  const { sid, sub, tipo_usuario: tipo } = payload;
  if (!esUuid(sid)) return null;
  if (tipo === "FIRMANTE" && esUuid(sub)) return { sid, tipo, sub };
  if (tipo === "SERVIDOR" && esEnteroPositivo(sub) && esUuid(payload.servidor_id)) {
    return { sid, tipo, sub, servidorId: payload.servidor_id };
  }
  return null;
}

/** Verifica firma, algoritmo y expiración del token (sin BD). */
export function verificarToken(token) {
  try {
    return claimsValidos(jwt.verify(token, process.env.JWT_SECRET, { algorithms: [ALGORITMO] }));
  } catch {
    return null;
  }
}

/**
 * Decide la validez de una fila de SQL_SESION frente a los claims.
 * Devuelve { ok: true, user, sesion } o { ok: false, codigo }.
 * 01B.4C: `sesion.restringida` (la cuenta debe cambiar su contraseña) y
 * `sesion.credencialCaducada`; quien decide qué permite una sesión
 * restringida es el middleware (auth.middleware.js).
 */
export function evaluarSesion(fila, claims) {
  if (!fila) return { ok: false, codigo: CODIGO_SESION.REVOCADA };
  if (fila.tipo_usuario !== claims.tipo) return { ok: false, codigo: CODIGO_SESION.INVALIDA };
  if (fila.revocada) return { ok: false, codigo: CODIGO_SESION.REVOCADA };
  if (fila.expirada) return { ok: false, codigo: CODIGO_SESION.EXPIRADA };

  if (claims.tipo === "FIRMANTE") {
    if (fila.firmante_id !== claims.sub) return { ok: false, codigo: CODIGO_SESION.INVALIDA };
    if (!fila.firmante_activo || fila.firmante_version !== fila.version_cuenta) {
      return { ok: false, codigo: CODIGO_SESION.REVOCADA };
    }
    return {
      ok: true,
      sesion: {
        sid: fila.id, tipo: "FIRMANTE", cuentaId: fila.firmante_id, version: fila.version_cuenta, expiraEn: fila.expira_en,
        restringida: fila.firmante_debe_cambiar !== false,
        credencialCaducada: fila.firmante_caducada === true,
      },
      user: {
        firmante_id: fila.firmante_id,
        cargo_id: fila.cargo_id,
        nombre: fila.firmante_nombre,
        es_admin: fila.cargo_rol === ROLES_SISTEMA.ADMINISTRADOR_SISTEMA,
        tipo_usuario: "FIRMANTE",
        servidor_id: null,
        unidad_organica_id: null,
        es_jefe: fila.es_jefe === true,
        es_jefe_area: fila.cargo_rol === ROLES_SISTEMA.JEFE_AREA,
      },
    };
  }

  if (fila.usuario_servidor_id !== claims.sub || fila.servidor_id !== claims.servidorId) {
    return { ok: false, codigo: CODIGO_SESION.INVALIDA };
  }
  if (!fila.cuenta_servidor_activa || !fila.servidor_activo || fila.servidor_version !== fila.version_cuenta) {
    return { ok: false, codigo: CODIGO_SESION.REVOCADA };
  }
  if (fila.asignaciones_activas > 1) {
    console.error(`[SESION] Anomalía: ${fila.asignaciones_activas} asignaciones ACTIVAS para un servidor; unidad no determinable.`);
  }
  return {
    ok: true,
    sesion: {
      sid: fila.id, tipo: "SERVIDOR", cuentaId: fila.usuario_servidor_id, version: fila.version_cuenta, expiraEn: fila.expira_en,
      restringida: fila.servidor_debe_cambiar !== false,
      credencialCaducada: fila.servidor_caducada === true,
    },
    user: {
      firmante_id: fila.usuario_servidor_id,
      cargo_id: undefined,
      nombre: fila.servidor_nombre,
      es_admin: false,
      tipo_usuario: "SERVIDOR",
      servidor_id: fila.servidor_id,
      unidad_organica_id: fila.unidad_organica_id ?? null,
      es_jefe: false,
    },
  };
}

/**
 * ¿El token es auténtico, con claims válidos, y solo ha vencido su `exp`?
 * jsonwebtoken comprueba algoritmo y firma ANTES que `exp`: TokenExpiredError
 * implica firma válida. Solo distingue el código (SESION_EXPIRADA); nunca da acceso.
 */
function tokenSoloVencido(token) {
  try {
    jwt.verify(token, process.env.JWT_SECRET, { algorithms: [ALGORITMO] });
    return false;
  } catch (err) {
    return err?.name === "TokenExpiredError" && claimsValidos(jwt.decode(token)) !== null;
  }
}

/** Verificación completa de un token (firma + sesión + cuenta vigentes). */
export async function verificarSesion(token) {
  const claims = verificarToken(token);
  if (!claims) {
    return { ok: false, codigo: tokenSoloVencido(token) ? CODIGO_SESION.EXPIRADA : CODIGO_SESION.INVALIDA };
  }
  const { rows } = await consultaConLimite(SQL_SESION, [claims.sid]);
  return evaluarSesion(rows[0], claims);
}

/**
 * Crea la sesión de una cuenta ya autenticada y firma su token.
 * `version` es la version_sesion leída EN LA MISMA consulta que validó la
 * cuenta: un cambio de contraseña o estado concurrente invalida la sesión.
 */
export async function crearSesion({ tipo, cuentaId, version, claims }) {
  const { rows } = await pool.query(
    `INSERT INTO core.sesion (tipo_usuario, firmante_id, usuario_servidor_id, version_cuenta, expira_en)
     VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))
     RETURNING id, expira_en`,
    [tipo, tipo === "FIRMANTE" ? cuentaId : null, tipo === "SERVIDOR" ? cuentaId : null, String(version), SESION_HORAS],
  );
  const { id: sid, expira_en: expiraEn } = rows[0];
  const exp = Math.floor(new Date(expiraEn).getTime() / 1000);
  const token = jwt.sign({ ...claims, sid, exp, jti: crypto.randomUUID() }, process.env.JWT_SECRET, { algorithm: ALGORITMO });
  return { token, sid, expiraEn };
}

/**
 * Verificación BAJO BLOQUEO para escrituras críticas: bloquea la cuenta del
 * actor y la sesión (FOR SHARE) y exige que sigan vigentes. Una revocación
 * confirmada antes se ve aquí (401, sin efectos: la transacción se revierte);
 * una revocación posterior espera a que la escritura termine.
 * Orden de bloqueo: cuenta → sesión → resto.
 */
export async function verificarSesionEnTransaccion(client, req) {
  const s = req.sesion;
  if (!s) throw new RespuestaControlada(401, MENSAJE_SESION[CODIGO_SESION.REVOCADA], { codigo: CODIGO_SESION.REVOCADA });
  const cuenta =
    s.tipo === "FIRMANTE"
      ? await client.query(
          `SELECT activo, version_sesion::text AS version FROM core.firmante WHERE id = $1 FOR SHARE`,
          [s.cuentaId],
        )
      : await client.query(
          `SELECT (us.activo AND sv.activo) AS activo, us.version_sesion::text AS version
             FROM core.usuario_servidor us JOIN core.servidor sv ON sv.id = us.servidor_id
            WHERE us.id = $1 FOR SHARE OF us`,
          [s.cuentaId],
        );
  const sesion = await client.query(
    `SELECT version_cuenta::text AS version, revocada_en IS NOT NULL AS revocada, expira_en <= now() AS expirada
       FROM core.sesion WHERE id = $1 FOR SHARE`,
    [s.sid],
  );
  const c = cuenta.rows[0];
  const ses = sesion.rows[0];
  const codigo =
    !c || !ses || ses.revocada || !c.activo || c.version !== ses.version
      ? CODIGO_SESION.REVOCADA
      : ses.expirada
        ? CODIGO_SESION.EXPIRADA
        : null;
  if (codigo) throw new RespuestaControlada(401, MENSAJE_SESION[codigo], { codigo });
}

/**
 * Para las rutas con transacción propia: si `err` es el rechazo de
 * verificarSesionEnTransaccion (401, sesión ya no válida), lo responde y
 * devuelve true. La transacción ya debe estar revertida.
 */
export function responderSesionNoValida(err, res) {
  if (!(err instanceof RespuestaControlada) || err.status !== 401) return false;
  res.status(401).json(err.cuerpo);
  return true;
}

/** Revoca únicamente la sesión indicada (logout, T3). Idempotente. */
export async function revocarSesion(sid, motivo = "LOGOUT") {
  const { rowCount } = await pool.query(
    `UPDATE core.sesion SET revocada_en = now(), motivo_revocacion = $2
      WHERE id = $1 AND revocada_en IS NULL`,
    [sid, motivo],
  );
  return rowCount > 0;
}

/**
 * Lote para la revalidación SSE: de los `sids` dados, los que siguen vigentes.
 * 01B.4C: una sesión restringida (la cuenta debe cambiar su contraseña) no
 * mantiene conexiones SSE, igual que requireAuth no las abre.
 */
export async function sesionesVigentes(sids, ms) {
  const { rows } = await consultaConLimite(
    `SELECT s.id
       FROM core.sesion s
       LEFT JOIN core.firmante f ON f.id = s.firmante_id
       LEFT JOIN core.usuario_servidor us ON us.id = s.usuario_servidor_id
       LEFT JOIN core.servidor sv ON sv.id = us.servidor_id
      WHERE s.id = ANY($1::uuid[])
        AND s.revocada_en IS NULL
        AND s.expira_en > now()
        AND CASE WHEN s.tipo_usuario = 'FIRMANTE'
                 THEN f.activo AND f.version_sesion = s.version_cuenta AND NOT f.debe_cambiar_password
                 ELSE us.activo AND sv.activo AND us.version_sesion = s.version_cuenta
                      AND NOT us.debe_cambiar_password END`,
    [sids],
    ms,
  );
  return new Set(rows.map((r) => r.id));
}
