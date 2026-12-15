// Ejecutor aislado de la suite (Fase 02B.1).
//
// `npm test` aborta dentro de rrhh-backend porque existe un `.env` real
// (protección de 02A). Este ejecutor permite correr la suite desde el repo
// sin leer, mover ni modificar ese archivo:
//
// 1. Copia a un sandbox temporal SOLO una lista explícita de archivos del
//    árbol de trabajo (incluye cambios locales sin commit). Nunca lista la
//    raíz del repo: solo accede por nombre a las entradas permitidas, por lo
//    que `.env`, `uploads/`, `sql/`, certificados o respaldos no se tocan.
// 2. Verifica el sandbox antes de ejecutar (defensa en profundidad).
// 3. Ejecuta `npm test` en el sandbox, en un grupo de procesos propio, con un
//    entorno mínimo explícito (sin NODE_OPTIONS, PG*, SMTP_*, DATABASE_URL…),
//    HOME y TMPDIR dentro del sandbox. El guardián de 02A sigue activo.
// 4. Limpia siempre: fin normal, fallo, timeout o señal. Además barre
//    sandboxes propios huérfanos (dueño = este usuario, procesos muertos).
//
// 5. Modo completo (por defecto): exige db/baseline, levanta un PostgreSQL
//    efímero aislado (ADR-003), lo declara al guardián, exige 0 pruebas
//    omitidas y verifica su eliminación (exit 75 si no puede confirmarla).
//    Modo sin BD: solo con --sin-bd explícito.
// 6. Contabilidad (02AB-O-03), en ambos modos: el reportero contable
//    (reportero-contable.js) registra los resultados por archivo y el
//    ejecutor exige que cada archivo de prueba del árbol copiado haya
//    entregado TODOS sus resultados (contabilidad.js). Una ejecución
//    incompleta termina con EXIT_INCOMPLETA aunque `npm test` salga con 0.
//    En modo sin BD solo se admiten las omisiones con el motivo de `sinPg`.
//    No hay reintentos automáticos.
//
// Uso: npm run test:aislado [-- --timeout-ms N] [-- --sin-bd]
//      node test/support/ejecutor.js [--raiz DIR] [--timeout-ms N] [--sin-bd]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { archivosSinTerminar, evaluarContabilidad, PATRON_ARCHIVOS, VARIABLE_CONTABILIDAD } from "./contabilidad.js";

export const PREFIJO_SANDBOX = "sith-ejecutor-";
export const MARCADOR = ".sith-ejecutor.json";
export const EXIT_CONFIG = 70; // mismo código que el guardián de 02A
export const EXIT_TIMEOUT = 124;
const RAIZ_POR_DEFECTO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// --- Lista permitida -------------------------------------------------------

/** Archivos sueltos de la raíz que se copian si existen. */
export const ARCHIVOS_PERMITIDOS = ["package.json", "package-lock.json"];
const EXT_JS = new Set([".js", ".mjs", ".cjs", ".json"]);
/**
 * Directorios que se recorren y extensiones permitidas en cada uno.
 * `.sql` solo se admite bajo db/ (baseline, migraciones y fixtures), y se
 * rechaza si contiene datos en bloque (COPY).
 */
export const DIRECTORIOS_PERMITIDOS = {
  src: EXT_JS,
  test: EXT_JS,
  db: new Set([".js", ".json", ".sql"]),
};
/** Segmentos de ruta que nunca se recorren, aunque estén bajo un directorio permitido. */
const SEGMENTOS_PROHIBIDOS = new Set(["node_modules", "uploads", ".git"]);
/** Nombres que se rechazan aunque tengan extensión permitida. */
const NOMBRE_PROHIBIDO = /^\.|\.(p12|pfx|pem|key|crt|cer|dump|backup|bak|sqlite|db|pdf|xlsx?|csv|log)(\.|$)/i;
const DATOS_EN_BLOQUE = /^\s*(COPY\s|\\copy\s)/im;
export const TAMANO_MAXIMO = 2 * 1024 * 1024;

