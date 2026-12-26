// Biométricos: control del receptor /iclock, comandos a los relojes y asistencia.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID } from "../../support/escenario-auth.js";

const RELOJ = "192.0.2.10";

describe("relojes", () => {
  let e, admin;
  before(async () => {
    if (sinPg) return;
    process.env.BIOMETRICO_REDES = "192.0.2.0/24";
    e = await iniciarEscenario();
    admin = await e.sesion(ID.admin);
  });
  after(async () => {
    delete process.env.BIOMETRICO_REDES;
    await e?.cerrar();
  });

  // La prueba entra por loopback, como nginx: X-Real-IP es la IP del reloj.
  const reloj = async (metodo, ruta, body, ip = RELOJ) => {
    const r = await fetch(`http://127.0.0.1:${e.port}/iclock/${ruta}`, { method: metodo, headers: { "x-real-ip": ip, "content-type": "text/plain" }, body });
    return { status: r.status, texto: await r.text() };
  };
  const autorizar = async (sn, autorizado = true) => {
    const { json } = await e.pedir("GET", "/api/biometricos/dispositivos", { token: admin });
    const d = json.find((x) => x.numero_serie === sn);
    const r = await e.pedir("PUT", `/api/biometricos/dispositivos/${d.id}`, { token: admin, body: { nombre: sn, autorizado } });
    assert.equal(r.status, 200);
    return d.id;
  };
  const activar = (activo) => e.pedir("PATCH", `/api/servidores/${ID.servidor3.servidorId}/activo`, { token: admin, body: { activo } });
  const comandos = async () => (await e.sql(`SELECT id::int, dispositivo_id, estado FROM core.biometrico_comando ORDER BY id`)).rows;
  const marca = (hora) => `${ID.servidor3.cedula}\t2026-12-21 ${hora}\t255\t15\t0`;

  test("otra red: 403 y no se registra el equipo", { skip: sinPg }, async () => {
    assert.equal((await reloj("GET", "cdata?SN=AJENO&options=all", undefined, "203.0.113.5")).status, 403);
    assert.equal((await e.sql(`SELECT 1 FROM core.biometrico_dispositivo`)).rowCount, 0);
  });

  test("equipo sin autorizar: se registra, pero sus marcaciones se rechazan", { skip: sinPg }, async () => {
    assert.match((await reloj("GET", "cdata?SN=R1&options=all")).texto, /GET OPTION FROM: R1/);
    assert.equal((await reloj("POST", "cdata?SN=R1&table=ATTLOG", marca("08:20:00"))).status, 403);
    assert.equal((await e.sql(`SELECT 1 FROM core.biometrico_marcacion`)).rowCount, 0);
    assert.equal((await reloj("GET", "cdata?SN=R%201;x")).status, 400);
  });

  test("autorizado: guarda, no duplica, asocia por cédula y calcula la asistencia", { skip: sinPg }, async () => {
    await autorizar("R1");
    const lote = [marca("08:20:00"), marca("16:30:00"), "basura", "9 9\t2026-12-21 08:00:00"].join("\r\n");
    for (let i = 0; i < 2; i++) assert.deepEqual(await reloj("POST", "cdata?SN=R1&table=ATTLOG", lote), { status: 200, texto: "OK" });
    assert.equal((await e.sql(`SELECT 1 FROM core.biometrico_marcacion`)).rowCount, 2);
    const { rows: [r] } = await e.sql(`SELECT p.regimen_laboral_id AS id FROM core.asignacion_puesto a JOIN core.puesto p ON p.id = a.puesto_id WHERE a.servidor_id = $1`, [ID.servidor3.servidorId]);
    const inicial = await e.pedir("GET", "/api/biometricos/horario", { token: admin });
    assert.deepEqual([inicial.status, inicial.json.hora_salida, inicial.json.almuerzo_min], [200, "16:30", 30]);
    const horario = { hora_entrada: "08:00", hora_salida: "16:30", tolerancia_min: 10, margen_duplicado_min: 2, dias_laborables: [1, 2, 3, 4, 5], regimen_laboral_id: r.id, almuerzo_min: 30, almuerzo_max_min: 90, almuerzo_desde: "11:00", almuerzo_hasta: "15:00" };
    assert.equal((await e.pedir("PUT", "/api/biometricos/horario", { token: admin, body: horario })).status, 200);
    assert.equal((await e.pedir("GET", "/api/biometricos/horario", { token: admin })).json.hora_entrada, "08:00");
    const { json } = await e.pedir("GET", "/api/biometricos/asistencia?desde=2026-12-21&hasta=2026-12-21", { token: admin });
    assert.equal(json.data.length, 1);
    const [d] = json.data;
    assert.deepEqual([d.entrada, d.salida, d.atraso_min, d.minutos_trabajados, d.estado], ["08:20", "16:30", 20, 460, "COMPLETA"]);
    for (const ruta of ["panel", "marcaciones", "asistencia/exportar", "marcaciones/exportar", "usuarios", "comandos"]) {
      assert.equal((await e.pedir("GET", `/api/biometricos/${ruta}?desde=2026-12-21&hasta=2026-12-21`, { token: admin })).status, 200, ruta);
    }
  });

  test("solo UATH y Administrador consultan", { skip: sinPg }, async () => {
    for (const [quien, status] of [["asistente", 200], ["responsable", 200], ["jefeArea", 403], ["gerente", 403], ["servidor1", 403]]) {
      assert.equal((await e.pedir("GET", "/api/biometricos/marcaciones", { token: await e.sesion(ID[quien]) })).status, status, quien);
    }
    assert.equal((await e.pedir("GET", "/api/biometricos/marcaciones")).status, 401);
  });

  test("baja: el borrado solo lo recibe y confirma su reloj, si está autorizado", { skip: sinPg }, async () => {
    assert.equal((await activar(false)).status, 200);
    let [c] = await comandos();
    assert.equal(c.estado, "PENDIENTE");
    await reloj("GET", "cdata?SN=R2");
    await autorizar("R2");
    assert.equal((await reloj("GET", "getrequest?SN=R2")).texto, "OK");
    await autorizar("R1", false);
    assert.equal((await reloj("GET", "getrequest?SN=R1")).texto, "OK");
    await autorizar("R1");
    const entregas = await Promise.all([reloj("GET", "getrequest?SN=R1"), reloj("GET", "getrequest?SN=R1")]);
    assert.deepEqual(entregas.map((x) => x.texto).sort(), [`C:${c.id}:DATA DELETE USERINFO PIN=${ID.servidor3.cedula}`, "OK"].sort());
    await reloj("POST", "devicecmd?SN=R2", `ID=${c.id}&Return=0&CMD=DATA`);
    [c] = await comandos();
    assert.equal(c.estado, "ENVIADO");
    await reloj("POST", "devicecmd?SN=R1", `ID=${c.id}&Return=0&CMD=DATA`);
    [c] = await comandos();
    assert.equal(c.estado, "CONFIRMADO");
  });

  test("reactivar anula el borrado que el reloj todavía no recogió", { skip: sinPg }, async () => {
    await activar(true);
    await activar(false);
    assert.equal((await comandos()).length, 2);
    assert.equal((await activar(true)).status, 200);
    assert.deepEqual((await comandos()).map((c) => c.estado), ["CONFIRMADO"]);
  });
});

test("sin BIOMETRICO_REDES el receptor responde 404", { skip: sinPg }, async () => {
  const { crearApp } = await import("../../../src/app.js");
  const srv = crearApp().listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${srv.address().port}/iclock/cdata?SN=R1`)).status, 404);
  } finally {
    srv.close();
  }
});

test("BIOMETRICO_REDES: vacía apaga; IP y CIDR; un valor malo impide arrancar", async () => {
  const { redesPermitidas } = await import("../../../src/modules/biometricos/adms.routes.js");
  assert.equal(redesPermitidas(""), null);
  const f = redesPermitidas("192.0.2.10, 198.51.100.0/24");
  assert.deepEqual(["192.0.2.10", "::ffff:198.51.100.7", "192.0.2.11", "no-ip", ""].map(f), [true, true, false, false, false]);
  for (const malo of ["192.0.2", "192.0.2.0/33", "192.0.2.0/0", "192.0.2.0/8/8", "reloj"]) assert.throws(() => redesPermitidas(malo), malo);
});
