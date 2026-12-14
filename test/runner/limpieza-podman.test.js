// Limpieza verificable de recursos Podman y modo completo del ejecutor
// (correcciones B-02, O-02 y O-07 de la revisión independiente 02A/02B).
//
// - Con un Podman SIMULADO (sin contenedores reales): estados presente /
//   ausente / desconocido, fallos de `run`, `rm`, `exists` y `ps`,
//   recuperación posterior y respeto de contenedores ajenos o activos.
// - El Podman real NO es accesible desde la suite (HOME y XDG_RUNTIME_DIR del
//   sandbox no son los del usuario): los escenarios con contenedores reales
//   (concurrencia, omisiones en modo completo) se verifican ejecutando el
//   ejecutor directamente (informe 02B, §verificaciones manuales).
import "../support/aislamiento.js";

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  estadoContenedor,
  detenerPgEfimero,
  barrerContenedoresHuerfanos,
  ETIQUETA,
  PATRON_DIR_PG,
} from "../support/pg-efimero.js";
import { barrerHuerfanos, leerResumen, evaluarResumen, PREFIJO_SANDBOX, MARCADOR, EXIT_CONFIG, EXIT_LIMPIEZA } from "../support/ejecutor.js";
import { crearPodmanSimulado } from "../support/podman-simulado.js";
import * as pgEfimero from "../support/pg-efimero.js";

const EJECUTOR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../support/ejecutor.js");

const temporales = [];
function temporal(prefijo) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefijo)));
  temporales.push(dir);
  return dir;
}
const dirsPgCreados = new Set();
test.after(() => {
  for (const dir of temporales) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of dirsPgCreados) fs.rmSync(dir, { recursive: true, force: true });
});

const pidMuerto = () => spawnSync(process.execPath, ["-e", ""]).pid;
const nombreAleatorio = () => `sithpg-${crypto.randomBytes(8).toString("hex")}`;
const etiquetasDe = (nombre, { pid = pidMuerto(), host = os.hostname() } = {}) => ({
  [ETIQUETA]: nombre.slice("sithpg-".length),
  "sith.test.owner-pid": String(pid),
  "sith.test.host": host,
});

// --- Estado de contenedores (B-02) ------------------------------------------

test("B-02: estadoContenedor distingue presente (0), ausente (1) y error (otro código o sin binario)", async () => {
  const p = crearPodmanSimulado(temporal("sith-podman-"), { exists: "real" });
  p.sembrar("sithpg-aaaaaaaaaaaaaaaa", {});
  assert.equal(await estadoContenedor("sithpg-aaaaaaaaaaaaaaaa", { bin: p.bin }), "presente");
  assert.equal(await estadoContenedor("sithpg-bbbbbbbbbbbbbbbb", { bin: p.bin }), "ausente");
  p.configurar({ exists: 125 });
  await assert.rejects(estadoContenedor("sithpg-bbbbbbbbbbbbbbbb", { bin: p.bin }), /código 125/);
  await assert.rejects(estadoContenedor("sithpg-bbbbbbbbbbbbbbbb", { bin: path.join(temporal("sith-nada-"), "podman") }), /ENOENT/);
});

test("B-02: detenerPgEfimero solo informa «ausente» con ausencia confirmada", async () => {
  const p = crearPodmanSimulado(temporal("sith-podman-"));
  const inst = { nombre: nombreAleatorio() };
  const opc = { bin: p.bin, pausaMs: 10 };

  p.sembrar(inst.nombre, {});
  p.configurar({ rm: 0, exists: "real" });
  assert.deepEqual(await detenerPgEfimero(inst, opc), { estado: "ausente" });

  p.sembrar(inst.nombre, {});
  p.configurar({ rm: 125, exists: "real" }); // rm falla y el contenedor sigue
  const presente = await detenerPgEfimero(inst, opc);
  assert.equal(presente.estado, "presente");
  assert.match(presente.error, /podman rm terminó con código 125/);

  p.configurar({ rm: 0, exists: 125 }); // rm parece funcionar pero no se puede confirmar
  const desconocido = await detenerPgEfimero(inst, opc);
  assert.equal(desconocido.estado, "desconocido");
  assert.match(desconocido.error, /container exists terminó con código 125/);

  p.configurar({ rm: 125, exists: "real" });
  p.sembrar(inst.nombre, {});
  const intentos = p.llamadas().length;
  await detenerPgEfimero(inst, { ...opc, intentos: 3 });
  assert.equal(p.llamadas().length - intentos, 6, "3 intentos de rm + exists");
});

