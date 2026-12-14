// Guardián de red en modo PostgreSQL efímero (ADR-003 §4).
// Usa directorios y sockets Unix ficticios creados por la prueba (sin
// contenedor): verifica que la única excepción nueva es el socket exacto de la
// instancia declarada y que cualquier incoherencia aborta.
import "../support/aislamiento.js";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

import { RUTA_AISLAMIENTO } from "../support/aislamiento.js";
import { elegirBaseSocket, largoSocketBajo, LIMITE_RUTA_SOCKET, nuevaInstancia } from "../support/pg-efimero.js";

const limpiar = [];
after(async () => {
  for (const f of limpiar.reverse()) await f();
});

/**
 * Base para los temporales de la prueba: os.tmpdir() si la ruta de socket
 * resultante cabe en sun_path (107 bytes); si no (TMPDIR largo, O-01), /tmp.
 */
const BASE_CORTA = (() => {
  const real = fs.realpathSync(os.tmpdir());
  return largoSocketBajo(path.join(real, "sith-tmp-pg-XXXXXX")) <= LIMITE_RUTA_SOCKET ? real : "/tmp";
})();

/** Instancia ficticia: <tmp>/sithpg-<id>/run/.s.PGSQL.5432 con un servidor que acepta. */
async function instanciaFicticia({ modo = 0o700, base = BASE_CORTA } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(base, "sith-tmp-pg-")));
  const id = crypto.randomBytes(8).toString("hex");
  const dir = path.join(tmp, `sithpg-${id}`);
  fs.mkdirSync(path.join(dir, "run"), { recursive: true });
  fs.chmodSync(dir, modo);
  const socket = path.join(dir, "run", ".s.PGSQL.5432");
  const servidor = net.createServer((s) => s.end());
  await new Promise((r) => servidor.listen(socket, r));
  limpiar.push(async () => {
    await new Promise((r) => servidor.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const env = {
    TMPDIR: tmp,
    SITH_PG_DIR: dir,
    SITH_PG_INSTANCIA: id,
    SITH_PG_USUARIO: "sith_test",
    SITH_PG_CLAVE: crypto.randomBytes(24).toString("hex"),
    SITH_PG_BD: "sith_test",
  };
  return { tmp, id, dir, socket, env };
}

function hijo(codigo, env) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("SITH_PG_")));
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", RUTA_AISLAMIENTO, "--input-type=module", "-e", codigo], {
      env: { ...base, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (b) => (stdout += b));
    p.stderr.on("data", (b) => (stderr += b));
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

const CONECTAR = `
import net from "node:net";
const { aislamiento } = await import(${JSON.stringify(RUTA_AISLAMIENTO)});
const intentar = (opts) => new Promise((res) => {
  const s = net.connect(opts);
  s.on("connect", () => { s.destroy(); res("ok"); });
  s.on("error", (e) => res(e.code));
});
const destinos = JSON.parse(process.env.DESTINOS_PRUEBA);
const salida = {};
for (const [nombre, opts] of Object.entries(destinos)) salida[nombre] = await intentar(opts);
salida.url = process.env.DATABASE_URL;
salida.pg = aislamiento.pg && { cluster: aislamiento.pg.cluster, socket: aislamiento.pg.socket };
aislamiento.consumirViolaciones();
console.log(JSON.stringify(salida));
`;

test("modo PG: permite solo el socket exacto; TCP 5432 y otros sockets siguen bloqueados", async () => {
  const inst = await instanciaFicticia();
  const otro = path.join(inst.dir, "run", ".s.PGSQL.5433");
  const destinos = {
    socketValidado: { path: inst.socket },
    otroSocketMismoDir: { path: otro },
    socketSistema: { path: "/var/run/postgresql/.s.PGSQL.5432" },
    tcp5432: { host: "127.0.0.1", port: 5432 },
    tcp5433: { host: "127.0.0.1", port: 5433 },
  };
  const r = await hijo(CONECTAR, { ...inst.env, DESTINOS_PRUEBA: JSON.stringify(destinos) });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout.trim());
  assert.equal(s.socketValidado, "ok");
  for (const k of ["otroSocketMismoDir", "socketSistema", "tcp5432", "tcp5433"]) assert.equal(s[k], "ESITH_AISLAMIENTO", k);
  assert.equal(s.url, "postgres://sith_ficticio:clave_ficticia@127.0.0.1:9/sith_ficticio", "DATABASE_URL sigue ficticia");
  assert.deepEqual(s.pg, { cluster: `sith-test-${inst.id}`, socket: inst.socket });
});

