// SITH 2.0 — 01B.5-M0: verificación automática de la salida AGREGADA (V3, V4).
//
// Rev. 2 (B-02, B-03). Comprueba, ANTES de compartir el CSV de m0_agregado.sql,
// que el archivo es EXACTAMENTE la salida protegida esperada:
// - cabecera exacta;
// - las mismas filas que el catálogo cerrado (catalogo.json), en el mismo
//   orden, con el mismo orden/id/tipo/etiqueta: no hay filas añadidas,
//   omitidas, repetidas, reordenadas ni etiquetas alteradas;
// - cada valor con el formato permitido para su fila: las cifras solo como
//   BANDA fija (nunca un recuento exacto), N/D solo donde está previsto, y
//   capacidades y alerta con su formato cerrado;
// - además, ninguna secuencia con forma de cédula, UUID, hash, ruta, fecha,
//   correo ni marcas del conjunto ficticio o de las listas.
// Nunca imprime el contenido que incumple: solo el número de línea y la regla.
//
// Lo que NO garantiza: que la base inventariada sea la declarada ni que el
// archivo provenga de la plantilla (eso lo aportan bd_esperada, los hashes y la
// custodia). Tampoco acredita confidencialidad ni anonimización: comprueba que
// la salida tiene la forma de la política de bandas, que reduce pero no elimina
// las inferencias (la alerta SI/NO revela información exacta; ver la plantilla).
// Qué parte de la salida recibe cada destinatario lo decide el instructivo §4.
//
// Uso: node db/inventario-m0/verificar-salida.js m0_salida.csv
//      → exit 0 si la salida es compartible; exit 1 si no (con la lista de reglas).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const CATALOGO = JSON.parse(fs.readFileSync(path.join(DIR, "catalogo.json"), "utf8"));
export const CABECERA = CATALOGO.cabecera;

export const BANDAS = [
  "0-9", "10-19", "20-49", "50-99", "100-249", "250-499", "500-999",
  "1000-2499", "2500-4999", "5000-9999", "10000+",
];

/** Valores admitidos por formato de fila (listas cerradas o expresiones ancladas). */
export const FORMATOS = {
  BANDA: (v) => BANDAS.includes(v),
  BANDA_O_ND: (v) => BANDAS.includes(v) || v === "N/D",
  SI_NO: (v) => v === "SI" || v === "NO",
  SI_NO_PARCIAL: (v) => v === "SI" || v === "NO" || v === "PARCIAL",
  PGCRYPTO: (v) => v === "NO" || /^SI \(\d{1,3}(\.\d{1,3}){0,2}\)$/.test(v),
  ENTERO_ROLES: (v) => /^(0|[1-9]\d{0,2})$/.test(v),
  VERSION_PG: (v) => /^[1-9]\d{4,5}$/.test(v),
  MIGRACIONES: (v) => v === "SIN REGISTRO" || v === "(ninguna)" || /^\d{4}(,\d{4}){0,98}$/.test(v),
};

/** Patrones que nunca pueden aparecer en la salida agregada (defensa adicional). */
export const PATRONES_PROHIBIDOS = [
  ["secuencia de 9 o más dígitos (posible cédula)", /\d{9,}/],
  ["UUID", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ["hash bcrypt", /\$2[abxy]?\$/],
  ["ruta de archivo", /[\w.-]+\/[\w.-]+\/[\w.-]+|[A-Za-z]:\\|\.(p12|pfx|pem|key|pdf)\b/i],
  ["fecha individual", /\b\d{4}-\d{2}-\d{2}\b/],
  ["marca del conjunto ficticio", /M0 FICTICIO/i],
  ["salida de la plantilla de listas", /LISTA_RESOLUCION/i],
  ["correo electrónico", /[\w.+-]+@[\w-]+\.[\w.-]+/],
];

/** Analizador CSV mínimo (RFC 4180: comillas dobles y "" escapadas). */
export function leerCsv(texto) {
  const filas = [];
  let fila = [];
  let campo = "";
  let enComillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (enComillas) {
      if (c === '"' && texto[i + 1] === '"') {
        campo += '"';
        i++;
      } else if (c === '"') enComillas = false;
      else campo += c;
    } else if (c === '"') enComillas = true;
    else if (c === ",") {
      fila.push(campo);
      campo = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && texto[i + 1] === "\n") i++;
      fila.push(campo);
      filas.push(fila);
      fila = [];
      campo = "";
    } else campo += c;
  }
  if (campo !== "" || fila.length) {
    fila.push(campo);
    filas.push(fila);
  }
  return filas.filter((f) => !(f.length === 1 && f[0] === ""));
}

/**
 * @param {string} texto contenido del CSV
 * @returns {{ ok: boolean, errores: string[], filas: number }}
 */
export function verificarSalida(texto) {
  const errores = [];
  texto.split(/\r?\n/).forEach((l, i) => {
    for (const [regla, re] of PATRONES_PROHIBIDOS) if (re.test(l)) errores.push(`línea ${i + 1}: ${regla}`);
  });

  const filas = leerCsv(texto);
  if (!filas.length || filas[0].length !== CABECERA.length || filas[0].some((c, i) => c !== CABECERA[i])) {
    errores.push("cabecera distinta de la esperada (¿es la salida de m0_agregado.sql con --csv?)");
    return { ok: false, errores, filas: 0 };
  }
  const datos = filas.slice(1);
  const esperadas = CATALOGO.filas;
  if (datos.length !== esperadas.length) errores.push("número de filas distinto del catálogo");
  const n = Math.max(datos.length, esperadas.length);
  let ausentes = 0;
  for (let i = 0; i < n; i++) {
    const linea = i + 2;
    const f = datos[i];
    const e = esperadas[i];
    if (!f) {
      ausentes++;
      continue;
    }
    if (!e) {
      errores.push(`línea ${linea}: fila fuera del catálogo`);
      continue;
    }
    if (f.length !== CABECERA.length) {
      errores.push(`línea ${linea}: número de columnas inesperado`);
      continue;
    }
    const [orden, id, tipo, etiqueta, valor] = f;
    if (orden !== String(e.orden) || id !== e.id || tipo !== e.tipo || etiqueta !== e.etiqueta) {
      errores.push(`línea ${linea}: fila distinta del catálogo (orden, id, tipo o etiqueta)`);
      continue;
    }
    if (!FORMATOS[e.formato](valor)) {
      errores.push(
        e.formato.startsWith("BANDA")
          ? `línea ${linea}: valor fuera de las bandas admitidas (¿modo verificacion o salida alterada?)`
          : `línea ${linea}: valor fuera del formato ${e.formato}`,
      );
    }
  }
  if (ausentes) errores.push(`faltan ${ausentes} filas del catálogo al final del archivo`);
  return { ok: errores.length === 0, errores, filas: datos.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const archivo = process.argv[2];
  if (!archivo) {
    console.error("Uso: node verificar-salida.js <salida.csv>");
    process.exit(2);
  }
  const r = verificarSalida(fs.readFileSync(archivo, "utf8"));
  if (r.ok) {
    console.log(
      `Salida conforme al catálogo cerrado: ${r.filas} filas; cifras solo en bandas. ` +
        "No acredita anonimización: la salida completa y la alerta quedan bajo custodia; " +
        "fuera de ella solo el extracto mínimo autorizado (instructivo §4).",
    );
    process.exit(0);
  }
  console.error("Salida NO compartible:");
  for (const e of r.errores) console.error(`  - ${e}`);
  process.exit(1);
}
