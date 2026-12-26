// SEC-01 — Pruebas de regresión: los certificados .p12 nunca se entregan
// por HTTP, y lo legítimo de /uploads sigue igual.
//
// Entorno aislado, SOLO con datos ficticios:
// - UPLOADS_DIR es un directorio temporal nuevo (os.tmpdir()), con señuelos.
// - JWT_SECRET aleatorio, generado aquí; tokens de prueba firmados aquí.
// - DATABASE_URL: desde 01B.3 requireAuth valida la sesión en la BD, así que
//   las pruebas que necesitan una sesión válida usan una base PostgreSQL
//   EFÍMERA nueva (baseline + migraciones + fixtures ficticios) del ejecutor
//   aislado, con sesiones creadas aquí para cuentas ficticias. Sin PG efímero,
//   DATABASE_URL sigue apuntando a un puerto cerrado de 127.0.0.1 y esas
//   pruebas se omiten con el motivo oficial; las de denegación no consultan.
// - No se importa server.js: no arrancan cron, correo ni rutas /api.
// - El .p12 se genera en memoria con node-forge (certificado autofirmado
//   ficticio, sin valor legal).
//
// Ejecutar desde la raíz del backend:  node --test test/

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const RAIZ_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Guardas del entorno: estas pruebas nunca deben correr junto a un .env real
// (db.js lo cargaría con override).
if (fs.existsSync(path.join(RAIZ_REPO, ".env"))) {
  throw new Error(
    "Hay un .env en la raíz del backend: estas pruebas requieren un entorno sin configuración real.",
  );
}
process.env.JWT_SECRET = crypto.randomBytes(32).toString("hex");
process.env.DATABASE_URL = "postgresql://sith_test:sith_test@127.0.0.1:9/sith_test_inexistente";
process.env.PGHOST = "127.0.0.1";
process.env.PGPORT = "9";

const UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "sith-sec01-"));
process.env.UPLOADS_DIR = UPLOADS_DIR;

// 01B.3: base efímera (nunca la del .env) para las sesiones ficticias.
const { sinPg, prepararBd, conectar } = await import("../support/bd.js");
const bd = sinPg ? null : await prepararBd({ fixtures: true });
if (bd) process.env.DATABASE_URL = bd.url;

const { default: express } = await import("express");
const { default: jwt } = await import("jsonwebtoken");
const { default: forge } = await import("node-forge");
const { PDFDocument } = await import("@cantoo/pdf-lib");
const { uploadsProtegidos } = await import("../../src/shared/middleware/uploadsProtegidos.js");
const { firmarPdfConP12 } = await import("../../src/shared/utils/firmarPdf.service.js");
const { pool } = await import("../../src/db.js");

// ---------- Datos ficticios ----------
const ID_FIRMANTE = "00000000-0000-4000-8000-000000000001";
const P12_PASSWORD = "clave-ficticia-sec01";
const P12_PATH_BD = `/uploads/certificados/${ID_FIRMANTE}.p12`; // formato de p12_path
// Mismo formato que genera core.fn_set_numero_elaboracion():
// 'UATH-HPVCB-' || año || '-' || lpad(numero_elaboracion, 3, '0').
const CODIGO_ACCION = "UATH-HPVCB-2026-001";
const CONTENIDO_DOC = Buffer.from("%PDF-1.4\n% DOCUMENTO FICTICIO SEC-01\n");
const CONTENIDO_VAC = Buffer.from("%PDF-1.4\n% VACACION FICTICIA SEC-01\n");
const CONTENIDO_EVID = Buffer.from("%PDF-1.4\n% EVIDENCIA FICTICIA SEC-01\n");
const CONTENIDO_ACENTO = Buffer.from("%PDF-1.4\n% NOMBRE CON TILDE SEC-01\n");
const CONTENIDO_DOBLE_EXT = Buffer.from("%PDF-1.4\n% DOBLE EXTENSION SEC-01\n");

let p12Bytes;
let servidor;
let puerto;

function generarP12Ficticio() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  const attrs = [
    { name: "commonName", value: "FIRMANTE FICTICIO SEC01" },
    { name: "organizationName", value: "ENTORNO DE PRUEBAS" },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], P12_PASSWORD, {
    algorithm: "3des",
  });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), "binary");
}

