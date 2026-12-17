// 01B.4C (D-08) — Política de contraseñas elegidas por el usuario.
//
// Reglas ratificadas por el PO:
// - P4-10: al menos 15 caracteres.
// - Q-C3: como máximo 72 bytes en UTF-8 (bcrypt ignora lo que excede);
//   distinta de la actual; no contiene la cédula de la cuenta; sin reglas de
//   composición (mayúsculas, símbolos).
// Normalización: se eliminan los espacios iniciales y finales antes de validar
// y de calcular el hash, igual que hace el login al comparar.
// Las credenciales temporales generadas por el sistema cumplen la política por
// construcción (credenciales.js).

export const LONGITUD_MINIMA = 15;
export const MAXIMO_BYTES = 72;

export const REGLA = Object.freeze({
  LONGITUD_MINIMA: "LONGITUD_MINIMA",
  LONGITUD_MAXIMA: "LONGITUD_MAXIMA",
  IGUAL_A_LA_ACTUAL: "IGUAL_A_LA_ACTUAL",
  CONTIENE_CEDULA: "CONTIENE_CEDULA",
});

const MENSAJE_REGLA = Object.freeze({
  [REGLA.LONGITUD_MINIMA]: `Debe tener al menos ${LONGITUD_MINIMA} caracteres`,
  [REGLA.LONGITUD_MAXIMA]: `No puede superar ${MAXIMO_BYTES} bytes (unos ${MAXIMO_BYTES} caracteres sin tildes)`,
  [REGLA.IGUAL_A_LA_ACTUAL]: "Debe ser distinta de la contraseña actual",
  [REGLA.CONTIENE_CEDULA]: "No puede contener su número de cédula",
});

/** Valor normalizado (sin espacios iniciales ni finales); null si no es texto. */
export function normalizarPassword(valor) {
  return typeof valor === "string" ? valor.trim() : null;
}

/** Reglas de forma (no necesitan datos de la cuenta). */
export function reglasDeForma(valor) {
  const v = normalizarPassword(valor) ?? "";
  const incumplidas = [];
  if ([...v].length < LONGITUD_MINIMA) incumplidas.push(REGLA.LONGITUD_MINIMA);
  if (Buffer.byteLength(v, "utf8") > MAXIMO_BYTES) incumplidas.push(REGLA.LONGITUD_MAXIMA);
  return incumplidas;
}

/**
 * Todas las reglas. `actual` es la contraseña actual YA verificada contra su
 * hash (por eso basta compararlas normalizadas); `cedula` la de la cuenta.
 */
export function validarPasswordNueva(valor, { actual = null, cedula = null } = {}) {
  const v = normalizarPassword(valor) ?? "";
  const incumplidas = reglasDeForma(v);
  if (actual != null && v === normalizarPassword(actual)) incumplidas.push(REGLA.IGUAL_A_LA_ACTUAL);
  const c = typeof cedula === "string" ? cedula.trim() : "";
  if (c && v.includes(c)) incumplidas.push(REGLA.CONTIENE_CEDULA);
  return incumplidas;
}

/** Cuerpo de la respuesta 400; nunca incluye el valor. */
export function cuerpoNoCumple(incumplidas) {
  return {
    message: `La nueva contraseña no cumple la política: ${incumplidas.map((r) => MENSAJE_REGLA[r]).join("; ")}.`,
    codigo: "PASSWORD_NO_CUMPLE",
    reglas: incumplidas,
  };
}
