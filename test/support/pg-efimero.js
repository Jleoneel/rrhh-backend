// PostgreSQL efímero para pruebas (Fase 02B, ADR-003 §3 y §6).
//
// - Imagen oficial, sin descargas implícitas (--pull=never).
// - --network=none: sin interfaz de red ni puertos publicados.
// - PGDATA y el VOLUME de la imagen en tmpfs (memoria).
// - Socket Unix en <base>/sithpg-<id>/run, dentro de un directorio propio
//   0700 (la imagen cambia `run/` a 3777; el padre 0700 lo protege). La base
//   se elige para respetar el límite de 107 bytes de sun_path (O-01).
// - Proceso con el UID del usuario (--userns=keep-id), sin capacidades,
//   sin escalada de privilegios, raíz de solo lectura.
// - cluster_name y credenciales aleatorios por ejecución.
// - Identidad del recurso fijada ANTES de crearlo (nombre, etiquetas), para
//   poder limpiarlo aunque `podman run` falle a mitad (B-02).
// - Estado de un contenedor: "presente" | "ausente" solo con respuesta
//   explícita de Podman (exit 0 / exit 1 de `container exists`); cualquier
//   otro resultado es desconocido y NUNCA se trata como limpieza exitosa.
//
// Todas las funciones aceptan { bin } para usar otro ejecutable de Podman
// (las pruebas de fallos usan un Podman simulado).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import pg from "pg";

export const IMAGEN_PG = "docker.io/library/postgres:18";
export const ETIQUETA = "sith.test.ephemeral";
export const USUARIO_PG = "sith_test";
export const BD_PG = "sith_test";
const PGDATA = "/pgdata/data";
/** Linux: sun_path tiene 108 bytes incluido el NUL final. */
export const LIMITE_RUTA_SOCKET = 107;
const SUFIJO_SOCKET = path.join(`sithpg-${"0".repeat(16)}`, "run", ".s.PGSQL.5432");
export const PATRON_DIR_PG = /^sithpg-[a-f0-9]{16}$/;

export class ErrorPodman extends Error {}

/**
 * Ejecuta Podman. Devuelve { codigo, stdout, stderr } si el proceso terminó
 * (cualquier código); lanza ErrorPodman si no pudo ejecutarse o agotó el tiempo.
 */
function podman(bin, args, { timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve({ codigo: 0, stdout, stderr });
      if (typeof err.code === "number" && !err.killed) return resolve({ codigo: err.code, stdout, stderr });
      reject(new ErrorPodman(`podman ${args[0]}: ${err.killed ? "tiempo agotado" : err.code ?? err.message}`));
    });
  });
}

