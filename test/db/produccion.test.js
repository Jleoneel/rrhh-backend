// db/produccion.js: lo que se ejecuta en el servidor al desplegar. Se prueba
// sobre una base desechable que solo tiene el esquema anterior (baseline).
import "../support/aislamiento.js";

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sinPg, conectar, crearBd, eliminarBd, migrar } from "../support/bd.js";
import { leerMigraciones } from "../../db/migrar.js";
import { marcarRolesCargo } from "../../src/shared/autorizacion/rolesCargo.js";
import { MARCAS, pendientes, aplicar, problemasConfiguracion } from "../../db/produccion.js";

const VERSIONES = leerMigraciones().map((m) => m.version).filter((v) => v !== "0000");
// El baseline ya trae las tablas de biométricos: ahí 0009 no está pendiente.
const TODAS = VERSIONES.filter((v) => v !== "0009");

test("produccion: toda migración tiene su marca", () => {
  assert.deepEqual(Object.keys(MARCAS).sort(), VERSIONES);
});

describe("produccion: base con el esquema anterior", () => {
  let nombre, c, vacio;
  beforeEach(async () => {
    if (sinPg) return;
    nombre = await crearBd();
    vacio = fs.mkdtempSync(path.join(os.tmpdir(), "sith-mig-"));
    await migrar(nombre, { dirMigraciones: vacio });
    c = await conectar(nombre);
  });
  afterEach(async () => {
    if (sinPg) return;
    await c?.end();
    fs.rmSync(vacio, { recursive: true, force: true });
    await eliminarBd(nombre);
  });
  const versiones = async () => (await pendientes(c)).map((m) => m.version);

  test("detecta las pendientes sin tocar nada, las aplica y no las repite", { skip: sinPg }, async () => {
    assert.deepEqual(await versiones(), TODAS);
    assert.deepEqual(await versiones(), TODAS, "consultar no aplica");
    assert.deepEqual(await aplicar(c), TODAS);
    assert.deepEqual(await versiones(), []);
    assert.deepEqual(await aplicar(c), []);
  });

  test("omite 0005 si la columna ya se creó a mano con el script de sql/", { skip: sinPg }, async () => {
    await c.query(`ALTER TABLE core.unidad_organica ADD COLUMN notificar_aprobaciones boolean NOT NULL DEFAULT true`);
    assert.deepEqual(await aplicar(c), TODAS.filter((v) => v !== "0005"));
  });

  test("se detiene si esa columna tiene otra definición", { skip: sinPg }, async () => {
    await c.query(`ALTER TABLE core.unidad_organica ADD COLUMN notificar_aprobaciones text`);
    await assert.rejects(aplicar(c), /otra definición/);
    await c.query(`ALTER TABLE core.unidad_organica DROP COLUMN notificar_aprobaciones`);
    assert.deepEqual(await versiones(), TODAS);
  });

  test("si una falla, no queda ninguna aplicada", { skip: sinPg }, async () => {
    // Choca con la penúltima: las anteriores ya se habrían ejecutado.
    await c.query(`ALTER TABLE core.auditoria ADD CONSTRAINT ck_auditoria_actor CHECK (true)`);
    await assert.rejects(aplicar(c), /^Error: 0007_auditoria_acciones: /);
    assert.deepEqual(await versiones(), TODAS);
  });

  test("0009 está pendiente si falta alguna tabla de biométricos", { skip: sinPg }, async () => {
    await c.query(`DROP TABLE core.biometrico_comando`);
    assert.deepEqual(await aplicar(c), VERSIONES);
    assert.deepEqual(await versiones(), []);
  });

  const cargo = async (nombre, activo = true) =>
    (await c.query(`INSERT INTO core.cargo (nombre, activo) VALUES ($1, $2) RETURNING id`, [nombre, activo])).rows[0].id;
  const roles = async () => Object.fromEntries(
    (await c.query(`SELECT rol_sistema, id FROM core.cargo WHERE rol_sistema IS NOT NULL`)).rows.map((r) => [r.rol_sistema, r.id]));

  test("marca los roles por el nombre que ya usaba el sistema; no elige si hay duda", { skip: sinPg }, async () => {
    const jefe = await cargo("JEFE DE AREA");
    await cargo("Gerente Hospitalario Encargado", false);
    const gerente = await cargo("GERENTE HOSPITALARIO ENCARGADO");
    await cargo("ADMINISTRADOR DEL SISTEMA");
    await cargo("Administrador del Sistema");
    await aplicar(c);
    assert.deepEqual(await roles(), { JEFE_AREA: jefe, GERENTE: gerente });
    const p = await problemasConfiguracion(c, { JWT_SECRET: "x", FRONTEND_URL: "x", SMTP_HOST: "x" });
    assert.ok(p.includes("ningún cargo tiene el rol ADMINISTRADOR"), p.join());
  });

  test("aprovecha los identificadores del .env anterior y respeta lo ya marcado", { skip: sinPg }, async () => {
    const titular = await cargo("GERENTE TITULAR FICTICIO");
    const encargado = await cargo("GERENTE HOSPITALARIO ENCARGADO");
    const admin = await cargo("SOPORTE FICTICIO");
    await aplicar(c);
    await c.query(`UPDATE core.cargo SET rol_sistema = NULL`);
    await c.query("BEGIN");
    await marcarRolesCargo(c, { GERENTE_CARGO_ID: ` ${titular.toUpperCase()} `, ADMIN_CARGO_ID: admin });
    await c.query("COMMIT");
    assert.deepEqual(await roles(), { GERENTE: titular, ADMINISTRADOR: admin });
    await c.query("BEGIN");
    await marcarRolesCargo(c, { GERENTE_CARGO_ID: encargado });
    await c.query("COMMIT");
    assert.equal((await roles()).GERENTE, titular);
  });

  test("rechaza una base que no es la de SITH", { skip: sinPg }, async () => {
    await c.query(`DROP TABLE core.accion_personal CASCADE`);
    await assert.rejects(pendientes(c), /no es la de SITH/);
  });

  test("avisa de la configuración que falta, sin mostrar valores", { skip: sinPg }, async () => {
    const p = (await problemasConfiguracion(c, { JWT_SECRET: "valor-ficticio", FRONTEND_URL: " " })).join("\n");
    assert.match(p, /FRONTEND_URL no está definida/);
    assert.match(p, /SMTP_HOST no está definida: no se enviará ningún correo/);
    assert.doesNotMatch(p, /JWT_SECRET|valor-ficticio/);
  });
});
