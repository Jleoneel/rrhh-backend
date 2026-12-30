// GET /api/permisos/saldos/:servidorId/historial (fase de rendimiento,
// 2026-12-29): el detalle de movimientos se sacó del listado GET
// /api/permisos/saldos (que antes traía el historial COMPLETO de todos los
// servidores en cada carga, vía json_agg) a este endpoint aparte, pedido
// solo para el servidor puntual cuyo historial se abre. Misma autorización
// que la consulta de saldos (P4-01): ADM, RESP, ASIS y equivalentes; jefes,
// Gerente y servidores sin acceso.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID } from "../../support/escenario-auth.js";

const UUID_INEXISTENTE = "00000000-0000-4000-8000-0000000fffff";

describe("GET /api/permisos/saldos/:servidorId/historial — detalle de movimientos aparte del listado", () => {
  let e;
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(
      `INSERT INTO core.permiso_movimiento (servidor_id, horas, tipo, descripcion, created_at)
       VALUES
         ($1, 120, 'INICIALIZACION', 'Saldo inicial ficticio', '2026-01-02T10:00:00Z'),
         ($1, -8, 'DESCUENTO', 'Descuento ficticio', '2026-02-01T10:00:00Z')`,
      [ID.servidor3.servidorId],
    );
    for (const k of ["admin", "asistente", "responsable", "jefeArea", "gerente", "servidor1"]) {
      t[k] = await e.sesion(ID[k]);
    }
  });
  after(async () => { await e?.cerrar(); });

  test("el listado ya NO trae el array de movimientos, solo el conteo", { skip: sinPg }, async () => {
    const r = await e.pedir("GET", "/api/permisos/saldos", { token: t.asistente });
    assert.equal(r.status, 200);
    const fila = r.json.find((s) => s.servidor_id === ID.servidor3.servidorId);
    assert.ok(fila, "no se encontró el saldo del servidor3 en el listado");
    assert.equal(fila.movimientos, undefined, "el listado ya no debe incluir el historial completo");
    assert.equal(fila.movimientos_count, 2);
  });

  test("ADM, RESP y ASIS consultan el historial de un servidor puntual", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable", "asistente"]) {
      const r = await e.pedir("GET", `/api/permisos/saldos/${ID.servidor3.servidorId}/historial`, { token: t[k] });
      assert.equal(r.status, 200, k);
      assert.equal(r.json.length, 2, k);
      // Más reciente primero.
      assert.equal(r.json[0].tipo, "DESCUENTO", k);
      assert.equal(r.json[1].tipo, "INICIALIZACION", k);
      assert.ok("descripcion" in r.json[0] && "horas" in r.json[0] && "created_at" in r.json[0], k);
    }
  });

  test("jefes, Gerente y servidores no consultan el historial ajeno", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "gerente", "servidor1"]) {
      const r = await e.pedir("GET", `/api/permisos/saldos/${ID.servidor3.servidorId}/historial`, { token: t[k] });
      assert.equal(r.status, 403, k);
    }
  });

  test("identificador inválido o inexistente no revela información", { skip: sinPg }, async () => {
    const invalido = await e.pedir("GET", "/api/permisos/saldos/no-es-un-uuid/historial", { token: t.asistente });
    assert.equal(invalido.status, 404);
    const inexistente = await e.pedir("GET", `/api/permisos/saldos/${UUID_INEXISTENTE}/historial`, { token: t.asistente });
    assert.equal(inexistente.status, 200);
    assert.deepEqual(inexistente.json, []);
  });
});
