// Entorno de pruebas aislado de SITH.
//
// Se carga antes que cualquier módulo de la aplicación:
//   - npm test lo precarga con --import en el runner y en cada archivo;
//   - cada archivo de prueba nuevo también lo importa primero, para que
//     ejecutar un archivo suelto (node --test archivo) sea igual de seguro.
//
// Falla de forma segura: si detecta configuración real aborta el proceso
// antes de que se cargue la aplicación, y cualquier intento de conexión
// fuera de loopback (o a puertos de servicios en loopback) se corta, se
// registra y hace fallar la ejecución.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const RAIZ_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function abortar(motivo) {
  // Sin lanzar excepciones capturables: el proceso no debe continuar.
  process.stderr.write(`\n[AISLAMIENTO] Ejecución de pruebas abortada: ${motivo}\n\n`);
  process.exit(70);
}

/** El socket existe, es un socket real (no enlace) y pertenece a este usuario. */
function socketPropio(ruta) {
  try {
    // `bigint: true` a propósito: en Node 22.23, un fs.lstatSync() normal
    // sobre un socket Unix durante la precarga (--import) deja vacías las
    // exportaciones de módulos CommonJS importados después desde `-e`
    // (reproducido con node-cron; no ocurre en Node 24 ni con bigint).
    const st = fs.lstatSync(ruta, { bigint: true });
    return st.isSocket() && st.uid === BigInt(process.getuid());
  } catch {
    return false;
  }
}

function dirPropio0700(ruta) {
  try {
    const st = fs.lstatSync(ruta);
    return st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700;
  } catch {
    return false;
  }
}

const CLAVES_PG = ["SITH_PG_DIR", "SITH_PG_INSTANCIA", "SITH_PG_USUARIO", "SITH_PG_CLAVE", "SITH_PG_BD"];

function validarPgEfimero() {
  const presentes = CLAVES_PG.filter((k) => process.env[k] !== undefined);
  if (presentes.length === 0) return null;
  if (presentes.length !== CLAVES_PG.length) abortar("configuración de PostgreSQL efímero incompleta.");
  const [dir, instancia, usuario, clave, bd] = CLAVES_PG.map((k) => process.env[k]);
  if (!/^[a-f0-9]{16}$/.test(instancia)) abortar("SITH_PG_INSTANCIA inválida.");
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(usuario) || !/^[a-z][a-z0-9_]{0,31}$/.test(bd)) abortar("usuario o base PG inválidos.");
  if (!/^[a-f0-9]{32,128}$/.test(clave)) abortar("SITH_PG_CLAVE inválida.");
  // Bases admitidas: el TMPDIR de la ejecución o, si su ruta es tan larga que
  // el socket no cabría en sun_path (107 bytes, O-01), /tmp.
  const bases = new Set();
  for (const b of [os.tmpdir(), "/tmp"]) {
    try {
      bases.add(fs.realpathSync(b));
    } catch {
      /* base inexistente: no se admite */
    }
  }
  // Directorio exacto: <base>/sithpg-<instancia>, propio, 0700, sin enlaces.
  if (!path.isAbsolute(dir) || path.basename(dir) !== `sithpg-${instancia}` || !bases.has(path.dirname(dir))) {
    abortar("SITH_PG_DIR no es el directorio esperado.");
  }
  if (!dirPropio0700(dir)) abortar("SITH_PG_DIR no es un directorio propio con permisos 0700.");
  const dirSocket = path.join(dir, "run");
  let stRun;
  try {
    stRun = fs.lstatSync(dirSocket);
  } catch {
    abortar("falta el directorio del socket PG.");
  }
  if (!stRun.isDirectory() || stRun.isSymbolicLink() || stRun.uid !== process.getuid()) abortar("directorio del socket PG inválido.");
  const socket = path.join(dirSocket, ".s.PGSQL.5432");
  if (Buffer.byteLength(socket) > 107) abortar("la ruta del socket PG excede el límite de sun_path (107 bytes).");
  if (!socketPropio(socket)) abortar("el socket PG no existe, no es un socket o no pertenece a este usuario.");
  return Object.freeze({
    instancia,
    cluster: `sith-test-${instancia}`,
    socket,
    dirSocket,
    usuario,
    bd,
    /** URL de la base administrativa de la instancia efímera. */
    url: (base = bd) => `postgresql://${usuario}:${clave}@/${base}?host=${encodeURIComponent(dirSocket)}&port=5432`,
  });
}