export class ErrorEjecutor extends Error {
  constructor(mensaje, codigo = EXIT_CONFIG) {
    super(mensaje);
    this.codigo = codigo;
  }
}

function lstatOpcional(ruta) {
  try {
    return fs.lstatSync(ruta);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Calcula la lista de archivos a copiar (rutas relativas). No lee contenidos.
 * Aborta ante enlaces simbólicos, archivos especiales o tamaños anómalos.
 */
export function listarPermitidos(raiz) {
  const archivos = [];
  const excluidos = [];

  for (const nombre of ARCHIVOS_PERMITIDOS) {
    const st = lstatOpcional(path.join(raiz, nombre));
    if (!st) continue;
    if (!st.isFile()) throw new ErrorEjecutor(`${nombre} no es un archivo regular.`);
    archivos.push(nombre);
  }

  const recorrer = (rel, extensiones) => {
    for (const entrada of fs.readdirSync(path.join(raiz, rel), { withFileTypes: true })) {
      const relHijo = path.join(rel, entrada.name);
      if (entrada.isSymbolicLink()) throw new ErrorEjecutor(`Enlace simbólico no permitido: ${relHijo}`);
      if (entrada.isDirectory()) {
        if (SEGMENTOS_PROHIBIDOS.has(entrada.name) || entrada.name.startsWith(".")) {
          excluidos.push(relHijo + "/");
          continue;
        }
        recorrer(relHijo, extensiones);
        continue;
      }
      if (!entrada.isFile()) throw new ErrorEjecutor(`Archivo especial no permitido: ${relHijo}`);
      if (NOMBRE_PROHIBIDO.test(entrada.name) || !extensiones.has(path.extname(entrada.name))) {
        excluidos.push(relHijo);
        continue;
      }
      const st = fs.lstatSync(path.join(raiz, relHijo));
      if (st.size > TAMANO_MAXIMO) throw new ErrorEjecutor(`Archivo demasiado grande para la suite: ${relHijo}`);
      if (entrada.name.endsWith(".sql") && DATOS_EN_BLOQUE.test(fs.readFileSync(path.join(raiz, relHijo), "utf8"))) {
        throw new ErrorEjecutor(`Archivo SQL con datos en bloque (COPY): ${relHijo}`);
      }
      archivos.push(relHijo);
    }
  };

  for (const [dir, extensiones] of Object.entries(DIRECTORIOS_PERMITIDOS)) {
    const st = lstatOpcional(path.join(raiz, dir));
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new ErrorEjecutor(`${dir} no es un directorio regular.`);
    recorrer(dir, extensiones);
  }
  return { archivos, excluidos };
}

/** Verificación posterior a la copia: el sandbox solo contiene lo permitido. */
export function verificarSandbox(sandbox, esperados) {
  const permitidos = new Set(esperados);
  const ignorar = new Set(["node_modules", MARCADOR, ".tmp", ".home"]);
  const encontrados = [];
  const recorrer = (rel, extensiones) => {
    for (const entrada of fs.readdirSync(path.join(sandbox, rel), { withFileTypes: true })) {
      const relHijo = path.join(rel, entrada.name);
      if (rel === "" && ignorar.has(entrada.name)) continue;
      if (entrada.isDirectory()) recorrer(relHijo);
      else encontrados.push(relHijo);
    }
  };
  recorrer("");
  for (const rel of encontrados) {
    if (!permitidos.has(rel) || NOMBRE_PROHIBIDO.test(path.basename(rel))) {
      throw new ErrorEjecutor(`El sandbox contiene un archivo no permitido: ${rel}`);
    }
  }
  if (encontrados.length !== permitidos.size) throw new ErrorEjecutor("El sandbox no coincide con la lista permitida.");
}

// --- Sandbox y limpieza ----------------------------------------------------

function procesoVivo(pid) {
  if (!Number.isInteger(pid) || pid === 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Lee el marcador de un sandbox (null si falta o es inválido). */
function leerMarcador(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MARCADOR), "utf8"));
  } catch {
    return null;
  }
}

