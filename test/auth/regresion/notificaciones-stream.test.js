// Stream SSE unificado (/api/notificaciones/stream): una sola conexión por
// sesión en vez de hasta 3 (firma, permisos y recepción). El navegador limita
// a 6 conexiones por origen; con 3 streams persistentes por pestaña, 2
// pestañas ya las agotaban y el resto de peticiones se quedaba sin cupo.
// Reusa exactamente las mismas claves y el mismo criterio de destinatario que
// los streams por categoría (firma-<cargo>, permiso-firmante-<id>,
// permiso-servidor-<id>, recepcion-<servidor propio>); aquí se comprueba que
// una ÚNICA conexión recibe avisos de varias categorías a la vez, con la
// categoría correcta, y que un Jefe de Área sigue sin recibir avisos de firma
// por cargo (como con el stream dedicado anterior).
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO } from "../../support/escenario-auth.js";

describe("Stream unificado de notificaciones", () => {
  let e;
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["asistente", "jefeArea", "servidor3"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => {
    await e?.cerrar();
  });

  function abrirSse(token) {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port: e.port, path: "/api/notificaciones/stream", headers: { authorization: `Bearer ${token}` } },
        (res) => {
          let texto = "";
          res.setEncoding("utf8");
          res.on("data", (d) => { texto += d; });
          resolve({ status: res.statusCode, cerrar: () => req.destroy(), get texto() { return texto; } });
        },
      );
      req.on("error", reject);
    });
  }
  const esperar = async (cond, ms = 3000) => {
    const fin = Date.now() + ms;
    while (Date.now() < fin) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };

  test("un firmante que no es Jefe de Área recibe en UNA sola conexión avisos de FIRMA, PERMISO y VACACION", { skip: sinPg }, async () => {
    const { notifyCargoId } = await import("../../../src/shared/utils/sseManager.js");
    const s = await abrirSse(t.asistente);
    try {
      assert.equal(s.status, 200);
      await new Promise((r) => setTimeout(r, 100)); // suscripción registrada
      notifyCargoId(`firma-${CARGO.ASISTENTE_UATH}`, { tipo: "NUEVA_FIRMA", mensaje: "AVISO STREAM UNIFICADO FIRMA" });
      notifyCargoId(`permiso-firmante-${ID.asistente.id}`, { tipo: "NUEVA_SOLICITUD", solicitud_id: 1, mensaje: "AVISO STREAM UNIFICADO PERMISO" });
      notifyCargoId(`permiso-firmante-${ID.asistente.id}`, {
        tipo: "NUEVA_SOLICITUD", vacacion_id: 1, mensaje: "AVISO STREAM UNIFICADO VACACION", es_vacacion: true,
      });
      assert.ok(await esperar(() => s.texto.includes("AVISO STREAM UNIFICADO FIRMA")), "firma");
      assert.ok(await esperar(() => s.texto.includes("AVISO STREAM UNIFICADO PERMISO")), "permiso");
      assert.ok(await esperar(() => s.texto.includes("AVISO STREAM UNIFICADO VACACION")), "vacacion");
      assert.ok(s.texto.includes('"categoria":"FIRMA"'), "categoría FIRMA en el payload");
      assert.ok(s.texto.includes('"categoria":"PERMISO"'), "categoría PERMISO en el payload");
      assert.ok(s.texto.includes('"categoria":"VACACION"'), "categoría VACACION en el payload");
    } finally {
      s.cerrar();
    }
  });

  test("un Jefe de Área no se suscribe a avisos de firma por cargo, pero sí a los de permisos (misma conexión)", { skip: sinPg }, async () => {
    const { notifyCargoId } = await import("../../../src/shared/utils/sseManager.js");
    const s = await abrirSse(t.jefeArea);
    try {
      assert.equal(s.status, 200);
      await new Promise((r) => setTimeout(r, 100));
      notifyCargoId(`firma-${CARGO.JEFE_AREA}`, { tipo: "NUEVA_FIRMA", mensaje: "AVISO JEFE NO DEBE LLEGAR" });
      notifyCargoId(`permiso-firmante-${ID.jefeArea.id}`, { tipo: "NUEVA_SOLICITUD", solicitud_id: 2, mensaje: "AVISO JEFE SI DEBE LLEGAR" });
      assert.ok(await esperar(() => s.texto.includes("AVISO JEFE SI DEBE LLEGAR")), "sí recibe permisos");
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!s.texto.includes("AVISO JEFE NO DEBE LLEGAR"), "un Jefe de Área no recibe avisos de firma por cargo");
    } finally {
      s.cerrar();
    }
  });

  test("un SERVIDOR recibe en la misma conexión avisos de PERMISO propio y de RECEPCION", { skip: sinPg }, async () => {
    const { notifyCargoId, notifyServidorId } = await import("../../../src/shared/utils/sseManager.js");
    const s = await abrirSse(t.servidor3);
    try {
      assert.equal(s.status, 200);
      await new Promise((r) => setTimeout(r, 100));
      notifyCargoId(`permiso-servidor-${ID.servidor3.servidorId}`, { tipo: "APROBADO", solicitud_id: 3, mensaje: "AVISO SERVIDOR PERMISO" });
      notifyServidorId(ID.servidor3.servidorId, { tipo: "RECEPCION_PENDIENTE", mensaje: "AVISO SERVIDOR RECEPCION" });
      assert.ok(await esperar(() => s.texto.includes("AVISO SERVIDOR PERMISO")), "permiso propio");
      assert.ok(await esperar(() => s.texto.includes("AVISO SERVIDOR RECEPCION")), "recepción");
      assert.ok(s.texto.includes('"categoria":"PERMISO"'), "categoría PERMISO en el payload");
      assert.ok(s.texto.includes('"categoria":"RECEPCION"'), "categoría RECEPCION en el payload");
    } finally {
      s.cerrar();
    }
  });
});
