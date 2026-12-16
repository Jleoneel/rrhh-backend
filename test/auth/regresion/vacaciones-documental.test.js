// 01B.4A — B-01 (revisión de Codex): alcance OPERATIVO frente a DOCUMENTAL en
// el reporte de vacaciones. Política ratificada por el PO el 2026-12-16:
//   - los jefes consultan documentos propios y aquellos en los que participan;
//   - la información operativa de sus unidades sigue disponible, separada del
//     acceso documental;
//   - pertenecer a una unidad NO concede sus documentos históricos;
//   - Gerente (Q-D4-1: propias y participación) y ADM, RESP y ASIS (global)
//     conservan sus atribuciones.
// Se comprueba que el reporte (marca `documento_disponible` y ruta del archivo),
// la descarga individual y el CONTENIDO REAL del ZIP coinciden para cada cargo,
// también después de un cambio de jefatura y de asignación.
// Datos y documentos FICTICIOS: los PDF se escriben en el UPLOADS_DIR temporal
// del aislamiento; PostgreSQL efímero.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
// Firmante con cargo de jefe que recibirá la jefatura de LABORATORIO.
const NUEVO_JEFE = { cedula: "9999999941", id: uid("f141") };
const PUESTO_SERVIDOR3 = uid("e0004"); // LABORATORIO en el escenario
const FILTRO = `todos=true&estado=APROBADO&search=${ID.servidor3.cedula}&limit=100`;

/** Entradas de un ZIP (sin dependencias): nombre → contenido. */
function leerZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, "ZIP sin directorio central");
  const total = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  const entradas = new Map();
  for (let n = 0; n < total; n++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50);
    const metodo = buf.readUInt16LE(pos + 10);
    const comprimido = buf.readUInt32LE(pos + 20);
    const largoNombre = buf.readUInt16LE(pos + 28);
    const largoExtra = buf.readUInt16LE(pos + 30);
    const largoComentario = buf.readUInt16LE(pos + 32);
    const local = buf.readUInt32LE(pos + 42);
    const nombre = buf.toString("utf8", pos + 46, pos + 46 + largoNombre);
    const inicio = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const datos = buf.subarray(inicio, inicio + comprimido);
    entradas.set(nombre, metodo === 8 ? zlib.inflateRawSync(datos) : Buffer.from(datos));
    pos += 46 + largoNombre + largoExtra + largoComentario;
  }
  return entradas;
}

