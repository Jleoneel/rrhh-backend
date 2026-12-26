// 01B.2 / B2-01 — Coordinación entre la firma y la edición de una Acción de
// Personal (revisión Codex de 01B.2). Regresión sobre la aplicación real, el
// PostgreSQL efímero y el motor de firma real, con datos y material
// criptográfico 100 % ficticios:
// - certificado .p12 autofirmado generado aquí con node-forge (sin valor legal);
// - documento base ficticio de dos páginas generado aquí con pdf-lib. La
//   plantilla institucional (.pdf) se excluye del sandbox por diseño (02AB), de
//   modo que la primera firma parte de este documento en lugar de generarlo; el
//   protocolo verificado no depende del origen del documento: la versión de la
//   acción se toma ANTES de leerlo o generarlo (publicacionFirma.js).
//
// Barreras deterministas:
// - «durante la firma»: se retiene, dentro del proceso, la lectura de datos
//   del firmante (paso 4), DESPUÉS de tomar la versión y ANTES de publicar.
//   Además se bloquean las filas de core.cargo: la edición simple no las
//   necesita; el re-clonado sí (FK de accion_firma), y queda esperando con la
//   acción ya bloqueada.
// - «durante la publicación»: la barrera bloquea la fila de la firma; la
//   publicación queda esperando con la acción ya bloqueada.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { sinPg, conectar } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const TIPO_F = { id: uid("b0f1"), nombre: "TIPO DE ACCION FICTICIO CON FIRMA" };
const TIPO_A = "TIPO DE ACCION FICTICIO A"; // fixture: otra plantilla de firmas
const P12_CLAVE = "clave-ficticia-b201";
const FIRMANTES_P12 = ["asistente", "auxiliar", "responsable"];
const BASE_REL = "fixtures-b201/base-ficticia.pdf";

// Fragmentos de las sentencias en espera (pg_stat_activity.query).
const ESPERA_DATOS_FIRMANTE = "SELECT f.nombre, c.nombre AS cargo";
const ESPERA_PUBLICAR_FIRMA = "FROM core.accion_firma WHERE id = $1 AND accion_id = $2 FOR UPDATE";
const ESPERA_EDICION_ACCION = "elaborado_por FROM core.accion_personal WHERE id = $1 FOR UPDATE";
const ESPERA_RECLONADO = "INSERT INTO core.accion_firma";

async function p12Ficticio({ hasta }) {
  const { default: forge } = await import("node-forge");
  const k = forge.pki.rsa.generateKeyPair(2048);
  const c = forge.pki.createCertificate();
  c.publicKey = k.publicKey;
  c.validity.notBefore = new Date(hasta - 30 * 86_400_000);
  c.validity.notAfter = new Date(hasta);
  c.setSubject([{ name: "commonName", value: "FICTICIO" }]);
  c.setIssuer([{ name: "commonName", value: "FICTICIO" }]);
  c.sign(k.privateKey, forge.md.sha256.create());
  return Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(k.privateKey, [c], P12_CLAVE, { algorithm: "3des" })).getBytes(), "binary");
}

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

