// 01B.3 — CA-2 sobre las escrituras críticas del alcance aprobado (corrección
// de aceptación B-02 de la revisión de Codex) y orden de bloqueo de la baja
// del servidor (R6). Regresión LEGÍTIMA sobre la aplicación real, el
// PostgreSQL efímero y los motores de firma reales, con datos y material
// criptográfico 100 % ficticios (certificado autofirmado generado aquí con
// node-forge; documento base generado con pdf-lib).
//
// Para cada operación:
// - «revocada durante la espera»: una conexión de barrera bloquea la fila de
//   la cuenta del actor (FOR UPDATE); la operación queda esperando su
//   verificación de sesión bajo bloqueo (FOR SHARE); se confirma el logout de
//   ESA sesión (no espera: solo toca core.sesion); al liberar la barrera, la
//   operación ve la sesión revocada → 401 y NINGÚN efecto (BD y disco);
// - «control»: con una sesión nueva, la misma operación se completa con su
//   comportamiento de siempre (las reglas de negocio no cambian).
// Además, el orden inverso (aquí sobre la respuesta a un permiso; en acciones y
// administración lo cubre concurrencia.test.js): la operación que ya validó su
// sesión se completa y el logout espera a que termine.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sinPg, conectar } from "../../support/bd.js";
import { peticion } from "../../support/http.js";
import { iniciarEscenario, ID, ACCION, UNIDAD } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const P12_CLAVE = "clave-ficticia-01b3";
const BASE_REL = "fixtures-01b3/base-ficticia.pdf";
const ACC_RECEPCION = uid("ac31");
const ACC_ELIMINAR = uid("ac32");
const ESPERA_FIRMANTE = "FROM core.firmante WHERE id = $1 FOR SHARE";
const ESPERA_CUENTA_SERVIDOR = "FROM core.usuario_servidor us JOIN core.servidor sv ON sv.id = us.servidor_id";

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

