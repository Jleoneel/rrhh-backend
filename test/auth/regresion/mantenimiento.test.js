// N-19, N-22, N-23, N-25, N-26 — Mantenimiento y operación.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import cron from "node-cron";
import { sinPg } from "../../support/bd.js";
import { RUTA_AISLAMIENTO } from "../../support/aislamiento.js";
import { iniciarEscenario, ID } from "../../support/escenario-auth.js";

describe("mantenimiento y operación", () => {
  let e;
  before(async () => { if (!sinPg) e = await iniciarEscenario(); });
  after(async () => {
    for (const t of cron.getTasks().values()) t.stop();
    await e?.cerrar();
  });

  test("N-22: se borran las sesiones vencidas hace más de 30 días y ninguna otra", { skip: sinPg }, async () => {
    await e.sesion(ID.admin); // vigente
    await e.sql(
      `INSERT INTO core.sesion (id, tipo_usuario, firmante_id, version_cuenta, creada_en, expira_en)
       SELECT gen_random_uuid(), 'FIRMANTE', f.id, f.version_sesion, now() - d - interval '8 hours', now() - d
         FROM core.firmante f, (VALUES (interval '31 days'), (interval '29 days')) v(d) WHERE f.id = $1`, [ID.admin.id]);
    const cuenta = async () => (await e.sql(`SELECT count(*)::int AS n FROM core.sesion`)).rows[0].n;
    const antes = await cuenta();
    const { purgarSesionesVencidas } = await import("../../../src/shared/jobs/purgarFirmasIntermedias.job.js");
    assert.equal(await purgarSesionesVencidas(), 1);
    assert.equal(await cuenta(), antes - 1);
  });

  test("N-23: /health/bd responde bien con la base disponible", { skip: sinPg }, async () => {
    const r = await e.pedir("GET", "/health/bd", {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true });
  });

  test("una conexión inactiva perdida no termina el proceso", async () => {
    const { pool } = await import("../../../src/db.js");
    assert.ok(pool.listenerCount("error") > 0);
  });

  test("N-25: dos evidencias a la vez no comparten nombre", async () => {
    const { nombreArchivoEvidencia } = await import("../../../src/shared/utils/evidenciaUpload.js");
    const nombres = Array.from({ length: 200 }, () => nombreArchivoEvidencia({ mimetype: "application/pdf" }));
    assert.equal(new Set(nombres).size, 200);
    assert.match(nombres[0], /^evidencia_\d+_[0-9a-f-]{36}\.pdf$/);
  });

  test("N-19: sin SMTP_HOST no se envía ningún correo", async () => {
    const guion = `
      delete process.env.SMTP_HOST;
      const { enviarCorreo } = await import("./src/shared/utils/email.service.js");
      console.log("RESULTADO", await enviarCorreo("a@sith.test", "nuevaSolicitudPermiso", {}));`;
    const r = spawnSync(process.execPath, ["--import", RUTA_AISLAMIENTO, "--input-type=module", "-e", guion], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /NO se enviarán correos/);
    assert.match(r.stdout, /RESULTADO false/);
  });

  test("N-26: el detalle trae el código y el tipo de la acción", { skip: sinPg }, async () => {
    const id = (await e.sql(`SELECT id FROM core.accion_personal LIMIT 1`)).rows[0]?.id;
    assert.ok(id, "el escenario trae una acción");
    const r = await e.pedir("GET", `/api/acciones/${id}`, { token: await e.sesion(ID.admin) });
    assert.equal(r.status, 200, r.texto);
    assert.ok(r.json.accion.codigo_elaboracion && r.json.accion.tipo_accion_nombre);
  });
});
