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
    const permitido = !d.ipc && HOSTS_LOOPBACK.has(String(d.host).toLowerCase()) && !PUERTOS_SERVICIO.has(d.port);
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
    /** Devuelve y limpia las violaciones (solo para la prueba del propio guardián). */
    consumirViolaciones: () => violaciones.splice(0),
  });
}

export const aislamiento = globalThis.__sithAislamiento;
export const RUTA_AISLAMIENTO = fileURLToPath(import.meta.url);
