// 01B.4B · corrección de aceptación B-01 — Recorrido COMPLETO de una
// notificación de firma en tiempo real, sobre la aplicación real, el
// PostgreSQL efímero y el motor de firma real, con datos y material
// criptográfico 100 % ficticios (mismo procedimiento que la regresión B2-01):
//   firma real → notificación persistida → aviso SSE con su id y datos de
//   presentación → marca individual (P4-06) → «recarga» (GET) coherente →
//   aislamiento del otro titular y de otros cargos.
// Cadena ficticia: ELABORA (ASIS) → REVISA (ASIS) → REGISTRA_CONTROLA (ASIS)
// → APRUEBA_TH (RESP). Una misma acción genera así DOS notificaciones
// sucesivas para el cargo ASIS (pasos 2 y 3), que no deben confundirse.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const TIPO = { id: uid("b4b1"), nombre: "TIPO DE ACCION FICTICIO 4B" };
const P12_CLAVE = "clave-ficticia-4b";
const FIRMANTES_P12 = ["asistente", "asistente2"];
const BASE_REL = "fixtures-4b/base-ficticia.pdf";
// Campos con los que el cliente presenta una notificación de firma
// (notificacionDisplay.jsx) y la marca (useNotificaciones.js).
const CAMPOS = ["id", "accion_id", "rol_firma", "orden", "leida", "creada_en", "codigo_elaboracion"];

