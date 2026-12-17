// INT-MASTER-1217 — Regresión LEGÍTIMA de los fixes del PO integrados desde
// master (2026-12-17) sobre la aplicación real y el PostgreSQL efímero, con
// datos y material criptográfico 100 % ficticios:
//
// - 8dd5855: PATCH /unidades-organicas/:id/notificar-aprobaciones (cargos,
//   validación, 404) y filtro de unidad en el aviso al correo fijo
//   (vacación certificada por UATH; permiso aprobado de un médico);
// - ef553e8: la certificación UATH ya no se rechaza cuando quien certifica
//   fue también jefe o jefe superior de la misma solicitud (sigue exigiendo
//   ser el UATH asignado);
// - af4803e: si el jefe superior configurado es la misma persona que el jefe
//   inmediato, la solicitud nace sin jefe superior (salta a UATH).
//
// El traslado sobre el mismo puesto (9ad4f84) se prueba en traslados.test.js.
// Los avisos por correo se observan por el intento de envío que registra el
// servicio de correo (el SMTP del aislamiento es inalcanzable: 127.0.0.1:9).
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, UNIDAD } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const P12_CLAVE = "clave-ficticia-int1217";
const BASE_REL = "fixtures-int1217/base-ficticia.pdf";
const CORREO_VACACIONES = "vacaciones@sith.test"; // db/fixtures/0001_ficticios.sql
const CORREO_PERMISOS = "permisos@sith.test";
const DENOMINACION_MEDICO = uid("a3f1");
const DENOMINACION_ORIGINAL = uid("a302");
const PUESTO_SERVIDOR3 = uid("e0004");

