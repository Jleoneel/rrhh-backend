// Fixtures ficticios (Fase 02B): carga, carácter ficticio, restricciones y
// triggers del baseline, y la aplicación Express REAL contra la BD efímera
// (login por rol y una consulta autenticada).
//
// Esta prueba apunta DATABASE_URL a su propia base efímera ANTES de importar
// la aplicación. El guardián sigue activo: solo el socket validado está
// permitido.
import "../support/aislamiento.js";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { sinPg, prepararBd, conectar } from "../support/bd.js";
import { aislamiento } from "../support/aislamiento.js";
import { iniciarServidor, peticion } from "../support/http.js";

const CLAVE = "Ficticia#2026";
const ID = {
  admin: "00000000-0000-4000-8000-00000000f001",
  jefe: "00000000-0000-4000-8000-00000000f002",
  servidor1: "00000000-0000-4000-8000-000000005001",
  servidor2: "00000000-0000-4000-8000-000000005002",
  unidadEnfermeria: "00000000-0000-4000-8000-00000000d002",
  puestoVacante: "00000000-0000-4000-8000-0000000e0003",
  puestoOcupado: "00000000-0000-4000-8000-0000000e0001",
  tipoAccionA: "00000000-0000-4000-8000-00000000b001",
};

let bd = null;
let srv = null;
let pool = null;

before(async () => {
  if (sinPg) return;
  bd = await prepararBd({ fixtures: true });
  process.env.DATABASE_URL = bd.url;
  const { crearApp } = await import("../../src/app.js");
  ({ pool } = await import("../../src/db.js"));
  srv = await iniciarServidor(crearApp());
});

after(async () => {
  await srv?.cerrar();
  await pool?.end();
  await bd?.eliminar();
  assert.deepEqual(aislamiento.violaciones, [], "sin conexiones bloqueadas");
});

async function consulta(sql, params) {
  const c = await conectar(bd.nombre);
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}

const login = (cedula, password = CLAVE) =>
  peticion(srv.port, {
    method: "POST",
    path: "/api/auth/login",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cedula, password }),
  });

// --- Datos ficticios -------------------------------------------------------

test("fixtures: cargan los dominios principales", { skip: sinPg }, async () => {
  const { rows } = await consulta(`
    SELECT (SELECT count(*) FROM core.firmante)::int AS firmantes,
           (SELECT count(*) FROM core.servidor)::int AS servidores,
           (SELECT count(*) FROM core.usuario_servidor)::int AS usuarios,
           (SELECT count(*) FROM core.unidad_organica)::int AS unidades,
           (SELECT count(*) FROM core.puesto)::int AS puestos,
           (SELECT count(*) FROM core.asignacion_puesto)::int AS asignaciones,
           (SELECT count(*) FROM core.tipo_accion)::int AS tipos_accion,
           (SELECT count(*) FROM core.permiso_tipo)::int AS tipos_permiso,
           (SELECT count(*) FROM core.saldo_permiso)::int AS saldos,
           (SELECT count(*) FROM core.permiso_solicitud)::int AS permisos,
           (SELECT count(*) FROM core.vacacion_solicitud)::int AS vacaciones`);
  assert.deepEqual(rows[0], {
    firmantes: 4, servidores: 3, usuarios: 3, unidades: 2, puestos: 3, asignaciones: 2,
    tipos_accion: 2, tipos_permiso: 2, saldos: 2, permisos: 1, vacaciones: 1,
  });
});

test("fixtures: todo es ficticio (cédulas 99…, correos .test, sin certificados)", { skip: sinPg }, async () => {
  const { rows } = await consulta(`
    SELECT numero_identificacion AS ced, email, p12_path FROM core.firmante
    UNION ALL SELECT numero_identificacion, email, p12_path FROM core.servidor`);
  for (const r of rows) {
    assert.match(r.ced, /^99\d{8}$/);
    assert.match(r.email, /@sith\.test$/);
    assert.equal(r.p12_path, null);
  }
  const { rows: cfg } = await consulta("SELECT email_notificacion_permisos, email_notificacion_vacaciones FROM core.configuracion_notificaciones");
  assert.match(cfg[0].email_notificacion_permisos, /@sith\.test$/);
});

// --- Restricciones y triggers del baseline ----------------------------------

async function rechazo(sql, params, codigo) {
  await assert.rejects(consulta(sql, params), (e) => e.code === codigo, `se esperaba SQLSTATE ${codigo}`);
}