describe("01B.3 — CA-2: escrituras críticas revalidan la sesión bajo bloqueo (B-02) y orden de la baja (R6)", () => {
  let e;
  let barrera;
  let monitor;
  let UP;
  let p12;
  const t = {};
  const CUENTAS = ["admin", "responsable", "asistente", "asistente2", "jefeArea", "gerente", "servidor3"];

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    UP = process.env.UPLOADS_DIR;
    assert.ok(UP && fs.existsSync(UP), "UPLOADS_DIR aislado");

    // Certificado ficticio común (sin valor legal).
    const { default: forge } = await import("node-forge");
    const claves = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = claves.publicKey;
    cert.serialNumber = "01b3";
    cert.validity.notBefore = new Date(Date.now() - 60_000);
    cert.validity.notAfter = new Date(Date.now() + 24 * 3600 * 1000);
    const attrs = [{ name: "commonName", value: "FIRMANTE FICTICIO 01B3" }, { name: "organizationName", value: "ENTORNO DE PRUEBAS" }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(claves.privateKey, forge.md.sha256.create());
    p12 = Buffer.from(
      forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(claves.privateKey, [cert], P12_CLAVE, { algorithm: "3des" })).getBytes(),
      "binary",
    );
    fs.mkdirSync(path.join(UP, "certificados"), { recursive: true });
    for (const k of ["jefeArea", "gerente", "responsable", "asistente2"]) {
      fs.writeFileSync(path.join(UP, "certificados", `${ID[k].id}.p12`), p12);
      await e.sql(`UPDATE core.firmante SET p12_path = $2, p12_activo = true WHERE id = $1`, [ID[k].id, `/uploads/certificados/${ID[k].id}.p12`]);
    }
    fs.writeFileSync(path.join(UP, "certificados", `${ID.servidor3.servidorId}.p12`), p12);
    await e.sql(`UPDATE core.servidor SET p12_path = $2, p12_activo = true WHERE id = $1`,
      [ID.servidor3.servidorId, `/uploads/certificados/${ID.servidor3.servidorId}.p12`]);

    // Documento base ficticio (dos páginas).
    const { PDFDocument } = await import("@cantoo/pdf-lib");
    const doc = await PDFDocument.create();
    for (let i = 0; i < 2; i++) doc.addPage([612, 1008]).drawText(`DOCUMENTO BASE FICTICIO 01B3 - PAGINA ${i + 1}`, { x: 50, y: 950, size: 10 });
    fs.mkdirSync(path.join(UP, path.dirname(BASE_REL)), { recursive: true });
    fs.writeFileSync(path.join(UP, BASE_REL), Buffer.from(await doc.save()));

    // Acciones ficticias adicionales: una APROBADA con recepción pendiente de
    // servidor3 y un BORRADOR para eliminar.
    await e.sql(
      `INSERT INTO core.accion_personal (id, tipo_accion_id, servidor_id, puesto_id, motivo, estado, archivo_aprueba_autoridad, codigo_elaboracion)
       VALUES ($1, $3, $4, $5, 'MOTIVO FICTICIO', 'APROBADO', $6, 'FICT-01B3-REC'),
              ($2, $3, $4, $5, 'MOTIVO FICTICIO', 'BORRADOR', NULL, 'FICT-01B3-DEL')`,
      [ACC_RECEPCION, ACC_ELIMINAR, uid("b001"), ID.servidor3.servidorId, uid("e0004"), `/uploads/${BASE_REL}`],
    );
    await e.sql(
      `INSERT INTO core.accion_firma (accion_id, rol_firma, orden, servidor_id, estado) VALUES ($1, 'RECIBIDO', 6, $2, 'PENDIENTE')`,
      [ACC_RECEPCION, ID.servidor3.servidorId],
    );

    for (const k of CUENTAS) t[k] = await e.sesion(ID[k]);
  });

  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });

  afterEach(async () => {
    if (sinPg) return;
    await barrera.query("ROLLBACK").catch(() => {});
    await e.renovarRevocadas(t);
  });

  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const todas = async (sql, p) => (await e.sql(sql, p)).rows;
  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  /** Directorio de documentos de una acción: el que usan las rutas (código o id). */
  const dirAccion = async (id) =>
    `acciones/${(await uno("SELECT codigo_elaboracion FROM core.accion_personal WHERE id = $1", [id])).codigo_elaboracion || id}`;
  const revocada401 = (r) => {
    assert.equal(r.status, 401, r.texto);
    assert.equal(r.json?.codigo, "SESION_REVOCADA", r.texto);
  };
  /** Archivos (ruta relativa → sha) bajo un subdirectorio de UPLOADS_DIR. */
  const archivos = (rel) => {
    const base = path.join(UP, rel);
    if (!fs.existsSync(base)) return {};
    const salida = {};
    for (const f of fs.readdirSync(base, { recursive: true })) {
      const p = path.join(base, f);
      if (fs.statSync(p).isFile()) salida[f] = sha(fs.readFileSync(p));
    }
    return salida;
  };
  function multipart(token, ruta, nombre, tipo, contenido) {
    const limite = `----sith01b3${crypto.randomUUID()}`;
    const cuerpo = Buffer.concat([
      Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="file"; filename="${nombre}"\r\nContent-Type: ${tipo}\r\n\r\n`),
      contenido,
      Buffer.from(`\r\n--${limite}--\r\n`),
    ]);
    return peticion(e.port, {
      method: "POST",
      path: ruta,
      headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${limite}`, "content-length": cuerpo.length },
      body: cuerpo,
    });
  }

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

  /**
   * Revocación (logout de ESA sesión) confirmada mientras la operación espera
   * la verificación de su sesión bajo bloqueo → 401 y `estado()` sin cambios.
   */
  async function revocadaDuranteLaEspera({ identidad, servidor = false, operar, estado, espera }) {
    const token = await e.sesion(ID[identidad]);
    const antes = await estado();
    await barrera.query("BEGIN");
    if (servidor) {
      await barrera.query("SELECT 1 FROM core.usuario_servidor WHERE servidor_id = $1 FOR UPDATE", [ID[identidad].servidorId]);
    } else {
      await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [ID[identidad].id]);
    }
    const p = operar(token);
    await esperarBloqueadas(espera ?? (servidor ? ESPERA_CUENTA_SERVIDOR : ESPERA_FIRMANTE));
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204, "el logout no espera a la operación");
    await barrera.query("COMMIT");
    revocada401(await p);
    assert.deepEqual(await estado(), antes, "sin efectos");
  }

  // ── Acciones de personal ─────────────────────────────────────────────
  test("eliminación de una acción: revocada durante la espera → 401 sin efectos; control → 200", { skip: sinPg }, async () => {
    const estado = async () => ({
      filas: (await uno("SELECT count(*)::int AS n FROM core.accion_personal WHERE id = $1", [ACC_ELIMINAR])).n,
    });
    const operar = (token) => pedir("DELETE", `/api/acciones/${ACC_ELIMINAR}`, token);
    await revocadaDuranteLaEspera({ identidad: "responsable", operar, estado });
    const r = await operar(await e.sesion(ID.responsable));
    assert.equal(r.status, 200, r.texto);
    assert.deepEqual(await estado(), { filas: 0 });
  });

  test("insubsistencia: revocada durante la espera → 401 sin efectos; control → 200", { skip: sinPg }, async () => {
    const id = ACCION.enFirmaServidor2;
    const estado = () => uno("SELECT estado, motivo_insubsistente FROM core.accion_personal WHERE id = $1", [id]);
    const operar = (token) => pedir("PUT", `/api/acciones/${id}/insubsistente`, token, { motivo: "MOTIVO FICTICIO" });
    await revocadaDuranteLaEspera({ identidad: "admin", operar, estado });
    const r = await operar(await e.sesion(ID.admin));
    assert.equal(r.status, 200, r.texto);
    assert.equal((await estado()).estado, "INSUBSISTENTE");
  });

  test("subida de anexo: revocada durante la espera → 401, sin fila ni archivo; control → 201", { skip: sinPg }, async () => {
    const id = ACCION.borradorServidor2;
    const dir = await dirAccion(id);
    const estado = async () => ({
      filas: (await todas("SELECT nombre_archivo FROM core.accion_personal_anexo WHERE accion_personal_id = $1 ORDER BY id", [id])).map((f) => f.nombre_archivo),
      disco: archivos(dir),
    });
    const contenido = Buffer.from("%PDF-1.4\n% ANEXO FICTICIO 01B3\n");
    const operar = (token) => multipart(token, `/api/acciones/${id}/anexos`, "anexo-ficticio.pdf", "application/pdf", contenido);
    await revocadaDuranteLaEspera({ identidad: "asistente", operar, estado });
    const r = await operar(await e.sesion(ID.asistente));
    assert.equal(r.status, 201, r.texto);
    const despues = await estado();
    assert.equal(despues.filas.length, 1);
    assert.equal(Object.keys(despues.disco).length, 1);
  });

  test("eliminación de anexo: revocada durante la espera → 401, fila y archivo intactos; control → 200", { skip: sinPg }, async () => {
    const id = ACCION.borradorServidor2;
    const dir = path.join(UP, await dirAccion(id), "anexos");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "para-eliminar.pdf"), "%PDF-1.4\n% ANEXO A ELIMINAR\n");
    const { id: anexoId } = await uno(
      `INSERT INTO core.accion_personal_anexo (accion_personal_id, nombre_original, nombre_archivo, mime_type, tamano_bytes, ruta_relativa)
       VALUES ($1, 'para-eliminar.pdf', 'para-eliminar.pdf', 'application/pdf', 30, '/uploads/acciones/x/anexos/para-eliminar.pdf') RETURNING id`,
      [id],
    );
    const estado = async () => ({
      fila: (await uno("SELECT count(*)::int AS n FROM core.accion_personal_anexo WHERE id = $1", [anexoId])).n,
      archivo: fs.existsSync(path.join(dir, "para-eliminar.pdf")),
    });
    const operar = (token) => pedir("DELETE", `/api/acciones/${id}/anexos/${anexoId}`, token);
    await revocadaDuranteLaEspera({ identidad: "asistente", operar, estado });
    const r = await operar(await e.sesion(ID.asistente));
    assert.equal(r.status, 200, r.texto);
    assert.deepEqual(await estado(), { fila: 0, archivo: false });
  });

  // ── Firma de recepción y carga de certificados ───────────────────────
  test("firma de recepción (servidor): revocada durante la espera → 401, sin registro ni documento; control → 200", { skip: sinPg }, async () => {
    const dirRec = await dirAccion(ACC_RECEPCION);
    const estado = async () => ({
      accion: await uno("SELECT archivo_recibido FROM core.accion_personal WHERE id = $1", [ACC_RECEPCION]),
      firma: await uno("SELECT estado, firmado_en FROM core.accion_firma WHERE accion_id = $1 AND rol_firma = 'RECIBIDO'", [ACC_RECEPCION]),
      disco: archivos(dirRec),
    });
    const operar = (token) => pedir("POST", `/api/firmas/acciones/${ACC_RECEPCION}/firmar-recepcion`, token, { password: P12_CLAVE });
    await revocadaDuranteLaEspera({ identidad: "servidor3", servidor: true, operar, estado });
    const r = await operar(await e.sesion(ID.servidor3));
    assert.equal(r.status, 200, r.texto);
    const despues = await estado();
    assert.equal(despues.firma.estado, "FIRMADO");
    assert.ok(despues.accion.archivo_recibido, "documento registrado");
    assert.equal(Object.keys(despues.disco).length, 1);
  });

  test("carga de certificado: revocada durante la espera → 401, el certificado vigente NO se sustituye y no quedan temporales; control → 200", { skip: sinPg }, async () => {
    const id = ID.asistente2.id;
    const nuevo = Buffer.concat([p12, Buffer.from("-otra-version")]); // contenido distinto (la ruta no lo interpreta)
    const estado = async () => ({
      bd: await uno("SELECT p12_path, p12_activo FROM core.firmante WHERE id = $1", [id]),
      disco: archivos("certificados"),
    });
    const operar = (token) => multipart(token, "/api/firmas/subir-p12", "certificado-ficticio.p12", "application/x-pkcs12", nuevo);
    // F-01: la carga bloquea primero la cuenta del titular (FOR NO KEY UPDATE,
    // serializa sus subidas) y después revalida la sesión: espera ahí.
    await revocadaDuranteLaEspera({ identidad: "asistente2", operar, estado, espera: "FROM core.firmante WHERE id = $1 FOR NO KEY UPDATE" });
    const r = await operar(await e.sesion(ID.asistente2));
    assert.equal(r.status, 200, r.texto);
    // F-01.1: cada carga crea una versión `<id>.v-<uuid>.p12` y p12_path la referencia.
    const version = r.json.p12_path.replace("/uploads/certificados/", "");
    assert.match(version, new RegExp(`^${id}\\.v-[0-9a-f-]{36}\\.p12$`), "versión referenciada");
    const despues = await estado();
    assert.deepEqual(despues.bd, { p12_path: r.json.p12_path, p12_activo: true });
    assert.equal(despues.disco[version], sha(nuevo), "certificado sustituido");
    assert.equal(despues.disco[`${id}.p12`], undefined, "la versión anterior, ya sin referencia, se retira");
    assert.ok(!Object.keys(despues.disco).some((f) => f.includes(".subida-")), "sin temporales");
  });

  // ── Aprobaciones de permisos y vacaciones ────────────────────────────
  async function nuevoPermiso() {
    return (await uno(
      `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                                           horas_solicitadas, motivo, estado, jefe_firmante_id)
       SELECT $1, pt.id, $2, '2026-04-06', '09:00', '11:00', 2, 'MOTIVO FICTICIO', 'PENDIENTE', $3
         FROM core.permiso_tipo pt WHERE pt.nombre = 'PERMISO PERSONAL (FICTICIO)' RETURNING id`,
      [ID.servidor3.servidorId, UNIDAD.LABORATORIO, ID.jefeArea.id],
    )).id;
  }
  const estadoPermiso = (id) => async () => ({
    solicitud: await uno("SELECT estado, observacion_jefe, fecha_respuesta FROM core.permiso_solicitud WHERE id = $1", [id]),
    saldo: await uno("SELECT horas_usadas::text FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]),
    movimientos: (await uno("SELECT count(*)::int AS n FROM core.permiso_movimiento WHERE solicitud_id = $1", [id])).n,
    auditoria: (await uno("SELECT count(*)::int AS n FROM core.auditoria WHERE recurso_tipo = 'permiso_solicitud' AND recurso_id = $1::text", [id])).n,
  });

  test("respuesta a un permiso (jefe): revocada durante la espera → 401 sin efectos; control → 200 (aprobado y descontado)", { skip: sinPg }, async () => {
    const id = await nuevoPermiso();
    const estado = estadoPermiso(id);
    const operar = (token) => pedir("PUT", `/api/permisos/${id}/responder`, token, { estado: "APROBADO" });
    await revocadaDuranteLaEspera({ identidad: "jefeArea", operar, estado });
    const r = await operar(await e.sesion(ID.jefeArea));
    assert.equal(r.status, 200, r.texto);
    const despues = await estado();
    assert.equal(despues.solicitud.estado, "APROBADO");
    assert.equal(despues.auditoria, 1, "aprobación auditada");
  });

  test("orden inverso (permiso): la respuesta que ya validó su sesión se completa; el logout espera y se aplica después", { skip: sinPg }, async () => {
    const id = await nuevoPermiso();
    const token = await e.sesion(ID.jefeArea);
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.permiso_solicitud WHERE id = $1 FOR UPDATE", [id]);
    const p = pedir("PUT", `/api/permisos/${id}/responder`, token, { estado: "RECHAZADO" });
    await esperarBloqueadas("FROM core.permiso_solicitud WHERE id = $1 AND jefe_firmante_id = $2 FOR UPDATE");
    const salida = pedir("POST", "/api/auth/logout", token);
    await esperarBloqueadas("UPDATE core.sesion SET revocada_en");
    await barrera.query("COMMIT");
    assert.equal((await p).status, 200);
    assert.equal((await salida).status, 204);
    assert.equal((await estadoPermiso(id)()).solicitud.estado, "RECHAZADO");
    revocada401(await pedir("GET", "/api/tipos-accion", token));
  });

  async function nuevaVacacion(estadoInicial) {
    return (await uno(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado,
                                            jefe_firmante_id, gerente_id, uath_id, archivo_solicitante, archivo_jefe, archivo_superior)
       VALUES ($1, 'VACACION_PROGRAMADA', '2026-05-04', '2026-05-05', 2, $2, $3, $4, $5, $6, $6, $6) RETURNING id`,
      [ID.servidor3.servidorId, estadoInicial, ID.jefeArea.id, ID.gerente.id, ID.responsable.id, `/uploads/${BASE_REL}`],
    )).id;
  }
  const estadoVacacion = (id) => async () => ({
    solicitud: await uno(
      `SELECT estado, archivo_jefe, archivo_superior, archivo_uath, observacion_jefe,
              fecha_respuesta_jefe, fecha_respuesta_gerente, fecha_respuesta_uath FROM core.vacacion_solicitud WHERE id = $1`,
      [id],
    ),
    saldo: await uno("SELECT horas_usadas::text FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]),
    notificaciones: (await uno("SELECT count(*)::int AS n FROM core.notificacion_permiso WHERE vacacion_solicitud_id = $1", [id])).n,
    auditoria: (await uno("SELECT count(*)::int AS n FROM core.auditoria WHERE recurso_tipo = 'vacacion_solicitud' AND recurso_id = $1::text", [id])).n,
    disco: archivos(`vacaciones/solicitud_${id}`),
  });

  test("negación de vacaciones (jefe): revocada durante la espera → 401 sin efectos; control → 200 (NEGADO)", { skip: sinPg }, async () => {
    const id = await nuevaVacacion("PENDIENTE_JEFE");
    const estado = estadoVacacion(id);
    const operar = (token) => pedir("PUT", `/api/permisos/${id}/responder-vacacion`, token, { aprobado: false, observacion: "OBS FICTICIA" });
    await revocadaDuranteLaEspera({ identidad: "jefeArea", operar, estado });
    const r = await operar(await e.sesion(ID.jefeArea));
    assert.equal(r.status, 200, r.texto);
    assert.equal((await estado()).solicitud.estado, "NEGADO");
  });

  for (const [etapa, ruta, identidad, inicial, siguiente] of [
    ["jefe inmediato", "confirmar-firma-jefe", "jefeArea", "PENDIENTE_JEFE", "PENDIENTE_GERENTE"],
    ["jefe superior", "confirmar-firma-superior", "gerente", "PENDIENTE_GERENTE", "PENDIENTE_UATH"],
    ["UATH", "confirmar-firma-uath", "responsable", "PENDIENTE_UATH", "APROBADO"],
  ]) {
    test(`firma de vacaciones (${etapa}): revocada durante la espera → 401, sin firma, saldo ni documento; control → ${siguiente}`, { skip: sinPg }, async () => {
      const id = await nuevaVacacion(inicial);
      const estado = estadoVacacion(id);
      const operar = (token) => pedir("POST", `/api/permisos/${id}/${ruta}`, token, { password: P12_CLAVE });
      await revocadaDuranteLaEspera({ identidad, operar, estado });
      const r = await operar(await e.sesion(ID[identidad]));
      assert.equal(r.status, 200, r.texto);
      const despues = await estado();
      assert.equal(despues.solicitud.estado, siguiente);
      assert.ok(Object.keys(despues.disco).length >= 1, "documento firmado publicado");
    });
  }

  // ── R6: orden de bloqueo de la baja del servidor ─────────────────────
  test("R6: la baja del servidor toma el orden administrativo (firmantes → sesión → servidor); sin interbloqueo con un restablecimiento en curso", { skip: sinPg }, async () => {
    // Servidor ficticio con cuenta de servidor y cuenta de firmante vinculada.
    const sv = uid("5b06");
    const cedula = "9999999961";
    const firmanteVinc = uid("fb06");
    await e.sql(
      `INSERT INTO core.servidor (id, numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'SERVIDOR FICTICIO R6', 'ACTIVO', 'manual', 'r6@sith.test', '2022-04-01', 30, true)`,
      [sv, cedula],
    );
    await e.sql(`INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
                 SELECT $1, password_hash, true, false FROM core.usuario_servidor WHERE servidor_id = $2`, [sv, ID.servidor3.servidorId]);
    await e.sql(`INSERT INTO core.firmante (id, numero_identificacion, nombre, cargo_id, password_hash, activo)
                 SELECT $1, $2, 'FIRMANTE FICTICIO R6', cargo_id, password_hash, true FROM core.firmante WHERE id = $3`,
      [firmanteVinc, cedula, ID.jefeArea.id]);
    const versiones = async () => uno(
      `SELECT (SELECT version_sesion::int FROM core.usuario_servidor WHERE servidor_id = $1) AS cuenta,
              (SELECT version_sesion::int FROM core.firmante WHERE id = $2) AS firmante,
              (SELECT activo FROM core.servidor WHERE id = $1) AS activo`,
      [sv, firmanteVinc],
    );
    const v0 = await versiones();

    // La barrera reproduce el orden de un restablecimiento administrativo:
    // primero el firmante vinculado (paso 1) ...
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [firmanteVinc]);
    const baja = pedir("PATCH", `/api/servidores/${sv}/activo`, t.asistente, { activo: false });
    // ... la baja espera en el MISMO primer paso (firmantes), sin haber tocado
    // el servidor ni la cuenta;
    await esperarBloqueadas("FROM core.firmante\n      WHERE id = ANY($1::uuid[]) OR numero_identificacion = ANY($2::text[])");
    // ... así que el restablecimiento puede tomar el servidor y la cuenta (paso 2)
    // sin esperar (con el orden anterior, la baja ya los tenía: interbloqueo).
    await barrera.query("SET LOCAL lock_timeout = '2s'");
    await barrera.query("SELECT 1 FROM core.servidor sv JOIN core.usuario_servidor us ON us.servidor_id = sv.id WHERE sv.id = $1 FOR UPDATE OF sv, us", [sv]);
    await barrera.query("COMMIT");

    const r = await baja;
    assert.equal(r.status, 200, r.texto);
    const v1 = await versiones();
    assert.equal(v1.activo, false);
    assert.equal(v1.cuenta, v0.cuenta + 1, "T5: cuenta de servidor revocada");
    assert.equal(v1.firmante, v0.firmante + 1, "T5: cuenta de firmante vinculada revocada");
  });

  test("R6: un interbloqueo o una espera agotada en la baja → reintento y, si persiste, 409 reintentable sin efectos", { skip: sinPg }, async () => {
    process.env.ADMIN_TX_LOCK_TIMEOUT_MS = "100";
    try {
      const sv = ID.servidor3.servidorId;
      const antes = await uno("SELECT activo, (SELECT version_sesion::int FROM core.usuario_servidor WHERE servidor_id = $1) AS v FROM core.servidor WHERE id = $1", [sv]);
      await barrera.query("BEGIN");
      await barrera.query("SELECT 1 FROM core.servidor WHERE id = $1 FOR UPDATE", [sv]);
      // Espera acotada también en la prueba: si la ruta no aplicara su espera
      // limitada, la prueba falla en lugar de quedar bloqueada.
      const p = pedir("PATCH", `/api/servidores/${sv}/activo`, t.asistente, { activo: false });
      const r = await Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), 5000))]);
      await barrera.query("ROLLBACK");
      if (r === null) {
        await p;
        assert.fail("la baja no aplicó una espera acotada de bloqueo");
      }
      assert.equal(r.status, 409, r.texto);
      assert.equal(r.json.reintentable, true);
      assert.deepEqual(
        await uno("SELECT activo, (SELECT version_sesion::int FROM core.usuario_servidor WHERE servidor_id = $1) AS v FROM core.servidor WHERE id = $1", [sv]),
        antes,
        "sin efectos",
      );
    } finally {
      delete process.env.ADMIN_TX_LOCK_TIMEOUT_MS;
    }
  });

  test("la baja del servidor también revalida la sesión del actor bajo bloqueo (revocada durante la espera → 401 sin efectos)", { skip: sinPg }, async () => {
    const sv = ID.servidor3.servidorId;
    const estado = () => uno("SELECT activo FROM core.servidor WHERE id = $1", [sv]);
    // La baja bloquea primero los firmantes (actor incluido, FOR UPDATE).
    const token = await e.sesion(ID.asistente);
    const antes = await estado();
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente.id]);
    const p = pedir("PATCH", `/api/servidores/${sv}/activo`, token, { activo: false });
    await esperarBloqueadas("WHERE id = ANY($1::uuid[]) OR numero_identificacion = ANY($2::text[])");
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204);
    await barrera.query("COMMIT");
    revocada401(await p);
    assert.deepEqual(await estado(), antes);
  });
});