describe("INT-MASTER-1217 — fixes del PO integrados desde master", () => {
  let e;
  const t = {};
  const CUENTAS = ["admin", "responsable", "asistente", "auxiliar", "jefeArea", "gerente", "servidor3"];

  // Captura de los intentos de envío ([EMAIL] … <destinatario>).
  const registro = [];
  const original = { log: console.log, error: console.error };
  const capturar = (orig) => (...args) => {
    const linea = args.map(String).join(" ");
    if (linea.startsWith("[EMAIL]")) registro.push(linea);
    else orig(...args);
  };
  const intentos = (correo) => registro.filter((l) => l.includes(correo) && !l.includes("Transporter")).length;

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    const UP = process.env.UPLOADS_DIR;
    assert.ok(UP && fs.existsSync(UP), "UPLOADS_DIR aislado");

    // Certificado ficticio (sin valor legal) para la firma UATH.
    const { default: forge } = await import("node-forge");
    const claves = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = claves.publicKey;
    cert.serialNumber = "1217";
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 3600 * 1000);
    const attrs = [{ name: "commonName", value: "FIRMANTE FICTICIO INT1217" }, { name: "organizationName", value: "ENTORNO DE PRUEBAS" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(claves.privateKey, forge.md.sha256.create());
    const p12 = Buffer.from(
      forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(claves.privateKey, [cert], P12_CLAVE, { algorithm: "3des" })).getBytes(),
      "binary",
    );
    fs.mkdirSync(path.join(UP, "certificados"), { recursive: true });
    for (const k of ["responsable"]) {
      fs.writeFileSync(path.join(UP, "certificados", `${ID[k].id}.p12`), p12);
      await e.sql(`UPDATE core.firmante SET p12_path = $2, p12_activo = true WHERE id = $1`, [ID[k].id, `/uploads/certificados/${ID[k].id}.p12`]);
    }
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2; i++) doc.addPage([612, 1008]).drawText(`DOCUMENTO BASE FICTICIO INT1217 - PAGINA ${i + 1}`, { x: 50, y: 950, size: 10 });
    fs.mkdirSync(path.join(UP, path.dirname(BASE_REL)), { recursive: true });
    fs.writeFileSync(path.join(UP, BASE_REL), Buffer.from(await doc.save()));

    await e.sql(`INSERT INTO core.denominacion_puesto (id, codigo_legacy, nombre, origen) VALUES ($1, 'DP-F1217', 'MEDICO GENERAL (FICTICIO)', 'manual')`, [DENOMINACION_MEDICO]);

    for (const k of CUENTAS) t[k] = await e.sesion(ID[k]);
    console.log = capturar(original.log);
    console.error = capturar(original.error);
  });

  after(async () => {
    console.log = original.log;
    console.error = original.error;
    await e?.cerrar();
  });

  afterEach(async () => {
    if (sinPg) return;
    registro.length = 0;
    await e.sql(`UPDATE core.unidad_organica SET notificar_aprobaciones = true`);
    await e.sql(`UPDATE core.unidad_organica SET jefe_id = $2, jefe_superior_id = $3, omitir_jefe_superior = false WHERE id = $1`,
      [UNIDAD.LABORATORIO, ID.jefeArea.id, ID.gerente.id]);
    await e.sql(`UPDATE core.puesto SET denominacion_puesto_id = $2 WHERE id = $1`, [PUESTO_SERVIDOR3, DENOMINACION_ORIGINAL]);
    await e.sql(`DELETE FROM core.notificacion_permiso`);
    await e.sql(`DELETE FROM core.vacacion_solicitud WHERE servidor_id = $1`, [ID.servidor3.servidorId]);
    await e.sql(`DELETE FROM core.permiso_solicitud WHERE servidor_id = $1`, [ID.servidor3.servidorId]);
    await e.renovarRevocadas(t);
  });

  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const notificar = (unidad, token, body) => pedir("PATCH", `/api/permisos/unidades-organicas/${unidad}/notificar-aprobaciones`, token, body);
  const valor = async (unidad) => (await uno(`SELECT notificar_aprobaciones FROM core.unidad_organica WHERE id = $1`, [unidad])).notificar_aprobaciones;

  // ── 8dd5855: ruta de configuración ─────────────────────────────────────
  test("notificar-aprobaciones: ASIS, AUX, RESP y admin la alternan; la migración 0005 deja true por defecto", { skip: sinPg }, async () => {
    const { rows } = await e.sql(`SELECT DISTINCT notificar_aprobaciones FROM core.unidad_organica`);
    assert.deepEqual(rows, [{ notificar_aprobaciones: true }], "DEFAULT true: ninguna unidad cambia de comportamiento");
    for (const k of ["asistente", "auxiliar", "responsable", "admin"]) {
      const r = await notificar(UNIDAD.LABORATORIO, t[k], { notificar: false });
      assert.equal(r.status, 200, `${k}: ${r.texto}`);
      assert.equal(r.json.notificar_aprobaciones, false, k);
      assert.equal(await valor(UNIDAD.LABORATORIO), false, k);
      assert.equal((await notificar(UNIDAD.LABORATORIO, t[k], { notificar: true })).status, 200, k);
      assert.equal(await valor(UNIDAD.LABORATORIO), true, k);
    }
  });

  test("notificar-aprobaciones: jefe, gerente y servidor → 403 sin efectos; sin token → 401", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "gerente", "servidor3"]) {
      const r = await notificar(UNIDAD.LABORATORIO, t[k], { notificar: false });
      assert.equal(r.status, 403, `${k}: ${r.texto}`);
    }
    assert.equal((await notificar(UNIDAD.LABORATORIO, undefined, { notificar: false })).status, 401);
    assert.equal(await valor(UNIDAD.LABORATORIO), true);
  });

  test("notificar-aprobaciones: valor no booleano → 400; unidad inexistente → 404; ambos sin efectos", { skip: sinPg }, async () => {
    for (const cuerpo of [{}, { notificar: "false" }, { notificar: 0 }, { notificar: null }]) {
      const r = await notificar(UNIDAD.LABORATORIO, t.asistente, cuerpo);
      assert.equal(r.status, 400, `${JSON.stringify(cuerpo)}: ${r.texto}`);
    }
    assert.equal((await notificar(uid("dfff"), t.asistente, { notificar: false })).status, 404);
    assert.equal(await valor(UNIDAD.LABORATORIO), true);
  });

  test("GET /jefes expone notificar_aprobaciones por unidad", { skip: sinPg }, async () => {
    await e.sql(`UPDATE core.unidad_organica SET notificar_aprobaciones = false WHERE id = $1`, [UNIDAD.LABORATORIO]);
    const r = await pedir("GET", "/api/permisos/jefes", t.asistente);
    assert.equal(r.status, 200, r.texto);
    const lab = r.json.find((u) => (u.unidad_id ?? u.id) === UNIDAD.LABORATORIO);
    assert.ok(lab, "la unidad aparece en el listado");
    assert.equal(lab.notificar_aprobaciones, false);
  });

  // ── Vacaciones: certificación UATH (ef553e8 + filtro 8dd5855) ──────────
  async function vacacionPendienteUath({ jefe = ID.jefeArea.id, gerente = ID.gerente.id } = {}) {
    return (await uno(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado,
                                            jefe_firmante_id, gerente_id, uath_id, archivo_solicitante, archivo_jefe, archivo_superior)
       VALUES ($1, 'VACACION_PROGRAMADA', '2026-05-04', '2026-05-05', 2, 'PENDIENTE_UATH', $2, $3, $4, $5, $5, $5) RETURNING id`,
      [ID.servidor3.servidorId, jefe, gerente, ID.responsable.id, `/uploads/${BASE_REL}`],
    )).id;
  }
  const certificar = (id, token) => pedir("POST", `/api/permisos/${id}/confirmar-firma-uath`, token, { password: P12_CLAVE });
  const estadoVac = async (id) => (await uno(`SELECT estado FROM core.vacacion_solicitud WHERE id = $1`, [id])).estado;

  for (const [caso, roles] of [
    ["fue el jefe inmediato", { jefe: ID.responsable.id }],
    ["fue el jefe superior", { gerente: ID.responsable.id }],
    ["fue jefe inmediato y superior", { jefe: ID.responsable.id, gerente: ID.responsable.id }],
  ]) {
    test(`ef553e8: el UATH asignado que ${caso} de la misma solicitud certifica → 200 APROBADO`, { skip: sinPg }, async () => {
      const id = await vacacionPendienteUath(roles);
      const r = await certificar(id, t.responsable);
      assert.equal(r.status, 200, r.texto);
      assert.equal(await estadoVac(id), "APROBADO");
    });
  }

  test("ef553e8: quien no es el UATH asignado sigue recibiendo 403 aunque haya sido jefe de la solicitud (sin efectos)", { skip: sinPg }, async () => {
    const id = await vacacionPendienteUath();
    for (const k of ["jefeArea", "gerente", "asistente"]) {
      const r = await certificar(id, t[k]);
      assert.equal(r.status, 403, `${k}: ${r.texto}`);
    }
    assert.equal(await estadoVac(id), "PENDIENTE_UATH");
  });

  test("8dd5855: vacación certificada — aviso al correo fijo solo si la unidad del servidor notifica; el servidor siempre recibe el suyo", { skip: sinPg }, async () => {
    const correoServidor = (await uno(`SELECT email FROM core.servidor WHERE id = $1`, [ID.servidor3.servidorId])).email;
    // Unidad excluida.
    await e.sql(`UPDATE core.unidad_organica SET notificar_aprobaciones = false WHERE id = $1`, [UNIDAD.LABORATORIO]);
    let id = await vacacionPendienteUath();
    assert.equal((await certificar(id, t.responsable)).status, 200);
    assert.equal(intentos(CORREO_VACACIONES), 0, "unidad excluida: sin aviso al correo fijo");
    assert.equal(intentos(correoServidor), 1, "el servidor recibe su aviso");
    // Unidad incluida (valor por defecto).
    registro.length = 0;
    await e.sql(`DELETE FROM core.notificacion_permiso WHERE vacacion_solicitud_id = $1`, [id]);
    await e.sql(`DELETE FROM core.vacacion_solicitud WHERE id = $1`, [id]);
    await e.sql(`UPDATE core.unidad_organica SET notificar_aprobaciones = true WHERE id = $1`, [UNIDAD.LABORATORIO]);
    id = await vacacionPendienteUath();
    assert.equal((await certificar(id, t.responsable)).status, 200);
    assert.equal(intentos(CORREO_VACACIONES), 1, "unidad incluida: aviso al correo fijo");
  });

  // ── Permisos por horas: filtro 8dd5855 sobre la regla de médicos ───────
  async function permisoPendiente() {
    return (await uno(
      `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                                           horas_solicitadas, motivo, estado, jefe_firmante_id)
       SELECT $1, pt.id, $2, '2026-04-06', '09:00', '11:00', 2, 'MOTIVO FICTICIO', 'PENDIENTE', $3
         FROM core.permiso_tipo pt WHERE pt.nombre = 'PERMISO PERSONAL (FICTICIO)' RETURNING id`,
      [ID.servidor3.servidorId, UNIDAD.LABORATORIO, ID.jefeArea.id],
    )).id;
  }
  const aprobar = (id) => pedir("PUT", `/api/permisos/${id}/responder`, t.jefeArea, { estado: "APROBADO" });

  test("8dd5855: permiso aprobado — aviso al correo fijo solo si es médico Y su unidad notifica (la regla de médicos no cambia)", { skip: sinPg }, async () => {
    for (const [medico, notifica, esperado] of [
      [false, true, 0],
      [true, true, 1],
      [true, false, 0],
      [false, false, 0],
    ]) {
      registro.length = 0;
      await e.sql(`UPDATE core.puesto SET denominacion_puesto_id = $2 WHERE id = $1`, [PUESTO_SERVIDOR3, medico ? DENOMINACION_MEDICO : DENOMINACION_ORIGINAL]);
      await e.sql(`UPDATE core.unidad_organica SET notificar_aprobaciones = $2 WHERE id = $1`, [UNIDAD.LABORATORIO, notifica]);
      const id = await permisoPendiente();
      const r = await aprobar(id);
      assert.equal(r.status, 200, r.texto);
      assert.equal(intentos(CORREO_PERMISOS), esperado, `médico=${medico}, unidad notifica=${notifica}`);
      await e.sql(`DELETE FROM core.notificacion_permiso WHERE solicitud_id = $1`, [id]);
      await e.sql(`DELETE FROM core.permiso_solicitud WHERE id = $1`, [id]);
    }
  });

  // ── af4803e: jefe superior repetido ────────────────────────────────────
  const solicitar = () =>
    pedir("POST", "/api/permisos/solicitar-vacacion", t.servidor3, {
      tipo: "VACACION_PROGRAMADA", fecha_inicio: "2026-08-03", fecha_fin: "2026-08-04", dias_solicitados: 2,
    });
  const nacida = async () =>
    uno(`SELECT jefe_firmante_id, gerente_id, estado FROM core.vacacion_solicitud WHERE servidor_id = $1`, [ID.servidor3.servidorId]);

  test("af4803e: jefe superior distinto del jefe → la solicitud nace con ambos (control)", { skip: sinPg }, async () => {
    const r = await solicitar();
    assert.equal(r.status, 201, r.texto);
    assert.deepEqual(await nacida(), { jefe_firmante_id: ID.jefeArea.id, gerente_id: ID.gerente.id, estado: "PENDIENTE_JEFE" });
  });

  test("af4803e: jefe superior = jefe inmediato → la solicitud nace sin jefe superior (salta a UATH tras el jefe)", { skip: sinPg }, async () => {
    await e.sql(`UPDATE core.unidad_organica SET jefe_superior_id = jefe_id WHERE id = $1`, [UNIDAD.LABORATORIO]);
    const r = await solicitar();
    assert.equal(r.status, 201, r.texto);
    assert.deepEqual(await nacida(), { jefe_firmante_id: ID.jefeArea.id, gerente_id: null, estado: "PENDIENTE_JEFE" });
  });

  test("af4803e: sin jefe inmediato y sin jefe superior no se confunde null = null con jefe repetido", { skip: sinPg }, async () => {
    await e.sql(`UPDATE core.unidad_organica SET jefe_id = NULL, jefe_superior_id = $2 WHERE id = $1`, [UNIDAD.LABORATORIO, ID.gerente.id]);
    const r = await solicitar();
    assert.equal(r.status, 201, r.texto);
    assert.deepEqual(await nacida(), { jefe_firmante_id: null, gerente_id: ID.gerente.id, estado: "PENDIENTE_JEFE" });
  });
});