describe("01B.4B · B-01 — notificación de firma en tiempo real, de la firma a la lectura", () => {
  let e;
  const t = {};
  const sse = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    const UP = process.env.UPLOADS_DIR;
    assert.ok(UP && fs.existsSync(UP), "UPLOADS_DIR aislado");

    await e.sql(`INSERT INTO core.tipo_accion (id, nombre, requiere_propuesta) VALUES ($1, $2, false)`, [TIPO.id, TIPO.nombre]);
    await e.sql(
      `INSERT INTO core.tipo_accion_firma (tipo_accion_id, rol_firma, orden, cargo_id) VALUES
         ($1, 'ELABORA', 1, $2), ($1, 'REVISA', 2, $2), ($1, 'REGISTRA_CONTROLA', 3, $2), ($1, 'APRUEBA_TH', 4, $3)`,
      [TIPO.id, CARGO.ASISTENTE_UATH, CARGO.RESPONSABLE_UATH],
    );

    // Certificado ficticio autofirmado (sin valor legal).
    const { default: forge } = await import("node-forge");
    const claves = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = claves.publicKey;
    cert.serialNumber = "04b01";
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 3600 * 1000);
    const attrs = [{ name: "commonName", value: "FIRMANTE FICTICIO 4B" }, { name: "organizationName", value: "ENTORNO DE PRUEBAS" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(claves.privateKey, forge.md.sha256.create());
    const p12 = Buffer.from(
      forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(claves.privateKey, [cert], P12_CLAVE, { algorithm: "3des" })).getBytes(),
      "binary",
    );
    fs.mkdirSync(path.join(UP, "certificados"), { recursive: true });
    for (const k of FIRMANTES_P12) {
      fs.writeFileSync(path.join(UP, "certificados", `${ID[k].id}.p12`), p12);
      await e.sql(`UPDATE core.firmante SET p12_path = $2, p12_activo = true WHERE id = $1`, [ID[k].id, `/uploads/certificados/${ID[k].id}.p12`]);
    }

    // Documento base ficticio de dos páginas.
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2; i++) doc.addPage([612, 1008]).drawText(`DOCUMENTO BASE FICTICIO 4B - PAGINA ${i + 1}`, { x: 50, y: 950, size: 10 });
    fs.mkdirSync(path.join(UP, path.dirname(BASE_REL)), { recursive: true });
    fs.writeFileSync(path.join(UP, BASE_REL), Buffer.from(await doc.save()));

    for (const k of ["asistente", "asistente2", "auxiliar", "responsable", "jefeArea"]) t[k] = await e.sesion(ID[k]);
  });

  after(async () => {
    for (const s of Object.values(sse)) s.cerrar();
    await e?.cerrar();
  });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];

  function abrirSse(token) {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port: e.port, path: "/api/firma-notificaciones/stream", headers: { authorization: `Bearer ${token}` } },
        (res) => {
          let texto = "";
          res.setEncoding("utf8");
          res.on("data", (d) => { texto += d; });
          resolve({
            status: res.statusCode,
            cerrar: () => req.destroy(),
            /** Avisos de firma recibidos (eventos `data:` con JSON). */
            avisos: () =>
              texto
                .split("\n")
                .filter((l) => l.startsWith("data: "))
                .map((l) => { try { return JSON.parse(l.slice(6)); } catch { return null; } })
                .filter((d) => d?.tipo === "NUEVA_FIRMA"),
          });
        },
      );
      req.on("error", reject);
    });
  }
  const esperar = async (cond, ms = 4000) => {
    const fin = Date.now() + ms;
    while (Date.now() < fin) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };
  const lista = async (k) => {
    const r = await pedir("GET", "/api/firma-notificaciones", t[k]);
    assert.equal(r.status, 200, r.texto);
    return r.json;
  };
  const firmar = (k, id) => pedir("POST", `/api/firmas/acciones/${id}/firmar`, t[k], { password: P12_CLAVE });

  test("aviso SSE = notificación persistida; marca individual persistente tras recargar; dos avisos de la misma acción; sin fuga a otros cargos", { skip: sinPg }, async () => {
    for (const k of ["asistente", "asistente2", "auxiliar", "responsable", "jefeArea"]) {
      sse[k] = await abrirSse(t[k]);
      assert.equal(sse[k].status, 200, k);
    }
    await new Promise((r) => setTimeout(r, 100)); // suscripciones registradas

    // Acción ficticia en BORRADOR con su documento base.
    const c = await pedir("POST", "/api/acciones", t.asistente, {
      cedula: ID.servidor1.cedula, tipoAccionNombre: TIPO.nombre, rigeDesde: "2026-03-02", motivo: "MOTIVO FICTICIO 4B",
    });
    assert.equal(c.status, 201, c.texto);
    const accionId = c.json.accion_id;
    await e.sql(`UPDATE core.accion_personal SET archivo_revisa = $2 WHERE id = $1`, [accionId, `/uploads/${BASE_REL}`]);

    // 1) Firma real del paso 1 → notificación del paso 2 para el cargo ASIS.
    const f1 = await firmar("asistente", accionId);
    assert.equal(f1.status, 200, f1.texto);
    for (const k of ["asistente", "asistente2", "auxiliar"]) {
      assert.ok(await esperar(() => sse[k].avisos().length === 1), `${k}: recibe el aviso`);
    }
    const a1 = sse.asistente.avisos()[0];
    const persistida = await uno(`SELECT id, cargo_id, orden, rol_firma FROM core.notificacion_firma WHERE accion_id = $1 ORDER BY orden`, [accionId]);
    assert.equal(a1.id, persistida.id, "el aviso identifica la notificación persistida");
    assert.equal(a1.orden, 2);
    assert.equal(a1.rol_firma, "REVISA");
    assert.equal(a1.accion_id, accionId);
    for (const k of ["asistente2", "auxiliar"]) assert.deepEqual(sse[k].avisos()[0], a1, `${k}: mismo aviso`);

    // El aviso trae exactamente los datos que el listado («recarga») devuelve.
    const fila = (await lista("asistente2")).find((n) => n.id === a1.id);
    assert.ok(fila, "la notificación figura en el listado del titular");
    for (const campo of CAMPOS) assert.deepEqual(a1[campo], fila[campo], `campo ${campo}`);

    // 2) Otra firma real (paso 2, otro titular) → SEGUNDA notificación de la misma acción.
    const f2 = await firmar("asistente2", accionId);
    assert.equal(f2.status, 200, f2.texto);
    assert.ok(await esperar(() => sse.asistente.avisos().length === 2), "segundo aviso");
    const a2 = sse.asistente.avisos()[1];
    assert.equal(a2.accion_id, accionId);
    assert.notEqual(a2.id, a1.id, "dos notificaciones distintas de la misma acción");
    assert.equal(a2.orden, 3);
    const ids = (await lista("asistente")).filter((n) => n.accion_id === accionId).map((n) => n.id);
    assert.deepEqual(ids.sort(), [a1.id, a2.id].sort(), "ambas pendientes tras recargar");

    // 3) El titular marca el PRIMER aviso con el id recibido por SSE.
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${a1.id}/leer`, t.asistente)).status, 200);
    let tras = (await lista("asistente")).map((n) => n.id);
    assert.ok(!tras.includes(a1.id), "leída: no reaparece al recargar");
    assert.ok(tras.includes(a2.id), "la otra notificación de la misma acción sigue pendiente");
    // Persistente: una sesión nueva del mismo titular (otra recarga) tampoco la ve.
    const otraSesion = await e.sesion(ID.asistente);
    const r = await pedir("GET", "/api/firma-notificaciones", otraSesion);
    assert.ok(!r.json.map((n) => n.id).includes(a1.id));
    // Aislamiento: el otro titular y el cargo equivalente la siguen viendo.
    for (const k of ["asistente2", "auxiliar"]) assert.ok((await lista(k)).map((n) => n.id).includes(a1.id), k);
    // Una sola lectura registrada, de quien la marcó; marcar de nuevo no duplica.
    assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${a1.id}/leer`, t.asistente)).status, 200);
    const lecturas = await e.sql(`SELECT firmante_id FROM core.notificacion_firma_lectura WHERE notificacion_id = $1`, [a1.id]);
    assert.deepEqual(lecturas.rows.map((x) => x.firmante_id), [ID.asistente.id]);

    // 4) Sin fuga: ni RESP ni el jefe recibieron los avisos del cargo ASIS.
    await new Promise((r) => setTimeout(r, 200));
    for (const k of ["responsable", "jefeArea"]) assert.deepEqual(sse[k].avisos(), [], `${k} no recibe avisos ASIS`);
    for (const k of ["responsable", "jefeArea"]) {
      assert.equal((await pedir("PATCH", `/api/firma-notificaciones/${a2.id}/leer`, t[k])).status, 404, `${k} no la marca`);
    }

    // 5) Paso 3 → el aviso va a RESP (paso 4) y no al cargo ASIS.
    const f3 = await firmar("asistente", accionId);
    assert.equal(f3.status, 200, f3.texto);
    assert.ok(await esperar(() => sse.responsable.avisos().length === 1), "RESP recibe su aviso");
    const a3 = sse.responsable.avisos()[0];
    assert.equal(a3.orden, 4);
    assert.equal(a3.rol_firma, "APRUEBA_TH");
    assert.ok((await lista("responsable")).map((n) => n.id).includes(a3.id));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(sse.asistente.avisos().length, 2, "el cargo ASIS no recibe el aviso de RESP");
    assert.deepEqual(sse.jefeArea.avisos(), []);
  });
});
