// 02C.1 — Regresión LEGÍTIMA de autenticación (login y JWT) sobre la
// aplicación real y el PostgreSQL efímero. Solo afirma comportamiento que
// es correcto por sí mismo; el comportamiento vulnerable se caracteriza en
// test/auth/vulnerabilidades/ (ver decisions/authorization-matrix.md).
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD, CLAVE } from "../../support/escenario-auth.js";

const RUTA_AUTENTICADA = "/api/tipos-accion"; // solo requireAuth

describe("02C.1 autenticación — regresión", () => {
  let e;
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
  });
  after(async () => { await e?.cerrar(); });

  // ── Login de firmantes ───────────────────────────────────────────────
  test("login de firmante válido: 200, token FIRMANTE con cargo de la BD y vigencia de 8 h", { skip: sinPg }, async () => {
    const r = await e.login(ID.asistente);
    assert.equal(r.status, 200);
    assert.equal(r.claims.sub, ID.asistente.id);
    assert.equal(r.claims.tipo_usuario, "FIRMANTE");
    assert.equal(r.claims.cargo_id, CARGO.ASISTENTE_UATH);
    assert.equal(r.claims.es_admin, false);
    assert.equal(r.claims.es_jefe, false);
    assert.equal(r.claims.exp - r.claims.iat, 8 * 3600);
    assert.equal(r.json.firmante.tipo_usuario, "FIRMANTE");
    assert.doesNotMatch(r.texto, /password_hash|\$2[aby]\$/, "la respuesta no expone hashes");
  });

  test("es_admin solo para el cargo ADMIN_CARGO_ID", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.admin)).claims.es_admin, true);
    assert.equal((await e.login(ID.responsable)).claims.es_admin, false);
  });

  test("es_jefe refleja la jefatura (jefe o jefe superior) de alguna unidad", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.director)).claims.es_jefe, true);
    assert.equal((await e.login(ID.gerente)).claims.es_jefe, true); // jefe superior de LABORATORIO
    assert.equal((await e.login(ID.auxiliar)).claims.es_jefe, false);
  });

  test("debe_cambiar_password se informa al cliente", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.analistaFixture)).json.firmante.debe_cambiar_password, true);
    assert.equal((await e.login(ID.servidor2)).json.firmante.debe_cambiar_password, true);
    assert.equal((await e.login(ID.asistente)).json.firmante.debe_cambiar_password, false);
  });

  test("contraseña incorrecta: 401 y sin token", { skip: sinPg }, async () => {
    const r = await e.login(ID.responsable, "Incorrecta#2026");
    assert.equal(r.status, 401);
    assert.equal(r.token, undefined);
  });

  test("firmante inactivo con contraseña correcta: 403 y sin token", { skip: sinPg }, async () => {
    const r = await e.login(ID.firmanteInactivo);
    assert.equal(r.status, 403);
    assert.equal(r.token, undefined);
  });

  // ── Login de servidores ──────────────────────────────────────────────
  test("login de servidor válido: token SERVIDOR con servidor_id y unidad, sin cargo ni admin", { skip: sinPg }, async () => {
    const r = await e.login(ID.servidor1);
    assert.equal(r.status, 200);
    assert.equal(r.claims.tipo_usuario, "SERVIDOR");
    assert.equal(r.claims.servidor_id, ID.servidor1.servidorId);
    assert.equal(r.claims.unidad_organica_id, UNIDAD.ENFERMERIA);
    assert.equal(r.claims.es_admin, false);
    assert.equal(r.claims.cargo_id, undefined);
    assert.equal(r.claims.exp - r.claims.iat, 8 * 3600);
  });

  test("cuenta de servidor inactiva: 403 y sin token", { skip: sinPg }, async () => {
    const r = await e.login(ID.servidorCuentaInactiva);
    assert.equal(r.status, 403);
    assert.equal(r.token, undefined);
  });

  test("servidor dado de baja (cuenta activa): 403 y sin token", { skip: sinPg }, async () => {
    const r = await e.login(ID.servidorBaja);
    assert.equal(r.status, 403);
    assert.equal(r.token, undefined);
  });

  test("faltan cédula o contraseña: 400", { skip: sinPg }, async () => {
    assert.equal((await e.pedir("POST", "/api/auth/login", { body: { cedula: ID.asistente.cedula } })).status, 400);
    assert.equal((await e.pedir("POST", "/api/auth/login", { body: { password: CLAVE } })).status, 400);
  });

  test("cédula inexistente: sin token (el 404 actual se documenta como SEC-11)", { skip: sinPg }, async () => {
    const r = await e.login("9999999999");
    assert.notEqual(r.status, 200);
    assert.equal(r.token, undefined);
  });

  test("límite por cédula: tras 5 fallos, el 6.º intento se rechaza con 429 aunque la clave sea correcta", { skip: sinPg }, async () => {
    for (let i = 0; i < 5; i++) assert.equal((await e.login(ID.servidor3, `Mala#${i}`)).status, 401);
    const r = await e.login(ID.servidor3);
    assert.equal(r.status, 429);
    assert.equal(r.token, undefined);
  });

  // ── Validación del JWT ───────────────────────────────────────────────
  test("sin token: 401", { skip: sinPg }, async () => {
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA)).status, 401);
  });

  test("token válido: acceso a una ruta autenticada", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.servidor1);
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA, { token })).status, 200);
  });

  test("token firmado con otro secreto: 401", { skip: sinPg }, async () => {
    const falso = jwt.sign({ sub: ID.admin.id, es_admin: true, tipo_usuario: "FIRMANTE" }, "otro-secreto-ficticio");
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA, { token: falso })).status, 401);
  });

  test("token con alg=none: 401", { skip: sinPg }, async () => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const ahora = Math.floor(Date.now() / 1000);
    const sinFirma = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: ID.admin.id, es_admin: true, tipo_usuario: "FIRMANTE", iat: ahora, exp: ahora + 300 })}.`;
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA, { token: sinFirma })).status, 401);
  });

  test("token caducado: 401", { skip: sinPg }, async () => {
    const caducado = jwt.sign(
      { sub: ID.asistente.id, tipo_usuario: "FIRMANTE", exp: Math.floor(Date.now() / 1000) - 60 },
      process.env.JWT_SECRET,
    );
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA, { token: caducado })).status, 401);
  });

  test("payload alterado tras la firma (es_admin=true): 401", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.jefeArea);
    const [cab, cuerpo, firma] = token.split(".");
    const datos = JSON.parse(Buffer.from(cuerpo, "base64url").toString());
    datos.es_admin = true;
    const alterado = [cab, Buffer.from(JSON.stringify(datos)).toString("base64url"), firma].join(".");
    assert.equal((await e.pedir("GET", "/api/auditoria", { token: alterado })).status, 401);
  });

  test("esquema distinto de Bearer: 401", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.servidor1);
    const r = await e.pedir("GET", RUTA_AUTENTICADA, { headers: { authorization: `Basic ${token}` } });
    assert.equal(r.status, 401);
  });

  // ── Cambio de contraseña propia ──────────────────────────────────────
  test("cambiar-password: exige la contraseña actual y longitud mínima; afecta solo a la cuenta de la sesión", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.auxiliar);
    const cambiar = (body) => e.pedir("PUT", "/api/auth/cambiar-password", { token, body });
    assert.equal((await cambiar({ passwordActual: "Incorrecta#1", passwordNueva: "NuevaFicticia#1" })).status, 401);
    assert.equal((await cambiar({ passwordActual: CLAVE, passwordNueva: "corta" })).status, 400);
    assert.equal((await cambiar({ passwordActual: CLAVE, passwordNueva: "NuevaFicticia#1" })).status, 200);
    assert.equal((await e.login(ID.auxiliar)).status, 401, "la clave anterior deja de valer");
    assert.equal((await e.login(ID.auxiliar, "NuevaFicticia#1")).status, 200);
    assert.equal((await e.login(ID.asistente)).status, 200, "otra cuenta no cambia");
  });

  test("cambiar-password de servidor: actualiza usuario_servidor y desactiva debe_cambiar_password", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.servidor2);
    const r = await e.pedir("PUT", "/api/auth/cambiar-password", {
      token,
      body: { passwordActual: CLAVE, passwordNueva: "NuevaFicticia#2" },
    });
    assert.equal(r.status, 200);
    const l = await e.login(ID.servidor2, "NuevaFicticia#2");
    assert.equal(l.status, 200);
    assert.equal(l.json.firmante.debe_cambiar_password, false);
  });
});