test("B-02/O-07: el barrido elimina solo huérfanos propios y respeta activos y ajenos", async () => {
  const p = crearPodmanSimulado(temporal("sith-podman-"), { rm: 0, exists: "real" });
  const huerfano = nombreAleatorio();
  const activo = nombreAleatorio();
  const otroHost = nombreAleatorio();
  const nombreAlterado = nombreAleatorio();
  p.sembrar(huerfano, etiquetasDe(huerfano));
  p.sembrar(activo, etiquetasDe(activo, { pid: process.pid }));
  p.sembrar(otroHost, etiquetasDe(otroHost, { host: "otro-host" }));
  p.sembrar("postgres-produccion", etiquetasDe(nombreAlterado)); // etiqueta copiada, nombre ajeno
  p.sembrar("sithpg-zzzz", { [ETIQUETA]: "zzzz", "sith.test.owner-pid": String(pidMuerto()), "sith.test.host": os.hostname() });

  const r = await barrerContenedoresHuerfanos({ bin: p.bin });
  assert.deepEqual(r.eliminados, [huerfano]);
  assert.deepEqual(r.errores, []);
  assert.deepEqual(new Set(p.contenedores()), new Set([activo, otroHost, "postgres-produccion", "sithpg-zzzz"]));
  assert.ok(!p.llamadas().some((l) => l.startsWith("rm") && !l.endsWith(huerfano)), "rm solo sobre el huérfano propio");
});

test("B-02: si Podman no puede listar, el barrido informa el error y no elimina nada", async () => {
  const p = crearPodmanSimulado(temporal("sith-podman-"), { ps: 125 });
  const n = nombreAleatorio();
  p.sembrar(n, etiquetasDe(n));
  const r = await barrerContenedoresHuerfanos({ bin: p.bin });
  assert.deepEqual(r.eliminados, []);
  assert.match(r.errores[0], /podman ps terminó con código 125/);
  assert.ok(!p.llamadas().some((l) => l.startsWith("rm")));
});

