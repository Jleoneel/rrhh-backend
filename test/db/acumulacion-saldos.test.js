// N-14: acumulación mensual de vacaciones. Recuperación de días con el backend
// apagado, dos instancias a la vez y meses más cortos que el día de ingreso.
import "../support/aislamiento.js";

import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { sinPg, prepararBd, conectar, RAIZ } from "../support/bd.js";

describe("N-14 — acumulación mensual de saldos", { skip: sinPg }, () => {
  let bd, c, pool, acumular;

  before(async () => {
    bd = await prepararBd();
    process.env.DATABASE_URL = bd.url;
    ({ pool } = await import("../../src/db.js"));
    ({ acumularSaldosPendientes: acumular } = await import("../../src/shared/jobs/acumularSaldos.job.js"));
    c = await conectar(bd.nombre);
  });
  after(async () => {
    await pool?.end();
    await c?.end();
    await bd?.eliminar();
  });
  beforeEach(async () => {
    await c.query(`TRUNCATE core.saldo_acumulacion, core.saldo_acumulacion_inicio, core.permiso_movimiento,
                   core.saldo_permiso, core.servidor CASCADE`);
  });

  const desde = (f) => c.query("INSERT INTO core.saldo_acumulacion_inicio (desde) VALUES ($1)", [f]);

  async function servidor({ ingreso, creado = "2025-01-01", totales = 100, usadas = 0, estado = "ACTIVO", activo = true, anual = null }) {
    const id = crypto.randomUUID();
    await c.query(
      `INSERT INTO core.servidor (id, numero_identificacion, nombres, estado_servidor, activo, fecha_ingreso, dias_vacacion_anual)
       VALUES ($1::uuid, left($1::text, 10), 'FICTICIO', $2, $3, $4, $5)`,
      [id, estado, activo, ingreso, anual],
    );
    await c.query(
      `INSERT INTO core.saldo_permiso (servidor_id, horas_totales, horas_usadas, created_at)
       VALUES ($1, $2, $3, ($4 || ' 12:00-05')::timestamptz)`,
      [id, totales, usadas, creado],
    );
    return id;
  }
  const total = async (id) =>
    Number((await c.query("SELECT horas_totales FROM core.saldo_permiso WHERE servidor_id = $1", [id])).rows[0].horas_totales);
  const meses = async (id) =>
    (await c.query(
      `SELECT to_char(fecha_corresponde, 'YYYY-MM-DD') || ' ' || resultado || ' ' || horas AS r
       FROM core.saldo_acumulacion WHERE servidor_id = $1 ORDER BY periodo`, [id])).rows.map((r) => r.r);
  const movimientos = async (id) =>
    (await c.query("SELECT horas, descripcion FROM core.permiso_movimiento WHERE servidor_id = $1 ORDER BY id", [id])).rows
      .map((r) => `${r.descripcion} = ${r.horas}`);

  test("el día que corresponde suma un mes, y repetirlo no vuelve a sumar", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: "2020-01-15" });
    await acumular({ hoy: "2026-01-14" });
    assert.equal(await total(id), 100);
    await acumular({ hoy: "2026-01-15" });
    await acumular({ hoy: "2026-01-15" });
    await acumular({ hoy: "2026-01-16" });
    assert.equal(await total(id), 120);
    assert.deepEqual(await movimientos(id), ["Acumulación mensual - 15/1/2026 = 20.00"]);
  });

  test("backend apagado: al volver recupera todos los meses perdidos", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: "2020-01-15" });
    const r = await acumular({ hoy: "2026-04-20" });
    assert.deepEqual(r, { meses: 4, servidores: 1, errores: 0 });
    assert.equal(await total(id), 180);
  });

  test("dos instancias a la vez: cada mes se suma una sola vez", async () => {
    await desde("2026-01-01");
    const ids = [];
    for (let i = 0; i < 8; i++) ids.push(await servidor({ ingreso: "2020-01-15" }));
    const r = await Promise.all([1, 2, 3, 4].map(() => acumular({ hoy: "2026-02-15" })));
    assert.equal(r.reduce((s, x) => s + x.meses, 0), 16);
    assert.ok(r.every((x) => x.errores === 0));
    for (const id of ids) assert.equal(await total(id), 140);
  });

  for (const [dia, esperado] of [
    ["29", ["2026-01-29", "2026-02-28", "2026-03-29", "2026-04-29"]],
    ["30", ["2026-01-30", "2026-02-28", "2026-03-30", "2026-04-30"]],
    ["31", ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]],
  ]) {
    test(`ingreso el día ${dia}: también acumula en los meses cortos`, async () => {
      await desde("2026-01-01");
      const id = await servidor({ ingreso: `2020-01-${dia}` });
      await acumular({ hoy: "2026-04-30" });
      assert.deepEqual(await meses(id), esperado.map((f) => `${f} ACUMULADO 20.00`));
    });
  }

  test("año bisiesto: ingreso el 31 acumula el 29 de febrero", async () => {
    await desde("2028-02-01");
    const id = await servidor({ ingreso: "2020-01-31" });
    await acumular({ hoy: "2028-02-28" });
    assert.equal(await total(id), 100);
    await acumular({ hoy: "2028-02-29" });
    assert.equal(await total(id), 120);
  });

  test("doce meses suman exactamente los días anuales, sea cual sea el día de ingreso", async () => {
    await desde("2026-01-01");
    const ids = [];
    for (const d of ["01", "15", "28", "29", "30", "31"]) ids.push(await servidor({ ingreso: `2020-01-${d}`, totales: 0 }));
    for (let m = 1; m <= 12; m++) await acumular({ hoy: `2026-${String(m).padStart(2, "0")}-28` });
    await acumular({ hoy: "2026-12-31" });
    for (const id of ids) assert.equal(await total(id), 240);
  });

  test("tope: suma solo hasta el máximo, el movimiento refleja lo sumado y el mes no se recupera después", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: "2020-01-15", totales: 470 });
    await acumular({ hoy: "2026-02-15" });
    assert.equal(await total(id), 480);
    assert.deepEqual(await movimientos(id), ["Acumulación mensual - 15/1/2026 = 10.00"]);
    await c.query("UPDATE core.saldo_permiso SET horas_usadas = 100 WHERE servidor_id = $1", [id]);
    await acumular({ hoy: "2026-02-20" });
    assert.equal(await total(id), 480);
    assert.deepEqual(await meses(id), ["2026-01-15 ACUMULADO 10.00", "2026-02-15 TOPE 0.00"]);
  });

  test("tope: a quien ya lo superaba no se le quita nada", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: "2020-01-15", totales: 600 });
    await acumular({ hoy: "2026-01-15" });
    assert.equal(await total(id), 600);
  });

  test("40 días anuales: 26,67 horas al mes y tope de 120 días", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: "2020-01-15", anual: 40, totales: 480 });
    await acumular({ hoy: "2026-01-15" });
    assert.equal(await total(id), 506.67);
  });

  test("inactivos: no acumulan, y al reactivarse no reciben los meses de la baja", async () => {
    await desde("2026-01-01");
    const baja = await servidor({ ingreso: "2020-01-15", activo: false });
    const estado = await servidor({ ingreso: "2020-01-15", estado: "INACTIVO" });
    await acumular({ hoy: "2026-02-15" });
    await c.query("UPDATE core.servidor SET activo = true, estado_servidor = 'ACTIVO'");
    await acumular({ hoy: "2026-03-15" });
    for (const id of [baja, estado]) assert.equal(await total(id), 120);
  });

  test("sin fecha de ingreso: no acumula, y registrarla después no acredita meses antiguos", async () => {
    await desde("2026-01-01");
    const id = await servidor({ ingreso: null });
    await acumular({ hoy: "2026-03-31" });
    await c.query("UPDATE core.servidor SET fecha_ingreso = '2020-01-10'");
    await acumular({ hoy: "2026-04-10" });
    assert.equal(await total(id), 120);
  });

  test("saldo creado o servidor ingresado a mitad de período: solo cuentan los meses posteriores", async () => {
    await desde("2026-01-01");
    const saldoNuevo = await servidor({ ingreso: "2020-01-15", creado: "2026-02-20" });
    const reciente = await servidor({ ingreso: "2026-02-10", totales: 0 });
    await acumular({ hoy: "2026-03-31" });
    assert.equal(await total(saldoNuevo), 120);
    assert.equal(await total(reciente), 20);
  });

  test("primera ejecución: no toca meses anteriores ni repite lo que sumó hoy el job antiguo", async () => {
    const viejo = await servidor({ ingreso: "2020-01-10" });
    const hoy = await servidor({ ingreso: "2020-01-20" });
    await c.query(
      `INSERT INTO core.permiso_movimiento (servidor_id, horas, tipo, descripcion)
       VALUES ($1, 20, 'AJUSTE', 'Acumulación mensual - 20/5/2026')`, [hoy]);
    await acumular({ hoy: "2026-05-20" });
    assert.equal(await total(viejo), 100);
    assert.equal(await total(hoy), 100);
    assert.deepEqual(await meses(hoy), ["2026-05-20 YA_ACUMULADO 0.00"]);
    await acumular({ hoy: "2026-06-20" });
    assert.equal(await total(viejo), 120);
    assert.equal(await total(hoy), 120);
  });

  test("el fallo de un servidor no impide acumular a los demás y se recupera después", async (t) => {
    await desde("2026-01-01");
    t.mock.method(console, "error", () => {});
    const malo = await servidor({ ingreso: "2020-01-15" });
    const bueno = await servidor({ ingreso: "2020-01-15" });
    await c.query(`CREATE FUNCTION core.prueba_falla() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN IF NEW.servidor_id = '${malo}' THEN RAISE EXCEPTION 'fallo ficticio'; END IF; RETURN NEW; END $$`);
    await c.query(`CREATE TRIGGER prueba_falla BEFORE INSERT ON core.permiso_movimiento
      FOR EACH ROW EXECUTE FUNCTION core.prueba_falla()`);
    const r = await acumular({ hoy: "2026-01-15" });
    await c.query("DROP FUNCTION core.prueba_falla() CASCADE");
    assert.deepEqual(r, { meses: 1, servidores: 1, errores: 1 });
    assert.equal(await total(bueno), 120);
    assert.deepEqual(await meses(malo), []);
    await acumular({ hoy: "2026-01-16" });
    assert.equal(await total(malo), 120);
  });

  test("consulta de meses faltantes: encuentra los perdidos y no modifica nada", async () => {
    const { rows: [f] } = await c.query(`SELECT
      to_char(m, 'FMMM/YYYY') AS mes, to_char(m - interval '1 month', 'YYYY-MM-DD') AS creado
      FROM date_trunc('month', now() AT TIME ZONE 'America/Guayaquil' - interval '3 months') m`);
    const id = await servidor({ ingreso: "2020-01-01", creado: f.creado });
    await c.query(
      `INSERT INTO core.permiso_movimiento (servidor_id, horas, tipo, descripcion, created_at)
       VALUES ($1, 20, 'AJUSTE', $2, date_trunc('month', now() AT TIME ZONE 'America/Guayaquil' - interval '3 months') + interval '12 hours')`,
      [id, `Acumulación mensual - 1/${f.mes}`]);
    const sql = fs.readFileSync(path.join(RAIZ, "db/consultas/acumulaciones_faltantes.sql"), "utf8");
    await c.query("BEGIN READ ONLY");
    const { rows } = await c.query(sql).finally(() => c.query("ROLLBACK"));
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].meses_sin_acumular), 3);
    assert.equal(Number(rows[0].dias_posibles), 7.5);
  });
});
