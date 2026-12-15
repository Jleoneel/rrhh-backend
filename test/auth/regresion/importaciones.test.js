// 01B.1 — Importaciones del distributivo con archivos Excel COMPLETAMENTE
// FICTICIOS, generados en memoria (cédulas 99999999xx, correos @sith.test).
//
// - Casos legítimos (Responsable UATH y administrador) con efecto verificado.
// - Actores no autorizados: 403 sin efectos.
// - B-02: el archivo se analiza antes de abrir la transacción; un fallo
//   durante las escrituras revierte TODO (staging incluido).
// - Complemento del PO: la importación posicional no modifica el correo de
//   cuentas que el actor no puede administrar (propia o de rango igual o
//   superior); esas filas se omiten completas y se informan.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import XLSX from "xlsx";
import { sinPg } from "../../support/bd.js";
import { peticion } from "../../support/http.js";
import { iniciarEscenario, ID } from "../../support/escenario-auth.js";

const ENCABEZADOS_DISTRIBUTIVO = [
  "CÓDIGO RÉGIMEN LABORAL", "RÉGIMEN LABORAL", "NIVEL OCUPACIONAL", "FECHA INICIO", "FECHA FIN",
  "CÓDIGO MODALIDAD LABORAL", "MODALIDAD LABORAL", "PARTIDA INDIVIDUAL", "ESTADO DEL PUESTO", "GRADO",
  "RMU PUESTO", "CÓDIGO ESCALA OCUPACIONAL", "ESCALA OCUPACIONAL", "TIPO IDENTIFICACIÓN",
  "NÚMERO IDENTIFICACIÓN", "NOMBRES", "PROVINCIA", "CANTON", "CÓDIGO CANTON",
  "CÓDIGO DENOMINACIÓN PUESTO", "DENOMINACIÓN PUESTO", "CÓDIGO UNIDAD ORGÁNICA", "UNIDAD ORGÁNICA",
  "ESTADO DEL SERVIDOR",
];

function filaDistributivo(cedula, nombres, { estadoPuesto = "OCUPADO", partida = `PF-${cedula}` } = {}) {
  return [
    "RF-01", "REGIMEN FICTICIO", "NIVEL FICTICIO", "01/01/2024 00:00", "",
    "MF-01", "MODALIDAD FICTICIA", partida, estadoPuesto, "7",
    "1000.00", "EF-01", "ESCALA FICTICIA", "CEDULA",
    cedula, nombres, "PROVINCIA FICTICIA", "CANTON FICTICIO", "CF-01",
    "DF-01", "DENOMINACION FICTICIA", "UO-IMPORT-F01", "UNIDAD IMPORTADA FICTICIA",
    "ACTIVO",
  ];
}

const xlsx = (filas) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(filas), "Hoja1");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

