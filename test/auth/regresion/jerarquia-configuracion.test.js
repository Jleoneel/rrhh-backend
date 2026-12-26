// 01B.1 — B-01 (revisión Codex): jerarquía de cargos por IDENTIFICADORES
// ESTABLES y fallo seguro ante configuración no verificable.
//
// - El Administrador y el Gerente son los cargos marcados en
//   core.cargo.rol_sistema; el Responsable UATH, su constante. Renombrar un
//   cargo no le quita la protección y un nombre parecido no la concede.
// - Si falta un rol o lo tiene un cargo de la UATH, el Responsable NO
//   administra cuentas (403, sin efectos); el administrador no depende de ello.
// Las marcas se leen en cada operación: las pruebas las alteran y las restauran.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD } from "../../support/escenario-auth.js";
import { CARGO_IDS } from "../../../src/shared/constants/cargos.js";

describe("01B.1 B-01 — jerarquía por identificadores estables y configuración verificable", () => {
  let e;
  const t = {};
  const cuentas = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "responsable"]) t[k] = await e.sesion(ID[k]);
    // Cuentas de servidor vinculadas (misma cédula) al Gerente y al jefe de área.
    for (const k of ["gerente", "jefeArea"]) cuentas[k] = await servidorConCuenta(ID[k].cedula, `VINCULADO ${k}`);
  });
  after(async () => { await e?.cerrar(); });
  const marcarGerente = async (id) => {
    await e.sql("UPDATE core.cargo SET rol_sistema = NULL WHERE rol_sistema = 'GERENTE'");
    if (id) await e.sql("UPDATE core.cargo SET rol_sistema = 'GERENTE' WHERE id = $1", [id]);
  };
  afterEach(async () => { if (!sinPg) await marcarGerente(CARGO.GERENTE); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const firmante = (id) => uno("SELECT activo, cargo_id, password_hash FROM core.firmante WHERE id = $1", [id]);
  const cuenta = (svId) => uno("SELECT id, activo, password_hash FROM core.usuario_servidor WHERE servidor_id = $1", [svId]);

  async function servidorConCuenta(cedula, nombre) {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2020-01-01', 30, true) RETURNING id`,
      [cedula, nombre, `${cedula}@sith.test`],
    );
    await e.sql(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
       SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2`,
      [sv.id, ID.admin.id],
    );
    return sv.id;
  }

  /** El RESP no puede administrar la cuenta del Gerente (directa ni vinculada); nada cambia. */
  async function gerenteProtegido() {
    const f = await firmante(ID.gerente.id);
    const c = await cuenta(cuentas.gerente);
    assert.equal((await pedir("PATCH", `/api/firmantes/${ID.gerente.id}/reset-password`, t.responsable)).status, 403);
    assert.equal((await pedir("PUT", `/api/firmantes/${ID.gerente.id}`, t.responsable, { activo: false })).status, 403);
    assert.equal((await pedir("PATCH", `/api/servidores/${cuentas.gerente}/reset-password`, t.responsable)).status, 403);
    assert.equal((await pedir("PUT", `/api/permisos/usuarios-servidor/${c.id}`, t.responsable, { activo: false })).status, 403);
    assert.deepEqual(await firmante(ID.gerente.id), f);
    assert.deepEqual(await cuenta(cuentas.gerente), c);
  }

  test("renombrar el cargo de Gerente no cambia nada: sigue protegido y el RESP administra a los demás", { skip: sinPg }, async () => {
    const { nombre } = await uno("SELECT nombre FROM core.cargo WHERE id = $1", [CARGO.GERENTE]);
    await e.sql("UPDATE core.cargo SET nombre = 'DIRECCION GENERAL FICTICIA' WHERE id = $1", [CARGO.GERENTE]);
    try {
      const g = await pedir("PATCH", `/api/firmantes/${ID.gerente.id}/reset-password`, t.responsable);
      assert.equal(g.status, 403);
      assert.doesNotMatch(g.json?.message ?? "", /no verificable/, "denegado por jerarquía, no por configuración");
      await gerenteProtegido();
      const jefe = await firmante(ID.jefeArea.id);
      assert.equal((await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable)).status, 200);
      await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, jefe.password_hash]);
    } finally {
      await e.sql("UPDATE core.cargo SET nombre = $2 WHERE id = $1", [CARGO.GERENTE, nombre]);
    }
  });

  test("un rol solo puede tenerlo un cargo, y solo existen los tres previstos", { skip: sinPg }, async () => {
    await assert.rejects(e.sql("UPDATE core.cargo SET rol_sistema = 'GERENTE' WHERE id = $1", [CARGO.JEFE_AREA]), /uq_cargo_rol_sistema/);
    await assert.rejects(e.sql("UPDATE core.cargo SET rol_sistema = 'OTRO' WHERE id = $1", [CARGO.DIRECTOR_FIXTURE]), /ck_cargo_rol_sistema/);
  });

  test("pasar el rol de Administrador a otro cargo se aplica en la siguiente petición, sin reiniciar", { skip: sinPg }, async () => {
    const mover = async (de, a) => {
      await e.sql("UPDATE core.cargo SET rol_sistema = NULL WHERE id = $1", [de]);
      await e.sql("UPDATE core.cargo SET rol_sistema = 'ADMINISTRADOR' WHERE id = $1", [a]);
    };
    assert.equal((await pedir("GET", "/api/auditoria", t.admin)).status, 200);
    await mover(CARGO.ADMIN, CARGO.DIRECTOR_FIXTURE);
    try {
      assert.equal((await pedir("GET", "/api/auditoria", t.admin)).status, 403);
    } finally {
      await mover(CARGO.DIRECTOR_FIXTURE, CARGO.ADMIN);
    }
    assert.equal((await pedir("GET", "/api/auditoria", t.admin)).status, 200);
  });

  test("nombre PARECIDO al de un cargo protegido no concede protección (el nombre no se usa)", { skip: sinPg }, async () => {
    const cargo = await uno(
      `INSERT INTO core.cargo (nombre, activo) VALUES ('GERENTE HOSPITALARIO ENCARGADO (COPIA FICTICIA)', true) RETURNING id`,
    );
    const f = await uno(
      `INSERT INTO core.firmante (nombre, numero_identificacion, cargo_id, password_hash, activo)
       SELECT 'PARECIDO FICTICIO', '9999999961', $1, password_hash, true FROM core.firmante WHERE id = $2 RETURNING id, password_hash`,
      [cargo.id, ID.admin.id],
    );
    const r = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.notEqual((await firmante(f.id)).password_hash, f.password_hash);
    // Y el Gerente real sigue protegido.
    await gerenteProtegido();
  });

  for (const [caso, cargoGerente] of [
    ["ningún cargo con el rol GERENTE", null],
    ["rol GERENTE en el cargo de Responsable UATH", CARGO_IDS.RESPONSABLE_UATH],
    ["rol GERENTE en un cargo de Asistente UATH", CARGO_IDS.ASISTENTE_UATH],
  ]) {
    test(`${caso}: el Responsable UATH no administra cuentas (403, sin efectos); el administrador sí`, { skip: sinPg }, async () => {
      await marcarGerente(cargoGerente);
      {
        // Cuenta INFERIOR (jefe de área): normalmente administrable por el RESP.
        const f = await firmante(ID.jefeArea.id);
        const c = await cuenta(cuentas.jefeArea);
        const sv3 = await cuenta(ID.servidor3.servidorId); // cuenta de servidor sin firmante vinculado
        // Servidor SIN cuenta: candidato de la creación masiva.
        const sinCuenta = await uno(
          `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, activo)
           VALUES ('9999999963', 'SIN CUENTA FICTICIO', 'ACTIVO', 'manual', true)
           ON CONFLICT (numero_identificacion) DO UPDATE SET nombres = EXCLUDED.nombres RETURNING id`,
        );
        for (const [m, ruta, body] of [
          ["PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`],
          ["PUT", `/api/firmantes/${ID.jefeArea.id}`, { activo: false }],
          ["PATCH", `/api/servidores/${cuentas.jefeArea}/reset-password`],
          ["PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`],
          ["PUT", `/api/permisos/usuarios-servidor/${c.id}`, { activo: false }],
          ["POST", "/api/auth/crear-cuentas-masivo", undefined],
        ]) {
          const r = await pedir(m, ruta, t.responsable, body);
          assert.equal(r.status, 403, `${m} ${ruta}: ${r.texto}`);
          assert.match(r.json?.message ?? "", /no verificable/);
        }
        // Altas de cuentas (cargo no privilegiado y jefe de área): también dependen de la jerarquía.
        const alta = await pedir("POST", "/api/firmantes/uath", t.responsable, { cedula: "9999999962", nombre: "ALTA FICTICIA", cargo: "JEFE DE AREA" });
        assert.equal(alta.status, 403, alta.texto);
        assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999962'")).rowCount, 0);
        const jefe = await pedir("POST", "/api/permisos/jefes-firmante", t.responsable, { cedula: "9999999964", nombre: "JEFE FICTICIO", unidad_organica_id: UNIDAD.LABORATORIO });
        assert.equal(jefe.status, 403, jefe.texto);
        assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999964'")).rowCount, 0);
        assert.deepEqual(await firmante(ID.jefeArea.id), f);
        assert.deepEqual(await cuenta(cuentas.jefeArea), c);
        assert.deepEqual(await cuenta(ID.servidor3.servidorId), sv3);
        assert.equal(await cuenta(sinCuenta.id), undefined, "la creación masiva no creó cuentas");

        // El Gerente real sigue protegido también aquí (directa y vinculada).
        await gerenteProtegido();

        // El administrador no depende de esa configuración.
        const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.admin);
        assert.equal(r.status, 200, r.texto);
        await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, f.password_hash]);
      }
    });
  }

  test("con la configuración válida, el Responsable UATH administra cuentas inferiores (legítimo)", { skip: sinPg }, async () => {
    const f = await firmante(ID.jefeArea.id);
    const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.notEqual((await firmante(ID.jefeArea.id)).password_hash, f.password_hash);
    await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, f.password_hash]);
  });
});
