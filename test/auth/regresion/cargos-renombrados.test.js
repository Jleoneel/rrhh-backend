// N-18 — Renombrar un cargo en la base no rompe permisos, listados ni altas.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO } from "../../support/escenario-auth.js";
import { CARGO_NOMBRES, claveDeCargo, sqlEsCargo } from "../../../src/shared/constants/cargos.js";

describe("cargos renombrados", () => {
  let e;
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(`UPDATE core.cargo SET nombre = 'DIRECCION DE TALENTO FICTICIA' WHERE id = $1`, [CARGO.RESPONSABLE_UATH]);
    await e.sql(`UPDATE core.cargo SET nombre = 'GERENTE TITULAR FICTICIO' WHERE id = $1`, [CARGO.GERENTE]);
    await e.sql(`UPDATE core.cargo SET nombre = 'JEFATURA FICTICIA' WHERE id = $1`, [CARGO.JEFE_AREA]);
    await e.sql(`UPDATE core.cargo SET nombre = 'SOPORTE FICTICIO' WHERE id = $1`, [CARGO.ADMIN]);
  });
  after(async () => { await e?.cerrar(); });

  test("los titulares se encuentran por el identificador del cargo", { skip: sinPg }, async () => {
    for (const [clave, id] of [["GERENTE", ID.gerente.id], ["RESPONSABLE_UATH", ID.responsable.id]]) {
      const params = [];
      const { rows } = await e.sql(
        `SELECT f.id FROM core.firmante f JOIN core.cargo c ON c.id = f.cargo_id WHERE ${sqlEsCargo("c", clave, params)} AND f.activo ORDER BY f.id`, params);
      assert.ok(rows.some((r) => r.id === id), clave);
    }
  });

  test("el inicio de sesión sigue reconociendo al Gerente y al jefe de área", { skip: sinPg }, async () => {
    const g = (await e.login(ID.gerente)).json.firmante;
    assert.deepEqual([g.es_gerente, g.es_jefe_area], [true, false]);
    const j = (await e.login(ID.jefeArea)).json.firmante;
    assert.deepEqual([j.es_gerente, j.es_jefe_area], [false, true]);
    assert.equal((await e.login(ID.admin)).json.firmante.es_admin, true);
  });

  test("Usuarios UATH: lista a los renombrados con su clave, y se puede asignar el cargo", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.admin);
    const { json } = await e.pedir("GET", "/api/firmantes/uath", { token });
    const g = json.find((f) => f.id === ID.gerente.id);
    assert.equal(g.cargo_nombre, "GERENTE TITULAR FICTICIO");
    assert.equal(g.cargo_clave, CARGO_NOMBRES.GERENTE);
    for (const [cedula, clave, cargoId] of [["9999999951", "GERENTE", CARGO.GERENTE], ["9999999952", "AUXILIAR_UATH", CARGO.AUXILIAR_UATH], ["9999999953", "JEFE_AREA", CARGO.JEFE_AREA]]) {
      const r = await e.pedir("POST", "/api/firmantes/uath", { token, body: { cedula, nombre: `CUENTA ${cedula} FICTICIA`, cargo: CARGO_NOMBRES[clave] } });
      assert.equal(r.status, 201, r.texto);
      assert.equal(r.json.firmante.cargo_id, cargoId);
    }
  });

  test("un cargo ajeno a los conocidos conserva su nombre", () => {
    assert.equal(claveDeCargo("00000000-0000-4000-8000-000000000001", "OTRO CARGO"), "OTRO CARGO");
  });
});