test("B-02: un sandbox huérfano con contenedor de estado desconocido se conserva; se recupera cuando Podman responde", async () => {
  const tmp = temporal("sith-tmp-barrido-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { rm: 125, exists: 125 });
  const nombre = nombreAleatorio();
  p.sembrar(nombre, etiquetasDe(nombre));
  const dirPg = path.join(tmp, nombre);
  fs.mkdirSync(dirPg, { mode: 0o700 });
  const sandbox = fs.mkdtempSync(path.join(tmp, PREFIJO_SANDBOX));
  fs.writeFileSync(path.join(sandbox, MARCADOR), JSON.stringify({ pid: pidMuerto(), grupo: null, contenedor: nombre, dirPg, host: os.hostname() }));

  const opc = { pg: pgEfimero, bin: p.bin };
  const r1 = await barrerHuerfanos(tmp, opc);
  assert.deepEqual(r1.eliminados, []);
  assert.match(r1.conservados[0], /desconocido/);
  assert.ok(fs.existsSync(sandbox) && fs.existsSync(dirPg));

  const r2 = await barrerHuerfanos(tmp, { pg: null }); // modo sin BD: no verifica, no borra
  assert.deepEqual(r2.eliminados, []);
  assert.ok(fs.existsSync(sandbox));

  p.configurar({ rm: 0, exists: "real" });
  const r3 = await barrerHuerfanos(tmp, opc);
  assert.deepEqual(r3.eliminados, [sandbox]);
  assert.ok(!fs.existsSync(sandbox) && !fs.existsSync(dirPg));
  assert.deepEqual(p.contenedores(), []);
});

test("B-02: el barrido no sigue un dirPg manipulado en el marcador", async () => {
  const tmp = temporal("sith-tmp-barrido-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { rm: 0, exists: "real" });
  const nombre = nombreAleatorio();
  const victima = temporal("sith-victima-");
  fs.writeFileSync(path.join(victima, "dato"), "x");
  const sandbox = fs.mkdtempSync(path.join(tmp, PREFIJO_SANDBOX));
  fs.writeFileSync(path.join(sandbox, MARCADOR), JSON.stringify({ pid: pidMuerto(), grupo: null, contenedor: nombre, dirPg: victima, host: os.hostname() }));
  await barrerHuerfanos(tmp, { pg: pgEfimero, bin: p.bin });
  assert.ok(fs.existsSync(path.join(victima, "dato")), "un dirPg que no es sithpg-<contenedor> no se elimina");
});

// --- Ejecutor completo con Podman simulado (B-02, O-02) ----------------------

function escribir(base, rel, contenido = "") {
  const ruta = path.join(base, rel);
  fs.mkdirSync(path.dirname(ruta), { recursive: true });
  fs.writeFileSync(ruta, contenido);
}

function repoFicticio({ baseline = true, prueba = "process.exit(0);" } = {}) {
  const raiz = temporal("sith-repo-ficticio-");
  escribir(raiz, "package.json", JSON.stringify({ name: "ficticio", private: true, scripts: { test: "node test/prueba.js" } }));
  escribir(raiz, "test/prueba.js", prueba);
  if (baseline) escribir(raiz, "db/baseline/0000_baseline.sql", "CREATE SCHEMA ficticio;\n");
  return raiz;
}

function lanzar(args, env = {}) {
  return new Promise((resolve) => {
    const hijo = spawn(process.execPath, [EJECUTOR, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let salida = "";
    hijo.stdout.on("data", (b) => (salida += b));
    hijo.stderr.on("data", (b) => (salida += b));
    hijo.on("close", (code) => {
      const sandbox = salida.match(/\[ejecutor\] sandbox (\S+)/)?.[1] ?? null;
      const contenedor = salida.match(/(sithpg-[a-f0-9]{16})/)?.[1] ?? null;
      resolve({ code, salida, sandbox, contenedor });
    });
  });
}

/** Directorios sithpg-* creados por la ejecución, en su TMPDIR o en /tmp. */
function dirsPg(tmp, nombre) {
  const candidatos = [path.join(fs.realpathSync("/tmp"), nombre)];
  for (const e of fs.readdirSync(tmp)) {
    if (e.startsWith(PREFIJO_SANDBOX)) candidatos.push(path.join(tmp, e, ".tmp", nombre));
  }
  const existentes = candidatos.filter((d) => fs.existsSync(d));
  existentes.forEach((d) => dirsPgCreados.add(d));
  return existentes;
}

test("O-02: el modo completo exige el baseline; sin él aborta (70) y pide --sin-bd explícito", { timeout: 30_000 }, async () => {
  const tmp = temporal("sith-tmp-ejecutor-");
  const p = crearPodmanSimulado(temporal("sith-podman-"));
  const r = await lanzar(["--raiz", repoFicticio({ baseline: false }), "--podman", p.bin], { TMPDIR: tmp });
  assert.equal(r.code, EXIT_CONFIG, r.salida);
  assert.match(r.salida, /--sin-bd/);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.ok(!p.llamadas().some((l) => l.startsWith("run")), "no se crea ningún contenedor");
});

test("O-02: --podman exige ruta absoluta", { timeout: 30_000 }, async () => {
  const r = await lanzar(["--raiz", repoFicticio(), "--podman", "podman"], { TMPDIR: temporal("sith-tmp-ejecutor-") });
  assert.equal(r.code, 2, r.salida);
});

test("B-02: `run` falla pero crea el contenedor; la limpieza lo elimina, confirma y sale 70 sin restos", { timeout: 30_000 }, async () => {
  const tmp = temporal("sith-tmp-ejecutor-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { run: 125, crearAunqueFalle: true, rm: 0, exists: "real" });
  const r = await lanzar(["--raiz", repoFicticio(), "--podman", p.bin], { TMPDIR: tmp });
  assert.equal(r.code, EXIT_CONFIG, r.salida);
  assert.match(r.salida, /eliminado \(ausencia confirmada\)/);
  assert.deepEqual(p.contenedores(), []);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.deepEqual(dirsPg(tmp, r.contenedor), []);
});

test("B-02: si `rm` falla y el contenedor sigue presente, el ejecutor sale 75 y conserva el marcador", { timeout: 30_000 }, async () => {
  const tmp = temporal("sith-tmp-ejecutor-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { run: 125, crearAunqueFalle: true, rm: 125, exists: "real" });
  const r = await lanzar(["--raiz", repoFicticio(), "--podman", p.bin], { TMPDIR: tmp });
  assert.equal(r.code, EXIT_LIMPIEZA, r.salida);
  assert.match(r.salida, /limpieza no verificada.*presente/s);
  assert.ok(fs.existsSync(path.join(r.sandbox, MARCADOR)), "el marcador permite recuperar después");
  const marcador = JSON.parse(fs.readFileSync(path.join(r.sandbox, MARCADOR), "utf8"));
  assert.equal(marcador.contenedor, r.contenedor);
  assert.ok(PATRON_DIR_PG.test(path.basename(marcador.dirPg)));
  dirsPg(tmp, r.contenedor);

  // Recuperación: una ejecución posterior, con Podman sano, elimina el contenedor
  // huérfano y el sandbox conservado (sin tocar nada más).
  p.configurar({ run: 125, rm: 0, exists: "real" });
  const r2 = await lanzar(["--raiz", repoFicticio(), "--podman", p.bin], { TMPDIR: tmp });
  assert.equal(r2.code, EXIT_CONFIG, r2.salida);
  assert.match(r2.salida, new RegExp(`sandbox huérfano eliminado: ${r.sandbox.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.deepEqual(p.contenedores(), []);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.deepEqual(dirsPg(tmp, r.contenedor), []);
});

test("B-02: si `exists` falla (estado desconocido), el ejecutor no lo trata como eliminado: sale 75", { timeout: 30_000 }, async () => {
  const tmp = temporal("sith-tmp-ejecutor-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { run: 125, crearAunqueFalle: true, rm: 0, exists: 125 });
  const r = await lanzar(["--raiz", repoFicticio(), "--podman", p.bin], { TMPDIR: tmp });
  assert.equal(r.code, EXIT_LIMPIEZA, r.salida);
  assert.match(r.salida, /desconocido/);
  assert.doesNotMatch(r.salida, /ausencia confirmada/);
  // Restos conservados a propósito: se eliminan aquí para no contaminar.
  p.configurar({ rm: 0, exists: "real" });
  const rec = await barrerHuerfanos(tmp, { pg: pgEfimero, bin: p.bin });
  assert.equal(rec.eliminados.length, 1);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.deepEqual(dirsPg(tmp, r.contenedor), []);
});

test("O-07: ejecuciones concurrentes con fallos de arranque no se interfieren ni se borran entre sí", { timeout: 60_000 }, async () => {
  const tmp = temporal("sith-tmp-ejecutor-");
  const p = crearPodmanSimulado(temporal("sith-podman-"), { run: 125, crearAunqueFalle: true, rm: 0, exists: "real" });
  const ajeno = nombreAleatorio();
  p.sembrar(ajeno, etiquetasDe(ajeno, { pid: process.pid })); // ejecución activa de otro proceso
  const resultados = await Promise.all([1, 2, 3, 4].map(() => lanzar(["--raiz", repoFicticio(), "--podman", p.bin], { TMPDIR: tmp })));
  const nombres = new Set(resultados.map((r) => r.contenedor));
  assert.equal(nombres.size, 4, "cada ejecución usa su propio contenedor");
  for (const r of resultados) {
    assert.equal(r.code, EXIT_CONFIG, r.salida);
    assert.ok(!p.llamadas().some((l) => l.startsWith("rm") && l.endsWith(ajeno)), "el contenedor activo ajeno no se toca");
  }
  assert.deepEqual(p.contenedores(), [ajeno]);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

// --- Resumen de la suite (O-02) ---------------------------------------------

const TAP = "# tests 5\n# suites 0\n# pass 5\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n";
const SPEC = "ℹ tests 5\nℹ suites 0\nℹ pass 4\nℹ fail 0\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\n";

test("O-02: leerResumen interpreta TAP (Node 22) y spec (Node 24); evaluarResumen exige 0 omitidas", () => {
  assert.deepEqual(leerResumen(TAP), { tests: 5, pass: 5, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.equal(evaluarResumen(leerResumen(TAP)), null);
  assert.match(evaluarResumen(leerResumen(SPEC)), /skipped=1/);
  assert.match(evaluarResumen(leerResumen(TAP.replace("# todo 0", "# todo 2"))), /todo=2/);
  assert.match(evaluarResumen(leerResumen(TAP.replace("# cancelled 0", "# cancelled 1"))), /cancelled=1/);
  assert.match(evaluarResumen(leerResumen(TAP.replace("# tests 5", "# tests 0").replace("# pass 5", "# pass 0"))), /no ejecutó/);
  assert.match(evaluarResumen(leerResumen(TAP.replace("# pass 5", "# pass 3"))), /incoherente/);
  assert.equal(leerResumen("sin resumen"), null);
  assert.match(evaluarResumen(null), /no se encontró/);
});
