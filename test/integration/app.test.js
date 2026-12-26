// Integración sobre la aplicación Express REAL (crearApp de src/app.js).
// Datos, identidades y credenciales ficticias; la BD apunta a 127.0.0.1:9
// (ver test/support/aislamiento.js), así que toda consulta falla de forma
// controlada sin tocar recursos institucionales.
import "../support/aislamiento.js";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { aislamiento } from "../support/aislamiento.js";
import { iniciarServidor, peticion, tokenFicticio, IDENTIDADES } from "../support/http.js";

const appModulo = await import("../../src/app.js");

const UPLOADS = process.env.UPLOADS_DIR;
const ID_CERT = crypto.randomUUID();
// Señuelo: bytes ficticios con extensión .p12 (no es un certificado).
const MARCA_P12 = `SENUELO-P12-FICTICIO-${crypto.randomBytes(8).toString("hex")}`;
const ID_EVIDENCIA = crypto.randomUUID();
const CONTENIDO_EVIDENCIA = `%PDF-1.4 evidencia ficticia ${crypto.randomBytes(4).toString("hex")}`;

const auth = (identidad) => ({ Authorization: `Bearer ${tokenFicticio(IDENTIDADES[identidad])}` });
const JSON_HDR = { "content-type": "application/json" };

let srv;

before(async () => {
  fs.mkdirSync(path.join(UPLOADS, "certificados"), { recursive: true });
  fs.writeFileSync(path.join(UPLOADS, "certificados", `${ID_CERT}.p12`), MARCA_P12);
  fs.mkdirSync(path.join(UPLOADS, "evidencias", ID_EVIDENCIA), { recursive: true });
  fs.writeFileSync(path.join(UPLOADS, "evidencias", ID_EVIDENCIA, "certificado_medico.pdf"), CONTENIDO_EVIDENCIA);
  srv = await iniciarServidor(appModulo.crearApp());
});

after(async () => {
  await srv?.cerrar();
});

// ── Módulo y montaje ──────────────────────────────────────────────────────

test("app.js exporta solo la fábrica crearApp (sin instancia creada al importar)", () => {
  assert.deepEqual(Object.keys(appModulo), ["crearApp"]);
  assert.equal(typeof appModulo.crearApp, "function");
});

test("crearApp crea UPLOADS_DIR si no existe (comportamiento previo conservado)", () => {
  const previo = process.env.UPLOADS_DIR;
  const nuevo = path.join(previo, `no-existia-${crypto.randomUUID()}`);
  try {
    process.env.UPLOADS_DIR = nuevo;
    appModulo.crearApp();
    assert.ok(fs.statSync(nuevo).isDirectory());
  } finally {
    process.env.UPLOADS_DIR = previo;
  }
});

test("GET /health responde { ok: true } con las cabeceras de helmet", async () => {
  const r = await peticion(srv.port, { path: "/health" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["x-frame-options"], "SAMEORIGIN");
  assert.ok(r.headers["strict-transport-security"]);
  assert.ok(r.headers["content-security-policy"]);
  assert.equal(r.headers["x-powered-by"], undefined);
});

// ── CORS (contrato actual) ────────────────────────────────────────────────

for (const origen of ["http://192.168.10.20:5173", "http://localhost:5173", "http://frontend.sith.test"]) {
  test(`CORS permite ${origen} con credenciales`, async () => {
    const r = await peticion(srv.port, { path: "/health", headers: { Origin: origen } });
    assert.equal(r.status, 200);
    assert.equal(r.headers["access-control-allow-origin"], origen);
    assert.equal(r.headers["access-control-allow-credentials"], "true");
  });
}

test("CORS responde la verificación previa (OPTIONS) de un origen permitido", async () => {
  const r = await peticion(srv.port, {
    method: "OPTIONS",
    path: "/api/acciones",
    headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "PUT" },
  });
  assert.equal(r.status, 204);
  assert.match(r.headers["access-control-allow-methods"] ?? "", /PUT/);
});

test("CORS rechaza un origen externo sin cabeceras de acceso (403, sin detalle interno)", async () => {
  const r = await peticion(srv.port, { path: "/health", headers: { Origin: "https://externo.example" } });
  assert.equal(r.status, 403);
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});

// ── Protección SEC-01 montada en la aplicación real ───────────────────────

test("app real: un certificado se niega con 404 ANTES de autenticar (anónimo no recibe 401)", async () => {
  const r = await peticion(srv.port, { path: `/uploads/certificados/${ID_CERT}.p12` });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { message: "No encontrado" });
  assert.ok(!r.texto.includes(MARCA_P12));
});

const VARIANTES_CERT = {
  "header Authorization": () => ({ path: `/uploads/certificados/${ID_CERT}.p12`, headers: auth("adminUath") }),
  "?token= en query": () => ({ path: `/uploads/certificados/${ID_CERT}.p12?token=${tokenFicticio(IDENTIDADES.adminUath)}` }),
  "segmento codificado %63": () => ({ path: `/uploads/%63ertificados/${ID_CERT}.p12`, headers: auth("adminUath") }),
  "mayúsculas": () => ({ path: `/uploads/CERTIFICADOS/${ID_CERT}.P12`, headers: auth("adminUath") }),
  "recorrido ../": () => ({ path: `/uploads/evidencias/../certificados/${ID_CERT}.p12`, headers: auth("adminUath") }),
};