const PATRON_CONTENEDOR = /^sithpg-[a-f0-9]{16}$/;

/**
 * Elimina sandboxes huérfanos propios: prefijo exacto, directorio real (no
 * enlace), dueño = este usuario y sin procesos vivos registrados. Un sandbox
 * sin marcador solo se elimina si tiene más de una hora.
 *
 * Si el marcador registra un contenedor PG (B-02), el sandbox solo se elimina
 * tras CONFIRMAR que el contenedor está ausente (eliminándolo si hace falta);
 * con estado desconocido se conserva para reintentar en la siguiente ejecución.
 * `pg` es el módulo pg-efimero (null en modo sin BD: no se toca Podman).
 * Devuelve { eliminados, conservados }.
 */
export async function barrerHuerfanos(baseTmp = os.tmpdir(), { pg = null, bin = "podman" } = {}) {
  const resultado = { eliminados: [], conservados: [] };
  const uid = process.getuid?.();
  let entradas = [];
  try {
    entradas = fs.readdirSync(baseTmp, { withFileTypes: true });
  } catch {
    return resultado;
  }
  for (const entrada of entradas) {
    if (!entrada.isDirectory() || !entrada.name.startsWith(PREFIJO_SANDBOX)) continue;
    const dir = path.join(baseTmp, entrada.name);
    const st = lstatOpcional(dir);
    if (!st || !st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
    const marcador = leerMarcador(dir);
    if (marcador) {
      if (marcador.host !== os.hostname()) continue;
      if (procesoVivo(marcador.pid) || procesoVivo(-marcador.grupo) || procesoVivo(marcador.grupo)) continue;
      if (marcador.contenedor) {
        if (!PATRON_CONTENEDOR.test(marcador.contenedor) || !pg) {
          resultado.conservados.push(`${dir} (contenedor ${marcador.contenedor}: sin verificar)`);
          continue;
        }
        const r = await pg.detenerPgEfimero({ nombre: marcador.contenedor }, { bin });
        if (r.estado !== "ausente") {
          resultado.conservados.push(`${dir} (contenedor ${marcador.contenedor}: ${r.estado})`);
          continue;
        }
        // Directorio del socket fuera del sandbox (base /tmp): solo si coincide exactamente.
        const dirPg = marcador.dirPg;
        if (typeof dirPg === "string" && path.isAbsolute(dirPg) && path.basename(dirPg) === marcador.contenedor) {
          const stPg = lstatOpcional(dirPg);
          if (stPg && stPg.isDirectory() && stPg.uid === uid) fs.rmSync(dirPg, { recursive: true, force: true });
        }
      }
    } else if (Date.now() - st.mtimeMs < 60 * 60 * 1000) {
      continue;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    resultado.eliminados.push(dir);
  }
  return resultado;
}

/** Crea el sandbox y copia la lista permitida. Devuelve su descripción. */
export function prepararSandbox(raiz, baseTmp = os.tmpdir()) {
  const raizReal = fs.realpathSync(raiz);
  if (!lstatOpcional(path.join(raizReal, "package.json"))) {
    throw new ErrorEjecutor(`No hay package.json en ${raizReal}.`);
  }
  const { archivos, excluidos } = listarPermitidos(raizReal);
  const sandbox = fs.mkdtempSync(path.join(baseTmp, PREFIJO_SANDBOX));
  try {
    escribirMarcador(sandbox, { grupo: null });
    for (const rel of archivos) {
      const destino = path.join(sandbox, rel);
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      fs.copyFileSync(path.join(raizReal, rel), destino, fs.constants.COPYFILE_EXCL);
    }
    fs.mkdirSync(path.join(sandbox, ".tmp"));
    fs.mkdirSync(path.join(sandbox, ".home"));
    verificarSandbox(sandbox, archivos);

    // Dependencias: enlace de solo uso a node_modules del repo (no se copia).
    const st = lstatOpcional(path.join(raizReal, "node_modules"));
    if (st) {
      const real = fs.realpathSync(path.join(raizReal, "node_modules"));
      if (!fs.statSync(real).isDirectory()) throw new ErrorEjecutor("node_modules no es un directorio.");
      fs.symlinkSync(real, path.join(sandbox, "node_modules"), "dir");
    }
  } catch (e) {
    fs.rmSync(sandbox, { recursive: true, force: true });
    throw e;
  }
  return { sandbox, archivos, excluidos };
}

function escribirMarcador(sandbox, { grupo, contenedor = null, dirPg = null }) {
  const datos = { pid: process.pid, grupo, contenedor, dirPg, host: os.hostname(), inicio: new Date().toISOString() };
  // Escritura atómica: un barrido concurrente nunca lee un marcador a medias.
  const tmp = path.join(sandbox, `${MARCADOR}.${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(datos));
  fs.renameSync(tmp, path.join(sandbox, MARCADOR));
}

/** Variables heredadas permitidas; todo lo demás se descarta. */
const ENTORNO_PERMITIDO = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "NO_COLOR", "FORCE_COLOR", "CI"];

export function entornoMinimo(sandbox, origen = process.env) {
  const env = {};
  for (const clave of ENTORNO_PERMITIDO) if (origen[clave] !== undefined) env[clave] = origen[clave];
  env.HOME = path.join(sandbox, ".home");
  env.TMPDIR = path.join(sandbox, ".tmp");
  env.npm_config_cache = path.join(sandbox, ".home", ".npm");
  env.npm_config_update_notifier = "false";
  env.npm_config_fund = "false";
  env.npm_config_audit = "false";
  env.npm_config_userconfig = path.join(sandbox, ".home", ".npmrc");
  return env;
}

// --- Ejecución -------------------------------------------------------------

function grupoVivo(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

function senalarGrupo(pgid, senal) {
  try {
    process.kill(-pgid, senal);
  } catch {
    /* grupo ya terminado */
  }
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/** Termina el grupo de procesos: SIGTERM, espera, SIGKILL. */
async function terminarGrupo(pgid, graciaMs = 3000) {
  if (!grupoVivo(pgid)) return;
  senalarGrupo(pgid, "SIGTERM");
  const limite = Date.now() + graciaMs;
  while (grupoVivo(pgid) && Date.now() < limite) await esperar(50);
  if (grupoVivo(pgid)) senalarGrupo(pgid, "SIGKILL");
  const limiteKill = Date.now() + 2000;
  while (grupoVivo(pgid) && Date.now() < limiteKill) await esperar(50);
}

const log = (msg) => process.stderr.write(`[ejecutor] ${msg}\n`);

export const EXIT_LIMPIEZA = 75; // la suite terminó pero quedaron recursos propios (o su estado es desconocido)
export const EXIT_INCOMPLETA = 3; // la suite no entregó todos sus resultados, omitió pruebas sin justificación o no informó un resumen válido
export const ARCHIVO_CONTABILIDAD = "sith-contabilidad.json"; // en el TMPDIR del sandbox
const RUTA_BASELINE = path.join("db", "baseline", "0000_baseline.sql");

/**
 * Lee el resumen final del ejecutor de pruebas de Node (TAP «# x N» en
 * Node 22 sin TTY, spec «ℹ x N» en Node 24). Devuelve null si no lo encuentra.
 */
export function leerResumen(salida) {
  const resumen = {};
  for (const m of salida.matchAll(/^(?:# |ℹ )(tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm)) {
    resumen[m[1]] = Number(m[2]);
  }
  const claves = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];
  return claves.every((c) => Number.isInteger(resumen[c])) ? resumen : null;
}

/** Archivos de prueba esperados (rutas relativas POSIX) entre los copiados al sandbox. */
export function archivosDePrueba(archivos) {
  return archivos.map((rel) => rel.split(path.sep).join("/")).filter((rel) => PATRON_ARCHIVOS.test(rel)).sort();
}

/** Lee la contabilidad escrita por el reportero (null si falta o no es JSON). */
export function leerContabilidad(ruta) {
  try {
    return JSON.parse(fs.readFileSync(ruta, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Problemas de completitud de una ejecución (02AB-O-03), en ambos modos:
 * contabilidad por archivo y coherencia con el resumen impreso. En modo
 * completo, además, cero omisiones (O-02).
 */
export function evaluarEjecucion({ contabilidad, resumen, archivosEsperados, sinBd }) {
  const { problemas, totales } = evaluarContabilidad(contabilidad, { archivosEsperados, sinBd });
  if (!sinBd) {
    const p = evaluarResumen(resumen);
    if (p) problemas.push(p);
  } else if (!resumen) {
    problemas.push("no se encontró el resumen de la suite");
  }
  if (resumen && contabilidad && resumen.tests !== totales.pruebas) {
    problemas.push(`el resumen impreso informa ${resumen.tests} pruebas y la contabilidad ${totales.pruebas}`);
  }
  return { problemas, totales };
}

/** Modo completo: la suite debe ejecutarse entera, sin omisiones (O-02). */
export function evaluarResumen(resumen) {
  if (!resumen) return "no se encontró el resumen de la suite";
  if (resumen.tests === 0) return "la suite no ejecutó pruebas";
  const problemas = ["skipped", "todo", "cancelled"].filter((c) => resumen[c] > 0).map((c) => `${c}=${resumen[c]}`);
  if (resumen.pass + resumen.fail !== resumen.tests) problemas.push("conteo incoherente");
  return problemas.length ? `pruebas no ejecutadas en modo completo (${problemas.join(", ")})` : null;
}

/**
 * Ejecuta la suite en un sandbox.
 *
 * Modo completo (por defecto): exige el baseline, levanta un PostgreSQL
 * efímero aislado (declarado al guardián con SITH_PG_*) y exige 0 pruebas
 * omitidas. Modo sin BD (`sinBd: true`, explícito): no usa Podman y admite
 * las omisiones de las pruebas que requieren PostgreSQL.
 * `podman`: ejecutable de Podman (solo pruebas del ejecutor; ruta absoluta).
 */
export async function ejecutar({ raiz = RAIZ_POR_DEFECTO, timeoutMs = 15 * 60 * 1000, sinBd = false, podman = "podman" } = {}) {
  if (process.env.NODE_ENV === "production") throw new ErrorEjecutor("NODE_ENV=production: ejecución rechazada.");
  const pg = sinBd ? null : await import("./pg-efimero.js");
  const opcPodman = { bin: podman };

  const barrido = await barrerHuerfanos(os.tmpdir(), { pg, bin: podman });
  for (const dir of barrido.eliminados) log(`sandbox huérfano eliminado: ${dir}`);
  for (const dir of barrido.conservados) log(`AVISO: sandbox huérfano conservado: ${dir}`);

  const { sandbox, archivos, excluidos } = prepararSandbox(raiz);
  const archivosEsperados = archivosDePrueba(archivos);
  log(`sandbox ${sandbox}`);
  log(`archivos copiados: ${archivos.length}; excluidos por la lista permitida: ${excluidos.length}`);

  const estado = { motivo: null, hijo: null, inst: null };
  let limpiado = false;
  let conservarSandbox = false;
  const limpiarSync = () => {
    if (limpiado) return;
    limpiado = true;
    if (estado.hijo?.pid) senalarGrupo(estado.hijo.pid, "SIGKILL");
    if (estado.inst && pg) pg.detenerPgEfimeroSync(estado.inst.nombre, opcPodman);
    if (!conservarSandbox) fs.rmSync(sandbox, { recursive: true, force: true });
  };
  // Último recurso si el proceso termina por una vía inesperada.
  process.on("exit", limpiarSync);

  // Señales y tiempo límite cubren TODO el ciclo, incluido el arranque de PG.
  const interrumpir = (motivo) => {
    if (estado.motivo) return;
    estado.motivo = motivo;
    log(`interrupción (${motivo}): terminando procesos`);
    if (estado.hijo?.pid) terminarGrupo(estado.hijo.pid);
  };
  const manejadores = new Map();
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const h = () => interrumpir(s);
    manejadores.set(s, h);
    process.on(s, h);
  }
  const temporizador = setTimeout(() => interrumpir("timeout"), timeoutMs);
  temporizador.unref();
  const codigoInterrupcion = () =>
    estado.motivo === "timeout" ? EXIT_TIMEOUT : 128 + os.constants.signals[estado.motivo];

  let codigo = 1;
  try {
    const env = entornoMinimo(sandbox);
    const rutaContabilidad = path.join(env.TMPDIR, ARCHIVO_CONTABILIDAD);
    env[VARIABLE_CONTABILIDAD] = rutaContabilidad;

    if (pg) {
      if (!archivos.includes(RUTA_BASELINE)) {
        throw new ErrorEjecutor(`Modo completo: falta ${RUTA_BASELINE}. Para ejecutar sin BD use --sin-bd de forma explícita.`);
      }
      const huerfanos = await pg.barrerContenedoresHuerfanos(opcPodman);
      for (const n of huerfanos.eliminados) log(`contenedor huérfano eliminado: ${n}`);
      for (const e of huerfanos.errores) log(`AVISO: barrido de contenedores: ${e}`);

      // Identidad fijada y registrada ANTES de crear el contenedor (B-02).
      let base;
      try {
        base = pg.elegirBaseSocket([env.TMPDIR, "/tmp"]);
      } catch (e) {
        throw new ErrorEjecutor(`PostgreSQL efímero: ${e.message}`);
      }
      estado.inst = pg.nuevaInstancia(base);
      escribirMarcador(sandbox, { grupo: null, contenedor: estado.inst.nombre, dirPg: estado.inst.dir });
      try {
        await pg.iniciarPgEfimero(estado.inst, {
          vidaMaximaS: Math.ceil(timeoutMs / 1000) + 120,
          abortado: () => estado.motivo !== null,
          bin: podman,
        });
      } catch (e) {
        if (estado.motivo) return (codigo = codigoInterrupcion());
        throw new ErrorEjecutor(`PostgreSQL efímero: ${e.message}`);
      }
      await pg.validarPgEfimero(estado.inst, opcPodman).catch((e) => {
        throw new ErrorEjecutor(e.message);
      });
      log(`PostgreSQL efímero ${estado.inst.nombre} validado (sin red, tmpfs, socket propio)`);
      Object.assign(env, {
        SITH_PG_DIR: estado.inst.dir,
        SITH_PG_INSTANCIA: estado.inst.id,
        SITH_PG_USUARIO: estado.inst.usuario,
        SITH_PG_CLAVE: estado.inst.clave,
        SITH_PG_BD: estado.inst.bd,
      });
    } else {
      log("MODO SIN BD (--sin-bd): sin PostgreSQL efímero; las pruebas que lo requieren se omiten");
    }
    if (estado.motivo) return (codigo = codigoInterrupcion());

    let salida = "";
    codigo = await new Promise((resolve, reject) => {
      estado.hijo = spawn("npm", ["test"], {
        cwd: sandbox,
        env,
        stdio: ["inherit", "pipe", "inherit"],
        detached: true, // grupo de procesos propio: se limpia completo
      });
      estado.hijo.on("error", (e) => reject(new ErrorEjecutor(`No se pudo iniciar npm: ${e.message}`)));
      estado.hijo.stdout.on("data", (b) => {
        process.stdout.write(b);
        salida += b.toString("utf8");
        if (salida.length > 4 * 1024 * 1024) salida = salida.slice(-1024 * 1024);
      });
      escribirMarcador(sandbox, { grupo: estado.hijo.pid, contenedor: estado.inst?.nombre ?? null, dirPg: estado.inst?.dir ?? null });
      estado.hijo.on("close", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });

    // Procesos que hayan quedado en el grupo (nietos) también se terminan.
    await terminarGrupo(estado.hijo.pid, 1000);
    if (estado.motivo) {
      // Diagnóstico (02AB-O-03): sin --test-force-exit, un archivo con handles
      // abiertos no termina; su proceso nunca emite el resumen final.
      const parcial = leerContabilidad(rutaContabilidad);
      const pendientes = archivosSinTerminar(parcial, archivosEsperados);
      // Un archivo colgado puede no haber entregado aún ningún resultado al
      // padre; se indica cuántos llegaron, sin inferir la causa.
      const detalle = pendientes.map((rel) => `${rel} (${parcial?.archivos?.[rel]?.resultados?.total ?? 0} resultados recibidos)`);
      if (pendientes.length) log(`archivos que no terminaron (sin resumen final): ${detalle.join(", ")}`);
      return (codigo = codigoInterrupcion());
    }

    const { problemas, totales } = evaluarEjecucion({
      contabilidad: leerContabilidad(rutaContabilidad),
      resumen: leerResumen(salida),
      archivosEsperados,
      sinBd: !pg,
    });
    log(
      `contabilidad: ${archivosEsperados.length} archivos esperados, ${totales.archivos} informados; ` +
        `${totales.pruebas} pruebas (aprobadas ${totales.aprobadas}, fallidas ${totales.fallidas}, ` +
        `omitidas ${totales.omitidas}${pg ? "" : `, de ellas sin BD ${totales.omitidasSinBd}`})`,
    );
    for (const p of problemas) log(`ERROR: ${p}`);
    if (problemas.length) {
      log("ERROR: ejecución incompleta o no verificable (sin reintentos automáticos)");
      if (codigo === 0) codigo = EXIT_INCOMPLETA;
    }
    return codigo;
  } finally {
    clearTimeout(temporizador);
    for (const [s, h] of manejadores) process.off(s, h);
    const pendientes = [];
    if (estado.inst) {
      const r = await pg.detenerPgEfimero(estado.inst, opcPodman);
      if (r.estado === "ausente") {
        fs.rmSync(estado.inst.dir, { recursive: true, force: true });
        log(`PostgreSQL efímero ${estado.inst.nombre} eliminado (ausencia confirmada)`);
      } else {
        // Estado presente o desconocido: se conserva el sandbox con su marcador
        // para que una ejecución posterior lo recupere de forma segura.
        pendientes.push(`contenedor ${estado.inst.nombre} (${r.estado}: ${r.error})`);
        conservarSandbox = true;
      }
    }
    limpiarSync();
    process.off("exit", limpiarSync);
    if (fs.existsSync(sandbox)) pendientes.push(`sandbox ${sandbox}`);
    if (estado.inst && fs.existsSync(estado.inst.dir)) pendientes.push(`directorio ${estado.inst.dir}`);
    if (pendientes.length) {
      log(`ERROR: limpieza no verificada: ${pendientes.join("; ")}`);
      process.exitCode = EXIT_LIMPIEZA;
    } else {
      log(`limpieza completada ${sandbox}`);
    }
  }
}

function leerArgumentos(argv) {
  const opciones = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--raiz") opciones.raiz = path.resolve(argv[++i] ?? "");
    else if (a === "--sin-bd") opciones.sinBd = true;
    else if (a === "--podman") {
      const bin = argv[++i] ?? "";
      if (!path.isAbsolute(bin)) throw new ErrorEjecutor("--podman requiere una ruta absoluta.", 2);
      opciones.podman = bin;
    } else if (a === "--timeout-ms") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new ErrorEjecutor("--timeout-ms requiere un entero positivo.", 2);
      opciones.timeoutMs = n;
    } else throw new ErrorEjecutor(`Argumento desconocido: ${a}`, 2);
  }
  return opciones;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const codigo = await ejecutar(leerArgumentos(process.argv.slice(2)));
    // EXIT_LIMPIEZA (fijado en la limpieza) prevalece sobre el código de la suite.
    if (process.exitCode !== EXIT_LIMPIEZA) process.exitCode = codigo;
  } catch (e) {
    log(`abortado: ${e.message}`);
    if (process.exitCode !== EXIT_LIMPIEZA) process.exitCode = e instanceof ErrorEjecutor ? e.codigo : 1;
  }
}
