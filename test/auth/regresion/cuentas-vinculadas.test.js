// 01B.1 — Protección de cuentas VINCULADAS (complemento del PO).
//
// Una cuenta de servidor cuya cédula corresponde a una cuenta de firmante
// queda sometida a la jerarquía de ESA cuenta de firmante en toda operación
// administrativa: restablecer la contraseña (SEC-12), crear la cuenta,
// cambiar su estado (PUT /usuarios-servidor/:id) y la creación masiva.
// El Responsable UATH no administra las cuentas vinculadas a otro
// Responsable, al Gerente, al administrador ni a sí mismo; el
// administrador administra cualquiera salvo la suya.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID } from "../../support/escenario-auth.js";

describe("01B.1 — cuentas de servidor vinculadas a firmantes", () => {
  let e;
  const t = {};
  const sv = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "responsable", "asistente"]) t[k] = await e.sesion(ID[k]);
    for (const k of ["gerente", "admin", "responsable", "jefeArea", "asistente"]) {
      sv[k] = await servidorConCuenta(ID[k].cedula, `VINCULADO ${k}`);
    }
  });
  after(async () => { await e?.cerrar(); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  async function uno(sql, p) { return (await e.sql(sql, p)).rows[0]; }
  const cuenta = (svId) => uno("SELECT id, activo, password_hash FROM core.usuario_servidor WHERE servidor_id = $1", [svId]);

  async function servidorConCuenta(cedula, nombre) {
    const s = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2020-01-01', 30, true) RETURNING id`,
      [cedula, nombre, `${cedula}@sith.test`],
    );
    await e.sql(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
       SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2`,
      [s.id, ID.admin.id],
    );
    return s.id;
  }

  test("PUT /usuarios-servidor/:id: el Responsable no cambia el estado de cuentas vinculadas a Gerente, administrador o a sí mismo", { skip: sinPg }, async () => {
    for (const k of ["gerente", "admin", "responsable"]) {
      const antes = await cuenta(sv[k]);
      const r = await pedir("PUT", `/api/permisos/usuarios-servidor/${antes.id}`, t.responsable, { activo: false });
      assert.equal(r.status, 403, `${k}: ${r.texto}`);
      assert.deepEqual(await cuenta(sv[k]), antes, k);
    }
  });

  test("PUT /usuarios-servidor/:id: el Responsable sí administra cuentas vinculadas a firmantes inferiores; la respuesta no expone el hash", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "asistente"]) {
      const antes = await cuenta(sv[k]);
      const r = await pedir("PUT", `/api/permisos/usuarios-servidor/${antes.id}`, t.responsable, { activo: false });
      assert.equal(r.status, 200, `${k}: ${r.texto}`);
      assert.equal(r.json.activo, false);
      assert.equal("password_hash" in r.json, false);
      assert.equal((await cuenta(sv[k])).activo, false);
      await e.sql("UPDATE core.usuario_servidor SET activo = true WHERE id = $1", [antes.id]);
    }
  });

  test("PUT /usuarios-servidor/:id: el administrador administra la vinculada al Gerente, pero no la suya", { skip: sinPg }, async () => {
    const g = await cuenta(sv.gerente);
    assert.equal((await pedir("PUT", `/api/permisos/usuarios-servidor/${g.id}`, t.admin, { activo: false })).status, 200);
    assert.equal((await cuenta(sv.gerente)).activo, false);
    await e.sql("UPDATE core.usuario_servidor SET activo = true WHERE id = $1", [g.id]);

    const propia = await cuenta(sv.admin);
    assert.equal((await pedir("PUT", `/api/permisos/usuarios-servidor/${propia.id}`, t.admin, { activo: false })).status, 403);
    assert.deepEqual(await cuenta(sv.admin), propia);
  });

  test("PUT /usuarios-servidor/:id: actores no autorizados → 403 sin efectos", { skip: sinPg }, async () => {
    const antes = await cuenta(sv.jefeArea);
    assert.equal((await pedir("PUT", `/api/permisos/usuarios-servidor/${antes.id}`, t.asistente, { activo: false })).status, 403);
    assert.deepEqual(await cuenta(sv.jefeArea), antes);
  });

  // 01B.4C, B-01 (I1): la jerarquía sigue decidiendo primero (403 para el
  // Responsable); quien sí puede administrar la cuenta vinculada tampoco crea
  // una cuenta de servidor redundante (409, la persona entra con su firmante).
  test("POST /usuarios-servidor: el Responsable no crea la cuenta de un servidor vinculado al Gerente (403); el administrador tampoco crea una cuenta redundante (409 B-01)", { skip: sinPg }, async () => {
    await e.sql("DELETE FROM core.usuario_servidor WHERE servidor_id = $1", [sv.gerente]);
    const r = await pedir("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: sv.gerente });
    assert.equal(r.status, 403, r.texto);
    assert.equal(await cuenta(sv.gerente), undefined);
    const a = await pedir("POST", "/api/permisos/usuarios-servidor", t.admin, { servidor_id: sv.gerente });
    assert.equal(a.status, 409, a.texto);
    assert.equal(a.json.codigo, "CUENTA_FIRMANTE_VINCULADA");
    assert.equal("password_hash" in a.json, false);
    assert.equal(a.json.credencial_temporal, undefined);
    assert.equal(await cuenta(sv.gerente), undefined);
  });

  test("crear-cuentas-masivo: omite los servidores vinculados a cuentas que el actor no puede administrar (jerarquía) y, desde B-01, a toda persona con cuenta de firmante", { skip: sinPg }, async () => {
    await e.sql("DELETE FROM core.usuario_servidor WHERE servidor_id = ANY($1::uuid[])", [[sv.gerente, sv.jefeArea]]);
    const r = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.ok(r.json.omitidos_por_jerarquia >= 1);
    assert.ok(r.json.omitidos_con_cuenta_firmante >= 1);
    assert.equal(await cuenta(sv.gerente), undefined, "vinculada al Gerente: no creada por el Responsable");
    assert.equal(await cuenta(sv.jefeArea), undefined, "vinculada a un firmante inferior: sin cuenta redundante (B-01)");

    const a = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.admin);
    assert.equal(a.status, 200, a.texto);
    assert.ok(a.json.omitidos_con_cuenta_firmante >= 2);
    assert.equal(await cuenta(sv.gerente), undefined, "tampoco el administrador crea cuentas redundantes (B-01)");
    assert.equal(await cuenta(sv.jefeArea), undefined);
  });
});