describe("01B.4A B-01 — vacaciones: alcance operativo y documental coherentes (reporte, descarga, ZIP)", () => {
  let e;
  const t = {};
  const S = {}; // solicitudes ficticias por clave → id
  const CONTENIDO = {}; // id → bytes del PDF ficticio

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(
      `INSERT INTO core.firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo)
       SELECT $1, 'NUEVO JEFE FICTICIO', $2, $3, password_hash, 'nuevojefe@sith.test', false, true
         FROM core.firmante WHERE id = $4`,
      [NUEVO_JEFE.id, NUEVO_JEFE.cedula, CARGO.JEFE_AREA, ID.jefeArea.id],
    );
    const dir = path.join(process.env.UPLOADS_DIR, "vacaciones");
    fs.mkdirSync(dir, { recursive: true });
    // Todas de servidor3 (LABORATORIO, cuyo jefe es jefeArea), APROBADAS y con
    // su PDF firmado ficticio.
    const solicitud = async (clave, jefe, gerente, uath) => {
      const archivo = `b01-${clave}.pdf`;
      const contenido = Buffer.from(`%PDF-1.4\n% DOCUMENTO FICTICIO B-01 ${clave}\n%%EOF\n`);
      fs.writeFileSync(path.join(dir, archivo), contenido);
      const { rows } = await e.sql(
        `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado,
                                              jefe_firmante_id, gerente_id, uath_id, archivo_uath)
         VALUES ($1, 'VACACION_PROGRAMADA', '2025-08-04', '2025-08-08', 5, 'APROBADO', $2, $3, $4, $5) RETURNING id`,
        [ID.servidor3.servidorId, jefe, gerente, uath, `/uploads/vacaciones/${archivo}`],
      );
      S[clave] = rows[0].id;
      CONTENIDO[rows[0].id] = contenido;
    };
    // Histórica: la firmó el director como jefe anterior; el jefe actual
    // (jefeArea) NO participa.
    await solicitud("historica", ID.director.id, ID.gerente.id, ID.asistente.id);
    // Con participación del jefe actual.
    await solicitud("participa", ID.jefeArea.id, ID.gerente.id, ID.asistente.id);
    // Sin el Gerente en el flujo (comprueba que el Gerente no la obtiene por unidad).
    await solicitud("sinGerente", ID.director.id, null, ID.responsable.id);

    for (const k of ["admin", "asistente", "responsable", "jefeArea", "director", "gerente", "servidor3"]) {
      t[k] = await e.sesion(ID[k]);
    }
    t.nuevoJefe = await e.sesion(NUEVO_JEFE);
  });
  after(async () => { await e?.cerrar(); });

  const pedir = (ruta, token) => e.pedir("GET", ruta, { token });
  const ordenar = (xs) => [...xs].sort((a, b) => a - b);

  /** Reporte filtrado: id → { documento_disponible, archivo_uath }. */
  async function reporte(token) {
    const r = await pedir(`/api/permisos/reporte-vacaciones?${FILTRO}`, token);
    assert.equal(r.status, 200, r.texto.slice(0, 120));
    const filas = new Map();
    for (const f of r.json.data) filas.set(f.id, f);
    assert.equal(r.json.total, filas.size, "el recuento coincide con las filas (operativo)");
    return filas;
  }

  /** Ids del ZIP filtrado, verificando que cada entrada es EXACTAMENTE su PDF ficticio. */
  async function zip(token) {
    const r = await pedir(`/api/permisos/reporte-vacaciones/zip?${FILTRO}`, token);
    if (r.status === 404) {
      assert.match(r.json.message, /No hay documentos disponibles/);
      return [];
    }
    assert.equal(r.status, 200, r.texto.slice(0, 120));
    const ids = [];
    for (const [nombre, contenido] of leerZip(r.bytes)) {
      const id = Number(nombre.split("_")[0]);
      assert.ok(CONTENIDO[id], `entrada ajena al escenario: ${nombre}`);
      assert.ok(contenido.equals(CONTENIDO[id]), `${nombre}: contenido distinto del documento ficticio`);
      ids.push(id);
    }
    return ordenar(ids);
  }

  /** Descarga individual del archivo firmado: true (200 con su contenido) o false (404 uniforme). */
  async function descarga(id, token) {
    const r = await pedir(`/api/permisos/${id}/descargar-vacacion/uath`, token);
    if (r.status === 404) {
      assert.deepEqual(r.json, { message: "Solicitud no encontrada" });
      return false;
    }
    assert.equal(r.status, 200, r.texto.slice(0, 120));
    assert.ok(r.bytes.equals(CONTENIDO[id]));
    return true;
  }

  /**
   * Coherencia completa para un cargo: cada fila del reporte declara
   * `documento_disponible` igual a la descarga individual; la ruta del archivo
   * solo viaja si hay acceso; el ZIP contiene exactamente las filas con
   * documento. Devuelve { listadas, documentos }.
   */
  async function coherencia(token, etiqueta) {
    const filas = await reporte(token);
    const documentos = [];
    for (const [id, fila] of filas) {
      assert.equal(typeof fila.documento_disponible, "boolean", `${etiqueta} #${id}`);
      assert.equal(await descarga(id, token), fila.documento_disponible, `${etiqueta} #${id}: listado ≠ descarga`);
      if (fila.documento_disponible) {
        documentos.push(id);
        assert.ok(fila.archivo_uath, `${etiqueta} #${id}: falta la ruta con acceso`);
      } else {
        assert.equal(fila.archivo_uath, null, `${etiqueta} #${id}: ruta del archivo sin acceso documental`);
      }
    }
    // Las solicitudes del escenario que NO figuran tampoco se descargan.
    for (const id of Object.values(S)) {
      if (!filas.has(id)) assert.equal(await descarga(id, token), false, `${etiqueta} #${id}: no listada pero descargable`);
    }
    assert.deepEqual(await zip(token), ordenar(documentos), `${etiqueta}: ZIP ≠ filas con documento`);
    return { listadas: ordenar([...filas.keys()]), documentos: ordenar(documentos) };
  }

  test("jefe de la unidad: ve en el reporte la solicitud histórica sin participación (operativo), pero NO su documento: ni descarga individual ni ZIP", { skip: sinPg }, async () => {
    const r = await coherencia(t.jefeArea, "jefeArea");
    assert.deepEqual(r.listadas, ordenar([S.historica, S.participa, S.sinGerente]));
    assert.deepEqual(r.documentos, [S.participa]);
  });

  test("B-01 (escenario de Codex): para ningún cargo el ZIP contiene un documento cuya descarga individual se deniega", { skip: sinPg }, async () => {
    // Independiente de la marca nueva del reporte: compara solo ZIP y descarga.
    for (const k of ["jefeArea", "director", "gerente", "nuevoJefe", "asistente"]) {
      for (const id of await zip(t[k])) {
        assert.equal(await descarga(id, t[k]), true, `${k}: el ZIP trae #${id}, que la descarga individual deniega`);
      }
    }
    // En concreto: el jefe de la unidad NO recibe en el ZIP la solicitud histórica.
    assert.equal((await zip(t.jefeArea)).includes(S.historica), false);
  });

  test("jefe participante sin la unidad (director, jefe anterior): documentos de su participación, no por unidad", { skip: sinPg }, async () => {
    const r = await coherencia(t.director, "director");
    assert.deepEqual(r.listadas, ordenar([S.historica, S.sinGerente]));
    assert.deepEqual(r.documentos, ordenar([S.historica, S.sinGerente]));
  });

  test("Gerente: solo propias y participación (Q-D4-1), sin unidades aunque sea jefe superior de LABORATORIO", { skip: sinPg }, async () => {
    const r = await coherencia(t.gerente, "gerente");
    assert.deepEqual(r.listadas, ordenar([S.historica, S.participa]));
    assert.deepEqual(r.documentos, ordenar([S.historica, S.participa]));
  });

  test("ADM, RESP y ASIS: acceso global, todo listado con documento (atribuciones sin cambios)", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable", "asistente"]) {
      const r = await coherencia(t[k], k);
      const todas = ordenar(Object.values(S));
      assert.deepEqual(r.listadas, todas, k);
      assert.deepEqual(r.documentos, todas, k);
    }
  });

  test("dueño: descarga sus documentos; el reporte sigue reservado a firmantes (403)", { skip: sinPg }, async () => {
    for (const id of Object.values(S)) assert.equal(await descarga(id, t.servidor3), true);
    assert.equal((await pedir(`/api/permisos/reporte-vacaciones?${FILTRO}`, t.servidor3)).status, 403);
    assert.equal((await pedir(`/api/permisos/reporte-vacaciones/zip?${FILTRO}`, t.servidor3)).status, 403);
  });

  test("unidad ajena: un jefe sin relación con la unidad ni el flujo no lista, no descarga y el ZIP no trae nada", { skip: sinPg }, async () => {
    const r = await coherencia(t.nuevoJefe, "nuevoJefe");
    assert.deepEqual(r.listadas, []);
    // Filtrar por la unidad ajena no amplía nada.
    const z = await pedir(`/api/permisos/reporte-vacaciones/zip?todos=true&unidad_organica_id=${UNIDAD.LABORATORIO}`, t.nuevoJefe);
    assert.equal(z.status, 404);
  });

  test("cambio de jefatura: el jefe nuevo obtiene la información operativa de la unidad, pero ningún documento histórico; el anterior conserva los de su participación", { skip: sinPg }, async () => {
    await e.sql("UPDATE core.unidad_organica SET jefe_id = $1 WHERE id = $2", [NUEVO_JEFE.id, UNIDAD.LABORATORIO]);
    try {
      const nuevo = await coherencia(t.nuevoJefe, "nuevoJefe tras la jefatura");
      assert.deepEqual(nuevo.listadas, ordenar(Object.values(S)));
      assert.deepEqual(nuevo.documentos, []);
      const anterior = await coherencia(t.jefeArea, "jefeArea sin la jefatura");
      assert.deepEqual(anterior.listadas, [S.participa]);
      assert.deepEqual(anterior.documentos, [S.participa]);
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_id = $1 WHERE id = $2", [ID.jefeArea.id, UNIDAD.LABORATORIO]);
    }
    // Restituida la jefatura, el alcance vuelve en la petición siguiente.
    assert.deepEqual((await coherencia(t.jefeArea, "jefeArea restituido")).documentos, [S.participa]);
  });

  test("cambio de asignación: el servidor pasa a ENFERMERIA; el jefe de esa unidad lo lista sin documentos ajenos y el de LABORATORIO solo conserva su participación", { skip: sinPg }, async () => {
    await e.sql("UPDATE core.puesto SET unidad_organica_id = $1 WHERE id = $2", [UNIDAD.ENFERMERIA, PUESTO_SERVIDOR3]);
    try {
      const director = await coherencia(t.director, "director con la unidad nueva");
      assert.deepEqual(director.listadas, ordenar(Object.values(S)));
      assert.deepEqual(director.documentos, ordenar([S.historica, S.sinGerente]));
      const jefeArea = await coherencia(t.jefeArea, "jefeArea sin el servidor");
      assert.deepEqual(jefeArea.listadas, [S.participa]);
      assert.deepEqual(jefeArea.documentos, [S.participa]);
    } finally {
      await e.sql("UPDATE core.puesto SET unidad_organica_id = $1 WHERE id = $2", [UNIDAD.LABORATORIO, PUESTO_SERVIDOR3]);
    }
  });

  test("el ZIP genera el PDF simple solo con acceso documental: una solicitud sin archivo de la unidad no entra en el ZIP del jefe no participante", { skip: sinPg }, async () => {
    // NEGADA, sin archivo propio: el ZIP la generaría al vuelo; no debe
    // hacerlo para quien solo tiene el alcance operativo.
    const { rows } = await e.sql(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado, jefe_firmante_id)
       VALUES ($1, 'VACACION_PROGRAMADA', '2025-09-01', '2025-09-05', 5, 'NEGADO', $2) RETURNING id`,
      [ID.servidor3.servidorId, ID.director.id],
    );
    const negada = rows[0].id;
    try {
      const filtro = `todos=true&estado=NEGADO&search=${ID.servidor3.cedula}`;
      const listado = await pedir(`/api/permisos/reporte-vacaciones?${filtro}`, t.jefeArea);
      const fila = listado.json.data.find((f) => f.id === negada);
      assert.ok(fila, "la solicitud de su unidad se lista (operativo)");
      assert.equal(fila.documento_disponible, false);
      assert.equal((await pedir(`/api/permisos/${negada}/pdf-vacacion`, t.jefeArea)).status, 404);
      const z = await pedir(`/api/permisos/reporte-vacaciones/zip?${filtro}`, t.jefeArea);
      if (z.status === 200) {
        for (const nombre of leerZip(z.bytes).keys()) assert.notEqual(Number(nombre.split("_")[0]), negada, nombre);
      } else {
        assert.equal(z.status, 404);
      }
    } finally {
      await e.sql("DELETE FROM core.vacacion_solicitud WHERE id = $1", [negada]);
    }
  });
});