test("modo normal (sin SITH_PG_*): ningún socket Unix está permitido", async () => {
  const inst = await instanciaFicticia();
  const destinos = { socketValidado: { path: inst.socket } };
  const r = await hijo(CONECTAR, { TMPDIR: inst.tmp, DESTINOS_PRUEBA: JSON.stringify(destinos) });
  const s = JSON.parse(r.stdout.trim());
  assert.equal(s.socketValidado, "ESITH_AISLAMIENTO");
  assert.equal(s.pg, null);
});

const casosAborto = [
  ["configuración incompleta", (i) => ({ ...i.env, SITH_PG_CLAVE: undefined })],
  ["instancia con formato inválido", (i) => ({ ...i.env, SITH_PG_INSTANCIA: "XYZ" })],
  ["instancia que no coincide con el directorio", (i) => ({ ...i.env, SITH_PG_INSTANCIA: "0".repeat(16) })],
  ["directorio fuera del TMPDIR", (i) => ({ ...i.env, TMPDIR: os.tmpdir() === i.tmp ? "/" : os.tmpdir() })],
  ["usuario con caracteres no permitidos", (i) => ({ ...i.env, SITH_PG_USUARIO: "x;DROP" })],
  ["clave con formato inválido", (i) => ({ ...i.env, SITH_PG_CLAVE: "corta" })],
];

for (const [nombre, env] of casosAborto) {
  test(`modo PG aborta (exit 70): ${nombre}`, async () => {
    const inst = await instanciaFicticia();
    const e = env(inst);
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    const r = await hijo(`console.log("NO DEBE LLEGAR")`, e);
    assert.equal(r.status, 70, r.stderr);
    assert.doesNotMatch(r.stdout, /NO DEBE LLEGAR/);
  });
}

test("modo PG aborta: directorio con permisos distintos de 0700", async () => {
  const inst = await instanciaFicticia({ modo: 0o755 });
  const r = await hijo(`console.log("NO DEBE LLEGAR")`, inst.env);
  assert.equal(r.status, 70);
  assert.match(r.stderr, /0700/);
});

test("modo PG aborta: el socket es un enlace simbólico (p. ej. hacia otra instancia)", async () => {
  const inst = await instanciaFicticia();
  const real = path.join(inst.tmp, "otro.sock");
  const srv = net.createServer();
  await new Promise((r) => srv.listen(real, r));
  limpiar.push(() => new Promise((r) => srv.close(r)));
  fs.renameSync(inst.socket, inst.socket + ".orig");
  fs.symlinkSync(real, inst.socket);
  const r = await hijo(`console.log("NO DEBE LLEGAR")`, inst.env);
  assert.equal(r.status, 70);
  assert.match(r.stderr, /no es un socket/);
});

test("modo PG aborta: falta el socket (instancia no iniciada)", async () => {
  const inst = await instanciaFicticia();
  fs.rmSync(inst.socket);
  const r = await hijo(`console.log("NO DEBE LLEGAR")`, inst.env);
  assert.equal(r.status, 70);
});

// --- O-01: rutas largas de socket Unix ---------------------------------------

