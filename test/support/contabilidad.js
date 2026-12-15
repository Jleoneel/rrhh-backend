// Contabilidad de resultados de la suite (02AB-O-03).
//
// Problema: node:test puede entregar al proceso padre solo una parte de los
// resultados de un archivo sin que eso cuente como fallo. Investigado en
// 02AB-O-03: con `--test-force-exit`, el hijo llama a process.exit() cuando su
// reportero termina, aunque el último fragmento siga en el búfer de stdout (la
// tubería al padre llena bajo carga). El resumen impreso queda con menos
// pruebas y el código de salida es 0.
//
// Garantía: el total esperado NO es una cifra fija. Sale de la propia
// ejecución:
//   1. archivos esperados = los archivos de prueba del árbol copiado
//      (ejecutor), independientes de lo que node:test haya informado;
//   2. por archivo, el proceso hijo emite como ÚLTIMO evento un `test:summary`
//      con su propio recuento. Si falta, el final del flujo se perdió; si su
//      recuento no coincide con los resultados recibidos, se perdió una parte;
//   3. el resumen global debe coincidir con la suma por archivo.
// Las omisiones del modo sin BD solo son legítimas con el motivo exacto de
// `sinPg` (MOTIVO_SIN_PG); cualquier otra omisión, `todo` o cancelación es un
// problema. Un fallo de prueba no es un problema de contabilidad: lo informa
// el código de salida de la suite.
//
// Este módulo es puro (sin E/S): lo usan el reportero (reportero-contable.js),
// el ejecutor y sus pruebas.
import path from "node:path";

export const VERSION_CONTABILIDAD = 1;
/** Variable de entorno con la ruta absoluta donde el reportero escribe la contabilidad. */
export const VARIABLE_CONTABILIDAD = "SITH_CONTABILIDAD";
/** Motivo de omisión de las pruebas que requieren el PostgreSQL efímero (única omisión legítima, y solo en modo sin BD). */
export const MOTIVO_SIN_PG = "requiere el PostgreSQL efímero: ejecutar `npm run test:aislado`";
/** Glob de la suite en package.json y su equivalente para rutas relativas POSIX. */
export const GLOB_ARCHIVOS = "test/**/*.test.js";
export const PATRON_ARCHIVOS = /^test\/(?:[^/]+\/)*[^/]+\.test\.js$/;

const SIN_MOTIVO = "(omitida sin motivo)";

export function nuevaContabilidad() {
  // `completa`: el reportero la marca al terminar el flujo. Mientras tanto
  // escribe instantáneas parciales (diagnóstico de cuelgues), que nunca valen
  // como ejecución completa.
  return { version: VERSION_CONTABILIDAD, node: process.version, completa: false, archivos: {}, global: null, sinArchivo: 0 };
}

/**
 * Archivos esperados cuyo proceso no entregó su resumen final: no terminaron
 * (p. ej. un handle abierto los mantiene vivos) o su resultado se perdió.
 */
export function archivosSinTerminar(c, archivosEsperados) {
  return [...new Set(archivosEsperados)].sort().filter((rel) => !c?.archivos?.[rel]?.resumen);
}

/** Ruta relativa POSIX de `archivo` respecto de alguna de las raíces (null si queda fuera). */
export function relativa(archivo, raices) {
  for (const raiz of raices) {
    const rel = path.relative(raiz, archivo);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel.split(path.sep).join("/");
  }
  return null;
}

function entrada(c, rel) {
  c.archivos[rel] ??= {
    resumen: null, // recuento del propio proceso hijo (último evento del archivo)
    archivo: null, // "pass" | "fail": resultado del archivo según el padre (código de salida del hijo)
    resultados: { total: 0, pass: 0, fail: 0, skip: 0, todo: 0 },
    omisiones: {}, // motivo -> número
  };
  return c.archivos[rel];
}

/**
 * Registra un evento del flujo de node:test. `raices`: directorio de trabajo
 * del proceso padre (y su ruta real), para relativizar `data.file`.
 */