if (!globalThis.__sithAislamiento) {
  // 1. Configuración real presente → no continuar. dotenv (db.js, server.js
  //    y el job de purga) cargaría ese archivo con override: true.
  for (const dir of new Set([RAIZ_REPO, process.cwd()])) {
    if (fs.existsSync(path.join(dir, ".env"))) {
      abortar(`existe ${path.join(dir, ".env")}. Las pruebas no se ejecutan junto a configuración real.`);
    }
  }
  if (process.env.NODE_ENV === "production") {
    abortar("NODE_ENV=production.");
  }

  // 1b. PostgreSQL efímero (Fase 02B, ADR-003 §4). Solo si el ejecutor
  //     aislado lo declaró con SITH_PG_*; ante cualquier incoherencia aborta.
  //     Se valida ANTES de crear recursos (un aborto no deja temporales).
  //     DATABASE_URL sigue siendo la ficticia: las pruebas que usan la BD
  //     efímera obtienen su URL de `aislamiento.pg` de forma explícita.
  const pgEfimero = validarPgEfimero();

  // 2. Entorno ficticio. Se sobrescribe lo heredado del shell: nada de la
  //    configuración del desarrollador llega a la aplicación.
  //    Excepción: una prueba que lanza un proceso hijo (p. ej. src/server.js)
  //    puede marcarlo con SITH_AISLAMIENTO_HEREDAR=1 para que conserve el
  //    PORT, UPLOADS_DIR y JWT_SECRET ficticios que ella misma preparó. BD,
  //    SMTP y el resto se fuerzan igual.
  const heredar = process.env.SITH_AISLAMIENTO_HEREDAR === "1";
  delete process.env.SITH_AISLAMIENTO_HEREDAR;
  const heredados = heredar
    ? { PORT: process.env.PORT, UPLOADS_DIR: process.env.UPLOADS_DIR, JWT_SECRET: process.env.JWT_SECRET }
    : {};
  for (const clave of Object.keys(process.env)) {
    if (/^(PG|SMTP_|DOTENV_)/.test(clave)) delete process.env[clave];
  }
  const dirUploads = heredar ? null : fs.mkdtempSync(path.join(os.tmpdir(), "sith-test-uploads-"));
  Object.assign(process.env, {
    NODE_ENV: "test",
    // Puerto 9 (discard) en loopback: cualquier consulta falla con
    // ECONNREFUSED sin llegar a una base de datos.
    DATABASE_URL: "postgres://sith_ficticio:clave_ficticia@127.0.0.1:9/sith_ficticio",
    PGHOST: "127.0.0.1",
    PGPORT: "9",
    PGUSER: "sith_ficticio",
    PGPASSWORD: "clave_ficticia",
    PGDATABASE: "sith_ficticio",
    SMTP_HOST: "127.0.0.1",
    SMTP_PORT: "9",
    SMTP_SECURE: "false",
    SMTP_USER: "noreply@sith.test",
    SMTP_PASS: "",
    SMTP_FROM: "noreply@sith.test",
    LOGO_URL: "http://127.0.0.1:9/logo.png",
    FRONTEND_URL: "http://frontend.sith.test",
    CORS_EXTRA_ORIGINS: "",
    ADMIN_CARGO_ID: "00000000-0000-4000-8000-000000000000",
    // 01B.1: cargo protegido de Gerente por identificador estable (ficticio;
    // coincide con el cargo GERENTE del escenario de autorización).
    GERENTE_CARGO_ID: "00000000-0000-4000-8000-00000000c011",
    // Atestación institucional (ficticia) del cargo anterior: su denominación.
    GERENTE_CARGO_NOMBRE: "GERENTE HOSPITALARIO ENCARGADO",
    // Espera máxima de bloqueos en transacciones administrativas (ms).
    ADMIN_TX_LOCK_TIMEOUT_MS: "2000",
    JWT_SECRET: crypto.randomBytes(32).toString("hex"),
    UPLOADS_DIR: dirUploads,
  });
  delete process.env.PORT;
  if (heredar) {
    for (const [clave, valor] of Object.entries(heredados)) {
      if (!valor) abortar(`SITH_AISLAMIENTO_HEREDAR=1 sin ${clave}.`);
      process.env[clave] = valor;
    }
  }

  // 3. Red: solo loopback, y nunca a puertos de servicios conocidos
  //    (una BD o un SMTP locales podrían contener datos reales).
  //    Única excepción IPC: el socket exacto de la instancia efímera validada.
  const HOSTS_LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
  const PUERTOS_SERVICIO = new Set([25, 465, 587, 2525, 389, 636, 1433, 1521, 3306, 5432, 5433, 6379, 27017]);
  const violaciones = [];

  function destinoDe(args) {
    let opts = args[0];
    if (Array.isArray(opts)) opts = opts[0]; // forma normalizada interna de net
    if (opts && typeof opts === "object") {
      if (opts.path) return { ipc: String(opts.path) };
      return { host: opts.host ?? "localhost", port: Number(opts.port) };
    }
    if (typeof opts === "string" && !/^\d+$/.test(opts)) return { ipc: opts };
    return { host: typeof args[1] === "string" ? args[1] : "localhost", port: Number(opts) };
  }

  const connectOriginal = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const d = destinoDe(args);
    const permitido = d.ipc
      ? pgEfimero !== null && d.ipc === pgEfimero.socket && socketPropio(pgEfimero.socket)
      : HOSTS_LOOPBACK.has(String(d.host).toLowerCase()) && !PUERTOS_SERVICIO.has(d.port);
    if (permitido) return connectOriginal.apply(this, args);

    const destino = d.ipc ? `socket local ${d.ipc}` : `${d.host}:${d.port}`;
    violaciones.push(destino);
    const err = new Error(`[AISLAMIENTO] Conexión bloqueada a ${destino}`);
    err.code = "ESITH_AISLAMIENTO";
    process.stderr.write(`${err.message}\n`);
    process.nextTick(() => this.destroy(err));
    return this;
  };

  process.on("exit", () => {
    if (dirUploads) fs.rmSync(dirUploads, { recursive: true, force: true });
    if (violaciones.length > 0) {
      process.stderr.write(`[AISLAMIENTO] ${violaciones.length} conexión(es) bloqueada(s): ${violaciones.join(", ")}\n`);
      process.exitCode = 1;
    }
  });

  globalThis.__sithAislamiento = Object.freeze({
    violaciones,
    /** Instancia PostgreSQL efímera validada, o null si no hay (npm test simple). */
    pg: pgEfimero,
    /** Devuelve y limpia las violaciones (solo para la prueba del propio guardián). */
    consumirViolaciones: () => violaciones.splice(0),
  });
}

export const aislamiento = globalThis.__sithAislamiento;
export const RUTA_AISLAMIENTO = fileURLToPath(import.meta.url);
