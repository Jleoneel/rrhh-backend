// 01B.2 — Integridad de las Acciones de Personal (decisión D-04 del PO;
// A-03; corrige SEC-03 y N-03). Regresión LEGÍTIMA sobre la aplicación real y
// el PostgreSQL efímero, con datos 100 % ficticios.
//
// Política verificada (src/modules/acciones/autoriaAccion.js):
// - POST /acciones registra como elaborador al firmante autenticado (releído
//   en la transacción); el cuerpo no puede fijarlo ni suplantarlo.
// - Solo el ELABORADOR, con cargo autorizado vigente (ASIS y equivalentes,
//   RESP; el ADM por bypass explícito de cargo), edita la acción y su
//   propuesta, y solo en BORRADOR. Orden: 404 → 403 → 409 estado → 409 sin
//   autoría. La autoría precede al estado (I-02).
// - Campos omitidos: se conservan (acción y propuesta); null/"" explícito borra.
// - Acciones históricas sin autoría verificable (elaborado_por NULL): 409
//   ACCION_SIN_AUTORIA_VERIFICABLE para cualquier cargo, incluido el ADM; no se
//   infiere autoría. Edición del ADM sobre acciones ajenas: no concedida
//   (decisión pendiente del PO).
// - Decisión y escritura en la misma transacción, con el actor y la acción
//   bloqueados (barreras deterministas como en regresion/concurrencia).
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg, conectar } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, ACCION, UNIDAD } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const TIPO_A = "TIPO DE ACCION FICTICIO A"; // sin propuesta; plantilla de firmas ELABORA + APRUEBA_TH
const TIPO_B = "TIPO DE ACCION FICTICIO B"; // requiere propuesta; sin plantilla de firmas
const CAT = { denominacion: uid("a301"), escala: uid("a101"), nivel: uid("a201") };
const INEXISTENTE = uid("fffff");

const CODIGO = {
  NO_ELABORADOR: "ACCION_NO_ELABORADOR",
  SIN_AUTORIA: "ACCION_SIN_AUTORIA_VERIFICABLE",
  NO_BORRADOR: "ACCION_NO_BORRADOR",
  CON_FIRMAS: "ACCION_CON_FIRMAS_REGISTRADAS",
};

// Sentencias de bloqueo de autoriaAccion.js (para detectar la espera).
const ESPERA_ACTOR = "FROM core.firmante WHERE id = $1 FOR SHARE";
const ESPERA_ACCION = "elaborado_por FROM core.accion_personal WHERE id = $1 FOR UPDATE";

