// Sanitiza un volcado estructural (pg_dump --schema-only --no-owner
// --no-privileges) y lo convierte en db/baseline/0000_baseline.sql.
//
// Transformación mínima, para conservar fidelidad con la fuente:
// - Elimina las metainstrucciones `\restrict` / `\unrestrict` (pg_dump 18:
//   llevan una clave aleatoria por volcado y no son SQL).
// - Antepone una cabecera de procedencia.
// Todo lo demás se conserva byte a byte. Si el volcado contiene algo fuera de
// lo esperado, ABORTA: no intenta "limpiarlo" (eso indicaría que la
// exportación no fue la autorizada).
//
// Inspección (corrección O-05), sobre el texto ya analizado léxicamente
// (db/sql-analisis.js), no sobre líneas sueltas:
// 1. Sentencias: lista PERMITIDA (DDL + SET de sesión). Rechaza COPY, INSERT,
//    GRANT, OWNER TO, CREATE ROLE/DATABASE, DO, etc. aunque no empiecen línea.
// 2. Comentarios: solo las formas que emite pg_dump (y la cabecera propia);
//    los comentarios de objeto deben indicar `Owner: -`.
// 3. Literales (cadenas, DEFAULT, CHECK, COMMENT ON) y cuerpos de funciones:
//    se rechazan indicios de secretos o datos personales (correos, hashes de
//    contraseña, claves PEM, JWT, URI con credenciales, IP, cédulas, tokens
//    largos) y funciones de acceso a archivos/red del servidor.
// 4. Patrones prohibidos sobre el texto completo (defensa adicional).
// LÍMITE: es una inspección por patrones; no puede demostrar la ausencia de
// datos sensibles con formas no previstas. Por eso el baseline se revisa
// además manualmente (README) y su inventario de literales es pequeño.
//
// Uso: node db/herramientas/sanitizar-baseline.js <volcado.sql> <salida.sql> "<descripción de la fuente>"

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { analizarSql, validarScript } from "../sql-analisis.js";

