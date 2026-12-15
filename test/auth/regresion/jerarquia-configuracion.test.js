// 01B.1 — B-01 (revisión Codex): jerarquía de cargos por IDENTIFICADORES
// ESTABLES y fallo seguro ante configuración no verificable.
//
// - El Gerente se identifica por GERENTE_CARGO_ID (ficticio en el entorno
//   aislado, = CARGO.GERENTE del escenario), ATESTADO por GERENTE_CARGO_NOMBRE;
//   el administrador por ADMIN_CARGO_ID; el Responsable UATH por su
//   constante. Renombrar un cargo no le quita la protección y un cargo con
//   nombre parecido no la adquiere.
// - Si la configuración falta, es inválida, no corresponde a un cargo
//   existente, repite identificadores, apunta a OTRO cargo existente o su
//   atestación es ambigua, el Responsable UATH NO administra cuentas (403,
//   sin efectos); el administrador no depende de ella.
// La configuración se lee en cada operación: las pruebas la alteran en el
// proceso y la restauran.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD } from "../../support/escenario-auth.js";
import { CARGO_IDS } from "../../../src/shared/constants/cargos.js";

const CLAVE_NUEVA = "Nueva#Ficticia2026";
const GERENTE_CONFIGURADO = process.env.GERENTE_CARGO_ID;
const ATESTACION_CONFIGURADA = process.env.GERENTE_CARGO_NOMBRE;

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
  afterEach(() => {
    process.env.GERENTE_CARGO_ID = GERENTE_CONFIGURADO;
    process.env.GERENTE_CARGO_NOMBRE = ATESTACION_CONFIGURADA;
  });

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
    assert.equal((await pedir("PATCH", `/api/firmantes/${ID.gerente.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA })).status, 403);
    assert.equal((await pedir("PUT", `/api/firmantes/${ID.gerente.id}`, t.responsable, { activo: false })).status, 403);
    assert.equal((await pedir("PATCH", `/api/servidores/${cuentas.gerente}/reset-password`, t.responsable, { password: CLAVE_NUEVA })).status, 403);
    assert.equal((await pedir("PUT", `/api/permisos/usuarios-servidor/${c.id}`, t.responsable, { activo: false })).status, 403);
    assert.deepEqual(await firmante(ID.gerente.id), f);
    assert.deepEqual(await cuenta(cuentas.gerente), c);
  }

  test("renombre LEGÍTIMO del cargo de Gerente: sigue protegido; el RESP queda denegado hasta reatestar y luego opera con normalidad", { skip: sinPg }, async () => {
    const { nombre } = await uno("SELECT nombre FROM core.cargo WHERE id = $1", [CARGO.GERENTE]);
    await e.sql("UPDATE core.cargo SET nombre = 'DIRECCION GENERAL FICTICIA' WHERE id = $1", [CARGO.GERENTE]);
    try {
      // Antes de reatestar: la atestación no corresponde → fallo seguro.
      await gerenteProtegido();
      const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA });
      assert.equal(r.status, 403);
      assert.match(r.json?.message ?? "", /no verificable/);
      // El administrador sí puede (y el efecto es real).
      const antes = await firmante(ID.gerente.id);
      assert.equal((await pedir("PATCH", `/api/firmantes/${ID.gerente.id}/reset-password`, t.admin, { password: CLAVE_NUEVA })).status, 200);
      assert.notEqual((await firmante(ID.gerente.id)).password_hash, antes.password_hash);
      await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.gerente.id, antes.password_hash]);

      // Reatestación institucional (solo configuración): la jerarquía vuelve a
      // ser verificable; el Gerente sigue protegido por su id y el RESP
      // administra cuentas inferiores.
      process.env.GERENTE_CARGO_NOMBRE = "  direccion   general ficticia ";
      const g = await pedir("PATCH", `/api/firmantes/${ID.gerente.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA });
      assert.equal(g.status, 403);
      assert.doesNotMatch(g.json?.message ?? "", /no verificable/, "denegado por jerarquía, no por configuración");
      await gerenteProtegido();
      const jefe = await firmante(ID.jefeArea.id);
      assert.equal((await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA })).status, 200);
      await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, jefe.password_hash]);
    } finally {
      await e.sql("UPDATE core.cargo SET nombre = $2 WHERE id = $1", [CARGO.GERENTE, nombre]);
    }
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
    const r = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA });
    assert.equal(r.status, 200, r.texto);
    assert.notEqual((await firmante(f.id)).password_hash, f.password_hash);
    // Y el Gerente real sigue protegido.
    await gerenteProtegido();
  });

  // [caso, GERENTE_CARGO_ID, GERENTE_CARGO_NOMBRE, preparación opcional (devuelve limpieza)]
  const SIN_CAMBIO = Symbol("sin-cambio");
  for (const [caso, valorId, valorNombre, preparar] of [
    ["GERENTE_CARGO_ID ausente", undefined, SIN_CAMBIO],
    ["GERENTE_CARGO_ID vacía", "", SIN_CAMBIO],
    ["GERENTE_CARGO_ID con formato inválido", "gerente-hospitalario", SIN_CAMBIO],
    ["GERENTE_CARGO_ID de un cargo inexistente", "00000000-0000-4000-8000-0000000fffff", SIN_CAMBIO],
    ["GERENTE_CARGO_ID repetida con el Responsable UATH", CARGO_IDS.RESPONSABLE_UATH, SIN_CAMBIO],
    ["GERENTE_CARGO_ID igual a un cargo de Asistente UATH", CARGO_IDS.ASISTENTE_UATH, SIN_CAMBIO],
    // O-01: id válido de OTRO cargo existente, con la atestación del Gerente.
    ["GERENTE_CARGO_ID válido pero de OTRO cargo existente (JEFE DE AREA)", CARGO.JEFE_AREA, SIN_CAMBIO],
    ["GERENTE_CARGO_NOMBRE (atestación) ausente", SIN_CAMBIO, undefined],
    ["GERENTE_CARGO_NOMBRE que no corresponde al cargo configurado", SIN_CAMBIO, "JEFE DE AREA"],
    ["atestación AMBIGUA (otro cargo con la misma denominación)", SIN_CAMBIO, SIN_CAMBIO, async () => {
      const otro = await uno(`INSERT INTO core.cargo (nombre, activo) VALUES (' gerente hospitalario  encargado', false) RETURNING id`);
      return () => e.sql("DELETE FROM core.cargo WHERE id = $1", [otro.id]);
    }],
  ]) {
    test(`${caso}: el Responsable UATH no administra cuentas (403, sin efectos); el administrador sí`, { skip: sinPg }, async () => {
      if (valorId === undefined) delete process.env.GERENTE_CARGO_ID;
      else if (valorId !== SIN_CAMBIO) process.env.GERENTE_CARGO_ID = valorId;
      if (valorNombre === undefined) delete process.env.GERENTE_CARGO_NOMBRE;
      else if (valorNombre !== SIN_CAMBIO) process.env.GERENTE_CARGO_NOMBRE = valorNombre;
      const limpiar = preparar ? await preparar() : null;
      try {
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
          ["PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, { password: CLAVE_NUEVA }],
          ["PUT", `/api/firmantes/${ID.jefeArea.id}`, { activo: false }],
          ["PATCH", `/api/servidores/${cuentas.jefeArea}/reset-password`, { password: CLAVE_NUEVA }],
          ["PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, { password: CLAVE_NUEVA }],
          ["PUT", `/api/permisos/usuarios-servidor/${c.id}`, { activo: false }],
          ["POST", "/api/auth/crear-cuentas-masivo", undefined],
        ]) {
          const r = await pedir(m, ruta, t.responsable, body);
          assert.equal(r.status, 403, `${m} ${ruta}: ${r.texto}`);
          assert.match(r.json?.message ?? "", /no verificable/);
        }
        // Altas de cuentas (cargo no privilegiado y jefe de área): también dependen de la jerarquía.
        const alta = await pedir("POST", "/api/firmantes/uath", t.responsable, { cedula: "9999999962", nombre: "ALTA FICTICIA", password: CLAVE_NUEVA, cargo: "JEFE DE AREA" });
        assert.equal(alta.status, 403, alta.texto);
        assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999962'")).rowCount, 0);
        const jefe = await pedir("POST", "/api/permisos/jefes-firmante", t.responsable, { cedula: "9999999964", nombre: "JEFE FICTICIO", password: CLAVE_NUEVA, unidad_organica_id: UNIDAD.LABORATORIO });
        assert.equal(jefe.status, 403, jefe.texto);
        assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999964'")).rowCount, 0);
        assert.deepEqual(await firmante(ID.jefeArea.id), f);
        assert.deepEqual(await cuenta(cuentas.jefeArea), c);
        assert.deepEqual(await cuenta(ID.servidor3.servidorId), sv3);
        assert.equal(await cuenta(sinCuenta.id), undefined, "la creación masiva no creó cuentas");

        // El Gerente real sigue protegido también aquí (directa y vinculada).
        await gerenteProtegido();

        // El administrador no depende de esa configuración.
        const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.admin, { password: CLAVE_NUEVA });
        assert.equal(r.status, 200, r.texto);
        await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, f.password_hash]);
      } finally {
        await limpiar?.();
      }
    });
  }

  test("con la configuración válida, el Responsable UATH administra cuentas inferiores (legítimo)", { skip: sinPg }, async () => {
    const f = await firmante(ID.jefeArea.id);
    const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA });
    assert.equal(r.status, 200, r.texto);
    assert.notEqual((await firmante(ID.jefeArea.id)).password_hash, f.password_hash);
    await e.sql("UPDATE core.firmante SET password_hash = $2, debe_cambiar_password = false WHERE id = $1", [ID.jefeArea.id, f.password_hash]);
  });
});
