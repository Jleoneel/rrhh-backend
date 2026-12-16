// 01B.4B (D-07) — Recursos y notificaciones. Regresión LEGÍTIMA sobre la
// aplicación real y el PostgreSQL efímero, con identidades y datos ficticios
// del escenario 02C.1.
//   - N-02: una notificación de permiso solo la marca su destinatario.
//   - P4-06: lectura INDIVIDUAL de las notificaciones de firma dirigidas a un
//     cargo (titulares vigentes del cargo y de sus equivalentes, A-10).
//   - SSE de avisos de firma entregado a los titulares (antes no llegaba).
//   - SEC-10: firmas de una acción con el mismo acceso que la acción.
//   - P4-05: recurso ajeno o inexistente → la misma respuesta 404.
//   - P4-07: firmantes disponibles solo para ADM y RESP.
// D-06 (alcance por unidad y participación) es de 01B.4A: aquí los firmantes
// conservan el acceso a cualquier acción, y así se comprueba (regla común).
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, ACCION } from "../../support/escenario-auth.js";

const UUID_AJENO = "00000000-0000-4000-8000-0000000fffff";

describe("01B.4B — D-07: recursos y notificaciones", () => {
  let e;
  const t = {};
  const IDENT = ["admin", "responsable", "asistente", "auxiliar", "asistente2", "jefeArea", "gerente", "servidor1", "servidor2", "servidor3"];

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of IDENT) t[k] = await e.sesion(ID[k]);
  });
  after(async () => {
    await e?.cerrar();
  });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];

  // ── N-02: notificaciones de permiso ────────────────────────────────
  const notifPermiso = async (destino) =>
    (await uno(
      `INSERT INTO core.notificacion_permiso (firmante_id, servidor_id, tipo) VALUES ($1, $2, 'NUEVA_SOLICITUD') RETURNING id`,
      [destino.firmante ?? null, destino.servidor ?? null],
    )).id;
  const leidaPermiso = async (id) => (await uno(`SELECT leida FROM core.notificacion_permiso WHERE id = $1`, [id])).leida;

  test("N-02 corregida: notificación de permiso de un FIRMANTE: ajena → 404 sin marcarla; el destinatario → 200 (idempotente)", { skip: sinPg }, async () => {
    const id = await notifPermiso({ firmante: ID.jefeArea.id });
    for (const k of ["asistente", "admin", "servidor3"]) {
      const r = await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t[k]);
      assert.equal(r.status, 404, `${k}: ${r.texto}`);
    }
    assert.equal(await leidaPermiso(id), false, "nadie ajeno la marcó");
    assert.equal((await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t.jefeArea)).status, 200);
    assert.equal(await leidaPermiso(id), true);
    assert.equal((await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t.jefeArea)).status, 200, "idempotente");
  });

  test("N-02 corregida: notificación de permiso de un SERVIDOR: otro servidor o un firmante → 404; el destinatario → 200", { skip: sinPg }, async () => {
    const id = await notifPermiso({ servidor: ID.servidor3.servidorId });
    for (const k of ["servidor1", "jefeArea"]) {
      assert.equal((await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t[k])).status, 404, k);
    }
    assert.equal(await leidaPermiso(id), false);
    assert.equal((await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t.servidor3)).status, 200);
    assert.equal(await leidaPermiso(id), true);
  });

  test("P4-05: notificación de permiso ajena, inexistente o con identificador inválido → la MISMA respuesta 404", { skip: sinPg }, async () => {
    const ajena = await notifPermiso({ firmante: ID.jefeArea.id });
    const respuestas = [];
    for (const id of [ajena, 2147480000, "abc", "0", "-1", "99999999999", "1e3"]) {
      const r = await pedir("PATCH", `/api/permisos/notificaciones/${id}/leer`, t.asistente);
      assert.equal(r.status, 404, `${id}: ${r.status}`);
      respuestas.push(r.texto);
    }
    assert.equal(new Set(respuestas).size, 1, "cuerpo idéntico: no revela si existe");
    assert.equal(await leidaPermiso(ajena), false);
  });

  // ── P4-05 en recepción (el control de destinatario ya existía) ─────
  test("P4-05: notificación de recepción ajena, inexistente o inválida → 404 uniforme (antes 200 sin efecto o 500); la propia → 200", { skip: sinPg }, async () => {
    const { id } = await uno(
      `INSERT INTO core.notificacion_recibido_servidor (servidor_id, accion_id) VALUES ($1, $2) RETURNING id`,
      [ID.servidor2.servidorId, ACCION.enFirmaServidor2],
    );
    const textos = [];
    for (const [k, nid] of [["servidor1", id], ["servidor2", 2147480000], ["servidor2", "abc"]]) {
      const r = await pedir("PATCH", `/api/recepcion-notificaciones/${nid}/leer`, t[k]);
      assert.equal(r.status, 404, `${k}/${nid}: ${r.texto}`);
      textos.push(r.texto);
    }
    assert.equal(new Set(textos).size, 1);
    assert.equal((await uno(`SELECT leida FROM core.notificacion_recibido_servidor WHERE id = $1`, [id])).leida, false);
    assert.equal((await pedir("PATCH", `/api/recepcion-notificaciones/${id}/leer`, t.servidor2)).status, 200);
    assert.equal((await uno(`SELECT leida FROM core.notificacion_recibido_servidor WHERE id = $1`, [id])).leida, true);
  });

  // ── P4-06: lectura individual de las notificaciones por cargo ──────
  const notifFirma = async (cargo, { leida = false } = {}) =>
    (await uno(
      `INSERT INTO core.notificacion_firma (cargo_id, accion_id, rol_firma, orden, leida)
       VALUES ($1, $2, 'REGISTRA_CONTROLA', 2, $3) RETURNING id`,
      [cargo, ACCION.enFirmaServidor2, leida],
    )).id;
  const listaFirma = async (k) => {
    const r = await pedir("GET", "/api/firma-notificaciones", t[k]);
    assert.equal(r.status, 200, `${k}: ${r.texto}`);
    return r.json.map((n) => n.id);
  };

  test("P4-06: la lectura de un titular NO oculta la notificación a los demás titulares del cargo ni a los de cargos equivalentes", { skip: sinPg }, async () => {
    const id = await notifFirma(CARGO.ASISTENTE_UATH);
    for (const k of ["asistente", "asistente2", "auxiliar"]) assert.ok((await listaFirma(k)).includes(id), `${k} la ve pendiente`);
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${id}/leer`, t.asistente)).status, 200);
    assert.ok(!(await listaFirma("asistente")).includes(id), "leída para quien la marcó");
    assert.ok((await listaFirma("asistente2")).includes(id), "sigue pendiente para el otro titular");
    assert.ok((await listaFirma("auxiliar")).includes(id), "sigue pendiente para el cargo equivalente");
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${id}/leer`, t.auxiliar)).status, 200);
    assert.ok(!(await listaFirma("auxiliar")).includes(id));
    assert.ok((await listaFirma("asistente2")).includes(id));
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${id}/leer`, t.asistente)).status, 200, "idempotente");
    const { n } = await uno(`SELECT count(*)::int AS n FROM core.notificacion_firma_lectura WHERE notificacion_id = $1`, [id]);
    assert.equal(n, 2, "una lectura por persona");
    assert.equal((await uno(`SELECT leida FROM core.notificacion_firma WHERE id = $1`, [id])).leida, false, "la marca histórica compartida ya no se escribe");
  });

  test("P4-06: «leer todas» marca solo las del propio titular", { skip: sinPg }, async () => {
    const [a, b] = [await notifFirma(CARGO.ASISTENTE_UATH), await notifFirma(CARGO.AUXILIAR_UATH)];
    assert.equal((await pedir("PATCH", "/api/firma-notificaciones/leer-todas", t.asistente2)).status, 200);
    const propias = await listaFirma("asistente2");
    assert.ok(!propias.includes(a) && !propias.includes(b));
    const otro = await listaFirma("auxiliar");
    assert.ok(otro.includes(a) && otro.includes(b), "los demás titulares no se ven afectados");
  });

  test("A-10/P4-05: quien no es titular del cargo (otro cargo o un servidor) no la ve ni la marca: 404 uniforme", { skip: sinPg }, async () => {
    const id = await notifFirma(CARGO.ASISTENTE_UATH);
    assert.ok(!(await listaFirma("jefeArea")).includes(id));
    assert.deepEqual(await listaFirma("servidor3"), []);
    const textos = [];
    for (const [k, nid] of [["jefeArea", id], ["servidor3", id], ["responsable", id], ["asistente", UUID_AJENO], ["asistente", "no-es-uuid"]]) {
      const r = await pedir("PATCH", `/api/firma-notificaciones/${nid}/leer`, t[k]);
      assert.equal(r.status, 404, `${k}/${nid}: ${r.texto}`);
      textos.push(r.texto);
    }
    assert.equal(new Set(textos).size, 1, "cuerpo idéntico");
    const { n } = await uno(`SELECT count(*)::int AS n FROM core.notificacion_firma_lectura WHERE notificacion_id = $1`, [id]);
    assert.equal(n, 0, "sin lecturas ajenas registradas");
  });

  test("A-10: titulares VIGENTES: tras un cambio de cargo, la nueva sesión deja de ver y marcar las del cargo anterior", { skip: sinPg }, async () => {
    const id = await notifFirma(CARGO.ASISTENTE_UATH);
    try {
      await e.sql(`UPDATE core.firmante SET cargo_id = $2 WHERE id = $1`, [ID.asistente2.id, CARGO.JEFE_AREA]);
      const nueva = await e.sesion(ID.asistente2); // 01B.3: el cambio de cargo revoca las anteriores
      const r = await pedir("GET", "/api/firma-notificaciones", nueva);
      assert.ok(!r.json.map((x) => x.id).includes(id));
      assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${id}/leer`, nueva)).status, 404);
    } finally {
      await e.sql(`UPDATE core.firmante SET cargo_id = $2 WHERE id = $1`, [ID.asistente2.id, CARGO.ASISTENTE_UATH]);
      t.asistente2 = await e.sesion(ID.asistente2);
    }
  });

  test("Migración 0003 — registros históricos: una notificación con `leida = true` anterior a la migración sigue leída para todos", { skip: sinPg }, async () => {
    const id = await notifFirma(CARGO.ASISTENTE_UATH, { leida: true });
    for (const k of ["asistente", "asistente2", "auxiliar"]) assert.ok(!(await listaFirma(k)).includes(id), k);
  });

  test("Migración 0003 — al eliminar una notificación (p. ej. con su acción) se eliminan sus lecturas individuales", { skip: sinPg }, async () => {
    const id = await notifFirma(CARGO.ASISTENTE_UATH);
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${id}/leer`, t.asistente)).status, 200);
    await e.sql(`DELETE FROM core.notificacion_firma WHERE id = $1`, [id]);
    const { n } = await uno(`SELECT count(*)::int AS n FROM core.notificacion_firma_lectura WHERE notificacion_id = $1`, [id]);
    assert.equal(n, 0);
  });

  // ── SSE de avisos de firma ─────────────────────────────────────────
  function abrirSse(ruta, token) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: e.port, path: ruta, headers: { authorization: `Bearer ${token}` } }, (res) => {
        let texto = "";
        res.setEncoding("utf8");
        res.on("data", (d) => { texto += d; });
        resolve({ status: res.statusCode, cerrar: () => req.destroy(), get texto() { return texto; } });
      });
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

  test("SSE de firmas: el aviso publicado para un cargo llega a sus titulares y a los de cargos equivalentes, no a otros cargos; un servidor no se suscribe (204)", { skip: sinPg }, async () => {
    const { notifyCargoId } = await import("../../../src/shared/utils/sseManager.js"); // el mismo módulo que la aplicación
    const s = {};
    try {
      for (const k of ["asistente", "auxiliar", "jefeArea"]) {
        s[k] = await abrirSse("/api/firma-notificaciones/stream", t[k]);
        assert.equal(s[k].status, 200, k);
      }
      const srv = await abrirSse("/api/firma-notificaciones/stream", t.servidor3);
      assert.equal(srv.status, 204);
      srv.cerrar();
      await new Promise((r) => setTimeout(r, 100)); // suscripciones registradas
      notifyCargoId(`firma-${CARGO.ASISTENTE_UATH}`, { tipo: "NUEVA_FIRMA", accion_id: ACCION.enFirmaServidor2, mensaje: "AVISO FICTICIO 4B" });
      assert.ok(await esperar(() => s.asistente.texto.includes("AVISO FICTICIO 4B")), "titular del cargo");
      assert.ok(await esperar(() => s.auxiliar.texto.includes("AVISO FICTICIO 4B")), "cargo equivalente");
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(!s.jefeArea.texto.includes("AVISO FICTICIO 4B"), "otro cargo no lo recibe");
    } finally {
      for (const x of Object.values(s)) x.cerrar();
    }
  });

  // ── SEC-10: firmas de una acción ───────────────────────────────────
  const RUTAS_FIRMAS = (id) => [`/api/firmas/acciones/${id}`, `/api/firmas/acciones/${id}/pendiente`];

  test("SEC-10 corregida: un servidor solo ve las firmas de SUS acciones; ajena, inexistente o inválida → la misma respuesta 404", { skip: sinPg }, async () => {
    for (const ruta of RUTAS_FIRMAS(ACCION.enFirmaServidor2)) {
      assert.equal((await pedir("GET", ruta, t.servidor2)).status, 200, `dueño: ${ruta}`);
    }
    const textos = [];
    for (const [k, id] of [["servidor1", ACCION.enFirmaServidor2], ["servidor3", ACCION.enFirmaServidor2], ["servidor1", UUID_AJENO], ["servidor1", "no-es-uuid"]]) {
      for (const ruta of RUTAS_FIRMAS(id)) {
        const r = await pedir("GET", ruta, t[k]);
        assert.equal(r.status, 404, `${k} ${ruta}: ${r.texto}`);
        textos.push(r.texto);
      }
    }
    assert.equal(new Set(textos).size, 1, "no revela si la acción existe");
  });

  // 01B.4A (D-06; Q-D2-1 y Q-D2-2, ratificadas): la regla común ya acota a
  // jefes y Gerente (antes: «hoy cualquier firmante»). La acción del escenario
  // es de DIRECCION y no tiene firmas: ADM y ASIS la ven (global); el jefe de
  // LABORATORIO y el Gerente, que no participan, reciben la MISMA 404 que una
  // acción inexistente, en las firmas y en la acción. Cobertura completa del
  // alcance en regresion/alcance-acciones.
  test("SEC-10: mismo acceso que la acción para firmantes y ADM (D-06, 01B.4A); acción fuera de alcance o inexistente → la misma 404", { skip: sinPg }, async () => {
    for (const k of ["admin", "asistente"]) {
      for (const ruta of RUTAS_FIRMAS(ACCION.enFirmaServidor2)) {
        const r = await pedir("GET", ruta, t[k]);
        assert.equal(r.status, 200, `${k} ${ruta}`);
        const detalle = await pedir("GET", `/api/acciones/${ACCION.enFirmaServidor2}`, t[k]);
        assert.equal(detalle.status, 200, `${k}: la acción también es accesible (misma regla)`);
      }
      for (const ruta of RUTAS_FIRMAS(UUID_AJENO)) assert.equal((await pedir("GET", ruta, t[k])).status, 404, `${k} ${ruta}`);
    }
    for (const k of ["jefeArea", "gerente"]) {
      for (const ruta of RUTAS_FIRMAS(ACCION.enFirmaServidor2)) {
        const r = await pedir("GET", ruta, t[k]);
        const inexistente = await pedir("GET", ruta.replace(ACCION.enFirmaServidor2, UUID_AJENO), t[k]);
        assert.equal(r.status, 404, `${k} ${ruta}`);
        assert.deepEqual(r.json, inexistente.json, `${k} ${ruta}`);
      }
      assert.equal((await pedir("GET", `/api/acciones/${ACCION.enFirmaServidor2}`, t[k])).status, 404, `${k}: la acción tampoco (misma regla)`);
    }
    const r = await pedir("GET", `/api/firmas/acciones/${ACCION.enFirmaServidor2}`, t.asistente);
    assert.ok(Array.isArray(r.json.items), "contenido sin cambios para quien tiene acceso");
  });

  // ── B-02 (corrección de aceptación): Gestión de Jefes por cargo ────
  // Las MISMAS peticiones de carga que hace el cliente
  // (rrhh-frontend/src/features/permisos/cargaGestionJefes.js,
  // RUTAS_GESTION_JEFES): obligatorias para todo cargo de la pantalla, y
  // reservadas a ADM y RESP (su 403 es esperado y el cliente lo absorbe).
  const CARGA_OBLIGATORIA = ["/api/permisos/jefes", "/api/permisos/unidades-posibles-duplicados"];
  const CARGA_RESERVADA = ["/api/permisos/firmantes-disponibles", "/api/permisos/usuarios-servidor?limit=1000"];
  const jefesListado = async (k) => (await pedir("GET", "/api/permisos/jefes?todas=true", t[k])).json;

  test("B-02: el ASIS (y equivalentes) completa su flujo en Gestión de Jefes — carga y alta de unidad SIN jefatura — sin permisos nuevos", { skip: sinPg }, async () => {
    for (const k of ["asistente", "auxiliar"]) {
      for (const ruta of CARGA_OBLIGATORIA) assert.equal((await pedir("GET", ruta, t[k])).status, 200, `${k} ${ruta}`);
      // Reservadas: 403 esperados (no se amplían permisos).
      for (const ruta of CARGA_RESERVADA) assert.equal((await pedir("GET", ruta, t[k])).status, 403, `${k} ${ruta}`);
    }
    const nombre = "UNIDAD FICTICIA 4B DEL ASISTENTE";
    const alta = await pedir("POST", "/api/permisos/unidades-organicas", t.asistente, { nombre });
    assert.equal(alta.status, 201, alta.texto);
    assert.equal(alta.json.jefe_id, null);
    // Tras recargar, la unidad figura en el listado que el ASIS sí puede cargar.
    const u = (await jefesListado("asistente")).find((x) => x.id === alta.json.id);
    assert.ok(u, "la unidad nueva figura en Gestión de Jefes");
    assert.equal(u.jefe_id, null);
    // Consulta de los servidores de la unidad (pestaña permitida al ASIS).
    assert.equal((await pedir("GET", `/api/permisos/unidades-organicas/${alta.json.id}/servidores`, t.asistente)).status, 200);
    // Lo reservado sigue reservado: con jefatura → 403 y sin unidad creada; editar jefes → 403.
    const conJefe = await pedir("POST", "/api/permisos/unidades-organicas", t.asistente, { nombre: "UNIDAD FICTICIA 4B CON JEFE", jefe_id: ID.jefeArea.id });
    assert.equal(conJefe.status, 403);
    assert.ok(!(await jefesListado("asistente")).some((x) => x.unidad_organica === "UNIDAD FICTICIA 4B CON JEFE"));
    assert.equal((await pedir("PUT", `/api/permisos/jefes/${alta.json.id}`, t.asistente, { jefe_id: ID.jefeArea.id, jefe_superior_id: null })).status, 403);
    assert.equal((await uno(`SELECT jefe_id FROM core.unidad_organica WHERE id = $1`, [alta.json.id])).jefe_id, null);
  });

  test("B-02: ADM y RESP cargan todo (incluidas las listas reservadas) y crean unidades con jefatura; un servidor o un jefe no usan la pantalla", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable"]) {
      for (const ruta of [...CARGA_OBLIGATORIA, ...CARGA_RESERVADA]) assert.equal((await pedir("GET", ruta, t[k])).status, 200, `${k} ${ruta}`);
      const alta = await pedir("POST", "/api/permisos/unidades-organicas", t[k], { nombre: `UNIDAD FICTICIA 4B CON JEFE ${k.toUpperCase()}`, jefe_id: ID.jefeArea.id });
      assert.equal(alta.status, 201, `${k}: ${alta.texto}`);
      assert.equal(alta.json.jefe_id, ID.jefeArea.id);
    }
    // Un servidor no carga la pantalla (403 en la petición obligatoria): el
    // cliente lo trata como error real, no como función reservada.
    assert.equal((await pedir("GET", "/api/permisos/jefes", t.servidor3)).status, 403);
    assert.equal((await pedir("POST", "/api/permisos/unidades-organicas", t.jefeArea, { nombre: "UNIDAD FICTICIA 4B DEL JEFE" })).status, 403);
  });

  // ── P4-07: firmantes disponibles ───────────────────────────────────
  test("P4-07: firmantes disponibles solo para ADM y RESP, con los campos mínimos (id, nombre, cargo); el resto → 403", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable"]) {
      const r = await pedir("GET", "/api/permisos/firmantes-disponibles", t[k]);
      assert.equal(r.status, 200, `${k}: ${r.texto}`);
      assert.ok(r.json.length > 0);
      for (const f of r.json) assert.deepEqual(Object.keys(f).sort(), ["cargo_nombre", "id", "nombre"]);
    }
    for (const k of ["asistente", "auxiliar", "jefeArea", "gerente", "servidor3"]) {
      assert.equal((await pedir("GET", "/api/permisos/firmantes-disponibles", t[k])).status, 403, k);
    }
  });
});