describe("01B.2 / B2-01 — firma y edición coordinadas", () => {
  let e;
  let barrera;
  // Lectura retenida: { n, libre, liberar } mientras dura la barrera.
  let retencion = null;
  const consultar = pg.Client.prototype.query;
  pg.Client.prototype.query = function (...args) {
    const texto = args[0]?.text ?? args[0];
    if (!retencion || typeof texto !== "string" || !texto.includes(ESPERA_DATOS_FIRMANTE)) return consultar.apply(this, args);
    retencion.n += 1;
    return retencion.libre.then(() => consultar.apply(this, args));
  };
  const soltar = async () => {
    retencion?.liberar();
    retencion = null;
    await barrera.query("ROLLBACK");
  };
  let monitor;
  let UP;
  let baseSha;
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    UP = process.env.UPLOADS_DIR;
    assert.ok(UP && fs.existsSync(UP), "UPLOADS_DIR aislado");

    // Tipo ficticio con cadena de tres pasos (no llega a APROBADO: sin correo).
    await e.sql(`INSERT INTO core.tipo_accion (id, nombre, requiere_propuesta) VALUES ($1, $2, false)`, [TIPO_F.id, TIPO_F.nombre]);
    await e.sql(
      `INSERT INTO core.tipo_accion_firma (tipo_accion_id, rol_firma, orden, cargo_id) VALUES
         ($1, 'ELABORA', 1, $2), ($1, 'APRUEBA_TH', 2, $3), ($1, 'APRUEBA_AUTORIDAD', 3, $4)`,
      [TIPO_F.id, CARGO.ASISTENTE_UATH, CARGO.RESPONSABLE_UATH, CARGO.GERENTE],
    );

    // Certificado ficticio (uno para todos los firmantes de prueba).
    const { default: forge } = await import("node-forge");
    const claves = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = claves.publicKey;
    cert.serialNumber = "0b201";
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 3600 * 1000);
    const attrs = [{ name: "commonName", value: "FIRMANTE FICTICIO B201" }, { name: "organizationName", value: "ENTORNO DE PRUEBAS" }];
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

    // Documento base ficticio (dos páginas: las posiciones de firma usan ambas).
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2; i++) doc.addPage([612, 1008]).drawText(`DOCUMENTO BASE FICTICIO B201 - PAGINA ${i + 1}`, { x: 50, y: 950, size: 10 });
    const base = Buffer.from(await doc.save());
    fs.mkdirSync(path.join(UP, path.dirname(BASE_REL)), { recursive: true });
    fs.writeFileSync(path.join(UP, BASE_REL), base);
    baseSha = sha(base);

    for (const k of ["asistente", "auxiliar", "responsable"]) t[k] = await e.sesion(ID[k]);
  });

  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });

  afterEach(async () => {
    if (sinPg) return;
    await soltar().catch(() => {});
    delete process.env.ADMIN_TX_LOCK_TIMEOUT_MS;
  });

  const pedir = (method, ruta, token, body) => e.pedir(method, ruta, { token, body });
  const uno = async (sql, params) => (await e.sql(sql, params)).rows[0];
  const firmar = (k, id, password = P12_CLAVE) => pedir("POST", `/api/firmas/acciones/${id}/firmar`, t[k], { password });
  const editar = (id, cambios = {}) =>
    pedir("PUT", `/api/acciones/${id}`, t.asistente, {
      cedula: ID.servidor1.cedula,
      tipoAccionNombre: TIPO_F.nombre,
      rigeDesde: "2026-03-02",
      motivo: "MOTIVO FICTICIO ORIGINAL",
      ...cambios,
    });

  /** Acción en BORRADOR elaborada por el asistente, con el documento base ficticio. */
  async function crear() {
    const r = await pedir("POST", "/api/acciones", t.asistente, {
      cedula: ID.servidor1.cedula,
      tipoAccionNombre: TIPO_F.nombre,
      rigeDesde: "2026-03-02",
      motivo: "MOTIVO FICTICIO ORIGINAL",
    });
    assert.equal(r.status, 201, r.texto);
    const id = r.json.accion_id;
    await e.sql(`UPDATE core.accion_personal SET archivo_revisa = $2 WHERE id = $1`, [id, `/uploads/${BASE_REL}`]);
    return id;
  }

  /** Estado observable completo: fila, firmas, notificaciones y documentos en disco. */
  async function estado(id) {
    const fila = await uno(
      `SELECT estado, motivo, tipo_accion_id, archivo_elabora, archivo_aprueba_th, archivo_revisa, codigo_elaboracion
         FROM core.accion_personal WHERE id = $1`,
      [id],
    );
    const firmas = (await e.sql(
      `SELECT rol_firma, orden, estado, firmante_id FROM core.accion_firma WHERE accion_id = $1 ORDER BY orden, rol_firma`,
      [id],
    )).rows;
    const notificaciones = (await uno(`SELECT count(*)::int AS n FROM core.notificacion_firma WHERE accion_id = $1`, [id])).n;
    return { fila, firmas, notificaciones };
  }

  /** Documentos firmados en disco de la acción (cualquier paso). */
  function documentos(codigo) {
    const dir = path.join(UP, "acciones", codigo, "firmas");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true }).filter((n) => n.endsWith(".pdf")).map((n) => path.join(dir, n));
  }
  const leerPublicado = (ruta) => fs.readFileSync(path.join(UP, ruta.replace(/^\/uploads\//, "")));

  async function esperarBloqueadas(fragmento, n = 1) {
    for (let i = 0; i < 4000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragmento],
      );
      if (rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`ninguna sesión llegó a esperar el bloqueo (${fragmento})`);
  }

  async function bloquearDuranteFirma() {
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.cargo FOR UPDATE");
    retencion = { n: 0 };
    retencion.libre = new Promise((r) => { retencion.liberar = r; });
  }
  async function esperarRetenidas(n = 1) {
    for (let i = 0; i < 4000; i++) {
      if (retencion.n >= n) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error("la firma no llegó a leer los datos del firmante");
  }

  // ── Comportamiento base preservado ───────────────────────────────────
  test("firma: publica documento, firma, estado y notificación; la cadena continúa y ningún documento previo se altera", { skip: sinPg }, async () => {
    const id = await crear();
    const r1 = await firmar("asistente", id);
    assert.equal(r1.status, 200, r1.texto);
    let s = await estado(id);
    assert.equal(s.fila.estado, "EN_FIRMA");
    assert.equal(s.fila.archivo_elabora, r1.json.archivo);
    assert.deepEqual(s.firmas.map((f) => [f.rol_firma, f.estado]), [["ELABORA", "FIRMADO"], ["APRUEBA_TH", "PENDIENTE"], ["APRUEBA_AUTORIDAD", "PENDIENTE"], ["RECIBIDO", "PENDIENTE"]]);
    assert.equal(s.firmas[0].firmante_id, ID.asistente.id);
    assert.equal(s.notificaciones, 1);
    const elabora = leerPublicado(r1.json.archivo);
    assert.equal(elabora.subarray(0, 5).toString(), "%PDF-");
    assert.notEqual(sha(elabora), baseSha, "documento firmado nuevo");

    const r2 = await firmar("responsable", id);
    assert.equal(r2.status, 200, r2.texto);
    s = await estado(id);
    assert.equal(s.fila.estado, "EN_FIRMA");
    assert.equal(s.fila.archivo_aprueba_th, r2.json.archivo);
    assert.equal(s.fila.archivo_elabora, r1.json.archivo, "el documento del paso anterior sigue referenciado");
    assert.equal(sha(leerPublicado(r1.json.archivo)), sha(elabora), "y sin cambios en disco");
    assert.equal(sha(fs.readFileSync(path.join(UP, BASE_REL))), baseSha, "documento base intacto");
    assert.equal(documentos(s.fila.codigo_elaboracion).length, 2);
  });

  // ── B2-01: ambos órdenes ─────────────────────────────────────────────
  test("B2-01: edición confirmada mientras la firma está en curso → 409 ACCION_MODIFICADA_DURANTE_FIRMA; nada se registra ni queda publicado; al reintentar se firma con los datos vigentes", { skip: sinPg }, async () => {
    const id = await crear();
    await bloquearDuranteFirma();
    const pFirma = firmar("asistente", id);
    await esperarRetenidas();

    const rEd = await editar(id, { motivo: "MOTIVO EDITADO DURANTE LA FIRMA" });
    assert.equal(rEd.status, 200, rEd.texto);
    const tras = await estado(id);

    await soltar();
    const r = await pFirma;
    assert.equal(r.status, 409, r.texto);
    assert.equal(r.json.codigo, "ACCION_MODIFICADA_DURANTE_FIRMA");
    assert.equal(r.json.reintentable, true);
    assert.deepEqual(await estado(id), tras, "la firma rechazada no cambia nada");
    assert.equal(tras.fila.estado, "BORRADOR");
    assert.equal(tras.fila.archivo_elabora, null);
    assert.equal(tras.notificaciones, 0);
    assert.equal(documentos(tras.fila.codigo_elaboracion).length, 0, "el documento no publicado se descartó");

    const r2 = await firmar("asistente", id);
    assert.equal(r2.status, 200, r2.texto);
    const s = await estado(id);
    assert.equal(s.fila.motivo, "MOTIVO EDITADO DURANTE LA FIRMA");
    assert.equal(s.fila.estado, "EN_FIRMA");
    assert.equal(documentos(s.fila.codigo_elaboracion).length, 1);
    const rTarde = await editar(id, { motivo: "OTRO MOTIVO" });
    assert.equal(rTarde.status, 409);
    assert.equal(rTarde.json.codigo, "ACCION_NO_BORRADOR");
  });

  // 01B.3 (D-05): la publicación revalida la sesión con la cuenta del firmante
  // bloqueada; un logout (o revocación) confirmado mientras la firma está en
  // curso impide publicar: 401, nada se registra y el documento se descarta.
  test("01B.3: sesión cerrada mientras la firma está en curso → 401 SESION_REVOCADA; nada se registra ni queda publicado", { skip: sinPg }, async () => {
    const id = await crear();
    const antes = await estado(id);
    const token = await e.sesion(ID.asistente);
    await bloquearDuranteFirma();
    const pFirma = pedir("POST", `/api/firmas/acciones/${id}/firmar`, token, { password: P12_CLAVE });
    await esperarRetenidas();
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204);
    await soltar();
    const r = await pFirma;
    assert.equal(r.status, 401, r.texto);
    assert.equal(r.json.codigo, "SESION_REVOCADA");
    assert.deepEqual(await estado(id), antes, "nada se registra");
    assert.equal(documentos(antes.fila.codigo_elaboracion).length, 0, "el documento no publicado se descartó");
    assert.equal((await firmar("asistente", id)).status, 200, "otra sesión vigente firma con normalidad");
  });

  test("B2-01: publicación en curso y edición en espera → la firma se publica; la edición ve EN_FIRMA (409 ACCION_NO_BORRADOR) y no cambia nada", { skip: sinPg }, async () => {
    const id = await crear();
    await barrera.query("BEGIN");
    await barrera.query(`SELECT 1 FROM core.accion_firma WHERE accion_id = $1 AND rol_firma = 'ELABORA' FOR UPDATE`, [id]);
    const pFirma = firmar("asistente", id);
    await esperarBloqueadas(ESPERA_PUBLICAR_FIRMA); // la publicación ya tiene la acción bloqueada
    const pEd = editar(id, { motivo: "MOTIVO QUE NO DEBE APLICARSE" });
    await esperarBloqueadas(ESPERA_EDICION_ACCION);

    await soltar();
    const [r, rEd] = await Promise.all([pFirma, pEd]);
    assert.equal(r.status, 200, r.texto);
    assert.equal(rEd.status, 409, rEd.texto);
    assert.equal(rEd.json.codigo, "ACCION_NO_BORRADOR");
    const s = await estado(id);
    assert.equal(s.fila.motivo, "MOTIVO FICTICIO ORIGINAL");
    assert.equal(s.fila.estado, "EN_FIRMA");
    assert.equal(s.fila.archivo_elabora, r.json.archivo);
    assert.equal(documentos(s.fila.codigo_elaboracion).length, 1);
  });

  test("B2-01: cambio de tipo (re-clonado) durante la firma → 409 FIRMA_NO_PENDIENTE; la cadena nueva queda intacta y nada se publica", { skip: sinPg }, async () => {
    const id = await crear();
    await bloquearDuranteFirma();
    const pFirma = firmar("asistente", id);
    await esperarRetenidas();
    const pEd = editar(id, { tipoAccionNombre: TIPO_A });
    await esperarBloqueadas(ESPERA_RECLONADO); // la edición ya tiene la acción bloqueada

    await soltar();
    const [r, rEd] = await Promise.all([pFirma, pEd]);
    assert.equal(rEd.status, 200, rEd.texto);
    assert.equal(r.status, 409, r.texto);
    assert.equal(r.json.codigo, "FIRMA_NO_PENDIENTE");
    const s = await estado(id);
    assert.equal(s.fila.tipo_accion_id, uid("b001"));
    assert.equal(s.fila.estado, "BORRADOR");
    assert.equal(s.fila.archivo_elabora, null);
    assert.ok(s.firmas.length > 0 && s.firmas.every((f) => f.estado === "PENDIENTE" && f.firmante_id === null), JSON.stringify(s.firmas));
    assert.equal(s.notificaciones, 0);
    assert.equal(documentos(s.fila.codigo_elaboracion).length, 0);
  });

  test("B2-01: dos firmas simultáneas del mismo paso (equivalentes) → una se publica, la otra 409 FIRMA_NO_PENDIENTE sin documento huérfano", { skip: sinPg }, async () => {
    const id = await crear();
    await bloquearDuranteFirma();
    const pA = firmar("asistente", id);
    const pB = firmar("auxiliar", id);
    await esperarRetenidas(2);
    await soltar();
    const rs = await Promise.all([pA, pB]);
    const ok = rs.filter((r) => r.status === 200);
    const rechazada = rs.filter((r) => r.status === 409);
    assert.equal(ok.length, 1, rs.map((r) => r.texto).join(" | "));
    assert.equal(rechazada.length, 1);
    assert.equal(rechazada[0].json.codigo, "FIRMA_NO_PENDIENTE");
    const s = await estado(id);
    assert.equal(s.fila.archivo_elabora, ok[0].json.archivo);
    assert.equal(s.firmas.filter((f) => f.estado === "FIRMADO").length, 1);
    assert.equal(s.notificaciones, 1);
    assert.equal(documentos(s.fila.codigo_elaboracion).length, 1, "solo el documento publicado");
    // El documento referenciado existe y es un PDF: el descarte de la firma
    // rechazada nunca alcanza al publicado (nombres únicos, escritura "wx").
    assert.equal(leerPublicado(ok[0].json.archivo).subarray(0, 5).toString(), "%PDF-");
  });

  test("N-04: nadie firma antes de su turno → 409 FIRMA_FUERA_DE_ORDEN, sin cambios ni documentos; en su turno, sí", { skip: sinPg }, async () => {
    const id = await crear();
    const antes = await estado(id);
    const r = await firmar("responsable", id);
    assert.equal(r.status, 409, r.texto);
    assert.equal(r.json.codigo, "FIRMA_FUERA_DE_ORDEN");
    assert.match(r.json.message, /ASISTENTE DE LA UATH/);
    assert.deepEqual(await estado(id), antes);
    assert.equal(documentos(antes.fila.codigo_elaboracion).length, 0);
    assert.equal((await firmar("asistente", id)).status, 200);
    assert.equal((await firmar("responsable", id)).status, 200);
  });

  test("N-03: certificado vencido → 400 con el motivo y sin efectos", { skip: sinPg }, async () => {
    const id = await crear();
    const antes = await estado(id);
    const ruta = path.join(UP, "certificados", `${ID.asistente.id}.p12`);
    const bueno = fs.readFileSync(ruta);
    fs.writeFileSync(ruta, await p12Ficticio({ hasta: Date.now() - 86_400_000 }));
    try {
      const r = await firmar("asistente", id);
      assert.equal(r.status, 400, r.texto);
      assert.match(r.json.message, /venció el \d{2}\/\d{2}\/\d{4}/);
      assert.deepEqual(await estado(id), antes);
    } finally {
      fs.writeFileSync(ruta, bueno);
    }
    assert.equal((await firmar("asistente", id)).status, 200);
  });

  test("B2-01: eliminación del borrador durante la firma → 404; nada publicado ni huérfano", { skip: sinPg }, async () => {
    const id = await crear();
    const { codigo_elaboracion: codigo } = (await estado(id)).fila;
    await bloquearDuranteFirma();
    const pFirma = firmar("asistente", id);
    await esperarRetenidas();
    const rDel = await pedir("DELETE", `/api/acciones/${id}`, t.responsable);
    assert.equal(rDel.status, 200, rDel.texto);
    await soltar();
    const r = await pFirma;
    assert.equal(r.status, 404, r.texto);
    assert.equal(await uno(`SELECT id FROM core.accion_personal WHERE id = $1`, [id]), undefined);
    assert.equal(documentos(codigo).length, 0);
  });

  // ── Fallos: sin cambios ──────────────────────────────────────────────
  test("B2-01 fallos: contraseña del certificado incorrecta (400) y bloqueo persistente en la publicación (409 reintentable) → sin cambios ni documentos", { skip: sinPg }, async () => {
    const id = await crear();
    const antes = await estado(id);

    const r1 = await firmar("asistente", id, "clave-incorrecta");
    assert.equal(r1.status, 400, r1.texto);
    assert.deepEqual(await estado(id), antes);
    assert.equal(documentos(antes.fila.codigo_elaboracion).length, 0);

    process.env.ADMIN_TX_LOCK_TIMEOUT_MS = "100";
    await barrera.query("BEGIN");
    await barrera.query(`SELECT id FROM core.accion_personal WHERE id = $1 FOR UPDATE`, [id]);
    const r2 = await firmar("asistente", id);
    await soltar();
    assert.equal(r2.status, 409, r2.texto);
    assert.equal(r2.json.reintentable, true);
    assert.deepEqual(await estado(id), antes);
    assert.equal(documentos(antes.fila.codigo_elaboracion).length, 0, "el documento no publicado se descartó");

    delete process.env.ADMIN_TX_LOCK_TIMEOUT_MS;
    const r3 = await firmar("asistente", id);
    assert.equal(r3.status, 200, r3.texto);
  });
});
