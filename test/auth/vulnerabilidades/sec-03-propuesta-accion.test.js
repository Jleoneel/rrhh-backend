// ════════════════════════════════════════════════════════════════════════
// CARACTERIZACIÓN DE VULNERABILIDAD — SEC-03 (02C.1). NO ES UNA REGLA DE
// NEGOCIO. Estas pruebas PASAN MIENTRAS LA VULNERABILIDAD EXISTE: afirman
// que el ataque tiene éxito (HTTP 200 + efecto verificado en la BD).
// Cuando se corrija SEC-03 deben FALLAR y sustituirse por la regresión de
// `trasCorreccion` (decisión del PO D-04). Sin `todo`/`skip`.
//
// SEC-03: PUT /api/acciones/:id/propuesta solo exige requireAuth. No hay
// control de cargo ni de propiedad: cualquier sesión altera la situación
// propuesta (RMU, grado, partida, unidad…) de cualquier acción en BORRADOR.
// El control de estado (solo BORRADOR) sí existe y se prueba como
// regresión legítima en test/auth/regresion/autorizacion.test.js.
// ════════════════════════════════════════════════════════════════════════
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, ACCION } from "../../support/escenario-auth.js";

const propuesta = (e) =>
  e.sql("SELECT rmu_puesto, grado, partida_individual, unidad_organica_id FROM core.accion_situacion_propuesta WHERE accion_id = $1", [ACCION.borradorServidor2]).then((r) => r.rows[0]);

describe("[VULN SEC-03] propuesta de Acción de Personal sin control de cargo ni propiedad — caracterización", () => {
  let e;
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
  });
  after(async () => { await e?.cerrar(); });

  test("[VULN SEC-03.1] un SERVIDOR modifica la propuesta (RMU, grado, partida) de la acción de OTRO servidor", { skip: sinPg }, async (t) => {
    const atacante = await e.sesion(ID.servidor1);
    const ruta = `/api/acciones/${ACCION.borradorServidor2}/propuesta`;
    // Control: el atacante NO puede leer esa acción ni su propuesta.
    assert.equal((await e.pedir("GET", ruta, { token: atacante })).status, 403, "control: lectura denegada");
    assert.equal(Number((await propuesta(e)).rmu_puesto), 900);

    const r = await e.pedir("PUT", ruta, {
      token: atacante,
      body: { rmu_puesto: 9999.99, grado: "20", partida_individual: "PF-ALTERADA" },
    });
    assert.equal(r.status, 200);
    const despues = await propuesta(e);
    assert.equal(Number(despues.rmu_puesto), 9999.99, "efecto: RMU alterado");
    assert.equal(despues.grado, "20");
    assert.equal(despues.partida_individual, "PF-ALTERADA");
    // Los campos omitidos se sobrescriben con NULL (pérdida de datos).
    assert.equal(despues.unidad_organica_id, null, "efecto: campos no enviados quedan en NULL");
    t.diagnostic("VULN-REPRODUCIDA SEC-03.1 servidor altera la propuesta de una acción ajena");
    // trasCorreccion: 403 y propuesta sin cambios (D-04).
  });

  test("[VULN SEC-03.2] un jefe de área sin funciones UATH modifica la propuesta, aunque no puede editar la acción", { skip: sinPg }, async (t) => {
    const atacante = await e.sesion(ID.jefeArea);
    // Control: la edición de la acción (PUT /acciones/:id) le está vedada.
    assert.equal((await e.pedir("PUT", `/api/acciones/${ACCION.borradorServidor2}`, { token: atacante, body: {} })).status, 403);
    const r = await e.pedir("PUT", `/api/acciones/${ACCION.borradorServidor2}/propuesta`, {
      token: atacante,
      body: { rmu_puesto: 1234.56 },
    });
    assert.equal(r.status, 200);
    assert.equal(Number((await propuesta(e)).rmu_puesto), 1234.56, "efecto: RMU alterado");
    t.diagnostic("VULN-REPRODUCIDA SEC-03.2 jefe de área altera la propuesta (sin permiso de edición de la acción)");
    // trasCorreccion: 403 (D-04: mismos cargos que PUT /acciones/:id).
  });

  test("[VULN SEC-03.3] crea una propuesta en una acción BORRADOR que no la tenía", { skip: sinPg }, async (t) => {
    const atacante = await e.sesion(ID.servidor2);
    const r = await e.pedir("PUT", `/api/acciones/${ACCION.borradorServidor1}/propuesta`, {
      token: atacante,
      body: { rmu_puesto: 5000, grado: "15" },
    });
    assert.equal(r.status, 200);
    const { rows } = await e.sql("SELECT rmu_puesto FROM core.accion_situacion_propuesta WHERE accion_id = $1", [ACCION.borradorServidor1]);
    assert.equal(Number(rows[0].rmu_puesto), 5000, "efecto: propuesta insertada en acción ajena");
    t.diagnostic("VULN-REPRODUCIDA SEC-03.3 inserción de propuesta en acción ajena");
  });
});