/** Patrones prohibidos sobre el texto completo (defensa adicional). */
export const PROHIBIDOS = [
  [/\bCOPY\s+[\w."]+\s*(\([^)]*\)\s*)?FROM\s+stdin/i, "datos (COPY … FROM stdin)"],
  [/^\\copy\s/im, "datos (\\copy)"],
  [/\bOWNER\s+TO\b/i, "propietarios (OWNER TO)"],
  [/\b(GRANT|REVOKE)\s+[\w ,]+\s+ON\b/i, "privilegios (GRANT/REVOKE)"],
  [/\b(CREATE|ALTER|DROP)\s+(ROLE|USER)\b/i, "roles"],
  [/\bPASSWORD\b/i, "contraseñas"],
  [/^\\connect\b|^\\c\s/im, "cambio de conexión (\\connect)"],
  [/\bCREATE\s+DATABASE\b/i, "CREATE DATABASE"],
  [/\bsetval\s*\(/i, "estado de secuencias (setval)"],
  [/\bUSER\s+MAPPING\b|\bCREATE\s+SERVER\b/i, "servidores externos / credenciales FDW"],
  [/\bCREATE\s+(PUBLICATION|SUBSCRIPTION)\b/i, "replicación"],
  [/\bSECURITY\s+LABEL\b/i, "etiquetas de seguridad"],
];

/** Indicios de secretos o datos personales dentro de literales y cuerpos. */
export const LITERALES_PROHIBIDOS = [
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "correo electrónico"],
  [/\$2[abxy]?\$\d{2}\$|\$argon2|\$scrypt\$|\$pbkdf2/i, "hash de contraseña"],
  [/-----BEGIN [A-Z ]+-----/, "clave o certificado PEM"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, "token JWT"],
  [/[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i, "URI con credenciales"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/, "dirección IP"],
  [/(?<![\d.])\d{10}(?![\d.])/, "número de 10 dígitos (posible cédula)"],
  [/\b[a-f0-9]{32,}\b/i, "cadena hexadecimal larga (posible secreto)"],
  [/[A-Za-z0-9+/]{40,}={0,2}/, "cadena base64 larga (posible secreto)"],
  [/\b(dblink\w*|pg_read_(binary_)?file|pg_ls_dir|pg_stat_file|lo_import|lo_export|pg_execute_server_program)\b/i, "acceso a archivos o red del servidor"],
  [/\bPROGRAM\s+'/i, "COPY … PROGRAM"],
];

/** Formas de comentario que emite pg_dump en formato plano. */
const COMENTARIOS_PG_DUMP = [
  /^--$/,
  /^-- PostgreSQL database dump( complete)?$/,
  /^-- Dumped (from database|by pg_dump) version [\w .()~+-]+$/,
  /^-- Name: [^;\n]+; Type: [A-Z ]+; Schema: [\w-]+; Owner: -$/,
];

const CABECERA = (fuente) => [
  "-- SITH 2.0 — Baseline de esquema (solo DDL, sin datos).",
  `-- Fuente: ${fuente}`,
  "-- Generado con: pg_dump --schema-only --no-owner --no-privileges",
  "-- Sanitizado con: db/herramientas/sanitizar-baseline.js (solo elimina \\restrict/\\unrestrict).",
  "-- NO EDITAR: cualquier cambio estructural va en db/migrations/NNNN_nombre.sql.",
  "-- Equivalencia con producción: NO verificada (ver ADR-003).",
];
const NUM_LINEAS_CABECERA = CABECERA("").length;
const META_RESTRICT = /^\\(un)?restrict\s+\S+\s*$/;

/**
 * Inspecciona un baseline (con o sin cabecera). Lanza Error con el motivo.
 * Devuelve un resumen: { sentencias, comentarios, literales }.
 */
export function inspeccionarBaseline(texto, { conCabecera = false } = {}) {
  let cuerpo = texto;
  if (conCabecera) {
    const lineas = texto.split("\n");
    const cab = lineas.slice(0, NUM_LINEAS_CABECERA);
    const esperada = CABECERA("<fuente>");
    const fuente = /^-- Fuente: (.+)$/.exec(cab[1] ?? "")?.[1];
    if (!fuente || cab.some((l, i) => l !== (i === 1 ? `-- Fuente: ${fuente}` : esperada[i]))) {
      throw new Error("Cabecera de procedencia ausente o alterada.");
    }
    cuerpo = lineas.slice(NUM_LINEAS_CABECERA).join("\n");
  }
  for (const [patron, motivo] of PROHIBIDOS) {
    if (patron.test(cuerpo)) throw new Error(`El volcado contiene ${motivo}: no se acepta como baseline.`);
  }
  const sentencias = validarScript(cuerpo, "baseline"); // lista permitida (lanza ErrorSql)
  const { comentarios } = analizarSql(cuerpo);
  for (const c of comentarios) {
    if (c.texto.startsWith("/*") || !COMENTARIOS_PG_DUMP.some((p) => p.test(c.texto))) {
      throw new Error(`Comentario no reconocido como de pg_dump (línea ${c.linea}): ${c.texto.slice(0, 60)}`);
    }
  }
  const literales = new Set();
  for (const s of sentencias) {
    for (const t of s.tokens) {
      if (t.tipo !== "cadena" && t.tipo !== "dolar") continue;
      for (const [patron, motivo] of LITERALES_PROHIBIDOS) {
        if (patron.test(t.valor)) throw new Error(`Literal con ${motivo} (sentencia de la línea ${s.linea}).`);
      }
      literales.add(t.valor);
    }
  }
  return { sentencias: sentencias.length, comentarios: comentarios.length, literales: literales.size };
}

export function sanitizarBaseline(texto, descripcionFuente) {
  if (!/^-- PostgreSQL database dump$/m.test(texto)) {
    throw new Error("La entrada no parece un volcado de pg_dump.");
  }
  if (/[\r\n]/.test(descripcionFuente) || !descripcionFuente.trim()) throw new Error("Descripción de la fuente inválida.");
  const conservadas = [];
  let metaEliminadas = 0;
  for (const linea of texto.split("\n")) {
    if (META_RESTRICT.test(linea)) {
      metaEliminadas++;
      continue;
    }
    if (linea.startsWith("\\")) throw new Error(`Metainstrucción psql no permitida: ${linea.slice(0, 40)}`);
    conservadas.push(linea);
  }
  const cuerpo = conservadas.join("\n");
  const resumen = inspeccionarBaseline(cuerpo);
  const sql = [...CABECERA(descripcionFuente), cuerpo].join("\n");
  return { sql, metaEliminadas, resumen };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const [entrada, salida, fuente] = process.argv.slice(2);
  if (!entrada || !salida || !fuente) {
    console.error("Uso: node db/herramientas/sanitizar-baseline.js <volcado.sql> <salida.sql> \"<fuente>\"");
    process.exit(2);
  }
  try {
    const { sql, metaEliminadas, resumen } = sanitizarBaseline(fs.readFileSync(entrada, "utf8"), fuente);
    fs.writeFileSync(salida, sql, { flag: "wx" });
    console.log(`Baseline escrito en ${salida} (metainstrucciones eliminadas: ${metaEliminadas}; ${JSON.stringify(resumen)}).`);
  } catch (e) {
    console.error(`Sanitización rechazada: ${e.message}`);
    process.exit(1);
  }
}
