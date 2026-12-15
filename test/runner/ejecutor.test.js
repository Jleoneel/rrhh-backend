// Pruebas del ejecutor aislado (Fase 02B.1).
// Usan repositorios ficticios creados en el TMPDIR de la prueba; nunca el
// repositorio real ni su `.env`.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  listarPermitidos,
  prepararSandbox,
  barrerHuerfanos,
  entornoMinimo,
  ErrorEjecutor,
  PREFIJO_SANDBOX,
  MARCADOR,
  EXIT_CONFIG,
  EXIT_TIMEOUT,
} from "../support/ejecutor.js";

const EJECUTOR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../support/ejecutor.js");
const CANARIO = "CANARIO-SECRETO-NO-DEBE-COPIARSE";

// Todo directorio temporal creado por estas pruebas se elimina al final.
const temporales = [];
function temporal(prefijo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefijo));
  temporales.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of temporales) fs.rmSync(dir, { recursive: true, force: true });
});

function escribir(base, rel, contenido = "") {
  const ruta = path.join(base, rel);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, contenido);
}

// Suite node:test mínima con el reportero contable real (02AB-O-03): el
// ejecutor exige la contabilidad en ambos modos. `test/support/package.json`
// declara ESM solo para los módulos copiados; el resto del repo ficticio es CJS.
const SOPORTE = path.dirname(EJECUTOR);
const SUITE_FICTICIA =
  'node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./test/support/reportero-contable.js --test-reporter-destination=stderr "test/**/*.test.js"';
function escribirSuiteFicticia(raiz) {
  escribir(raiz, "test/support/package.json", JSON.stringify({ type: "module" }));
  for (const f of ["contabilidad.js", "reportero-contable.js"]) {
    fs.copyFileSync(path.join(SOPORTE, f), path.join(raiz, "test/support", f));
  }
  escribir(raiz, "test/ficticia.test.js", 'const test = require("node:test");\ntest("ficticia", () => {});\n');
}

/** Repositorio ficticio con material permitido y prohibido. */
function crearRepoFicticio(scriptPrueba = "process.exit(0);", testScript = `node test/prueba.js && ${SUITE_FICTICIA}`) {
  const raiz = temporal("sith-repo-ficticio-");
  escribir(raiz, "package.json", JSON.stringify({ name: "ficticio", private: true, scripts: { test: testScript } }));
  escribir(raiz, "package-lock.json", "{}");
  escribir(raiz, "src/app.js", "export const x = 1;\n");
  escribir(raiz, "src/config/datos.json", "{}");
  escribir(raiz, "test/prueba.js", scriptPrueba);
  escribirSuiteFicticia(raiz);
  escribir(raiz, "db/migrations/0001_ficticia.sql", "CREATE TABLE core.x (id int);\n");
  // Prohibidos
  escribir(raiz, ".env", `JWT_SECRET=${CANARIO}\n`);
  escribir(raiz, ".env.local", CANARIO);
  escribir(raiz, "src/.env", CANARIO);
  escribir(raiz, "src/.oculto.js", CANARIO);
  escribir(raiz, "src/certs/firma.p12", CANARIO);
  escribir(raiz, "src/certs/clave.pem", CANARIO);
  escribir(raiz, "src/plantilla.pdf", CANARIO);
  escribir(raiz, "src/reporte.p12.js", CANARIO);
  escribir(raiz, "src/uploads/archivo.js", CANARIO);
  escribir(raiz, "src/node_modules/dep/index.js", CANARIO);
  escribir(raiz, "test/datos.sql", CANARIO);
  escribir(raiz, "test/respaldo.dump", CANARIO);
  escribir(raiz, "sql/migracion.sql", CANARIO);
  escribir(raiz, "uploads/firmas/cert.p12", CANARIO);
  escribir(raiz, "FILES/respaldo.backup", CANARIO);
  escribir(raiz, "README.md", CANARIO);
  escribir(raiz, "db/respaldo.backup.sql", CANARIO);
  escribir(raiz, "db/datos.csv", CANARIO);
  escribir(raiz, "src/consulta.sql", CANARIO);
  return raiz;
}

