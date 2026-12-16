// 01B.4A — Dominio 5: gestión de duplicados de unidades (Q-D5-2, ratificada
// por el PO el 2026-12-16). Regresión LEGÍTIMA sobre la aplicación real y el
// PostgreSQL efímero, con identidades y datos ficticios.
//   - Consulta y descarte: ADM, RESP, ASIS y equivalentes (AUX, ANALISTA_TH).
//     El RESP se incorpora al descarte; la consulta deja de estar abierta a
//     cualquier FIRMANTE.
//   - Jefes, Gerente, otros firmantes y servidores → 403, sin datos ni efectos.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const ANALISTA = { cedula: "9999999927", id: uid("f107") };
const EXCEL = uid("d0b1");
const MANUAL_1 = uid("d0b2");
const MANUAL_2 = uid("d0b3");
const RUTA = "/api/permisos/unidades-posibles-duplicados";

describe("01B.4A — Q-D5-2: duplicados de unidades (ADM, RESP, ASIS y equivalentes)", () => {
  let e;
  const t = {};
  const AUTORIZADOS = ["admin", "responsable", "asistente", "auxiliar", "analista"];
  const DENEGADOS = ["jefeArea", "director", "gerente", "servidor3"];
  const IDENT = { ...ID, analista: ANALISTA };

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(
      `INSERT INTO core.firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo)
       SELECT $1, 'ANALISTA TH FICTICIO', $2, $3, password_hash, 'analista-th@sith.test', false, true FROM core.firmante WHERE id = $4`,
      [ANALISTA.id, ANALISTA.cedula, CARGO.ANALISTA_TH, ID.asistente.id],
    );
    await e.sql(
      `INSERT INTO core.unidad_organica (id, codigo_legacy, nombre, origen) VALUES
         ($1, 'UO-FB01', 'UNIDAD FICTICIA DE IMAGENOLOGIA', 'EXCEL'),
         ($2, 'UO-FB02', 'UNIDAD FICTICIA DE IMAGENOLOGIA CENTRAL', 'MANUAL'),
         ($3, 'UO-FB03', 'UNIDAD FICTICIA DE IMAGENOLOGIA NORTE', 'MANUAL')`,
      [EXCEL, MANUAL_1, MANUAL_2],
    );
    for (const k of [...AUTORIZADOS, ...DENEGADOS]) t[k] = await e.sesion(IDENT[k]);
  });
  after(async () => { await e?.cerrar(); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  // Solo los pares de esta prueba (otras unidades ficticias pueden parecerse).
  const pares = (filas) =>
    filas.filter((x) => x.unidad_excel_id === EXCEL && [MANUAL_1, MANUAL_2].includes(x.unidad_manual_id)).map((x) => x.unidad_manual_id).sort();
  const descartados = async () =>
    (await e.sql(`SELECT unidad_manual_id, descartado_por FROM core.unidad_duplicado_descartado WHERE unidad_excel_id = $1 ORDER BY unidad_manual_id`, [EXCEL])).rows;

  test("consulta: ADM, RESP, ASIS, AUX y ANALISTA_TH → 200 con los pares detectados", { skip: sinPg }, async () => {
    for (const k of AUTORIZADOS) {
      const r = await pedir("GET", RUTA, t[k]);
      assert.equal(r.status, 200, `${k}: ${r.texto}`);
      assert.deepEqual(pares(r.json), [MANUAL_1, MANUAL_2].sort(), k);
    }
  });

  test("consulta: jefes, Gerente y servidores → 403 sin datos (antes: cualquier FIRMANTE)", { skip: sinPg }, async () => {
    for (const k of DENEGADOS) {
      const r = await pedir("GET", RUTA, t[k]);
      assert.equal(r.status, 403, k);
      assert.ok(!r.texto.includes("IMAGENOLOGIA"), `${k}: sin datos en la denegación`);
    }
  });

  test("descarte: jefes, Gerente y servidores → 403 sin efectos", { skip: sinPg }, async () => {
    for (const k of DENEGADOS) {
      const r = await pedir("POST", `${RUTA}/descartar`, t[k], { unidad_manual_id: MANUAL_1, unidad_excel_id: EXCEL });
      assert.equal(r.status, 403, k);
    }
    assert.deepEqual(await descartados(), []);
  });

  test("descarte: el RESP (nuevo, Q-D5-2) y el ASIS descartan; el par deja de mostrarse para todos los autorizados", { skip: sinPg }, async () => {
    const resp = await pedir("POST", `${RUTA}/descartar`, t.responsable, { unidad_manual_id: MANUAL_1, unidad_excel_id: EXCEL });
    assert.equal(resp.status, 200, resp.texto);
    const asis = await pedir("POST", `${RUTA}/descartar`, t.asistente, { unidad_manual_id: MANUAL_2, unidad_excel_id: EXCEL });
    assert.equal(asis.status, 200, asis.texto);
    assert.deepEqual(await descartados(), [
      { unidad_manual_id: MANUAL_1, descartado_por: ID.responsable.id },
      { unidad_manual_id: MANUAL_2, descartado_por: ID.asistente.id },
    ].sort((a, b) => a.unidad_manual_id.localeCompare(b.unidad_manual_id)));
    for (const k of AUTORIZADOS) assert.deepEqual(pares((await pedir("GET", RUTA, t[k])).json), [], k);
  });
});
