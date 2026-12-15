// 02AB-O-03 — Fiabilidad del ejecutor: contabilidad de resultados.
//
// Una ejecución que no entrega todos sus resultados debe terminar con error,
// aunque `npm test` salga con 0. El total esperado no se fija: sale de los
// archivos de prueba del árbol y del recuento que cada proceso de pruebas
// emite como último evento (test:summary). En modo sin BD solo se admiten las
// omisiones con el motivo de `sinPg`.
//
// Las suites internas se lanzan con un entorno EXPLÍCITO (sin heredar
// NODE_TEST_CONTEXT ni SITH_CONTABILIDAD de la ejecución externa).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  archivosSinTerminar,
  nuevaContabilidad,
  registrarEvento,
  evaluarContabilidad,
  MOTIVO_SIN_PG,
  GLOB_ARCHIVOS,
  PATRON_ARCHIVOS,
  VARIABLE_CONTABILIDAD,
} from "../support/contabilidad.js";
import { archivosDePrueba, evaluarEjecucion, leerResumen, EXIT_INCOMPLETA, EXIT_TIMEOUT } from "../support/ejecutor.js";

const SOPORTE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../support");
const RAIZ_REPO = path.resolve(SOPORTE, "../..");
const EJECUTOR = path.join(SOPORTE, "ejecutor.js");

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

/** Lista recursiva de archivos (rutas relativas POSIX). */
function listar(raiz, rel = "") {
  const salida = [];
  for (const e of fs.readdirSync(path.join(raiz, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) salida.push(...listar(raiz, r));
    else salida.push(r);
  }
  return salida;
}

// --- Suite node:test real con el reportero contable ------------------------

const GRABADOR = `
// Reportero de prueba: graba los eventos (subconjunto serializable) para reproducirlos.
import fs from "node:fs";
export default async function* (fuente) {
  const lineas = [];
  for await (const ev of fuente) {
    const d = ev.data ?? {};
    lineas.push(JSON.stringify({ type: ev.type, data: {
      name: d.name, nesting: d.nesting, file: d.file, skip: d.skip, todo: d.todo, passed: d.passed,
      details: d.details ? { type: d.details.type } : undefined, counts: d.counts,
    } }));
  }
  fs.writeFileSync(process.env.SITH_GRABACION, lineas.join("\\n"));
}
`;

const ARCHIVO_A = `
import { describe, test } from "node:test";
describe("suite A", () => {
  test("a1", () => {});
  test("a2 sin BD", { skip: ${JSON.stringify(MOTIVO_SIN_PG)} }, () => {});
  test("a3", () => {});
});
test("superior con subprueba", async (t) => {
  await t.test("subprueba", () => {});
});
`;
const ARCHIVO_B = `import test from "node:test";\ntest("b1", () => {});\ntest("b2", () => {});\n`;

/** Repositorio mínimo ESM con la suite y el reportero contable reales. */
function suiteReal(archivos = { "test/a.test.js": ARCHIVO_A, "test/sub/b.test.js": ARCHIVO_B }) {
  const raiz = temporal("sith-contab-suite-");
  escribir(raiz, "package.json", JSON.stringify({ name: "ficticio", private: true, type: "module" }));
  for (const f of ["contabilidad.js", "reportero-contable.js"]) {
    fs.mkdirSync(path.join(raiz, "test/support"), { recursive: true });
    fs.copyFileSync(path.join(SOPORTE, f), path.join(raiz, "test/support", f));
  }
  escribir(raiz, "test/support/grabador.js", GRABADOR);
  for (const [rel, contenido] of Object.entries(archivos)) escribir(raiz, rel, contenido);
  return raiz;
}

/** Ejecuta node --test con spec + reportero contable + grabador. */
function correrSuite(raiz) {
  const contabilidad = path.join(raiz, "contabilidad.json");
  const grabacion = path.join(raiz, "eventos.jsonl");
  const r = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=spec", "--test-reporter-destination=stdout",
      "--test-reporter=./test/support/reportero-contable.js", "--test-reporter-destination=stderr",
      "--test-reporter=./test/support/grabador.js", "--test-reporter-destination=stdout",
      GLOB_ARCHIVOS,
    ],
    { cwd: raiz, encoding: "utf8", env: { PATH: process.env.PATH, [VARIABLE_CONTABILIDAD]: contabilidad, SITH_GRABACION: grabacion } },
  );
  const leer = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);
  const eventos = (leer(grabacion) ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { status: r.status, salida: r.stdout + r.stderr, contabilidad: JSON.parse(leer(contabilidad) ?? "null"), eventos };
}