function contenidoRecursivo(dir) {
  const todo = [];
  const recorrer = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) recorrer(r);
      else todo.push(fs.readFileSync(r, "utf8"));
    }
  };
  recorrer(dir);
  return todo.join("\n");
}

/** Lanza el ejecutor como proceso; devuelve {code, signal, salida, sandbox}. */
function lanzar(args, { env = {}, alListo } = {}) {
  return new Promise((resolve) => {
    const hijo = spawn(process.execPath, [EJECUTOR, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let salida = "";
    const recolectar = (b) => {
      salida += b;
      if (alListo && salida.includes("LISTO")) {
        const f = alListo;
        alListo = null;
        f(hijo);
      }
    };
    hijo.stdout.on("data", recolectar);
    hijo.stderr.on("data", recolectar);
    hijo.on("close", (code, signal) => {
      const m = salida.match(/\[ejecutor\] sandbox (\S+)/);
      resolve({ code, signal, salida, sandbox: m?.[1] ?? null });
    });
  });
}

function procesoVivo(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const tmpEjecutor = () => temporal("sith-tmp-ejecutor-");

// --- Lista permitida -------------------------------------------------------

test("lista permitida: copia solo src/test (.js/.json) y package*.json", () => {
  const raiz = crearRepoFicticio();
  const { archivos, excluidos } = listarPermitidos(raiz);
  assert.deepEqual(
    [...archivos].sort(),
    [
      "db/migrations/0001_ficticia.sql", "package-lock.json", "package.json", "src/app.js", "src/config/datos.json", "test/prueba.js",
      "test/ficticia.test.js", "test/support/package.json", "test/support/contabilidad.js", "test/support/reportero-contable.js",
    ].sort(),
  );
  for (const e of ["src/.env", "src/.oculto.js", "src/certs/firma.p12", "src/reporte.p12.js", "src/uploads/", "src/node_modules/",
    "test/datos.sql", "src/consulta.sql", "db/respaldo.backup.sql", "db/datos.csv"]) {
    assert.ok(excluidos.includes(e), `debió excluirse ${e}`);
  }
  // Raíz: nunca se lista, así que .env, sql/, uploads/, FILES/ ni aparecen.
  assert.ok(!excluidos.some((e) => e.startsWith(".env") || e.startsWith("sql") || e.startsWith("FILES") || e.startsWith("uploads")));
});

test("sandbox: no contiene el canario y enlaza node_modules sin copiarlo", () => {
  const raiz = crearRepoFicticio();
  escribir(raiz, "node_modules/dep/index.js", "module.exports = 1;");
  const base = tmpEjecutor();
  const { sandbox } = prepararSandbox(raiz, base);
  try {
    assert.ok(!contenidoRecursivo(sandbox).includes(CANARIO));
    assert.ok(!fs.existsSync(path.join(sandbox, ".env")));
    assert.ok(fs.lstatSync(path.join(sandbox, "node_modules")).isSymbolicLink());
    assert.equal(fs.realpathSync(path.join(sandbox, "node_modules")), fs.realpathSync(path.join(raiz, "node_modules")));
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("sandbox: refleja cambios locales sin commit del árbol de trabajo", () => {
  const raiz = crearRepoFicticio();
  escribir(raiz, "src/app.js", "export const x = 'modificado-sin-commit';\n");
  const base = tmpEjecutor();
  const { sandbox } = prepararSandbox(raiz, base);
  try {
    assert.match(fs.readFileSync(path.join(sandbox, "src/app.js"), "utf8"), /modificado-sin-commit/);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("aborta ante enlace simbólico en un directorio permitido y no deja sandbox", () => {
  const raiz = crearRepoFicticio();
  fs.symlinkSync(path.join(raiz, ".env"), path.join(raiz, "src/config.js"));
  const base = tmpEjecutor();
  assert.throws(() => prepararSandbox(raiz, base), (e) => e instanceof ErrorEjecutor && /Enlace simbólico/.test(e.message));
  assert.deepEqual(fs.readdirSync(base), []);
});

test("aborta ante SQL con datos en bloque (COPY) aunque esté bajo db/", () => {
  const raiz = crearRepoFicticio();
  escribir(raiz, "db/migrations/0002_datos.sql", "COPY core.servidor (id) FROM stdin;\n\\.\n");
  assert.throws(() => listarPermitidos(raiz), /datos en bloque/);
});

test("aborta ante archivos anómalamente grandes (posible volcado de datos)", () => {
  const raiz = crearRepoFicticio();
  escribir(raiz, "test/fixtures/volcado.json", Buffer.alloc(3 * 1024 * 1024, 0x20));
  assert.throws(() => listarPermitidos(raiz), /demasiado grande/);
});

test("entorno mínimo: descarta secretos y preloads heredados", () => {
  const env = entornoMinimo("/sandbox", {
    PATH: "/usr/bin",
    DATABASE_URL: "postgres://real@db/prod",
    PGPASSWORD: "x",
    JWT_SECRET: "x",
    SMTP_PASS: "x",
    NODE_OPTIONS: "--require /tmp/x.js",
    DOTENV_CONFIG_PATH: "/x/.env",
    NODE_ENV: "production",
  });
  assert.equal(env.PATH, "/usr/bin");
  for (const k of ["DATABASE_URL", "PGPASSWORD", "JWT_SECRET", "SMTP_PASS", "NODE_OPTIONS", "DOTENV_CONFIG_PATH", "NODE_ENV"]) {
    assert.equal(env[k], undefined, k);
  }
  assert.equal(env.HOME, "/sandbox/.home");
  assert.equal(env.TMPDIR, "/sandbox/.tmp");
});

// --- Ejecución completa (CLI) ----------------------------------------------

const PRUEBA_ENTORNO = `
const fs = require("fs"), path = require("path"), os = require("os");
const fallos = [];
for (const k of ["DATABASE_URL","PGPASSWORD","JWT_SECRET","NODE_OPTIONS","SECRETO_HEREDADO"]) if (process.env[k]) fallos.push(k);
if (fs.existsSync(path.join(process.cwd(), ".env"))) fallos.push(".env");
if (!os.tmpdir().startsWith(process.cwd())) fallos.push("TMPDIR");
if (!os.homedir().startsWith(process.cwd())) fallos.push("HOME");
const propio = path.join(os.tmpdir(), "token-" + process.pid);
fs.writeFileSync(propio, "x");
const ajenos = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("token-") && f !== path.basename(propio));
if (ajenos.length) fallos.push("interferencia:" + ajenos.join(","));
setTimeout(() => { if (fallos.length) { console.error("FALLOS", fallos); process.exit(1); } }, 300);
`;

test("CLI: ejecuta en sandbox con entorno limpio y elimina el sandbox", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio(PRUEBA_ENTORNO);
  fs.chmodSync(path.join(raiz, ".env"), 0o000); // prueba de que nunca se abre
  const tmp = tmpEjecutor();
  const r = await lanzar(["--raiz", raiz, "--sin-bd"], {
    env: { TMPDIR: tmp, DATABASE_URL: "postgres://real@db/prod", PGPASSWORD: "x", SECRETO_HEREDADO: "x" },
  });
  assert.equal(r.code, 0, r.salida);
  assert.ok(r.sandbox?.startsWith(tmp));
  assert.ok(!fs.existsSync(r.sandbox));
  assert.match(r.salida, /limpieza completada/);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("CLI: propaga el código de fallo de la suite y limpia", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio("process.exit(3);");
  const tmp = tmpEjecutor();
  const r = await lanzar(["--raiz", raiz, "--sin-bd"], { env: { TMPDIR: tmp } });
  assert.notEqual(r.code, 0);
  assert.ok(r.sandbox && !fs.existsSync(r.sandbox));
  assert.deepEqual(fs.readdirSync(tmp), []);
});

const PRUEBA_COLGADA = `
const { spawn } = require("child_process");
const nieto = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
console.log("LISTO " + nieto.pid);
setInterval(() => {}, 1000);
`;

test("CLI: ante SIGTERM termina todo el grupo de procesos y limpia", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio(PRUEBA_COLGADA);
  const tmp = tmpEjecutor();
  const r = await lanzar(["--raiz", raiz, "--sin-bd"], {
    env: { TMPDIR: tmp },
    alListo: (hijo) => hijo.kill("SIGTERM"),
  });
  const pidNieto = Number(r.salida.match(/LISTO (\d+)/)?.[1]);
  assert.equal(r.code, 128 + os.constants.signals.SIGTERM, r.salida);
  assert.ok(pidNieto > 0);
  assert.equal(procesoVivo(pidNieto), false, "el proceso nieto debió terminar");
  assert.ok(r.sandbox && !fs.existsSync(r.sandbox));
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("CLI: timeout termina la suite colgada con código 124 y limpia", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio(PRUEBA_COLGADA);
  const tmp = tmpEjecutor();
  const r = await lanzar(["--raiz", raiz, "--sin-bd", "--timeout-ms", "1500"], { env: { TMPDIR: tmp } });
  assert.equal(r.code, EXIT_TIMEOUT, r.salida);
  const pidNieto = Number(r.salida.match(/LISTO (\d+)/)?.[1]);
  assert.equal(procesoVivo(pidNieto), false);
  assert.ok(r.sandbox && !fs.existsSync(r.sandbox));
});

test("CLI: ejecuciones simultáneas usan sandboxes distintos sin interferencias", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio(PRUEBA_ENTORNO);
  const tmp = tmpEjecutor();
  const resultados = await Promise.all([1, 2, 3, 4].map(() => lanzar(["--raiz", raiz, "--sin-bd"], { env: { TMPDIR: tmp } })));
  const sandboxes = new Set(resultados.map((r) => r.sandbox));
  assert.equal(sandboxes.size, 4);
  for (const r of resultados) {
    assert.equal(r.code, 0, r.salida);
    assert.ok(!fs.existsSync(r.sandbox));
  }
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("CLI: barre sandboxes huérfanos propios y respeta los activos", { timeout: 30_000 }, async () => {
  const tmp = tmpEjecutor();
  const muerto = spawnSync(process.execPath, ["-e", ""]).pid;
  const huerfano = fs.mkdtempSync(path.join(tmp, PREFIJO_SANDBOX));
  fs.writeFileSync(path.join(huerfano, MARCADOR), JSON.stringify({ pid: muerto, grupo: muerto, host: os.hostname() }));
  const activo = fs.mkdtempSync(path.join(tmp, PREFIJO_SANDBOX));
  fs.writeFileSync(path.join(activo, MARCADOR), JSON.stringify({ pid: process.pid, grupo: null, host: os.hostname() }));
  const sinMarcadorReciente = fs.mkdtempSync(path.join(tmp, PREFIJO_SANDBOX));
  const ajeno = fs.mkdtempSync(path.join(tmp, "otro-prefijo-"));

  const raiz = crearRepoFicticio();
  const r = await lanzar(["--raiz", raiz, "--sin-bd"], { env: { TMPDIR: tmp } });
  assert.equal(r.code, 0, r.salida);
  assert.ok(!fs.existsSync(huerfano), "el huérfano debió eliminarse");
  assert.ok(fs.existsSync(activo), "un sandbox con proceso vivo no se toca");
  assert.ok(fs.existsSync(sinMarcadorReciente), "sin marcador y reciente no se toca");
  assert.ok(fs.existsSync(ajeno), "otro prefijo no se toca");
  assert.deepEqual((await barrerHuerfanos(tmp)).eliminados, []);
});

test("CLI: rechaza NODE_ENV=production sin crear sandbox", { timeout: 30_000 }, async () => {
  const raiz = crearRepoFicticio();
  const tmp = tmpEjecutor();
  const r = await lanzar(["--raiz", raiz, "--sin-bd"], { env: { TMPDIR: tmp, NODE_ENV: "production" } });
  assert.equal(r.code, EXIT_CONFIG);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("CLI: rechaza raíz sin package.json y argumentos desconocidos", { timeout: 30_000 }, async () => {
  const tmp = tmpEjecutor();
  const vacio = temporal("sith-vacio-");
  const r1 = await lanzar(["--raiz", vacio, "--sin-bd"], { env: { TMPDIR: tmp } });
  assert.equal(r1.code, EXIT_CONFIG);
  const r2 = await lanzar(["--borrar-todo"], { env: { TMPDIR: tmp } });
  assert.equal(r2.code, 2);
  assert.deepEqual(fs.readdirSync(tmp), []);
});