describe("01B.1 — importaciones con Excel ficticios", () => {
  let e;
  const t = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "responsable", "asistente", "jefeArea"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => { await e?.cerrar(); });

  async function uno(sql, p) { return (await e.sql(sql, p)).rows[0]; }

  function subir(ruta, token, archivo) {
    const limite = "----sith-prueba-01b1";
    const cuerpo = Buffer.concat([
      Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="file"; filename="ficticio.xlsx"\r\n` +
        "Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n"),
      archivo,
      Buffer.from(`\r\n--${limite}--\r\n`),
    ]);
    return peticion(e.port, {
      method: "POST",
      path: ruta,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": `multipart/form-data; boundary=${limite}`,
        "content-length": cuerpo.length,
      },
      body: cuerpo,
    });
  }

  const servidor = (cedula) => uno("SELECT id, nombres, email, fecha_ingreso::text AS fecha_ingreso, origen FROM core.servidor WHERE numero_identificacion = $1", [cedula]);
  const staging = async () => (await e.sql("SELECT numero_identificacion FROM staging.stg_puestos_excel_raw ORDER BY 1")).rows.map((r) => r.numero_identificacion);
  const correoFirmante = async (id) => (await uno("SELECT email FROM core.firmante WHERE id = $1", [id])).email;

  // ── /api/distributivo/import ──────────────────────────────────────────
  test("import: no autorizados con un archivo válido → 403; no se toca staging ni el padrón", { skip: sinPg }, async () => {
    const archivo = xlsx([ENCABEZADOS_DISTRIBUTIVO, filaDistributivo("9999999951", "IMPORTADO DENEGADO FICTICIO")]);
    for (const k of ["asistente", "jefeArea"]) {
      assert.equal((await subir("/api/distributivo/import", t[k], archivo)).status, 403, k);
    }
    assert.equal(await servidor("9999999951"), undefined);
    assert.deepEqual(await staging(), []);
  });

  test("import legítimo (Responsable UATH y administrador): staging y sincronización del padrón", { skip: sinPg }, async () => {
    const r = await subir("/api/distributivo/import", t.responsable,
      xlsx([ENCABEZADOS_DISTRIBUTIVO, filaDistributivo("9999999952", "IMPORTADO UNO FICTICIO")]));
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.filas_excel, 1);
    assert.ok(Object.hasOwn(r.json.sync ?? {}, "servidor_upsert"), "sync informa servidor_upsert");
    assert.equal(r.json.sync.servidor_upsert, 1);
    const s = await servidor("9999999952");
    assert.equal(s.nombres, "IMPORTADO UNO FICTICIO");
    assert.equal(s.origen, "EXCEL");
    assert.deepEqual(await staging(), ["9999999952"]);

    const a = await subir("/api/distributivo/import", t.admin,
      xlsx([ENCABEZADOS_DISTRIBUTIVO, filaDistributivo("9999999952", "IMPORTADO UNO RENOMBRADO"), filaDistributivo("9999999953", "IMPORTADO DOS FICTICIO")]));
    assert.equal(a.status, 200, a.texto);
    assert.equal((await servidor("9999999952")).nombres, "IMPORTADO UNO RENOMBRADO");
    assert.notEqual(await servidor("9999999953"), undefined);
    assert.deepEqual(await staging(), ["9999999952", "9999999953"]);
  });

  test("import: fallo durante la sincronización → 500 y rollback completo (staging conserva la importación anterior)", { skip: sinPg }, async () => {
    const antes = await staging();
    // Sin filas OCUPADO: core.sync_distributivo() aborta (salvaguarda propia).
    const r = await subir("/api/distributivo/import", t.responsable,
      xlsx([ENCABEZADOS_DISTRIBUTIVO, filaDistributivo("9999999954", "VACANTE FICTICIA", { estadoPuesto: "VACANTE" })]));
    assert.equal(r.status, 500);
    assert.doesNotMatch(r.texto, /Sync cancelado/);
    assert.deepEqual(await staging(), antes);
    assert.equal(await servidor("9999999954"), undefined);
  });

  test("import: archivo que no es Excel o sin filas → 400 sin efectos", { skip: sinPg }, async () => {
    const antes = await staging();
    assert.equal((await subir("/api/distributivo/import", t.responsable, xlsx([ENCABEZADOS_DISTRIBUTIVO]))).status, 400);
    assert.deepEqual(await staging(), antes);
  });

  // ── /api/distributivo/import-posicional ───────────────────────────────
  const ENCABEZADOS_POSICIONAL = ["N°", "CEDULA", "APELLIDOS Y NOMBRES", "CORREO INSTITUCIONAL", "FECHA INGRESO"];
  const SERIAL_2021_03_15 = 44270; // 2021-03-15 en fecha serial de Excel

  test("import-posicional: no autorizados → 403 sin efectos", { skip: sinPg }, async () => {
    const antes = await servidor(ID.servidor3.cedula);
    const archivo = xlsx([ENCABEZADOS_POSICIONAL, [1, ID.servidor3.cedula, "X", "denegado@sith.test", SERIAL_2021_03_15]]);
    for (const k of ["asistente", "jefeArea"]) {
      assert.equal((await subir("/api/distributivo/import-posicional", t[k], archivo)).status, 403, k);
    }
    assert.deepEqual(await servidor(ID.servidor3.cedula), antes);
  });

  test("import-posicional (Responsable): actualiza servidores y firmantes inferiores; omite Gerente y su propia cuenta", { skip: sinPg }, async () => {
    const correoGerente = await correoFirmante(ID.gerente.id);
    const correoResp = await correoFirmante(ID.responsable.id);
    const r = await subir("/api/distributivo/import-posicional", t.responsable, xlsx([
      ["MINISTERIO FICTICIO — DISTRIBUTIVO POSICIONAL"],
      ENCABEZADOS_POSICIONAL,
      [1, ID.servidor3.cedula, "SERVIDOR TRES", "Servidor3.Nuevo@SITH.test", SERIAL_2021_03_15],
      [2, ID.jefeArea.cedula, "JEFE", "jefe.nuevo@sith.test", SERIAL_2021_03_15],
      [3, ID.gerente.cedula, "GERENTE", "desvio.gerente@sith.test", SERIAL_2021_03_15],
      [4, ID.responsable.cedula, "RESP", "desvio.resp@sith.test", SERIAL_2021_03_15],
      [5, "9999999955", "SIN CORREO", "", SERIAL_2021_03_15],
    ]));
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.omitidos_por_jerarquia, 2);
    assert.equal(r.json.sinEmail, 1);
    const s3 = await servidor(ID.servidor3.cedula);
    assert.equal(s3.email, "servidor3.nuevo@sith.test");
    assert.equal(s3.fecha_ingreso, "2021-03-15");
    assert.equal(await correoFirmante(ID.jefeArea.id), "jefe.nuevo@sith.test");
    assert.equal(await correoFirmante(ID.gerente.id), correoGerente, "correo del Gerente intacto");
    assert.equal(await correoFirmante(ID.responsable.id), correoResp, "correo propio intacto");
  });

  test("import-posicional (administrador): sí actualiza el correo del Gerente", { skip: sinPg }, async () => {
    const r = await subir("/api/distributivo/import-posicional", t.admin, xlsx([
      ENCABEZADOS_POSICIONAL,
      [1, ID.gerente.cedula, "GERENTE", "gerente.nuevo@sith.test", SERIAL_2021_03_15],
    ]));
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.omitidos_por_jerarquia, 0);
    assert.equal(await correoFirmante(ID.gerente.id), "gerente.nuevo@sith.test");
  });

  test("import-posicional: fallo inyectado en una fila → rollback de todas las filas", { skip: sinPg }, async () => {
    const antes = await servidor(ID.servidor3.cedula);
    const correoJefe = await correoFirmante(ID.jefeArea.id);
    await e.sql(`CREATE FUNCTION public.t_fallo_posicional() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fallo inyectado (prueba)'; END $$`);
    await e.sql(`CREATE TRIGGER t_fallo BEFORE UPDATE ON core.firmante FOR EACH ROW
      WHEN (NEW.email LIKE 'falla%') EXECUTE FUNCTION public.t_fallo_posicional()`);
    try {
      const r = await subir("/api/distributivo/import-posicional", t.responsable, xlsx([
        ENCABEZADOS_POSICIONAL,
        [1, ID.servidor3.cedula, "SERVIDOR TRES", "otro.cambio@sith.test", SERIAL_2021_03_15],
        [2, ID.jefeArea.cedula, "JEFE", "falla@sith.test", SERIAL_2021_03_15],
      ]));
      assert.equal(r.status, 500);
    } finally {
      await e.sql("DROP TRIGGER t_fallo ON core.firmante");
    }
    assert.deepEqual(await servidor(ID.servidor3.cedula), antes);
    assert.equal(await correoFirmante(ID.jefeArea.id), correoJefe);
  });
});
