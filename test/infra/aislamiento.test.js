// El entorno de pruebas falla de forma segura ante recursos institucionales.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RUTA_AISLAMIENTO } from "../support/aislamiento.js";

function hijo(codigo, { cwd = process.cwd(), env = {} } = {}) {
  return spawnSync(process.execPath, ["--import", RUTA_AISLAMIENTO, "--input-type=module", "-e", codigo], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 20000,
  });
}

test("el entorno de la aplicación es ficticio y apunta a loopback", () => {
  const db = new URL(process.env.DATABASE_URL);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.port, "9");
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.equal(process.env.SMTP_HOST, "127.0.0.1");
  assert.equal(process.env.NODE_ENV, "test");
  assert.ok(process.env.UPLOADS_DIR.startsWith(os.tmpdir()));
  assert.equal(process.env.PORT, undefined);
  assert.deepEqual(Object.keys(process.env).filter((k) => k.startsWith("DOTENV_")), []);
});

test("variables heredadas del shell (BD, SMTP, dotenv) se reemplazan", () => {
  const r = hijo(`console.log(JSON.stringify([process.env.DATABASE_URL, process.env.SMTP_HOST, process.env.PGSERVICE, process.env.DOTENV_CONFIG_PATH]))`, {
    env: {
      DATABASE_URL: "postgres://real:real@db.institucional.example:5432/real",
      SMTP_HOST: "mail.institucional.example",
      PGSERVICE: "produccion",
      DOTENV_CONFIG_PATH: "/ruta/a/otro.env",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const [db, smtp, pgservice, dotenvPath] = JSON.parse(r.stdout);
  assert.match(db, /@127\.0\.0\.1:9\//);
  assert.equal(smtp, "127.0.0.1");
  assert.equal(pgservice, null); // JSON.stringify serializa undefined como null
  assert.equal(dotenvPath, null);
});

test("aborta si hay un archivo .env junto a la ejecución", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sith-test-env-"));
  try {
    fs.writeFileSync(path.join(dir, ".env"), "VARIABLE_FICTICIA=1\n");
    const r = hijo(`console.log("NO DEBE LLEGAR")`, { cwd: dir });
    assert.equal(r.status, 70);
    assert.match(r.stderr, /abortada: existe .*\.env/);
    assert.ok(!r.stdout.includes("NO DEBE LLEGAR"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("aborta con NODE_ENV=production", () => {
  const r = hijo(`console.log("NO DEBE LLEGAR")`, { env: { NODE_ENV: "production" } });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /NODE_ENV=production/);
});

test("bloquea conexiones fuera de loopback, a puertos de servicio y a sockets locales; la ejecución falla", () => {
  const r = hijo(`
    import net from "node:net";
    const intentar = (opts) => new Promise((resolve) => {
      const s = net.connect(opts);
      s.on("connect", () => { s.destroy(); resolve("CONECTADO"); });
      s.on("error", (e) => resolve(e.code));
    });
    console.log(JSON.stringify([
      await intentar({ host: "192.0.2.10", port: 443 }),        // red externa (TEST-NET-1)
      await intentar({ host: "127.0.0.1", port: 5432 }),        // PostgreSQL local
      await intentar({ host: "localhost", port: 25 }),          // SMTP local
      await intentar({ path: "/var/run/postgresql/.s.PGSQL.5432" }), // socket local de PostgreSQL
      await intentar({ host: "127.0.0.1", port: 9 }),           // destino de pruebas: permitido, rechazado
    ]));
  `);
  const resultados = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.deepEqual(resultados, ["ESITH_AISLAMIENTO", "ESITH_AISLAMIENTO", "ESITH_AISLAMIENTO", "ESITH_AISLAMIENTO", "ECONNREFUSED"]);
  assert.equal(r.status, 1, "un intento bloqueado debe hacer fallar el proceso");
  assert.match(r.stderr, /4 conexión\(es\) bloqueada\(s\)/);
});