for (const [nombre, construir] of Object.entries(VARIANTES_CERT)) {
  test(`app real: administrador autenticado no obtiene el certificado (${nombre})`, async () => {
    const r = await peticion(srv.port, construir());
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { message: "No encontrado" });
    assert.ok(!r.texto.includes(MARCA_P12));
  });
}

// 01B.3: el servicio de un documento legítimo con sesión válida se prueba con
// BD efímera en test/security/certificados-http.test.js. Aquí, sin BD, un token
// bien firmado no basta: la sesión no es verificable → 503 y nada se sirve.
test("app real: /uploads exige una sesión verificable (sin BD → 503, sin contenido) y autenticación", async () => {
  const ruta = `/uploads/evidencias/${ID_EVIDENCIA}/certificado_medico.pdf`;
  const conToken = await peticion(srv.port, { path: ruta, headers: auth("firmanteUath") });
  assert.equal(conToken.status, 503);
  assert.equal(conToken.json?.codigo, "SESION_NO_VERIFICABLE");
  assert.ok(!conToken.texto.includes(CONTENIDO_EVIDENCIA));

  const anonimo = await peticion(srv.port, { path: ruta });
  assert.equal(anonimo.status, 401);
  assert.deepEqual(anonimo.json, { message: "Token requerido" });
});

// ── Autenticación y autorización (contratos previos a la BD) ──────────────

test("ruta protegida sin token → 401 Token requerido", async () => {
  const r = await peticion(srv.port, { path: "/api/acciones" });
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { message: "Token requerido" });
});

test("ruta protegida con token inválido → 401 Token inválido o expirado", async () => {
  const r = await peticion(srv.port, { path: "/api/acciones", headers: { Authorization: "Bearer no-es-un-jwt" } });
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { message: "Token inválido o expirado", codigo: "SESION_INVALIDA" });
});

// 01B.3 (D-05): los claims nunca autorizan. Con la BD inalcanzable, ni un
// token bien firmado con es_admin=true accede: 503 (fallo seguro). Las
// denegaciones por rol (403) se prueban con BD en test/auth/regresion/.
test("BD inalcanzable: un token bien firmado con claims de administrador no accede (503 SESION_NO_VERIFICABLE)", async () => {
  for (const [identidad, ruta] of [["adminUath", "/api/auditoria"], ["servidor", "/api/acciones"], ["firmanteUath", "/api/acciones"]]) {
    const r = await peticion(srv.port, { path: ruta, headers: auth(identidad) });
    assert.equal(r.status, 503, identidad);
    assert.deepEqual(r.json, {
      message: "No se pudo verificar la sesión. Intente nuevamente en unos momentos.",
      codigo: "SESION_NO_VERIFICABLE",
    });
    assert.equal(r.headers["retry-after"], "5");
  }
});

test("token sin sesión (formato anterior a 01B.3) → 401 SESION_INVALIDA sin consultar la BD (T1)", async () => {
  const { sid, ...sinSid } = IDENTIDADES.adminUath;
  assert.ok(sid);
  const r = await peticion(srv.port, { path: "/api/auditoria", headers: { Authorization: `Bearer ${tokenFicticio(sinSid)}` } });
  assert.equal(r.status, 401);
  assert.equal(r.json.codigo, "SESION_INVALIDA");
});

// ── Manejo de errores ─────────────────────────────────────────────────────

test("JSON malformado → 400 del parser (express.json montado antes de las rutas)", async () => {
  const r = await peticion(srv.port, { method: "POST", path: "/api/auth/login", headers: JSON_HDR, body: "{malformado" });
  assert.equal(r.status, 400);
});

test("login sin credenciales → 400 con el mensaje del controlador", async () => {
  const r = await peticion(srv.port, { method: "POST", path: "/api/auth/login", headers: JSON_HDR, body: "{}" });
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { message: "Cédula y contraseña son requeridas" });
});

test("login con BD inalcanzable → 500 controlado y límite de intentos activo", async () => {
  const r = await peticion(srv.port, {
    method: "POST",
    path: "/api/auth/login",
    headers: JSON_HDR,
    body: JSON.stringify({ cedula: "0000000000", password: "clave-ficticia" }),
  });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { message: "Error interno del servidor", code: "SERVER_ERROR" });
  assert.ok(r.headers["ratelimit-limit"] || r.headers["ratelimit"], "faltan cabeceras de rate limit");
});

test("ruta autenticada con BD inalcanzable → 503 JSON de requireAuth (la verificación de sesión falla antes del controlador)", async () => {
  const r = await peticion(srv.port, { path: "/api/tipos-accion", headers: auth("firmanteUath") });
  assert.equal(r.status, 503);
  assert.equal(r.json?.codigo, "SESION_NO_VERIFICABLE");
});

test("ruta inexistente → 404", async () => {
  const r = await peticion(srv.port, { path: "/api/ruta-inexistente" });
  assert.equal(r.status, 404);
});

// ── Aislamiento ───────────────────────────────────────────────────────────

test("ninguna petición intentó conexiones fuera del entorno de pruebas", () => {
  assert.deepEqual(aislamiento.violaciones, []);
});
