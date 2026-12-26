// N-05 — /uploads entrega cada archivo solo a quien puede ver el registro al
// que pertenece; lo demás, 404 uniforme. Archivos y datos 100 % ficticios.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, ACCION, UNIDAD } from "../../support/escenario-auth.js";

const EVIDENCIA = "/uploads/evidencias/servidor_x/evidencia_1.pdf";
const VACACION = "/uploads/vacaciones/solicitud_1/jefe/firmado_1.pdf";
const HUERFANO = "/uploads/evidencias/servidor_x/evidencia_2.pdf";
const SIN_REGLA = "/uploads/otros/interno/archivo.pdf";

describe("N-05: acceso a los archivos de /uploads", () => {
  let e;
  let propia, ajena; // documentos de la acción de servidor1 y de servidor2
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    const codigo = async (id) =>
      (await e.sql(`SELECT codigo_elaboracion FROM core.accion_personal WHERE id = $1`, [id])).rows[0].codigo_elaboracion;
    propia = `/uploads/acciones/${await codigo(ACCION.borradorServidor1)}/anexos/documento.pdf`;
    ajena = `/uploads/acciones/${await codigo(ACCION.borradorServidor2)}/anexos/documento.pdf`;
    for (const r of [EVIDENCIA, VACACION, HUERFANO, SIN_REGLA, propia, ajena]) {
      const f = path.join(process.env.UPLOADS_DIR, r.replace("/uploads/", ""));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, `%PDF-1.4 ${r}`);
    }
    // Permiso y vacación de servidor3 (LABORATORIO, jefe: jefeArea), que
    // respondió y firmó el responsable: jefeArea solo tiene la unidad.
    await e.sql(
      `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso, horas_solicitadas, jefe_firmante_id, archivo_evidencia)
       SELECT $1, min(id), $2, '2026-05-04', '08:00', '10:00', 2, $3, $4 FROM core.permiso_tipo`,
      [ID.servidor3.servidorId, UNIDAD.LABORATORIO, ID.responsable.id, EVIDENCIA]);
    await e.sql(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, jefe_firmante_id, archivo_jefe)
       VALUES ($1, 'VACACION_PROGRAMADA', '2026-05-04', '2026-05-05', 2, $2, $3)`,
      [ID.servidor3.servidorId, ID.responsable.id, VACACION]);
    for (const k of ["servidor1", "servidor2", "servidor3", "jefeArea", "gerente", "asistente", "admin"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => { await e?.cerrar(); });

  // Petición cruda: un cliente HTTP normal resolvería ".." antes de enviar.
  const bajar = (ruta, token) => new Promise((ok, mal) => {
    http.get({ host: "127.0.0.1", port: e.port, path: ruta, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let texto = "";
      res.on("data", (d) => { texto += d; });
      res.on("end", () => ok({ status: res.statusCode, texto }));
    }).on("error", mal);
  });
  async function accesos(ruta, esperado) {
    for (const [k, puede] of Object.entries(esperado)) {
      const r = await bajar(ruta, t[k]);
      assert.equal(r.status, puede ? 200 : 404, `${k} → ${ruta}: ${r.status}`);
      if (puede) assert.equal(r.texto, `%PDF-1.4 ${ruta}`);
      else assert.deepEqual(JSON.parse(r.texto), { message: "No encontrado" });
    }
  }

  test("evidencia: su dueño, el jefe de la unidad y UATH; nadie más", { skip: sinPg }, () =>
    accesos(EVIDENCIA, { servidor3: true, jefeArea: true, asistente: true, admin: true, servidor1: false, gerente: false }));

  test("vacación: dueño, participantes y UATH; ser jefe de la unidad no basta (B-01)", { skip: sinPg }, () =>
    accesos(VACACION, { servidor3: true, asistente: true, admin: true, jefeArea: false, servidor1: false, gerente: false }));

  test("acción: la misma regla que el detalle, también para firmantes", { skip: sinPg }, () =>
    accesos(propia, { servidor1: true, asistente: true, admin: true, servidor2: false, jefeArea: false, gerente: false }));

  test("archivo sin registro y carpeta sin regla: solo el administrador", { skip: sinPg }, async () => {
    for (const r of [HUERFANO, SIN_REGLA]) await accesos(r, { admin: true, asistente: false, servidor3: false });
  });

  test("recorrido desde lo propio hacia lo ajeno → 404", { skip: sinPg }, async () => {
    const base = propia.replace("/anexos/documento.pdf", "");
    const destino = ajena.replace("/uploads/acciones/", "");
    for (const paso of ["..", "%2e%2e", ".%2E", "%2e%2e%2f..%2facciones"]) {
      const ruta = `${base}/${paso}/${destino}`;
      const r = await bajar(ruta, t.servidor1);
      assert.equal(r.status, 404, `${ruta}: ${r.status}`);
    }
    assert.equal((await bajar(propia, t.servidor1)).status, 200, "control");
  });
});
