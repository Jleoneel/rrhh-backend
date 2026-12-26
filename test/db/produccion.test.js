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
import { MARCAS, pendientes, aplicar, problemasConfiguracion } from "../../db/produccion.js";

const VERSIONES = leerMigraciones().map((m) => m.version).filter((v) => v !== "0000");
// El baseline ya trae las tablas de biométricos: ahí 0008 no está pendiente.
const TODAS = VERSIONES.filter((v) => v !== "0008");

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
    // Choca con la última: las anteriores ya se habrían ejecutado.
    await c.query(`ALTER TABLE core.auditoria ADD CONSTRAINT ck_auditoria_actor CHECK (true)`);
    await assert.rejects(aplicar(c), /^Error: 0007_auditoria_acciones: /);
    assert.deepEqual(await versiones(), TODAS);
  });

  test("0008 está pendiente si falta alguna tabla de biométricos", { skip: sinPg }, async () => {
    await c.query(`DROP TABLE core.biometrico_comando`);
    assert.deepEqual(await aplicar(c), VERSIONES);
    assert.deepEqual(await versiones(), []);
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