function procesoVivo(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

export function urlSocket({ usuario, clave, bd, dirSocket }) {
  return `postgresql://${usuario}:${clave}@/${bd}?host=${encodeURIComponent(dirSocket)}&port=5432`;
}

/** Longitud en bytes de la ruta de socket que resultaría bajo `base`. */
export const largoSocketBajo = (base) => Buffer.byteLength(path.join(base, SUFIJO_SOCKET));

/**
 * Elige el primer directorio base (ya resuelto con realpath) cuya ruta de
 * socket cabe en sun_path (O-01). Lanza un error con diagnóstico si ninguno sirve.
 */
export function elegirBaseSocket(candidatos) {
  const descartes = [];
  for (const c of candidatos) {
    if (!c) continue;
    let real;
    try {
      real = fs.realpathSync(c);
      if (!fs.statSync(real).isDirectory()) throw new Error("no es un directorio");
    } catch (e) {
      descartes.push(`${c} (${e.code ?? e.message})`);
      continue;
    }
    const largo = largoSocketBajo(real);
    if (largo <= LIMITE_RUTA_SOCKET) return real;
    descartes.push(`${real} (socket de ${largo} bytes > ${LIMITE_RUTA_SOCKET})`);
  }
  throw new ErrorPodman(`Ninguna ruta base admite un socket Unix: ${descartes.join("; ")}`);
}

/** Identidad del recurso, fijada antes de crearlo. No crea nada. */
export function nuevaInstancia(baseSocket) {
  const id = crypto.randomBytes(8).toString("hex");
  const dir = path.join(fs.realpathSync(baseSocket), `sithpg-${id}`);
  const inst = {
    id,
    nombre: `sithpg-${id}`,
    cluster: `sith-test-${id}`,
    dir,
    dirSocket: path.join(dir, "run"),
    socket: path.join(dir, "run", ".s.PGSQL.5432"),
    usuario: USUARIO_PG,
    bd: BD_PG,
  };
  if (Buffer.byteLength(inst.socket) > LIMITE_RUTA_SOCKET) {
    throw new ErrorPodman(`Ruta de socket demasiado larga (${Buffer.byteLength(inst.socket)} bytes): ${inst.socket}`);
  }
  // Credencial efímera: no enumerable, para que no aparezca al registrar o
  // serializar la instancia.
  const clave = crypto.randomBytes(24).toString("hex");
  Object.defineProperty(inst, "clave", { value: clave, enumerable: false });
  Object.defineProperty(inst, "url", { value: urlSocket({ ...inst, clave }), enumerable: false });
  return inst;
}

/**
 * Inicia la instancia `inst` (de nuevaInstancia). Ante cualquier error el
 * contenedor PUEDE existir: el llamador debe invocar detenerPgEfimero(inst).
 */
export async function iniciarPgEfimero(inst, { vidaMaximaS = 1800, abortado = () => false, esperaMaximaMs = 60_000, bin = "podman" } = {}) {
  fs.mkdirSync(inst.dir, { mode: 0o700 });
  fs.chmodSync(inst.dir, 0o700);
  fs.mkdirSync(inst.dirSocket, { mode: 0o700 });

  const r = await podman(bin, [
    "run", "--detach", "--rm", "--pull=never",
    "--name", inst.nombre,
    "--network=none",
    "--userns=keep-id",
    "--cap-drop=all",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--image-volume=tmpfs", // el VOLUME de la imagen también en memoria
    "--tmpfs", "/pgdata:rw,size=512m,mode=1777",
    "--volume", `${inst.dirSocket}:/var/run/postgresql:rw`,
    "--label", `${ETIQUETA}=${inst.id}`,
    "--label", `sith.test.owner-pid=${process.pid}`,
    "--label", `sith.test.host=${os.hostname()}`,
    "--timeout", String(vidaMaximaS),
    "--env", `PGDATA=${PGDATA}`,
    "--env", `POSTGRES_USER=${inst.usuario}`,
    "--env", `POSTGRES_DB=${inst.bd}`,
    "--env", `POSTGRES_PASSWORD=${inst.clave}`,
    IMAGEN_PG,
    "-c", "listen_addresses=",
    "-c", `cluster_name=${inst.cluster}`,
    "-c", "fsync=off",
    "-c", "synchronous_commit=off",
    "-c", "full_page_writes=off",
  ]);
  if (r.codigo !== 0) throw new ErrorPodman(`podman run terminó con código ${r.codigo}`);

  // Listo = el entrypoint terminó la inicialización Y el servidor definitivo
  // acepta conexiones (el servidor temporal de init también crea el socket).
  const limite = Date.now() + esperaMaximaMs;
  for (;;) {
    if (abortado()) throw new ErrorPodman("arranque de PostgreSQL interrumpido");
    const logs = await podman(bin, ["logs", inst.nombre], { timeout: 10_000 });
    if (logs.codigo !== 0) throw new ErrorPodman(`podman logs terminó con código ${logs.codigo} durante el arranque`);
    if (`${logs.stdout}${logs.stderr}`.includes("PostgreSQL init process complete")) {
      const c = new pg.Client({ connectionString: inst.url });
      try {
        await c.connect();
        await c.query("SELECT 1");
        await c.end();
        return inst;
      } catch {
        await c.end().catch(() => {});
      }
    }
    if (Date.now() > limite) throw new ErrorPodman("PostgreSQL no quedó listo a tiempo");
    await esperar(100);
  }
}

/** Valida aislamiento y estado antes de entregar la instancia a las pruebas. */
export async function validarPgEfimero(inst, { bin = "podman" } = {}) {
  const r = await podman(bin, ["inspect", inst.nombre]);
  if (r.codigo !== 0) throw new ErrorPodman(`podman inspect terminó con código ${r.codigo}`);
  const [info] = JSON.parse(r.stdout);
  const hc = info.HostConfig;
  const fallos = [];
  if (hc.NetworkMode !== "none") fallos.push(`red=${hc.NetworkMode}`);
  if (hc.PortBindings && Object.keys(hc.PortBindings).length > 0) fallos.push("puertos publicados");
  if (!hc.Tmpfs || !Object.keys(hc.Tmpfs).includes("/pgdata")) fallos.push("PGDATA no está en tmpfs");
  if (!hc.ReadonlyRootfs) fallos.push("raíz escribible");
  if (info.Config.Labels?.[ETIQUETA] !== inst.id) fallos.push("etiqueta");
  const binds = (info.Mounts ?? []).filter((m) => m.Type === "bind");
  if (binds.length !== 1 || binds[0].Source !== inst.dirSocket || binds[0].Destination !== "/var/run/postgresql") {
    fallos.push("montajes inesperados");
  }
  if ((info.Mounts ?? []).some((m) => m.Type === "volume")) fallos.push("volúmenes persistentes");
  const st = fs.lstatSync(inst.dir);
  if ((st.mode & 0o777) !== 0o700 || st.uid !== process.getuid()) fallos.push("permisos del directorio del socket");

  const c = new pg.Client({ connectionString: inst.url });
  await c.connect();
  try {
    const { rows } = await c.query(`
      SELECT current_setting('cluster_name') AS cluster,
             inet_server_addr() IS NULL AS por_socket,
             current_setting('data_directory') AS datos,
             current_setting('listen_addresses') AS escucha,
             current_setting('server_version_num')::int / 10000 AS mayor,
             (SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres', 'template0', 'template1', $1))::int AS otras_bases,
             (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%')::int AS relaciones`,
      [inst.bd],
    );
    const v = rows[0];
    if (v.cluster !== inst.cluster) fallos.push(`cluster_name=${v.cluster}`);
    if (!v.por_socket) fallos.push("conexión no es por socket");
    if (v.datos !== PGDATA) fallos.push(`data_directory=${v.datos}`);
    if (v.escucha !== "") fallos.push(`listen_addresses=${v.escucha}`);
    if (v.mayor !== 18) fallos.push(`versión mayor=${v.mayor}`);
    if (v.otras_bases !== 0 || v.relaciones !== 0) fallos.push("la instancia no está vacía");
  } finally {
    await c.end();
  }
  if (fallos.length) throw new ErrorPodman(`Instancia PG efímera rechazada: ${fallos.join("; ")}`);
  return true;
}

/**
 * "presente" (exit 0) | "ausente" (exit 1). Cualquier otro resultado lanza
 * ErrorPodman: un fallo de consulta NO equivale a ausencia (B-02).
 */
export async function estadoContenedor(nombre, { bin = "podman" } = {}) {
  const r = await podman(bin, ["container", "exists", nombre], { timeout: 15_000 });
  if (r.codigo === 0) return "presente";
  if (r.codigo === 1) return "ausente";
  throw new ErrorPodman(`podman container exists terminó con código ${r.codigo}`);
}

/**
 * Elimina el contenedor y CONFIRMA su ausencia, con reintentos.
 * Devuelve { estado: "ausente" | "presente" | "desconocido", error? }.
 * Solo "ausente" significa limpieza verificada.
 */
export async function detenerPgEfimero(inst, { bin = "podman", intentos = 3, pausaMs = 300 } = {}) {
  let ultimo = { estado: "desconocido", error: "sin intentos" };
  for (let k = 0; k < intentos; k++) {
    let errorRm = null;
    try {
      const r = await podman(bin, ["rm", "--force", "--ignore", "--time", "2", inst.nombre], { timeout: 30_000 });
      if (r.codigo !== 0) errorRm = `podman rm terminó con código ${r.codigo}`;
    } catch (e) {
      errorRm = e.message;
    }
    try {
      const estado = await estadoContenedor(inst.nombre, { bin });
      if (estado === "ausente") return { estado };
      ultimo = { estado, error: errorRm ?? "el contenedor sigue presente" };
    } catch (e) {
      ultimo = { estado: "desconocido", error: [errorRm, e.message].filter(Boolean).join("; ") };
    }
    if (k < intentos - 1) await esperar(pausaMs);
  }
  return ultimo;
}

/** Versión síncrona de último recurso (manejador de `exit`): sin garantía. */
export function detenerPgEfimeroSync(nombre, { bin = "podman" } = {}) {
  try {
    execFileSync(bin, ["rm", "--force", "--ignore", "--time", "1", nombre], { stdio: "ignore", timeout: 20_000 });
  } catch {
    /* sin acción: la siguiente ejecución lo barrerá */
  }
}

/** Contenedores con la etiqueta de pruebas; lanza ErrorPodman si no puede listarlos. */
export async function contenedoresEtiquetados({ bin = "podman" } = {}) {
  const r = await podman(bin, ["ps", "--all", "--filter", `label=${ETIQUETA}`, "--format", "json"]);
  if (r.codigo !== 0) throw new ErrorPodman(`podman ps terminó con código ${r.codigo}`);
  let lista;
  try {
    lista = JSON.parse(r.stdout || "[]") ?? [];
  } catch {
    throw new ErrorPodman("podman ps devolvió una salida no interpretable");
  }
  return lista.map((c) => ({ nombre: c.Names?.[0], etiquetas: c.Labels ?? {} }));
}

/** ¿El contenedor listado es de esta herramienta, en este host y huérfano? */
export function esHuerfanoPropio({ nombre, etiquetas }) {
  const id = etiquetas[ETIQUETA];
  const propio = /^[a-f0-9]{16}$/.test(id ?? "") && nombre === `sithpg-${id}` && etiquetas["sith.test.host"] === os.hostname();
  return propio && !procesoVivo(Number(etiquetas["sith.test.owner-pid"]));
}

/**
 * Elimina contenedores PROPIOS huérfanos (etiqueta con id válido, nombre
 * exactamente `sithpg-<id>`, mismo host, proceso dueño muerto). Nunca toca
 * contenedores de ejecuciones vivas ni ajenos.
 * Devuelve { eliminados, conservados, errores }.
 */
export async function barrerContenedoresHuerfanos({ bin = "podman" } = {}) {
  const resultado = { eliminados: [], conservados: [], errores: [] };
  let lista;
  try {
    lista = await contenedoresEtiquetados({ bin });
  } catch (e) {
    resultado.errores.push(e.message);
    return resultado;
  }
  for (const c of lista) {
    if (!esHuerfanoPropio(c)) {
      resultado.conservados.push(c.nombre);
      continue;
    }
    const r = await detenerPgEfimero({ nombre: c.nombre }, { bin });
    if (r.estado === "ausente") resultado.eliminados.push(c.nombre);
    else resultado.errores.push(`${c.nombre}: ${r.estado} (${r.error})`);
  }
  return resultado;
}