/** Reconstruye la contabilidad final (el reportero del padre sí llega al final) a partir de eventos grabados. */
function reproducir(eventos, raiz) {
  const c = nuevaContabilidad();
  for (const ev of eventos) registrarEvento(c, ev, [raiz, fs.realpathSync(raiz)]);
  c.completa = true;
  return c;
}

const esDe = (ev, sufijo) => ev.data?.file?.endsWith(sufijo);

let base; // ejecución real compartida por varias pruebas
test.before(() => {
  const raiz = suiteReal();
  base = { raiz, ...correrSuite(raiz), esperados: archivosDePrueba(listar(raiz)) };
});

test("ejecución completa real: sin problemas y totales iguales al resumen de node:test (sin cifra fija)", () => {
  assert.equal(base.status, 0, base.salida);
  assert.deepEqual(base.esperados, ["test/a.test.js", "test/sub/b.test.js"]);
  const { problemas, totales } = evaluarContabilidad(base.contabilidad, { archivosEsperados: base.esperados, sinBd: true });
  assert.deepEqual(problemas, []);
  const resumen = leerResumen(base.salida);
  assert.equal(totales.pruebas, resumen.tests);
  assert.equal(totales.pruebas, 7);
  assert.equal(totales.omitidasSinBd, 1);
  assert.match(base.salida, /\[contabilidad\] 2 archivos, 7 resultados registrados/);
  // La grabación reproduce exactamente la contabilidad del reportero.
  assert.deepEqual(reproducir(base.eventos, base.raiz).archivos, base.contabilidad.archivos);
});

test("otra suite de distinto tamaño se valida sin cambiar código ni fijar totales", () => {
  const raiz = suiteReal({ "test/a.test.js": ARCHIVO_A, "test/sub/b.test.js": ARCHIVO_B, "test/c.test.js": ARCHIVO_B });
  const r = correrSuite(raiz);
  const { problemas, totales } = evaluarContabilidad(r.contabilidad, { archivosEsperados: archivosDePrueba(listar(raiz)), sinBd: true });
  assert.deepEqual(problemas, []);
  assert.equal(totales.pruebas, leerResumen(r.salida).tests);
  assert.equal(totales.pruebas, 9);
});

