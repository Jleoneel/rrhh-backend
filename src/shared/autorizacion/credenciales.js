// 01B.4C (D-08) — Credenciales temporales.
//
// - P4-08: credencial inicial ALEATORIA generada por el servidor; se muestra
//   una sola vez al operador autorizado (Administración o Responsable UATH),
//   que la entrega por el canal institucional confidencial.
// - P4-10: vigencia de 72 horas; el titular debe cambiarla en el primer acceso.
// - La credencial nunca se escribe en logs, auditoría ni mensajes de error, y
//   solo aparece en el cuerpo de la respuesta que la emite (con no-store).
// - Q-C1: la creación masiva NO emite credenciales; crea cuentas pendientes de
//   entrega con un hash de un secreto aleatorio que se descarta.
import crypto from "node:crypto";
import bcrypt from "bcrypt";
import { ACCION_AUDITORIA } from "../constants/auditoria.js";
import { registrarAuditoria } from "../utils/auditoria.service.js";

export const VIGENCIA_CREDENCIAL_HORAS = 72; // P4-10 (constante; no se lee del entorno)
export const LONGITUD_CREDENCIAL = 20;
// Sin caracteres ambiguos (0/O/o, 1/l/I), sin espacios ni símbolos: 56 símbolos,
// ≈ 116 bits con 20 caracteres.
export const ALFABETO_CREDENCIAL = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const COSTE_BCRYPT = 10;

export const CODIGO_CREDENCIAL = Object.freeze({
  CAMBIO_REQUERIDO: "CAMBIO_PASSWORD_REQUERIDO",
  CADUCADA: "CREDENCIAL_TEMPORAL_CADUCADA",
  PASSWORD_NO_ADMITIDA: "PASSWORD_NO_ADMITIDA",
});

export const MENSAJE_CREDENCIAL = Object.freeze({
  [CODIGO_CREDENCIAL.CAMBIO_REQUERIDO]: "Debe cambiar su contraseña antes de continuar.",
  [CODIGO_CREDENCIAL.CADUCADA]:
    "Su credencial temporal no está vigente. Solicite una nueva a la Unidad de Administración del Talento Humano.",
  [CODIGO_CREDENCIAL.PASSWORD_NO_ADMITIDA]:
    "La contraseña ya no se elige al crear o restablecer una cuenta: el sistema genera una credencial temporal.",
});

/** Credencial aleatoria (crypto.randomInt: sin sesgo de módulo). */
export function generarCredencialTemporal() {
  let valor = "";
  for (let i = 0; i < LONGITUD_CREDENCIAL; i++) {
    valor += ALFABETO_CREDENCIAL[crypto.randomInt(ALFABETO_CREDENCIAL.length)];
  }
  return valor;
}

/** Credencial + hash, calculados FUERA de la transacción (B-02). */
export async function prepararCredencial() {
  const valor = generarCredencialTemporal();
  return { valor, hash: await bcrypt.hash(valor, COSTE_BCRYPT) };
}

/**
 * Hash de un secreto aleatorio que nadie conoce (Q-C1: cuentas pendientes de
 * entrega). El secreto se descarta en cuanto se calcula el hash.
 */
export async function hashNoEntregable() {
  return bcrypt.hash(crypto.randomBytes(32).toString("base64url"), COSTE_BCRYPT);
}

/** Expresión SQL de la vigencia de una credencial emitida ahora. */
export const SQL_EXPIRA = `now() + make_interval(hours => ${VIGENCIA_CREDENCIAL_HORAS})`;

/**
 * SQL (por alias de tabla) de "credencial temporal no vigente": la cuenta debe
 * cambiar su contraseña y su credencial no tiene vigencia o ya venció. Una
 * vigencia NULL corresponde a cuentas anteriores a 01B.4C o creadas por la
 * creación masiva (pendientes de entrega): P4-09 / Q-C2 (A).
 */
export const sqlCredencialCaducada = (a) =>
  `(${a}.debe_cambiar_password AND (${a}.credencial_expira_en IS NULL OR ${a}.credencial_expira_en <= now()))`;

/** Estado de la credencial para la información operativa de la UATH (sin hash). */
export const sqlEstadoCredencial = (a) => `CASE
    WHEN ${a}.id IS NULL THEN NULL
    WHEN NOT ${a}.debe_cambiar_password THEN 'ACTIVA'
    WHEN ${a}.credencial_expira_en IS NULL THEN 'PENDIENTE_ENTREGA'
    WHEN ${a}.credencial_expira_en > now() THEN 'TEMPORAL_VIGENTE'
    ELSE 'TEMPORAL_CADUCADA' END`;

/** ¿El cuerpo intenta fijar la contraseña? (contrato anterior a 01B.4C) */
export function traePassword(body) {
  return body != null && typeof body === "object" && Object.hasOwn(body, "password");
}

export function rechazarPasswordAportada(res) {
  return res.status(400).json({
    message: MENSAJE_CREDENCIAL[CODIGO_CREDENCIAL.PASSWORD_NO_ADMITIDA],
    codigo: CODIGO_CREDENCIAL.PASSWORD_NO_ADMITIDA,
  });
}

/** Respuesta que entrega una credencial: no se guarda en cachés intermedias. */
export function responderConCredencial(res, status, cuerpo) {
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");
  return res.status(status).json(cuerpo);
}

/** Forma pública de la credencial emitida. */
export const credencialEmitida = (valor, expiraEn) => ({
  valor,
  expira_en: expiraEn instanceof Date ? expiraEn.toISOString() : expiraEn,
  vigencia_horas: VIGENCIA_CREDENCIAL_HORAS,
});

/**
 * Q-C5: registra la emisión en la auditoría, dentro de la misma transacción.
 * Solo metadatos (cuenta, operación, vigencia): NUNCA la credencial ni su hash.
 * `cuenta`: { tipo: "FIRMANTE" | "USUARIO_SERVIDOR", id, servidorId? }.
 */
export async function auditarEmisionCredencial(client, { actorId, cuenta, operacion, expiraEn, propagadaDesde = null }) {
  const expira = expiraEn instanceof Date ? expiraEn.toISOString() : expiraEn;
  await registrarAuditoria(client, {
    accion: ACCION_AUDITORIA.CREDENCIAL_TEMPORAL_EMITIDA,
    firmanteId: actorId,
    servidorAfectadoId: cuenta.servidorId ?? null,
    recursoTipo: cuenta.tipo,
    recursoId: cuenta.id,
    detalle: {
      operacion,
      tipo_cuenta: cuenta.tipo,
      vigencia_horas: VIGENCIA_CREDENCIAL_HORAS,
      expira_en: expira,
      ...(propagadaDesde ? { propagada_desde: propagadaDesde } : {}),
    },
    descripcion: `Credencial temporal emitida (${operacion === "ALTA" ? "alta de cuenta" : "restablecimiento"}) para una cuenta de ${cuenta.tipo === "FIRMANTE" ? "firmante" : "servidor"}`,
  });
}
