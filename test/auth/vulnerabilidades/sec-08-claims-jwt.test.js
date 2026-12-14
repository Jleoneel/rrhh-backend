// ════════════════════════════════════════════════════════════════════════
// CARACTERIZACIÓN DE VULNERABILIDAD — SEC-08 (02C.1). NO ES UNA REGLA DE
// NEGOCIO. Estas pruebas PASAN MIENTRAS LA VULNERABILIDAD EXISTE: afirman
// que una sesión emitida ANTES de un cambio en la BD conserva privilegios
// que la BD ya no respalda. Cuando se corrija SEC-08 deben FALLAR y
// sustituirse por la regresión de `trasCorreccion` (decisión D-05).
// Sin `todo`/`skip`.
//
// SEC-08: requireFirmante, requireServidor, requireAdmin y varias reglas
// internas (tieneAccesoTotal, firma) confían en los claims del JWT, que
// dura 8 h, sin revalidar activo/cargo. requireCargo sí consulta la BD
// (regresión legítima en test/auth/regresion/autorizacion.test.js).
//
// El "cambio en la BD" se simula con SQL directo sobre la base efímera,
// como lo haría la UATH desde la aplicación.
// ════════════════════════════════════════════════════════════════════════
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, ACCION } from "../../support/escenario-auth.js";

describe("[VULN SEC-08] privilegios basados en claims del JWT sin revalidar — caracterización", () => {
  let e;
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
  });
  after(async () => { await e?.cerrar(); });

  test("[VULN SEC-08.1] firmante DESACTIVADO conserva acceso requireFirmante (lectura y escritura) con su token", { skip: sinPg }, async (t) => {
    const token = await e.sesion(ID.jefeArea);
    await e.sql("UPDATE core.firmante SET activo = false WHERE id = $1", [ID.jefeArea.id]);
    try {
      // Control: login nuevo rechazado y requireCargo (BD) deniega.
      assert.equal((await e.login(ID.jefeArea)).status, 403, "control: login rechazado");
      // Lectura: saldos de todo el personal.
      const saldos = await e.pedir("GET", "/api/permisos/saldos", { token });
      assert.equal(saldos.status, 200);
      // Escritura (ruta requireFirmante AJENA a SEC-02, para no acoplar
      // ambas caracterizaciones): planifica vacaciones de su unidad.
      const r = await e.pedir("POST", "/api/cronograma-vacaciones", {
        token,
        body: { servidor_id: ID.servidor3.servidorId, fecha_desde: "2026-10-05", fecha_hasta: "2026-10-09" },
      });
      assert.equal(r.status, 201, r.texto);
      const { rows } = await e.sql(
        "SELECT count(*)::int AS n FROM core.cronograma_vacaciones_bloque WHERE servidor_id = $1 AND created_by = $2",
        [ID.servidor3.servidorId, ID.jefeArea.id],
      );
      assert.equal(rows[0].n, 1, "efecto: escritura con cuenta desactivada");
      t.diagnostic("VULN-REPRODUCIDA SEC-08.1 firmante desactivado mantiene acceso requireFirmante");
      // trasCorreccion: 401/403 en cuanto activo = false (D-05).
    } finally {
      await e.sql("UPDATE core.firmante SET activo = true WHERE id = $1", [ID.jefeArea.id]);
    }
  });

  test("[VULN SEC-08.2] admin DEGRADADO (cargo cambiado) conserva requireAdmin: auditoría e insubsistencia", { skip: sinPg }, async (t) => {
    const token = await e.sesion(ID.admin);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.admin.id, CARGO.JEFE_AREA]);
    try {
      assert.equal((await e.login(ID.admin)).claims.es_admin, false, "control: un login nuevo ya no es admin");
      assert.equal((await e.pedir("GET", "/api/auditoria", { token })).status, 200);
      const r = await e.pedir("PUT", `/api/acciones/${ACCION.enFirmaServidor2}/insubsistente`, { token, body: { motivo: "MOTIVO FICTICIO" } });
      assert.equal(r.status, 200);
      const { rows } = await e.sql("SELECT estado FROM core.accion_personal WHERE id = $1", [ACCION.enFirmaServidor2]);
      assert.equal(rows[0].estado, "INSUBSISTENTE", "efecto: acción anulada por un ex administrador");
      t.diagnostic("VULN-REPRODUCIDA SEC-08.2 ex administrador conserva requireAdmin hasta 8 h");
      // trasCorreccion: 403 tras el cambio de cargo (D-05).
    } finally {
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.admin.id, CARGO.ADMIN]);
    }
  });

  test("[VULN SEC-08.3] Asistente UATH reasignado a JEFE DE AREA conserva el acceso total (cargo_id del token) al reporte de vacaciones", { skip: sinPg }, async (t) => {
    const viejo = await e.sesion(ID.asistente);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente.id, CARGO.JEFE_AREA]);
    try {
      const nuevo = await e.sesion(ID.asistente);
      const cuenta = async (token) => {
        const r = await e.pedir("GET", "/api/permisos/reporte-vacaciones", { token });
        assert.equal(r.status, 200);
        const lista = Array.isArray(r.json) ? r.json : r.json.data ?? r.json.rows ?? r.json.solicitudes;
        return lista.filter((x) => JSON.stringify(x).includes("SERVIDOR FICTICIO UNO")).length;
      };
      assert.equal(await cuenta(nuevo), 0, "control: con el cargo actual no ve solicitudes de otras unidades");
      assert.ok((await cuenta(viejo)) >= 1, "efecto: con el token anterior sigue viendo todo el hospital");
      // requireCargo (BD) sí deniega con el token viejo.
      assert.equal((await e.pedir("GET", "/api/permisos/configuracion-notificaciones", { token: viejo })).status, 403);
      t.diagnostic("VULN-REPRODUCIDA SEC-08.3 cargo_id del token concede acceso total tras el cambio de cargo");
      // trasCorreccion: el alcance se calcula con el cargo vigente en BD (D-05).
    } finally {
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente.id, CARGO.ASISTENTE_UATH]);
    }
  });

  test("[VULN SEC-08.4] servidor DADO DE BAJA y con cuenta desactivada conserva requireServidor", { skip: sinPg }, async (t) => {
    const token = await e.sesion(ID.servidor3);
    await e.sql("UPDATE core.servidor SET activo = false WHERE id = $1", [ID.servidor3.servidorId]);
    await e.sql("UPDATE core.usuario_servidor SET activo = false WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    try {
      assert.equal((await e.login(ID.servidor3)).status, 403, "control: login rechazado");
      const r = await e.pedir("GET", "/api/permisos/mi-saldo", { token });
      assert.equal(r.status, 200);
      assert.equal(Number(r.json.horas_usadas), 16, "efecto: sigue leyendo sus datos");
      assert.equal((await e.pedir("GET", "/api/permisos/mis-permisos", { token })).status, 200);
      t.diagnostic("VULN-REPRODUCIDA SEC-08.4 servidor de baja mantiene acceso requireServidor");
      // trasCorreccion: 401/403 tras la baja (D-05).
    } finally {
      await e.sql("UPDATE core.servidor SET activo = true WHERE id = $1", [ID.servidor3.servidorId]);
      await e.sql("UPDATE core.usuario_servidor SET activo = true WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    }
  });
});