test("pérdida del FINAL del flujo de un archivo (lo observado en 02AB-O-03) → incompleta", () => {
  // Se eliminan los últimos eventos del archivo A: su resumen final y los resultados posteriores a «a1».
  const deA = base.eventos.map((ev, i) => [ev, i]).filter(([ev]) => esDe(ev, "/test/a.test.js"));
  const corte = deA.find(([ev]) => ev.type === "test:pass" && ev.data.name === "a1")[1];
  const truncados = base.eventos.filter((ev, i) => !(esDe(ev, "/test/a.test.js") && i > corte && ev.data.nesting !== 0 || (esDe(ev, "/test/a.test.js") && ev.type === "test:summary")));
  const { problemas } = evaluarContabilidad(reproducir(truncados, base.raiz), { archivosEsperados: base.esperados, sinBd: true });
  assert.ok(problemas.some((p) => /test\/a\.test\.js: resultados incompletos \(falta el resumen final/.test(p)), problemas.join("\n"));
  assert.ok(problemas.some((p) => /resumen global informa 7 pruebas y la suma por archivo es \d/.test(p)), problemas.join("\n"));
});

test("pérdida INTERMEDIA (el resumen del proceso no cuadra con los resultados recibidos) → incompleta", () => {
  const sinB1 = base.eventos.filter((ev) => !(esDe(ev, "/test/sub/b.test.js") && ev.type === "test:pass" && ev.data.name === "b1"));
  const { problemas } = evaluarContabilidad(reproducir(sinB1, base.raiz), { archivosEsperados: base.esperados, sinBd: true });
  assert.ok(problemas.includes("test/sub/b.test.js: el proceso de pruebas informó 2 pruebas y llegaron 1 resultados"), problemas.join("\n"));
});

test("archivo esperado sin resultados, archivo no esperado y resultados sin archivo → problemas", () => {
  const c = structuredClone(base.contabilidad);
  let r = evaluarContabilidad(c, { archivosEsperados: [...base.esperados, "test/nunca.test.js"], sinBd: true });
  assert.ok(r.problemas.includes("test/nunca.test.js: no informó ningún resultado"));
  r = evaluarContabilidad(c, { archivosEsperados: ["test/a.test.js"], sinBd: true });
  assert.ok(r.problemas.includes("test/sub/b.test.js: resultados de un archivo no esperado"));
  c.sinArchivo = 2;
  r = evaluarContabilidad(c, { archivosEsperados: base.esperados, sinBd: true });
  assert.ok(r.problemas.includes("2 resultados sin archivo de origen"));
  r = evaluarContabilidad(c, { archivosEsperados: [], sinBd: true });
  assert.ok(r.problemas.some((p) => /no se encontraron archivos de prueba/.test(p)));
});

test("contabilidad ausente, ilegible o de otra versión; resumen global ausente → problema", () => {
  for (const c of [null, undefined, "texto", {}, { version: 99, archivos: {} }]) {
    const { problemas } = evaluarContabilidad(c, { archivosEsperados: base.esperados, sinBd: true });
    assert.match(problemas[0], /contabilidad ausente o ilegible/);
  }
  const c = structuredClone(base.contabilidad);
  c.global = null;
  assert.ok(evaluarContabilidad(c, { archivosEsperados: base.esperados, sinBd: true }).problemas.includes("falta el resumen global de node:test"));
});

test("instantánea parcial (el reportero no llegó al final) nunca vale como completa; lista los archivos sin terminar", () => {
  assert.equal(base.contabilidad.completa, true);
  const parcial = structuredClone(base.contabilidad);
  parcial.completa = false;
  parcial.archivos["test/a.test.js"].resumen = null;
  const { problemas } = evaluarContabilidad(parcial, { archivosEsperados: base.esperados, sinBd: true });
  assert.ok(problemas.includes("contabilidad parcial: el reportero no llegó al final de la suite"));
  assert.deepEqual(archivosSinTerminar(parcial, [...base.esperados, "test/otro.test.js"]), ["test/a.test.js", "test/otro.test.js"]);
  assert.deepEqual(archivosSinTerminar(null, ["test/a.test.js"]), ["test/a.test.js"]);
});

// --- Omisiones: legítimas (sin BD) frente a inesperadas -----------------------

/** Contabilidad sintética de un archivo con los resultados indicados, evaluada en el modo dado. */
const evaluar = (resultados, sinBd) => {
  const raiz = "/r";
  const c = nuevaContabilidad();
  const file = "/r/test/x.test.js";
  for (const { name, skip, todo, fail } of resultados) {
    registrarEvento(c, { type: fail ? "test:fail" : "test:pass", data: { name, nesting: 1, file, skip, todo, details: { type: "test" } } }, [raiz]);
  }
  registrarEvento(c, { type: "test:complete", data: { name: "test/x.test.js", nesting: 0, file, passed: true, details: { type: "test" } } }, [raiz]);
  registrarEvento(c, { type: "test:summary", data: { file, counts: { tests: resultados.length } } }, [raiz]);
  registrarEvento(c, { type: "test:summary", data: { counts: { tests: resultados.length } } }, [raiz]);
  c.completa = true;
  return evaluarContabilidad(c, { archivosEsperados: ["test/x.test.js"], sinBd });
};

test("sin BD: solo las omisiones con el motivo exacto de sinPg son legítimas", () => {
  const ok = evaluar([{ name: "p1" }, { name: "p2", skip: MOTIVO_SIN_PG }], true);
  assert.deepEqual(ok.problemas, []);
  assert.equal(ok.totales.omitidasSinBd, 1);
  for (const skip of ["otro motivo", true, MOTIVO_SIN_PG + " "]) {
    const r = evaluar([{ name: "p1" }, { name: "p2", skip }], true);
    assert.ok(r.problemas.some((p) => /omitida\(s\) sin justificar/.test(p)), `${skip}: ${r.problemas}`);
  }
  assert.ok(evaluar([{ name: "p1", todo: "pendiente" }], true).problemas.some((p) => /«todo» sin ejecutar/.test(p)));
});

test("modo completo: cualquier omisión, incluida la de sinPg, es un problema; un fallo no lo es (lo informa el código de salida)", () => {
  assert.ok(evaluar([{ name: "p1", skip: MOTIVO_SIN_PG }], false).problemas.some((p) => /omitida\(s\) en modo completo/.test(p)));
  const fallo = evaluar([{ name: "p1", fail: true }, { name: "p2" }], false);
  assert.deepEqual(fallo.problemas, []);
  assert.equal(fallo.totales.fallidas, 1);
});

test("evaluarEjecucion: el resumen impreso debe coincidir con la contabilidad; el modo completo exige 0 omitidas", () => {
  const resumen = leerResumen(base.salida);
  const args = { contabilidad: base.contabilidad, archivosEsperados: base.esperados };
  assert.deepEqual(evaluarEjecucion({ ...args, resumen, sinBd: true }).problemas, []);
  assert.ok(evaluarEjecucion({ ...args, resumen: { ...resumen, tests: resumen.tests + 1 }, sinBd: true }).problemas
    .some((p) => /resumen impreso informa 8 pruebas y la contabilidad 7/.test(p)));
  assert.ok(evaluarEjecucion({ ...args, resumen: null, sinBd: true }).problemas.includes("no se encontró el resumen de la suite"));
  assert.ok(evaluarEjecucion({ ...args, resumen, sinBd: false }).problemas.some((p) => /skipped=1/.test(p)));
});

test("el patrón de archivos equivale al glob; package.json declara el reportero contable y no usa --test-force-exit", () => {
  for (const r of ["test/x.test.js", "test/a/b/x.test.js"]) assert.ok(PATRON_ARCHIVOS.test(r), r);
  for (const r of ["test/x.js", "src/x.test.js", "test/x.test.js.bak", "test/x.test.jsx", "x.test.js"]) assert.ok(!PATRON_ARCHIVOS.test(r), r);
  const script = JSON.parse(fs.readFileSync(path.join(RAIZ_REPO, "package.json"), "utf8")).scripts.test;
  assert.ok(script.includes(`"${GLOB_ARCHIVOS}"`), script);
  assert.ok(script.includes("--test-reporter=./test/support/reportero-contable.js --test-reporter-destination=stderr"), script);
  assert.ok(script.includes("--test-reporter=spec"), script);
  assert.ok(!script.includes("--test-force-exit"), "--test-force-exit trunca resultados (02AB-O-03)");
});

// --- Ejecutor completo (CLI) con repositorios ficticios ----------------------

const SUITE_CLI =
  'node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./test/support/reportero-contable.js --test-reporter-destination=stderr';

/** Repo ficticio para el ejecutor: `archivos` de prueba y script de test. */
function repoCli(archivos, script = `${SUITE_CLI} "${GLOB_ARCHIVOS}"`, extra = {}) {
  const raiz = temporal("sith-contab-repo-");
  escribir(raiz, "package.json", JSON.stringify({ name: "ficticio", private: true, type: "module", scripts: { test: script } }));
  for (const f of ["contabilidad.js", "reportero-contable.js"]) {
    fs.mkdirSync(path.join(raiz, "test/support"), { recursive: true });
    fs.copyFileSync(path.join(SOPORTE, f), path.join(raiz, "test/support", f));
  }
  for (const [rel, contenido] of Object.entries({ ...archivos, ...extra })) escribir(raiz, rel, contenido);
  return raiz;
}

function lanzar(raiz, args = []) {
  const tmp = temporal("sith-contab-tmp-");
  return new Promise((resolve) => {
    const hijo = spawn(process.execPath, [EJECUTOR, "--raiz", raiz, "--sin-bd", ...args], {
      env: { PATH: process.env.PATH, TMPDIR: tmp },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let salida = "";
    hijo.stdout.on("data", (b) => (salida += b));
    hijo.stderr.on("data", (b) => (salida += b));
    hijo.on("close", (code) => resolve({ code, salida, restos: fs.readdirSync(tmp) }));
  });
}

const PRUEBA_OK = `import test from "node:test";\ntest("ok", () => {});\n`;
const PRUEBA_SIN_BD = `import test from "node:test";\ntest("ok", () => {});\ntest("requiere BD", { skip: ${JSON.stringify(MOTIVO_SIN_PG)} }, () => {});\n`;

test("CLI sin BD: suite completa con omisiones legítimas → 0, con la contabilidad en el log y sin restos", { timeout: 30_000 }, async () => {
  const r = await lanzar(repoCli({ "test/a.test.js": PRUEBA_SIN_BD, "test/b/c.test.js": PRUEBA_OK }));
  assert.equal(r.code, 0, r.salida);
  assert.match(r.salida, /contabilidad: 2 archivos esperados, 2 informados; 3 pruebas \(aprobadas 2, fallidas 0, omitidas 1, de ellas sin BD 1\)/);
  assert.deepEqual(r.restos, []);
});

test("CLI sin BD: una omisión con otro motivo → EXIT_INCOMPLETA", { timeout: 30_000 }, async () => {
  const r = await lanzar(repoCli({ "test/a.test.js": `import test from "node:test";\ntest("x", { skip: "porque sí" }, () => {});\n` }));
  assert.equal(r.code, EXIT_INCOMPLETA, r.salida);
  assert.match(r.salida, /omitida\(s\) sin justificar \(«porque sí»\)/);
});

test("CLI: npm test sale con 0 pero un archivo pierde el final de sus resultados → EXIT_INCOMPLETA (sin reintentos)", { timeout: 30_000 }, async () => {
  // Simula la pérdida observada: tras la suite, se elimina el resumen final de un archivo y uno de sus resultados.
  const truncar = `
import fs from "node:fs";
const ruta = process.env.SITH_CONTABILIDAD;
const c = JSON.parse(fs.readFileSync(ruta, "utf8"));
const e = c.archivos["test/a.test.js"];
e.resumen = null; e.resultados.total--; e.resultados.pass--;
fs.writeFileSync(ruta, JSON.stringify(c));
`;
  const raiz = repoCli(
    { "test/a.test.js": `import test from "node:test";\ntest("1", () => {});\ntest("2", () => {});\n` },
    `${SUITE_CLI} "${GLOB_ARCHIVOS}" && node test/truncar.mjs`,
    { "test/truncar.mjs": truncar },
  );
  const r = await lanzar(raiz);
  assert.equal(r.code, EXIT_INCOMPLETA, r.salida);
  assert.match(r.salida, /test\/a\.test\.js: resultados incompletos/);
  assert.match(r.salida, /sin reintentos automáticos/);
  assert.equal((r.salida.match(/\[ejecutor\] sandbox /g) ?? []).length, 1, "una sola ejecución");
  assert.deepEqual(r.restos, []);
});

test("CLI: un archivo de prueba que la suite no ejecuta → EXIT_INCOMPLETA", { timeout: 30_000 }, async () => {
  const r = await lanzar(repoCli({ "test/a.test.js": PRUEBA_OK, "test/b.test.js": PRUEBA_OK }, `${SUITE_CLI} test/a.test.js`));
  assert.equal(r.code, EXIT_INCOMPLETA, r.salida);
  assert.match(r.salida, /test\/b\.test\.js: no informó ningún resultado/);
});

test("CLI: suite sin reportero contable (sin constancia de resultados) → EXIT_INCOMPLETA", { timeout: 30_000 }, async () => {
  const r = await lanzar(repoCli({ "test/a.test.js": PRUEBA_OK }, `node --test "${GLOB_ARCHIVOS}"`));
  assert.equal(r.code, EXIT_INCOMPLETA, r.salida);
  assert.match(r.salida, /contabilidad ausente o ilegible/);
});

test("CLI: una prueba que falla conserva el código de fallo de la suite (no se sustituye por EXIT_INCOMPLETA)", { timeout: 30_000 }, async () => {
  const r = await lanzar(repoCli({ "test/a.test.js": `import test from "node:test";\ntest("falla", () => { throw new Error("x"); });\n` }));
  assert.equal(r.code, 1, r.salida);
  assert.match(r.salida, /fallidas 1/);
});

test("CLI: un archivo con un handle abierto no termina; el tiempo límite da 124 e identifica ese archivo (sin --test-force-exit)", { timeout: 30_000 }, async () => {
  const r = await lanzar(
    repoCli({
      "test/a.test.js": PRUEBA_OK,
      "test/colgada.test.js": `import test from "node:test";\ntest("deja un temporizador vivo", () => { setInterval(() => {}, 1000); });\n`,
    }),
    ["--timeout-ms", "6000"],
  );
  assert.equal(r.code, EXIT_TIMEOUT, r.salida);
  const linea = r.salida.split("\n").find((l) => l.includes("archivos que no terminaron (sin resumen final):"));
  assert.match(linea ?? "", /: test\/colgada\.test\.js \(\d+ resultados recibidos\)$/, r.salida);
  assert.ok(!linea.includes("test/a.test.js"), "el archivo que terminó no se señala");
  assert.deepEqual(r.restos, []);
});