test("restricciones: CHECK, UNIQUE parcial, FK y auto-referencia", { skip: sinPg }, async () => {
  await rechazo("UPDATE core.asignacion_puesto SET estado = 'OTRO' WHERE servidor_id = $1", [ID.servidor1], "23514");
  await rechazo(
    "INSERT INTO core.asignacion_puesto (puesto_id, servidor_id, estado) VALUES ($1, $2, 'ACTIVA')",
    [ID.puestoVacante, ID.servidor1],
    "23505",
  );
  await rechazo(
    "INSERT INTO core.asignacion_puesto (puesto_id, servidor_id) VALUES ($1, '00000000-0000-4000-8000-0000000fffff')",
    [ID.puestoVacante],
    "23503",
  );
  await rechazo("UPDATE core.unidad_organica SET unidad_padre_id = id WHERE id = $1", [ID.unidadEnfermeria], "23514");
  await rechazo("UPDATE core.vacacion_solicitud SET estado = 'INVENTADO'", [], "23514");
  await rechazo("INSERT INTO core.saldo_permiso (servidor_id) VALUES ($1)", [ID.servidor1], "23505");
});

test("trigger fn_set_numero_elaboracion: numera y codifica la acción de personal", { skip: sinPg }, async () => {
  const { rows } = await consulta(
    `INSERT INTO core.accion_personal (tipo_accion_id, servidor_id, puesto_id)
     VALUES ($1, $2, $3) RETURNING numero_elaboracion, codigo_elaboracion`,
    [ID.tipoAccionA, ID.servidor1, ID.puestoOcupado],
  );
  const anio = new Date().getFullYear();
  assert.ok(rows[0].numero_elaboracion > 0);
  assert.equal(rows[0].codigo_elaboracion, `UATH-HPVCB-${anio}-${String(rows[0].numero_elaboracion).padStart(3, "0")}`);
});

test("trigger set_updated_at: actualiza updated_at en saldo_permiso", { skip: sinPg }, async () => {
  const antes = (await consulta("SELECT updated_at FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor2])).rows[0].updated_at;
  await new Promise((r) => setTimeout(r, 20));
  const { rows } = await consulta(
    "UPDATE core.saldo_permiso SET horas_usadas = horas_usadas + 1 WHERE servidor_id = $1 RETURNING updated_at",
    [ID.servidor2],
  );
  assert.ok(rows[0].updated_at > antes);
});

// --- Aplicación real contra la BD efímera -------------------------------------

test("app real: login del administrador UATH ficticio (es_admin)", { skip: sinPg }, async () => {
  const r = await login("9999999901");
  assert.equal(r.status, 200, r.texto);
  assert.equal(r.json.firmante.tipo_usuario, "FIRMANTE");
  assert.equal(r.json.firmante.es_admin, true);
  assert.equal(r.json.firmante.id, ID.admin);
  assert.ok(r.json.token);
});

test("app real: login del jefe ficticio (es_jefe por unidad a cargo)", { skip: sinPg }, async () => {
  const r = await login("9999999902");
  assert.equal(r.status, 200, r.texto);
  assert.equal(r.json.firmante.es_admin, false);
  assert.equal(r.json.firmante.es_jefe, true);
});

test("app real: login de servidor con unidad y puesto asignados", { skip: sinPg }, async () => {
  const r = await login("9999999911");
  assert.equal(r.status, 200, r.texto);
  assert.equal(r.json.firmante.tipo_usuario, "SERVIDOR");
  assert.equal(r.json.firmante.unidad_organica_id, ID.unidadEnfermeria);
  assert.equal(r.json.firmante.cargo_nombre, "ENFERMERO (FICTICIO)");
  // 01B.4C (P4-09, Q-C2 A): la cuenta ficticia 9999999912 debe cambiar su
  // clave y no tiene credencial temporal vigente (anterior a 01B.4C): con la
  // clave correcta, no hay sesión y se pide una credencial nueva a la UATH.
  const pendiente = await login("9999999912");
  assert.equal(pendiente.status, 403);
  assert.equal(pendiente.json.codigo, "CREDENCIAL_TEMPORAL_CADUCADA");
  assert.equal(pendiente.json.token, undefined);
});

test("app real: rechazos de login (clave errónea, inactivo, baja, inexistente)", { skip: sinPg }, async () => {
  assert.equal((await login("9999999903", "otra")).status, 401);
  assert.equal((await login("9999999904")).status, 403);
  const baja = await login("9999999913");
  assert.equal(baja.status, 403);
  assert.match(baja.json.message, /dado de baja/);
  assert.equal((await login("9999999999")).status, 401);
});

test("app real: consulta autenticada devuelve los catálogos ficticios", { skip: sinPg }, async () => {
  const { json } = await login("9999999901");
  const r = await peticion(srv.port, { path: "/api/tipos-accion", headers: { Authorization: `Bearer ${json.token}` } });
  assert.equal(r.status, 200, r.texto);
  assert.deepEqual(r.json.map((t) => t.nombre), ["TIPO DE ACCION FICTICIO A", "TIPO DE ACCION FICTICIO B"]);
});
