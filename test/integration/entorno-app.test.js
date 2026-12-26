// Errores no atendidos por una ruta: JSON sin detalle interno.
import "../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../support/bd.js";
import { iniciarEscenario } from "../support/escenario-auth.js";

describe("errores no atendidos", () => {
  let e;
  before(async () => { if (!sinPg) e = await iniciarEscenario(); });
  after(async () => { await e?.cerrar(); });

  const enviar = (headers, body) => fetch(`http://127.0.0.1:${e.port}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  test("la conexión usa la hora de Ecuador aunque el servidor PostgreSQL use otra", { skip: sinPg }, async () => {
    const { pool } = await import("../../src/db.js");
    assert.equal((await e.sql("SHOW timezone")).rows[0].TimeZone !== "America/Guayaquil", true, "el servidor de prueba usa otro huso");
    assert.equal((await pool.query("SHOW timezone")).rows[0].TimeZone, "America/Guayaquil");
  });

  test("JSON mal formado, cuerpo enorme y origen ajeno", { skip: sinPg }, async () => {
    for (const [r, status, message] of [
      [await enviar({}, "{mal"), 400, "Solicitud no válida"],
      [await enviar({}, JSON.stringify({ a: "x".repeat(200000) })), 413, "La solicitud es demasiado grande"],
      [await enviar({ origin: "http://ajeno.test" }, "{}"), 403, "Origen no permitido"],
    ]) {
      assert.equal(r.status, status);
      assert.deepEqual(await r.json(), { message });
    }
  });
});
