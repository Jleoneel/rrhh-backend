// Arranque: importar la aplicación no tiene efectos; el entrypoint
// productivo (src/server.js) sí arranca y monta la protección SEC-01 (NB-3).
// Cada caso corre en un proceso hijo limpio, precargando el mismo entorno
// aislado que el resto de la suite.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

import { RUTA_AISLAMIENTO } from "../support/aislamiento.js";
import { peticion, puertoLibre, tokenFicticio, IDENTIDADES } from "../support/http.js";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const URL_APP = pathToFileURL(path.join(RAIZ, "src/app.js")).href;
const URL_JOB_PURGA = pathToFileURL(path.join(RAIZ, "src/shared/jobs/purgarFirmasIntermedias.job.js")).href;
const LOGS_DE_ARRANQUE = ["API running", "[PURGE]", "[CRON]"];

/** Ejecuta un proceso hijo con el entorno aislado; resuelve al terminar o al vencer el plazo. */
function ejecutar(args, { env = {}, plazoMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const hijo = spawn(process.execPath, ["--import", RUTA_AISLAMIENTO, ...args], {
      cwd: RAIZ,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    hijo.stdout.on("data", (c) => (stdout += c));
    hijo.stderr.on("data", (c) => (stderr += c));
    let vencido = false;
    const plazo = setTimeout(() => {
      vencido = true;
      hijo.kill("SIGKILL");
    }, plazoMs);
    hijo.on("close", (code, signal) => {
      clearTimeout(plazo);
      resolve({ code, signal, vencido, stdout, stderr });
    });
  });
}

// Script del hijo: cuenta listen() y tareas cron alrededor de la importación.
const sondaImportacion = (importsExtra = []) => `
  import net from "node:net";
  let listens = 0;
  const listenOriginal = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...a) { listens++; return listenOriginal.apply(this, a); };
  const { default: cron } = await import("node-cron");
  const mod = await import(${JSON.stringify(URL_APP)});
  ${importsExtra.map((u) => `await import(${JSON.stringify(u)});`).join("\n")}
  const tareasTrasImportar = cron.getTasks().size;
  mod.crearApp();
  console.log("RESULTADO " + JSON.stringify({
    tareasTrasImportar,
    tareasTrasCrear: cron.getTasks().size,
    listens,
    violaciones: globalThis.__sithAislamiento.violaciones.length,
  }));
`;

const resultadoDe = (stdout) => JSON.parse(stdout.split("\n").find((l) => l.startsWith("RESULTADO ")).slice(10));

test("importar app.js y llamar crearApp(): sin escucha HTTP, sin cron, sin conexiones; el proceso termina solo", async () => {
  const r = await ejecutar(["--input-type=module", "-e", sondaImportacion()]);
  assert.equal(r.vencido, false, `el proceso quedó vivo (handles abiertos):\n${r.stdout}\n${r.stderr}`);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(resultadoDe(r.stdout), { tareasTrasImportar: 0, tareasTrasCrear: 0, listens: 0, violaciones: 0 });
  for (const log of LOGS_DE_ARRANQUE) assert.ok(!r.stdout.includes(log), `log de arranque inesperado: ${log}`);
});

test("control: la sonda sí detecta un job importado junto con la aplicación", async () => {
  // Si alguien vuelve a importar el job de purga desde app.js, la prueba
  // anterior lo detecta: aquí se fuerza ese caso para comprobar la sonda.
  const r = await ejecutar(["--input-type=module", "-e", `${sondaImportacion([URL_JOB_PURGA])}\nprocess.exit(0);`]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(resultadoDe(r.stdout).tareasTrasImportar, 1);
  assert.ok(r.stdout.includes("[PURGE] Job de purga de firmas iniciado"));
});

test("entrypoint src/server.js: arranca, programa los jobs y la app real niega certificados (NB-3)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sith-test-entrypoint-"));
  const idCert = crypto.randomUUID();
  const marca = `SENUELO-P12-FICTICIO-${crypto.randomBytes(8).toString("hex")}`;
  fs.mkdirSync(path.join(dir, "certificados"));
  fs.writeFileSync(path.join(dir, "certificados", `${idCert}.p12`), marca);
  fs.mkdirSync(path.join(dir, "evidencias"));
  fs.writeFileSync(path.join(dir, "evidencias", "nota.pdf"), "%PDF-1.4 ficticio");

  const port = await puertoLibre();
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const token = (() => {
    const previo = process.env.JWT_SECRET;
    process.env.JWT_SECRET = jwtSecret;
    try { return tokenFicticio(IDENTIDADES.adminUath); } finally { process.env.JWT_SECRET = previo; }
  })();

  const hijo = spawn(process.execPath, ["--import", RUTA_AISLAMIENTO, "src/server.js"], {
    cwd: RAIZ,
    env: { ...process.env, SITH_AISLAMIENTO_HEREDAR: "1", PORT: String(port), UPLOADS_DIR: dir, JWT_SECRET: jwtSecret },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  hijo.stderr.on("data", (c) => (stderr += c));
  const cerrado = new Promise((resolve) => hijo.on("close", resolve));

  try {
    await new Promise((resolve, reject) => {
      const plazo = setTimeout(() => reject(new Error(`server.js no arrancó:\n${stdout}\n${stderr}`)), 20000);
      hijo.stdout.on("data", (c) => {
        stdout += c;
        if (stdout.includes(`API running on http://localhost:${port}`)) {
          clearTimeout(plazo);
          resolve();
        }
      });
      hijo.on("exit", (code) => reject(new Error(`server.js terminó (código ${code}):\n${stderr}`)));
    });

    const salud = await peticion(port, { path: "/health" });
    assert.equal(salud.status, 200);
    assert.deepEqual(salud.json, { ok: true });
    // N-23: sin base, /health sigue bien (no se reinicia en bucle) y /health/bd avisa.
    const saludBd = await peticion(port, { path: "/health/bd" });
    assert.equal(saludBd.status, 503);
    assert.deepEqual(saludBd.json, { ok: false });

    for (const pet of [
      { path: `/uploads/certificados/${idCert}.p12` },
      { path: `/uploads/certificados/${idCert}.p12`, headers: { Authorization: `Bearer ${token}` } },
    ]) {
      const r = await peticion(port, pet);
      assert.equal(r.status, 404);
      assert.deepEqual(r.json, { message: "No encontrado" });
      assert.ok(!r.texto.includes(marca));
    }

    // 01B.3: la cadena de /uploads llega a requireAuth; sin BD la sesión no es
    // verificable (503, sin contenido) y sin token → 401.
    const legitimo = await peticion(port, { path: "/uploads/evidencias/nota.pdf", headers: { Authorization: `Bearer ${token}` } });
    assert.equal(legitimo.status, 503);
    assert.equal(legitimo.json?.codigo, "SESION_NO_VERIFICABLE");
    assert.equal((await peticion(port, { path: "/uploads/evidencias/nota.pdf" })).status, 401);

    assert.ok(stdout.includes("[CRON] Job de acumulación de saldos iniciado"), stdout);
    assert.ok(stdout.includes("[PURGE] Job de purga de firmas iniciado"), stdout);
    assert.ok(!stderr.includes("[AISLAMIENTO]"), stderr);
  } finally {
    hijo.kill("SIGTERM");
    const codigo = await cerrado;
    if (stdout.includes("API running")) {
      assert.equal(codigo, 0, "N-24: cierre ordenado"); // con SIGTERM sin atender sería null
      assert.ok(stdout.includes("[CIERRE] Backend detenido."), stdout);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("N-24: al recibir SIGTERM termina la petición en curso y rechaza las nuevas; si no acaba, sale al vencer el plazo", async () => {
  const guion = (plazoMs, demoraMs) => `
    import http from "node:http";
    const { instalarCierreOrdenado } = await import(${JSON.stringify(pathToFileURL(path.join(RAIZ, "src/shared/utils/cierreOrdenado.js")).href)});
    const srv = http.createServer((req, res) => setTimeout(() => res.end("completa"), ${demoraMs}));
    srv.listen(0, "127.0.0.1", async () => {
      instalarCierreOrdenado(srv, { plazoMs: ${plazoMs} });
      const url = "http://127.0.0.1:" + srv.address().port;
      const enCurso = fetch(url).then((r) => r.text()).then((t) => console.log("RESPUESTA " + t), () => {});
      setTimeout(() => {
        process.kill(process.pid, "SIGTERM");
        setTimeout(() => fetch(url).then(() => console.log("NUEVA aceptada"), () => console.log("NUEVA rechazada")), 50);
      }, 100);
    });`;
  const bien = await ejecutar(["--input-type=module", "-e", guion(5000, 400)]);
  assert.equal(bien.code, 0, bien.stderr);
  assert.ok(bien.stdout.includes("RESPUESTA completa"), bien.stdout);
  assert.ok(bien.stdout.includes("NUEVA rechazada"), bien.stdout);
  const colgada = await ejecutar(["--input-type=module", "-e", guion(300, 60000)]);
  assert.equal(colgada.code, 1);
  assert.ok(colgada.stderr.includes("Plazo agotado"), colgada.stderr);
});