/** Directorio con una ruta de al menos `largo` bytes (bajo BASE_CORTA). */
function dirLargo(largo = 140) {
  const raiz = fs.realpathSync(fs.mkdtempSync(path.join(BASE_CORTA, "sith-tmp-largo-")));
  limpiar.push(async () => fs.rmSync(raiz, { recursive: true, force: true }));
  let dir = raiz;
  while (Buffer.byteLength(dir) < largo) dir = path.join(dir, "segmento-de-ruta-larga");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test("O-01: elegirBaseSocket descarta bases cuya ruta de socket excede sun_path y usa la siguiente", () => {
  const largo = dirLargo();
  assert.ok(largoSocketBajo(largo) > LIMITE_RUTA_SOCKET);
  assert.equal(elegirBaseSocket([largo, "/tmp"]), fs.realpathSync("/tmp"));
  assert.throws(() => elegirBaseSocket([largo]), /Ninguna ruta base admite un socket Unix.*bytes > 107/);
  assert.throws(() => elegirBaseSocket([path.join(largo, "no-existe")]), /ENOENT/);
});

test("O-01: nuevaInstancia rechaza una base demasiado larga antes de crear nada", () => {
  const largo = dirLargo();
  const antes = fs.readdirSync(largo);
  assert.throws(() => nuevaInstancia(largo), /demasiado larga/);
  assert.deepEqual(fs.readdirSync(largo), antes);
});

test("O-01: con TMPDIR largo, el guardián acepta la instancia bajo /tmp y su socket exacto", async () => {
  const largo = dirLargo();
  const id = crypto.randomBytes(8).toString("hex");
  // El guardián exige padre exacto = /tmp: se usa /tmp/sithpg-<id> directamente.
  const dirPg = path.join(fs.realpathSync("/tmp"), `sithpg-${id}`);
  fs.mkdirSync(path.join(dirPg, "run"), { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPg, 0o700);
  const socket = path.join(dirPg, "run", ".s.PGSQL.5432");
  const srv = net.createServer((s) => s.end());
  await new Promise((r) => srv.listen(socket, r));
  limpiar.push(async () => {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dirPg, { recursive: true, force: true });
  });
  const env = {
    TMPDIR: largo,
    SITH_PG_DIR: dirPg,
    SITH_PG_INSTANCIA: id,
    SITH_PG_USUARIO: "sith_test",
    SITH_PG_CLAVE: crypto.randomBytes(24).toString("hex"),
    SITH_PG_BD: "sith_test",
    DESTINOS_PRUEBA: JSON.stringify({ socketValidado: { path: socket }, tcp5432: { host: "127.0.0.1", port: 5432 } }),
  };
  const r = await hijo(CONECTAR, env);
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout.trim());
  assert.equal(s.socketValidado, "ok");
  assert.equal(s.tcp5432, "ESITH_AISLAMIENTO");
});

test("O-01: el guardián aborta con diagnóstico si la ruta del socket excede sun_path", async () => {
  const largo = dirLargo();
  const id = crypto.randomBytes(8).toString("hex");
  const dirPg = path.join(largo, `sithpg-${id}`);
  fs.mkdirSync(path.join(dirPg, "run"), { recursive: true });
  fs.chmodSync(dirPg, 0o700);
  const r = await hijo(`console.log("NO DEBE LLEGAR")`, {
    TMPDIR: largo,
    SITH_PG_DIR: dirPg,
    SITH_PG_INSTANCIA: id,
    SITH_PG_USUARIO: "sith_test",
    SITH_PG_CLAVE: crypto.randomBytes(24).toString("hex"),
    SITH_PG_BD: "sith_test",
  });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /sun_path/);
  assert.doesNotMatch(r.stdout, /NO DEBE LLEGAR/);
});

test("O-01: el guardián rechaza un directorio sithpg-* que no está directamente bajo TMPDIR ni /tmp", async () => {
  const inst = await instanciaFicticia();
  const anidado = path.join(inst.tmp, "anidado");
  fs.mkdirSync(anidado);
  const dirPg = path.join(anidado, `sithpg-${inst.id}`);
  fs.renameSync(inst.dir, dirPg);
  const r = await hijo(`console.log("NO DEBE LLEGAR")`, { ...inst.env, SITH_PG_DIR: dirPg });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /no es el directorio esperado/);
});