function escribir(rel, contenido) {
  const abs = path.join(UPLOADS_DIR, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contenido);
}

const tokens = {};
function firmarToken(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}
// Cuentas ficticias de db/fixtures/0001_ficticios.sql.
const fid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
/** Crea una sesión ficticia en la base efímera y firma su token (01B.3). */
async function sesionFicticia(c, tipo, cuenta, extra = {}) {
  const columna = tipo === "FIRMANTE" ? "firmante_id" : "usuario_servidor_id";
  const tabla = tipo === "FIRMANTE" ? "core.firmante" : "core.usuario_servidor";
  const { rows } = await c.query(
    `INSERT INTO core.sesion (tipo_usuario, ${columna}, version_cuenta, expira_en)
     SELECT $1, id, version_sesion, now() + interval '5 minutes' FROM ${tabla} WHERE id = $2
     RETURNING id`,
    [tipo, cuenta],
  );
  if (rows.length !== 1) throw new Error(`cuenta ficticia ${cuenta} inexistente`);
  return firmarToken({ sub: cuenta, tipo_usuario: tipo, sid: rows[0].id, ...extra });
}

// Petición HTTP cruda: sin normalizar la ruta (fetch/URL resolverían "..",
// "%2e" y similares antes de enviar, y no probaríamos lo que llega al server).
function pedir(rutaCruda, { token, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: puerto,
        path: rutaCruda,
        method,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const partes = [];
        res.on("data", (c) => partes.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(partes) }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function contieneP12(body) {
  // Ni el archivo completo ni un fragmento significativo.
  return body.length > 0 && body.includes(p12Bytes.subarray(0, 64));
}

before(async () => {
  p12Bytes = generarP12Ficticio();
  escribir(`certificados/${ID_FIRMANTE}.p12`, p12Bytes);
  escribir("certificados/notas.txt", "no-p12 dentro de certificados");
  escribir(`acciones/${CODIGO_ACCION}/anexos/documento.pdf`, CONTENIDO_DOC);
  escribir(`acciones/${CODIGO_ACCION}/anexos/copia.p12`, p12Bytes);
  escribir("vacaciones/solicitud_1/base/firmado.pdf", CONTENIDO_VAC);
  escribir(`evidencias/${ID_FIRMANTE}/certificado_medico.pdf`, CONTENIDO_EVID);
  escribir(`acciones/${CODIGO_ACCION}/anexos/información.pdf`, CONTENIDO_ACENTO);
  escribir(`acciones/${CODIGO_ACCION}/anexos/reporte.p12.pdf`, CONTENIDO_DOBLE_EXT);

  // Sin PG efímero: tokens bien firmados pero sin sesión (las pruebas de
  // denegación no llegan a requireAuth; las legítimas se omiten).
  const sinSesion = (tipo) => firmarToken({ sub: fid("f001"), tipo_usuario: tipo, sid: fid("ffff") });
  if (bd) {
    const c = await conectar(bd.nombre);
    try {
      const us = (await c.query("SELECT id FROM core.usuario_servidor WHERE servidor_id = $1", [fid("5001")])).rows[0];
      // 01B.4C (I-03): la cuenta ficticia f003 debe cambiar su clave en el
      // fixture; aquí se usa como identidad OPERATIVA (sesión no restringida).
      await c.query("UPDATE core.firmante SET debe_cambiar_password = false WHERE id = $1", [fid("f003")]);
      // N-05: cada archivo legítimo pertenece a un registro del servidor 5001.
      await c.query(
        `INSERT INTO core.accion_personal (tipo_accion_id, servidor_id, puesto_id, motivo, estado, elaborado_por)
         VALUES ($1, $2, $3, 'MOTIVO FICTICIO', 'BORRADOR', $4)`,
        [fid("b001"), fid("5001"), fid("e0001"), fid("f003")],
      );
      await c.query(`UPDATE core.accion_personal SET codigo_elaboracion = $1`, [CODIGO_ACCION]);
      await c.query(`UPDATE core.vacacion_solicitud SET archivo_solicitante = '/uploads/vacaciones/solicitud_1/base/firmado.pdf'`);
      await c.query(`UPDATE core.permiso_solicitud SET archivo_evidencia = $1`, [`/uploads/evidencias/${ID_FIRMANTE}/certificado_medico.pdf`]);
      tokens.firmanteUath = await sesionFicticia(c, "FIRMANTE", fid("f003"));
      tokens.jefe = await sesionFicticia(c, "FIRMANTE", fid("f002"));
      tokens.admin = await sesionFicticia(c, "FIRMANTE", fid("f001"));
      tokens.servidor = await sesionFicticia(c, "SERVIDOR", us.id, { servidor_id: fid("5001") });
    } finally {
      await c.end();
    }
  } else {
    tokens.firmanteUath = tokens.jefe = tokens.admin = sinSesion("FIRMANTE");
    tokens.servidor = sinSesion("SERVIDOR");
  }
  // El dueño del certificado tampoco lo puede descargar.
  tokens.duenio = tokens.firmanteUath;

  const app = express();
  app.use("/uploads", ...uploadsProtegidos(UPLOADS_DIR));
  await new Promise((r) => {
    servidor = app.listen(0, "127.0.0.1", r);
  });
  puerto = servidor.address().port;
});

after(async () => {
  await new Promise((r) => servidor.close(r));
  await pool.end().catch(() => {});
  await bd?.eliminar();
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
});

const RUTA_CERT = `/uploads/certificados/${ID_FIRMANTE}.p12`;

function assertDenegado(res, contexto) {
  assert.equal(res.status, 404, `${contexto}: status ${res.status}`);
  assert.ok(!contieneP12(res.body), `${contexto}: la respuesta contiene bytes del certificado`);
}

// ---------- 1. Anónimo ----------
test("anónimo: no recibe el certificado", async () => {
  const res = await pedir(RUTA_CERT);
  assertDenegado(res, "anónimo");
});

// ---------- 2 y 3. Autenticados, incluidos cargos privilegiados ----------
for (const [rol, clave] of [
  ["servidor", "servidor"],
  ["jefe de área", "jefe"],
  ["firmante UATH (dueño del certificado)", "duenio"],
  ["administrador del sistema", "admin"],
]) {
  test(`autenticado como ${rol}: no recibe el certificado`, async () => {
    const res = await pedir(RUTA_CERT, { token: tokens[clave] });
    assertDenegado(res, rol);
    assert.deepEqual(JSON.parse(res.body.toString()), { message: "No encontrado" });
  });
}

test("token por ?token= (como lo usa el frontend): tampoco recibe el certificado", async () => {
  const res = await pedir(`${RUTA_CERT}?token=${tokens.admin}`);
  assertDenegado(res, "?token=");
});

test("HEAD: sin cuerpo y cabeceras idénticas a las de un certificado inexistente", async () => {
  const existe = await pedir(RUTA_CERT, { token: tokens.admin, method: "HEAD" });
  const noExiste = await pedir(
    "/uploads/certificados/ffffffff-ffff-4fff-8fff-ffffffffffff.p12",
    { token: tokens.admin, method: "HEAD" },
  );
  assert.equal(existe.status, 404);
  assert.equal(existe.body.length, 0);
  assert.match(existe.headers["content-type"] || "", /^application\/json/);
  // Ni tamaño, ni ETag, ni Last-Modified del archivo real.
  assert.equal(existe.headers["content-length"], noExiste.headers["content-length"]);
  assert.notEqual(existe.headers["content-length"], String(p12Bytes.length));
  assert.equal(existe.headers["last-modified"], undefined);
  assert.equal(existe.headers["accept-ranges"], undefined);
});

test("no revela existencia: certificado existente e inexistente responden igual", async () => {
  const existe = await pedir(RUTA_CERT, { token: tokens.admin });
  const noExiste = await pedir(
    "/uploads/certificados/ffffffff-ffff-4fff-8fff-ffffffffffff.p12",
    { token: tokens.admin },
  );
  assert.equal(existe.status, noExiste.status);
  assert.deepEqual(existe.body, noExiste.body);
});

// ---------- 4. Variantes de representación y normalización ----------
const VARIANTES = [
  ["mayúsculas en carpeta", `/uploads/CERTIFICADOS/${ID_FIRMANTE}.p12`],
  ["mayúsculas en extensión", `/uploads/certificados/${ID_FIRMANTE}.P12`],
  ["letra codificada", `/uploads/%63ertificados/${ID_FIRMANTE}.p12`],
  ["separador codificado", `/uploads/certificados%2F${ID_FIRMANTE}.p12`],
  ["traversal desde acciones", `/uploads/acciones/../certificados/${ID_FIRMANTE}.p12`],
  ["traversal codificado", `/uploads/acciones/%2e%2e/certificados/${ID_FIRMANTE}.p12`],
  ["traversal doblemente codificado", `/uploads/acciones/%252e%252e/certificados/${ID_FIRMANTE}.p12`],
  ["segmento punto", `/uploads/./certificados/${ID_FIRMANTE}.p12`],
  ["doble barra", `/uploads//certificados/${ID_FIRMANTE}.p12`],
  ["barra invertida codificada", `/uploads/acciones%5c..%5ccertificados%5c${ID_FIRMANTE}.p12`],
  ["directorio", "/uploads/certificados/"],
  ["otro archivo en certificados", "/uploads/certificados/notas.txt"],
  ["extensión .p12 fuera de certificados", `/uploads/acciones/${CODIGO_ACCION}/anexos/copia.p12`],
  ["extensión .pfx", `/uploads/certificados/${ID_FIRMANTE}.pfx`],
  ["punto final en extensión", `/uploads/certificados/${ID_FIRMANTE}.p12.`],
  // El enrutado de Express no distingue mayúsculas: /UPLOADS entra al montaje.
  ["montaje en mayúsculas", `/UPLOADS/certificados/${ID_FIRMANTE}.p12`],
  // Más allá del límite de 3 decodificaciones del filtro: tampoco la resuelve
  // send (decodifica una sola vez), así que no apunta al archivo real.
  ["codificación cuádruple", `/uploads/%25252563ertificados/${ID_FIRMANTE}.p12`],
  // Petición en forma absoluta (request-target con esquema y host).
  ["request-target absoluto", `http://127.0.0.1/uploads/certificados/${ID_FIRMANTE}.p12`],
];

// Sin filtro, varias variantes darían 404 igual (Linux distingue mayúsculas,
// el archivo no existe con ese nombre): por eso se exige además la respuesta
// propia de denegarCertificadosHttp, para que la prueba falle si el filtro
// desaparece. Excepción deliberada: la codificación cuádruple queda fuera del
// límite del filtro y se valida solo que no se sirva nada.
const FUERA_DEL_FILTRO = new Set(["codificación cuádruple"]);

for (const [nombre, ruta] of VARIANTES) {
  test(`variante "${nombre}": denegada incluso a administrador`, async () => {
    const res = await pedir(ruta, { token: tokens.admin });
    assertDenegado(res, nombre);
    if (!FUERA_DEL_FILTRO.has(nombre)) {
      assert.deepEqual(JSON.parse(res.body.toString()), { message: "No encontrado" }, nombre);
    }
  });
}

test('prefijo codificado "/uploads%2Fcertificados/...": no entra al montaje ni sirve el archivo', async () => {
  const res = await pedir(`/uploads%2Fcertificados/${ID_FIRMANTE}.p12`, { token: tokens.admin });
  // Express no lo enruta a /uploads: 404 genérico, nunca contenido de archivo.
  assert.equal(res.status, 404);
  assert.ok(!contieneP12(res.body));
  assert.doesNotMatch(res.headers["content-type"] || "", /pkcs12|octet-stream/);
  assert.equal(res.headers["last-modified"], undefined);
});

// ---------- 5. Entradas inválidas ----------
for (const [nombre, ruta] of [
  ["codificación incompleta", "/uploads/certificados/%E0%A4%A"],
  ["byte nulo", `/uploads/acciones/%00/../certificados/${ID_FIRMANTE}.p12`],
  ["codificación inválida en ruta legítima", "/uploads/acciones/%ZZ/documento.pdf"],
]) {
  test(`entrada inválida (${nombre}): respuesta controlada 400`, async () => {
    const res = await pedir(ruta, { token: tokens.admin });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(res.body.toString()), { message: "Solicitud inválida" });
    assert.ok(!contieneP12(res.body));
  });
}

// ---------- 6. Documentos legítimos: misma autorización que antes ----------
test("legítimo: firmante descarga un anexo de acción", { skip: sinPg }, async () => {
  const res = await pedir(`/uploads/acciones/${CODIGO_ACCION}/anexos/documento.pdf`, {
    token: tokens.firmanteUath,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, CONTENIDO_DOC);
});

test("legítimo: anexo de acción con ?token= (window.open del frontend)", { skip: sinPg }, async () => {
  const res = await pedir(
    `/uploads/acciones/${CODIGO_ACCION}/anexos/documento.pdf?token=${tokens.firmanteUath}`,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, CONTENIDO_DOC);
});

test("legítimo: el servidor descarga el archivo de su propia vacación", { skip: sinPg }, async () => {
  const res = await pedir("/uploads/vacaciones/solicitud_1/base/firmado.pdf", {
    token: tokens.servidor,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, CONTENIDO_VAC);
});

test('sin falso positivo: evidencia llamada "certificado_medico.pdf" sigue accesible para su dueño', { skip: sinPg }, async () => {
  const res = await pedir(`/uploads/evidencias/${ID_FIRMANTE}/certificado_medico.pdf`, {
    token: tokens.servidor,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, CONTENIDO_EVID);
});

for (const [nombre, ruta, contenido] of [
  ["nombre con tilde (UTF-8 codificado)", `/uploads/acciones/${CODIGO_ACCION}/anexos/informaci%C3%B3n.pdf`, CONTENIDO_ACENTO],
  ['doble extensión "reporte.p12.pdf"', `/uploads/acciones/${CODIGO_ACCION}/anexos/reporte.p12.pdf`, CONTENIDO_DOBLE_EXT],
]) {
  test(`sin falso positivo: ${nombre} sigue accesible`, { skip: sinPg }, async () => {
    const res = await pedir(ruta, { token: tokens.firmanteUath });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, contenido);
  });
}

test("sin cambio: anónimo sobre documento legítimo sigue recibiendo 401", async () => {
  const res = await pedir(`/uploads/acciones/${CODIGO_ACCION}/anexos/documento.pdf`);
  assert.equal(res.status, 401);
});

// ---------- 7. Lectura interna por el servicio de firma ----------
// Misma resolución que firmas.routes.js / vac-firmas.routes.js:
// path.resolve(UPLOADS_DIR, p12_path.replace("/uploads/", "")).
function resolverP12ComoLaFirma(p12PathBd) {
  return path.resolve(process.env.UPLOADS_DIR || "uploads", p12PathBd.replace("/uploads/", ""));
}

test("interno: el archivo ficticio se lee desde disco aunque HTTP lo niegue", async () => {
  const http404 = await pedir(RUTA_CERT, { token: tokens.duenio });
  assert.equal(http404.status, 404);
  const leido = fs.readFileSync(resolverP12ComoLaFirma(P12_PATH_BD));
  assert.deepEqual(leido, p12Bytes);
});

test("interno: firmarPdfConP12 firma un PDF ficticio con el .p12 ficticio", async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const pdfInputBuffer = Buffer.from(await doc.save());

  const firmado = await firmarPdfConP12({
    pdfInputBuffer,
    p12Path: resolverP12ComoLaFirma(P12_PATH_BD),
    p12Password: P12_PASSWORD,
    firmante: "FIRMANTE FICTICIO SEC01",
    cargo: "PRUEBA",
    posicion: "jefe",
  });

  assert.ok(Buffer.isBuffer(firmado));
  const texto = firmado.toString("latin1");
  assert.ok(texto.includes("/ByteRange"), "falta /ByteRange");
  assert.ok(texto.includes("adbe.pkcs7.detached"), "falta SubFilter PKCS#7");
  assert.ok(firmado.length > pdfInputBuffer.length);
});
