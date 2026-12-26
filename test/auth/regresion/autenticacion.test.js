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
  // 01B.3: el token solo identifica la sesión (sub, tipo, sid); cargo,
  // administrador y jefatura se informan en el cuerpo y se recalculan con la
  // BD en cada petición. Vigencia absoluta de 8 h (T2), fijada por la sesión.
  const vigencia8h = (claims) => assert.ok(Math.abs(claims.exp - claims.iat - 8 * 3600) <= 2, `exp-iat=${claims.exp - claims.iat}`);
  const sinPrivilegiosEnToken = (claims) => {
    for (const k of ["cargo_id", "es_admin", "es_jefe", "unidad_organica_id", "nombre"]) assert.equal(claims[k], undefined, k);
  };

  test("login de firmante válido: 200, sesión FIRMANTE con cargo de la BD y vigencia de 8 h", { skip: sinPg }, async () => {
    const r = await e.login(ID.asistente);
    assert.equal(r.status, 200);
    assert.equal(r.claims.sub, ID.asistente.id);
    assert.equal(r.claims.tipo_usuario, "FIRMANTE");
    assert.match(r.claims.sid, /^[0-9a-f-]{36}$/);
    sinPrivilegiosEnToken(r.claims);
    vigencia8h(r.claims);
    assert.equal(r.json.firmante.cargo_id, CARGO.ASISTENTE_UATH);
    assert.equal(r.json.firmante.es_admin, false);
    assert.equal(r.json.firmante.es_jefe, false);
    assert.equal(r.json.firmante.tipo_usuario, "FIRMANTE");
    const ses = (await e.sql("SELECT tipo_usuario, firmante_id, expira_en - creada_en AS vigencia FROM core.sesion WHERE id = $1", [r.claims.sid])).rows[0];
    assert.equal(ses.tipo_usuario, "FIRMANTE");
    assert.equal(ses.firmante_id, ID.asistente.id);
    assert.equal(ses.vigencia.hours, 8);
    assert.doesNotMatch(r.texto, /password_hash|\$2[aby]\$/, "la respuesta no expone hashes");
  });

  test("es_admin solo para el cargo ADMIN_CARGO_ID", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.admin)).json.firmante.es_admin, true);
    assert.equal((await e.login(ID.responsable)).json.firmante.es_admin, false);
  });

  test("es_jefe refleja la jefatura (jefe o jefe superior) de alguna unidad", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.director)).json.firmante.es_jefe, true);
    assert.equal((await e.login(ID.gerente)).json.firmante.es_jefe, true); // jefe superior de LABORATORIO
    assert.equal((await e.login(ID.auxiliar)).json.firmante.es_jefe, false);
  });

  // 01B.4C (I-03): servidor2 es una cuenta activa en el escenario; el caso de
  // un servidor con credencial temporal vigente está en regresion/credenciales.
  test("debe_cambiar_password se informa al cliente", { skip: sinPg }, async () => {
    assert.equal((await e.login(ID.analistaFixture)).json.firmante.debe_cambiar_password, true);
    assert.equal((await e.login(ID.servidor2)).json.firmante.debe_cambiar_password, false);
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
  test("login de servidor válido: sesión SERVIDOR con servidor_id y unidad, sin cargo ni admin", { skip: sinPg }, async () => {
    const r = await e.login(ID.servidor1);
    assert.equal(r.status, 200);
    assert.equal(r.claims.tipo_usuario, "SERVIDOR");
    assert.equal(r.claims.servidor_id, ID.servidor1.servidorId);
    assert.match(r.claims.sid, /^[0-9a-f-]{36}$/);
    sinPrivilegiosEnToken(r.claims);
    vigencia8h(r.claims);
    assert.equal(r.json.firmante.unidad_organica_id, UNIDAD.ENFERMERIA);
    assert.equal(r.json.firmante.es_admin, false);
    assert.equal(r.json.firmante.cargo_id, null);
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

  test("N-10: sin contraseña correcta, la respuesta no revela si la cuenta existe ni su estado", { skip: sinPg }, async () => {
    const respuestas = [];
    for (const quien of ["9999999999", ID.responsable, ID.servidor1, ID.firmanteInactivo, ID.servidorCuentaInactiva, ID.servidorBaja]) {
      const r = await e.login(quien, "Incorrecta#2026");
      assert.equal(r.token, undefined);
      respuestas.push([r.status, r.texto]);
    }
    assert.equal(respuestas[0][0], 401);
    for (const r of respuestas) assert.deepEqual(r, respuestas[0]);
  });

  test("N-10: la cédula sin cuenta también compara un hash (no responde antes)", { skip: sinPg }, async () => {
    const medir = async (quien) => {
      const t = process.hrtime.bigint();
      await e.login(quien, "Incorrecta#2026");
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    await medir("9999999990"); // calcula el hash de relleno
    const sinCuenta = Math.min(await medir("9999999991"), await medir("9999999992"));
    const conCuenta = Math.min(await medir(ID.gerente), await medir(ID.gerente));
    assert.ok(sinCuenta > conCuenta / 3, `sin cuenta ${sinCuenta} ms; con cuenta ${conCuenta} ms`);
  });

  test("login con tipos inesperados: 400, no error interno", { skip: sinPg }, async () => {
    for (const body of [{ cedula: 5, password: "x" }, { cedula: "9999999999", password: ["x"] }]) {
      assert.equal((await e.pedir("POST", "/api/auth/login", { body })).status, 400);
    }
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
    const ok = await cambiar({ passwordActual: CLAVE, passwordNueva: "NuevaFicticia#1" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.reautenticacion_requerida, true);
    assert.equal(ok.json.token, undefined, "no se emite token nuevo (T8)");
    assert.equal((await e.pedir("GET", RUTA_AUTENTICADA, { token })).status, 401, "la sesión actual queda revocada (T8)");
    assert.equal((await e.login(ID.auxiliar)).status, 401, "la clave anterior deja de valer");
    assert.equal((await e.login(ID.auxiliar, "NuevaFicticia#1")).status, 200);
    assert.equal((await e.login(ID.asistente)).status, 200, "otra cuenta no cambia");
  });

  test("cambiar-password de servidor: actualiza usuario_servidor y desactiva debe_cambiar_password", { skip: sinPg }, async () => {
    // 01B.4C: credencial temporal vigente (la cuenta debe cambiar su clave).
    await e.sql(
      "UPDATE core.usuario_servidor SET debe_cambiar_password = true, credencial_expira_en = now() + interval '72 hours' WHERE servidor_id = $1",
      [ID.servidor2.servidorId],
    );
    const token = await e.sesion(ID.servidor2);
    const r = await e.pedir("PUT", "/api/auth/cambiar-password", {
      token,
      body: { passwordActual: CLAVE, passwordNueva: "NuevaFicticia#2" },
    });
    assert.equal(r.status, 200);
    const l = await e.login(ID.servidor2, "NuevaFicticia#2");
    assert.equal(l.status, 200);
    assert.equal(l.json.firmante.debe_cambiar_password, false);
    const cuenta = (await e.sql("SELECT credencial_expira_en FROM core.usuario_servidor WHERE servidor_id = $1", [ID.servidor2.servidorId])).rows[0];
    assert.equal(cuenta.credencial_expira_en, null, "la vigencia temporal se elimina al cambiarla");
  });
});