export function registrarEvento(c, evento, raices) {
  const { type, data } = evento ?? {};
  if (!data) return;
  if (type === "test:summary") {
    const counts = data.counts ?? null;
    if (!data.file) {
      c.global = counts;
      return;
    }
    const rel = relativa(data.file, raices) ?? data.file;
    entrada(c, rel).resumen = counts;
    return;
  }
  if (type !== "test:pass" && type !== "test:fail" && type !== "test:complete") return;
  if (data.details?.type === "suite") return;
  const rel = data.file ? relativa(data.file, raices) ?? data.file : null;
  // Prueba de archivo (aislamiento por proceso): la crea el padre con el nombre
  // del archivo y solo emite `test:complete` (Node 22 y 24), con `passed`.
  const esArchivo =
    rel !== null && data.nesting === 0 && (data.name === rel || data.name === data.file || relativa(path.resolve(raices[0], String(data.name)), raices) === rel);
  if (type === "test:complete") {
    if (esArchivo) entrada(c, rel).archivo = data.passed ? "pass" : "fail";
    return; // el resto de pruebas se cuenta por test:pass / test:fail (sin duplicar)
  }
  if (!rel) {
    c.sinArchivo++;
    return;
  }
  const e = entrada(c, rel);
  if (esArchivo) return;
  e.resultados.total++;
  if (data.skip !== undefined && data.skip !== false) {
    e.resultados.skip++;
    const motivo = typeof data.skip === "string" && data.skip ? data.skip : SIN_MOTIVO;
    e.omisiones[motivo] = (e.omisiones[motivo] ?? 0) + 1;
  } else if (data.todo !== undefined && data.todo !== false) {
    e.resultados.todo++;
  } else if (type === "test:fail") {
    e.resultados.fail++;
  } else {
    e.resultados.pass++;
  }
}

/**
 * Evalúa la contabilidad. Devuelve { problemas: string[], totales }.
 * `archivosEsperados`: rutas relativas POSIX de los archivos de prueba.
 * `sinBd`: modo sin BD (admite omisiones con MOTIVO_SIN_PG).
 */
export function evaluarContabilidad(c, { archivosEsperados, sinBd }) {
  const problemas = [];
  const totales = { archivos: 0, pruebas: 0, aprobadas: 0, fallidas: 0, omitidas: 0, omitidasSinBd: 0, todo: 0 };
  if (!c || typeof c !== "object" || c.version !== VERSION_CONTABILIDAD || typeof c.archivos !== "object" || c.archivos === null) {
    return { problemas: ["contabilidad ausente o ilegible: no hay constancia de qué pruebas se ejecutaron"], totales };
  }
  const esperados = [...new Set(archivosEsperados)].sort();
  if (c.completa !== true) problemas.push("contabilidad parcial: el reportero no llegó al final de la suite");
  if (esperados.length === 0) problemas.push(`no se encontraron archivos de prueba (${GLOB_ARCHIVOS})`);

  for (const rel of esperados) {
    const e = c.archivos[rel];
    if (!e) {
      problemas.push(`${rel}: no informó ningún resultado`);
      continue;
    }
    if (!e.resumen) {
      problemas.push(`${rel}: resultados incompletos (falta el resumen final del proceso de pruebas; llegaron ${e.resultados.total})`);
    } else if (e.resumen.tests !== e.resultados.total) {
      problemas.push(`${rel}: el proceso de pruebas informó ${e.resumen.tests} pruebas y llegaron ${e.resultados.total} resultados`);
    }
    if (e.resumen && e.resumen.tests === 0) problemas.push(`${rel}: no registró ninguna prueba`);
    if (!e.archivo) problemas.push(`${rel}: falta el resultado del archivo`);
  }
  for (const rel of Object.keys(c.archivos).sort()) {
    if (!esperados.includes(rel)) problemas.push(`${rel}: resultados de un archivo no esperado`);
  }
  if (c.sinArchivo > 0) problemas.push(`${c.sinArchivo} resultados sin archivo de origen`);

  for (const [rel, e] of Object.entries(c.archivos)) {
    totales.archivos++;
    const r = e.resultados;
    totales.pruebas += r.total;
    totales.aprobadas += r.pass;
    totales.fallidas += r.fail;
    totales.omitidas += r.skip;
    totales.todo += r.todo;
    for (const [motivo, n] of Object.entries(e.omisiones)) {
      if (sinBd && motivo === MOTIVO_SIN_PG) totales.omitidasSinBd += n;
      else problemas.push(`${rel}: ${n} omitida(s) ${sinBd ? "sin justificar" : "en modo completo"} («${motivo}»)`);
    }
    if (r.todo > 0) problemas.push(`${rel}: ${r.todo} prueba(s) «todo» sin ejecutar`);
  }

  if (!c.global) problemas.push("falta el resumen global de node:test");
  else if (c.global.tests !== totales.pruebas) {
    problemas.push(`el resumen global informa ${c.global.tests} pruebas y la suma por archivo es ${totales.pruebas}`);
  }
  return { problemas, totales };
}