describe("01B.2 — integridad de las Acciones de Personal (D-04)", () => {
  let e;
  let barrera;
  let monitor;
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    for (const k of ["admin", "asistente", "asistente2", "auxiliar", "responsable", "jefeArea", "servidor1", "servidor2"]) {
      t[k] = await e.sesion(ID[k]);
    }
  });
  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });
  afterEach(async () => {
    if (sinPg) return;
    await barrera.query("ROLLBACK").catch(() => {});
    // Restaura las cuentas que alguna prueba altera.
    await e.sql("UPDATE core.firmante SET cargo_id = $2, activo = true WHERE id = $1", [ID.asistente.id, CARGO.ASISTENTE_UATH]);
    await e.sql("UPDATE core.firmante SET cargo_id = $2, activo = true WHERE id = $1", [ID.asistente2.id, CARGO.ASISTENTE_UATH]);
    // 01B.3: la desactivación (y la reactivación) revoca las sesiones de la cuenta.
    await e.renovarRevocadas(t);
  });

  const pedir = (method, ruta, token, body) => e.pedir(method, ruta, { token, body });
  const uno = async (sql, params) => (await e.sql(sql, params)).rows[0];
  const fila = (id) =>
    uno(
      `SELECT tipo_accion_id, motivo, rige_desde::text, rige_hasta::text, presento_declaracion_jurada,
              proceso_institucional_id, nivel_gestion_id, tipo_accion_otro_detalle, elaborado_por, estado
         FROM core.accion_personal WHERE id = $1`,
      [id],
    );
  const propuesta = (id) =>
    uno(
      `SELECT proceso_institucional_id, nivel_gestion_id, unidad_organica_id, denominacion_puesto_id,
              escala_ocupacional_id, lugar_trabajo, grado, rmu_puesto::text, partida_individual
         FROM core.accion_situacion_propuesta WHERE accion_id = $1`,
      [id],
    );
  const firmas = async (id) =>
    (await e.sql("SELECT rol_firma, orden, estado FROM core.accion_firma WHERE accion_id = $1 ORDER BY orden", [id])).rows;

  /** Crea una acción por la API real (como el frontend) y devuelve su id. */
  async function crear(token, tipo = TIPO_B, extra = {}) {
    const r = await pedir("POST", "/api/acciones", token, {
      cedula: ID.servidor1.cedula,
      tipoAccionNombre: tipo,
      rigeDesde: "2026-01-05",
      rigeHasta: "2026-02-05",
      motivo: "MOTIVO FICTICIO ORIGINAL",
      presentoDeclaracionJurada: true,
      nivelGestionId: CAT.nivel,
      ...extra,
    });
    assert.equal(r.status, 201, r.texto);
    return r.json.accion_id;
  }

  /** Cuerpo completo de edición, con la forma que envía el frontend (NuevaAccionModal, modo edición). */
  const edicionCompleta = (cambios = {}) => ({
    cedula: ID.servidor1.cedula,
    puestoId: null,
    tipoAccionNombre: TIPO_B,
    tipoAccionOtroDetalle: null,
    rigeDesde: "2026-01-05",
    rigeHasta: "2026-02-05",
    motivo: "MOTIVO FICTICIO ORIGINAL",
    presentoDeclaracionJurada: true,
    procesoInstitucionalId: null,
    nivelGestionId: CAT.nivel,
    propuesta: null,
    ...cambios,
  });

  async function esperarBloqueadas(fragmento, n = 1) {
    for (let i = 0; i < 2000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragmento],
      );
      if (rows[0].n >= n) return;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error(`ninguna sesión llegó a esperar el bloqueo (${fragmento})`);
  }

  // ── Autoría verificable ──────────────────────────────────────────────
  test("autoría: POST registra como elaborador al firmante autenticado (ASIS, equivalente y ADM); GET la expone", { skip: sinPg }, async () => {
    for (const k of ["asistente", "auxiliar", "admin"]) {
      const id = await crear(t[k]);
      assert.equal((await fila(id)).elaborado_por, ID[k].id, k);
      const r = await pedir("GET", `/api/acciones/${id}`, t[k]);
      assert.equal(r.status, 200);
      assert.equal(r.json.accion.elaborado_por, ID[k].id, `${k}: detalle`);
    }
  });

  test("autoría: el RESP, un jefe y un servidor no elaboran (403); no se crea ninguna acción", { skip: sinPg }, async () => {
    const antes = (await uno("SELECT count(*)::int AS n FROM core.accion_personal")).n;
    for (const k of ["responsable", "jefeArea", "servidor1"]) {
      const r = await pedir("POST", "/api/acciones", t[k], { cedula: ID.servidor1.cedula, tipoAccionNombre: TIPO_A, rigeDesde: "2026-01-05" });
      assert.equal(r.status, 403, k);
    }
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.accion_personal")).n, antes);
  });

  test("autoría: el cuerpo no puede fijar ni cambiar al elaborador (POST y PUT)", { skip: sinPg }, async () => {
    const id = await crear(t.asistente, TIPO_B, { elaborado_por: ID.asistente2.id, elaboradoPor: ID.asistente2.id });
    assert.equal((await fila(id)).elaborado_por, ID.asistente.id);
    const r = await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ elaborado_por: ID.admin.id, elaboradoPor: ID.admin.id }));
    assert.equal(r.status, 200, r.texto);
    assert.equal((await fila(id)).elaborado_por, ID.asistente.id);
  });

  test("autoría inmutable en la BD: reescribir un elaborador registrado se rechaza; NULL → firmante no lo bloquea el trigger", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await assert.rejects(
      e.sql("UPDATE core.accion_personal SET elaborado_por = $2 WHERE id = $1", [id, ID.asistente2.id]),
      (err) => err.code === "23514",
    );
    await assert.rejects(e.sql("UPDATE core.accion_personal SET elaborado_por = NULL WHERE id = $1", [id]), (err) => err.code === "23514");
    assert.equal((await fila(id)).elaborado_por, ID.asistente.id);
    // Histórica: el trigger no impide un eventual procedimiento institucional (no se confirma: ROLLBACK).
    const c = await conectar(e.bd.nombre);
    try {
      await c.query("BEGIN");
      await c.query("UPDATE core.accion_personal SET elaborado_por = $2 WHERE id = $1", [ACCION.borradorServidor2, ID.asistente.id]);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
    assert.equal((await fila(ACCION.borradorServidor2)).elaborado_por, null);
  });

  // ── Edición exclusiva del elaborador en BORRADOR ─────────────────────
  test("edición: el elaborador edita en BORRADOR; los campos OMITIDOS se conservan y los enviados con null se borran", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    const antes = await fila(id);
    // Solo los obligatorios y el motivo: el resto se conserva.
    let r = await pedir("PUT", `/api/acciones/${id}`, t.asistente, { tipoAccionNombre: TIPO_B, rigeDesde: "2026-01-06", motivo: "MOTIVO EDITADO" });
    assert.equal(r.status, 200, r.texto);
    let d = await fila(id);
    assert.equal(d.motivo, "MOTIVO EDITADO");
    assert.equal(d.rige_desde, "2026-01-06");
    assert.equal(d.rige_hasta, antes.rige_hasta, "rigeHasta omitido se conserva");
    assert.equal(d.presento_declaracion_jurada, true, "declaración omitida se conserva");
    assert.equal(d.nivel_gestion_id, CAT.nivel, "nivel de gestión omitido se conserva");
    // Envío explícito con null: se borra (comportamiento previo para campos enviados).
    r = await pedir("PUT", `/api/acciones/${id}`, t.asistente, { tipoAccionNombre: TIPO_B, rigeDesde: "2026-01-06", rigeHasta: null, nivelGestionId: null });
    assert.equal(r.status, 200, r.texto);
    d = await fila(id);
    assert.equal(d.rige_hasta, null);
    assert.equal(d.nivel_gestion_id, null);
    assert.equal(d.motivo, "MOTIVO EDITADO", "motivo omitido se conserva");
  });

  test("edición: otro ASIS, un equivalente, el RESP y el ADM que no la elaboraron → 403 ACCION_NO_ELABORADOR, sin cambios", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { grado: "5", rmu_puesto: 900 });
    const [antesA, antesP, antesF] = [await fila(id), await propuesta(id), await firmas(id)];
    for (const k of ["asistente2", "auxiliar", "responsable", "admin"]) {
      let r = await pedir("PUT", `/api/acciones/${id}`, t[k], edicionCompleta({ motivo: `ALTERADO POR ${k}`, tipoAccionNombre: TIPO_A }));
      assert.equal(r.status, 403, `${k}: acción`);
      assert.equal(r.json.codigo, CODIGO.NO_ELABORADOR);
      r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t[k], { rmu_puesto: 9999.99, grado: "20" });
      assert.equal(r.status, 403, `${k}: propuesta`);
      assert.equal(r.json.codigo, CODIGO.NO_ELABORADOR);
    }
    assert.deepEqual(await fila(id), antesA);
    assert.deepEqual(await propuesta(id), antesP);
    assert.deepEqual(await firmas(id), antesF);
  });

  test("edición: jefe sin cargo UATH y servidores → 403 en la acción y en la propuesta (SEC-03.1/03.2/03.3 corregidas)", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { grado: "5" });
    const antes = await propuesta(id);
    for (const k of ["jefeArea", "servidor1", "servidor2"]) {
      assert.equal((await pedir("PUT", `/api/acciones/${id}`, t[k], edicionCompleta())).status, 403, `${k}: acción`);
      assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t[k], { rmu_puesto: 1234.56 })).status, 403, `${k}: propuesta`);
    }
    assert.deepEqual(await propuesta(id), antes);
    // SEC-03.1: servidor sobre la propuesta de la acción de OTRO servidor (histórica).
    const hist = await propuesta(ACCION.borradorServidor2);
    assert.equal((await pedir("PUT", `/api/acciones/${ACCION.borradorServidor2}/propuesta`, t.servidor1, { rmu_puesto: 9999.99 })).status, 403);
    assert.deepEqual(await propuesta(ACCION.borradorServidor2), hist);
    // SEC-03.3: no se crea una propuesta en una acción ajena que no la tenía.
    assert.equal((await pedir("PUT", `/api/acciones/${ACCION.borradorServidor1}/propuesta`, t.servidor2, { rmu_puesto: 5000 })).status, 403);
    assert.equal(await propuesta(ACCION.borradorServidor1), undefined);
  });

  // ── Integridad de la propuesta (N-03) ────────────────────────────────
  test("propuesta: el flujo del frontend (POST + PUT /propuesta con alias) la guarda completa", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    const r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, {
      proceso_institucional: null,
      nivel_gestion: CAT.nivel,
      unidad_organica_id: UNIDAD.DIRECCION,
      denominacion_puesto_id: CAT.denominacion,
      escala_ocupacional_id: CAT.escala,
      lugar_trabajo: "LUGAR FICTICIO",
      grado: "5",
      rmu_puesto: 900,
      partida_individual: "PF-0009",
    });
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.accion_id, id);
    assert.deepEqual(await propuesta(id), {
      proceso_institucional_id: null,
      nivel_gestion_id: CAT.nivel,
      unidad_organica_id: UNIDAD.DIRECCION,
      denominacion_puesto_id: CAT.denominacion,
      escala_ocupacional_id: CAT.escala,
      lugar_trabajo: "LUGAR FICTICIO",
      grado: "5",
      rmu_puesto: "900.00",
      partida_individual: "PF-0009",
    });
  });

  test("propuesta: actualización parcial — los campos omitidos se conservan; null o \"\" explícitos borran", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, {
      nivel_gestion: CAT.nivel, unidad_organica_id: UNIDAD.DIRECCION, lugar_trabajo: "LUGAR FICTICIO", grado: "5", rmu_puesto: 900, partida_individual: "PF-0009",
    });
    let r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { rmu_puesto: 1500 });
    assert.equal(r.status, 200, r.texto);
    let p = await propuesta(id);
    assert.equal(p.rmu_puesto, "1500.00");
    assert.equal(p.unidad_organica_id, UNIDAD.DIRECCION, "omitido se conserva");
    assert.equal(p.grado, "5");
    assert.equal(p.partida_individual, "PF-0009");
    assert.equal(p.nivel_gestion_id, CAT.nivel);
    r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { lugar_trabajo: null, grado: "" });
    assert.equal(r.status, 200, r.texto);
    p = await propuesta(id);
    assert.equal(p.lugar_trabajo, null);
    assert.equal(p.grado, null);
    assert.equal(p.rmu_puesto, "1500.00");
    // Cuerpo vacío: no cambia nada.
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, {})).status, 200);
    assert.deepEqual(await propuesta(id), p);
  });

  test("PUT /acciones/:id: propuesta ausente o null la conserva; un objeto parcial actualiza solo sus claves", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { unidad_organica_id: UNIDAD.DIRECCION, grado: "5", rmu_puesto: 900 });
    const base = await propuesta(id);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ propuesta: null }))).status, 200);
    assert.deepEqual(await propuesta(id), base, "propuesta null: se conserva (antes se borraba entera)");
    const sinClave = edicionCompleta();
    delete sinClave.propuesta;
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, sinClave)).status, 200);
    assert.deepEqual(await propuesta(id), base, "propuesta ausente: se conserva");
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ propuesta: { grado: "7" } }))).status, 200);
    assert.deepEqual(await propuesta(id), { ...base, grado: "7" });
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ propuesta: "x" }))).status, 400);
  });

  // ── Estado e históricos ──────────────────────────────────────────────
  test("estado: fuera de BORRADOR el elaborador recibe 409 ACCION_NO_BORRADOR y un no elaborador 403 (la autoría precede, I-02)", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await e.sql("UPDATE core.accion_personal SET estado = 'EN_FIRMA' WHERE id = $1", [id]);
    const antes = [await fila(id), await propuesta(id)];
    let r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { rmu_puesto: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, CODIGO.NO_BORRADOR);
    r = await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta());
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, CODIGO.NO_BORRADOR);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente2, { rmu_puesto: 1 })).status, 403);
    assert.deepEqual([await fila(id), await propuesta(id)], antes);
  });

  test("históricas sin autoría verificable: 409 ACCION_SIN_AUTORIA_VERIFICABLE para cualquier cargo (incluido el ADM); nada cambia ni se infiere autoría", { skip: sinPg }, async () => {
    const id = ACCION.borradorServidor2; // BORRADOR anterior a 01B.2: elaborado_por NULL
    const antes = [await fila(id), await propuesta(id), await firmas(id)];
    assert.equal(antes[0].elaborado_por, null);
    for (const k of ["asistente", "auxiliar", "responsable", "admin"]) {
      let r = await pedir("PUT", `/api/acciones/${id}`, t[k], edicionCompleta({ motivo: "ALTERADO" }));
      assert.equal(r.status, 409, `${k}: acción`);
      assert.equal(r.json.codigo, CODIGO.SIN_AUTORIA);
      r = await pedir("PUT", `/api/acciones/${id}/propuesta`, t[k], { rmu_puesto: 1 });
      assert.equal(r.status, 409, `${k}: propuesta`);
      assert.equal(r.json.codigo, CODIGO.SIN_AUTORIA);
    }
    assert.deepEqual([await fila(id), await propuesta(id), await firmas(id)], antes);
    // Histórica fuera de BORRADOR: prevalece el estado.
    const r = await pedir("PUT", `/api/acciones/${ACCION.enFirmaServidor2}/propuesta`, t.asistente, { rmu_puesto: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, CODIGO.NO_BORRADOR);
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.accion_situacion_propuesta WHERE accion_id = $1", [ACCION.enFirmaServidor2])).n, 0);
    // La eliminación de borradores (RESP/ADM) sigue disponible: no depende de la autoría.
    assert.equal((await fila(ACCION.borradorServidor1)).elaborado_por, null);
  });

  // ── Cargo vigente y concurrencia ─────────────────────────────────────
  test("cargo vigente: el elaborador que pierde el cargo autorizado o se desactiva pierde la edición; al recuperarlo, la recupera", { skip: sinPg }, async () => {
    const id = await crear(t.asistente2);
    // 01B.3: un cambio de cargo revoca las sesiones de la cuenta (401); la nueva sesión aplica el cargo vigente.
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.JEFE_AREA]);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente2, { grado: "9" })).status, 401, "sesión revocada por el cambio de cargo");
    t.asistente2 = await e.sesion(ID.asistente2);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente2, { grado: "9" })).status, 403, "cargo vigente sin edición");
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.RESPONSABLE_UATH]);
    t.asistente2 = await e.sesion(ID.asistente2);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente2, { grado: "9" })).status, 200, "RESP elaborador: cargo de edición");
    await e.sql("UPDATE core.firmante SET cargo_id = $2, activo = false WHERE id = $1", [ID.asistente2.id, CARGO.ASISTENTE_UATH]);
    // 01B.3: la desactivación revoca la sesión (401) y la reactivación NO la restablece.
    const desactivado = await pedir("PUT", `/api/acciones/${id}`, t.asistente2, edicionCompleta());
    assert.equal(desactivado.status, 401);
    assert.equal(desactivado.json.codigo, "SESION_REVOCADA");
    await e.sql("UPDATE core.firmante SET activo = true WHERE id = $1", [ID.asistente2.id]);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente2, edicionCompleta())).status, 401, "sesión anterior sigue revocada");
    t.asistente2 = await e.sesion(ID.asistente2);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente2, edicionCompleta({ motivo: "RECUPERADA" }))).status, 200);
    assert.equal((await fila(id)).motivo, "RECUPERADA");
  });

  // 01B.3: el cambio de cargo revoca además la sesión; bajo el bloqueo del actor
  // se revalida la sesión → 401 SESION_REVOCADA (antes 403), sin efectos.
  test("concurrencia: un cambio de cargo del elaborador confirmado mientras la edición espera su bloqueo se respeta (401 sesión revocada, sin efectos)", { skip: sinPg }, async () => {
    const id = await crear(t.asistente2);
    const antes = await propuesta(id);
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente2.id]);
    // requireCargo (lectura sin bloqueo) aún ve el cargo válido; la transacción espera al actor.
    const p = pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente2, { rmu_puesto: 7777 });
    await esperarBloqueadas(ESPERA_ACTOR);
    await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.JEFE_AREA]);
    await barrera.query("COMMIT");
    const r = await p;
    assert.equal(r.status, 401);
    assert.equal(r.json.codigo, "SESION_REVOCADA");
    assert.deepEqual(await propuesta(id), antes);
  });

  test("concurrencia: dos ediciones simultáneas de la propuesta se serializan y ninguna borra lo de la otra", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { grado: "1", partida_individual: "PF-INICIAL" });
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.accion_personal WHERE id = $1 FOR UPDATE", [id]);
    const p1 = pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { grado: "8" });
    const p2 = pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { rmu_puesto: 2500 });
    await esperarBloqueadas(ESPERA_ACCION, 2);
    await barrera.query("ROLLBACK");
    assert.deepEqual([(await p1).status, (await p2).status], [200, 200]);
    const p = await propuesta(id);
    assert.equal(p.grado, "8");
    assert.equal(p.rmu_puesto, "2500.00");
    assert.equal(p.partida_individual, "PF-INICIAL");
  });

  test("concurrencia: una edición que espera a una eliminación confirmada del borrador responde 404 y no escribe", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.accion_personal WHERE id = $1 FOR UPDATE", [id]);
    const p = pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { grado: "8" });
    await esperarBloqueadas(ESPERA_ACCION);
    await barrera.query("DELETE FROM core.accion_personal WHERE id = $1", [id]);
    await barrera.query("COMMIT");
    assert.equal((await p).status, 404);
    assert.equal(await propuesta(id), undefined);
  });

  // ── Firmas, documentos y respuestas ──────────────────────────────────
  test("firmas: cambiar el tipo en BORRADOR re-clona la plantilla; con una firma registrada → 409 ACCION_CON_FIRMAS sin cambios", { skip: sinPg }, async () => {
    const id = await crear(t.asistente, TIPO_A);
    assert.deepEqual((await firmas(id)).map((f) => f.rol_firma), ["ELABORA", "APRUEBA_TH", "RECIBIDO"]);
    let r = await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ tipoAccionNombre: TIPO_B }));
    assert.equal(r.status, 200, r.texto);
    assert.deepEqual(await firmas(id), [{ rol_firma: "RECIBIDO", orden: 1, estado: "PENDIENTE" }]);

    const id2 = await crear(t.asistente, TIPO_A);
    await e.sql("UPDATE core.accion_firma SET estado = 'FIRMADO', firmado_en = now() WHERE accion_id = $1 AND rol_firma = 'ELABORA'", [id2]);
    const antes = [await fila(id2), await firmas(id2)];
    r = await pedir("PUT", `/api/acciones/${id2}`, t.asistente, edicionCompleta({ tipoAccionNombre: TIPO_B, motivo: "NO DEBE QUEDAR" }));
    assert.equal(r.status, 409);
    assert.equal(r.json.codigo, CODIGO.CON_FIRMAS);
    assert.deepEqual([await fila(id2), await firmas(id2)], antes, "ROLLBACK completo: ni tipo, ni motivo, ni firmas");
  });

  test("documentos: editar no altera los archivos de firma registrados en la acción", { skip: sinPg }, async () => {
    const id = await crear(t.asistente);
    await e.sql("UPDATE core.accion_personal SET archivo_elabora = 'acciones/FICTICIO/elabora.pdf' WHERE id = $1", [id]);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ motivo: "EDITADO" }))).status, 200);
    assert.equal((await uno("SELECT archivo_elabora FROM core.accion_personal WHERE id = $1", [id])).archivo_elabora, "acciones/FICTICIO/elabora.pdf");
  });

  test("respuestas: id no UUID o inexistente 404; datos inválidos o referencias inexistentes 400 sin cambios; validación tras autorizar", { skip: sinPg }, async () => {
    for (const ruta of ["/api/acciones/no-es-uuid", `/api/acciones/${INEXISTENTE}`]) {
      assert.equal((await pedir("PUT", ruta, t.asistente, edicionCompleta())).status, 404, ruta);
      assert.equal((await pedir("PUT", `${ruta}/propuesta`, t.asistente, { grado: "1" })).status, 404, `${ruta}/propuesta`);
    }
    const id = await crear(t.asistente);
    const antes = await propuesta(id);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { rmu_puesto: "no-numero" })).status, 400);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { unidad_organica_id: INEXISTENTE })).status, 400);
    assert.equal((await pedir("PUT", `/api/acciones/${id}/propuesta`, t.asistente, { unidad_organica_id: "x" })).status, 400);
    assert.deepEqual(await propuesta(id), antes);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, { motivo: "SIN TIPO" })).status, 400);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ tipoAccionNombre: "NO EXISTE" }))).status, 400);
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente, edicionCompleta({ rigeDesde: "no-fecha" }))).status, 400);
    // Un no elaborador recibe 403 aunque su cuerpo sea inválido.
    assert.equal((await pedir("PUT", `/api/acciones/${id}`, t.asistente2, { motivo: "SIN TIPO" })).status, 403);
    assert.equal((await fila(id)).motivo, "MOTIVO FICTICIO ORIGINAL");
  });
});
