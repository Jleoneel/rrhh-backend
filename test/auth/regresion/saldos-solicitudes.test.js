// N-16 / N-06 — El saldo de permisos y vacaciones se mueve una sola vez por
// solicitud. Aplicación real sobre el PostgreSQL efímero, datos ficticios.
// Las carreras son deterministas: una conexión de barrera retiene la fila de
// la solicitud (o del saldo) hasta que las dos peticiones están esperando.
import "../../support/aislamiento.js";

import { describe, test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg, conectar } from "../../support/bd.js";
import { iniciarEscenario, ID, UNIDAD } from "../../support/escenario-auth.js";
import { peticion } from "../../support/http.js";

const SV = ID.servidor3.servidorId;

describe("saldos: cada solicitud mueve el saldo una sola vez", () => {
  let e, barrera, monitor;
  const t = {};

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(`INSERT INTO core.permiso_tipo (nombre) VALUES ('Personal'), ('Enfermedad'), ('Calamidad Doméstica')`);
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    for (const k of ["servidor3", "jefeArea", "gerente"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });
  const limpiar = async () => {
    await e.sql(`DELETE FROM core.notificacion_permiso`);
    await e.sql(`DELETE FROM core.permiso_movimiento WHERE servidor_id = $1`, [SV]);
    await e.sql(`DELETE FROM core.vacacion_solicitud WHERE servidor_id = $1`, [SV]);
    await e.sql(`DELETE FROM core.permiso_solicitud WHERE servidor_id = $1`, [SV]);
  };
  beforeEach(async () => {
    if (sinPg) return;
    await limpiar();
    await e.sql(
      `INSERT INTO core.saldo_permiso (servidor_id, horas_totales, horas_usadas, fecha_ingreso) VALUES ($1, 240, 40, '2020-01-10')
       ON CONFLICT (servidor_id) DO UPDATE SET horas_totales = 240, horas_usadas = 40`, [SV]);
  });
  afterEach(async () => { if (!sinPg) await barrera.query("ROLLBACK").catch(() => {}); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (q, p) => (await e.sql(q, p)).rows[0];
  const usadas = async () => Number((await uno(`SELECT horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1`, [SV])).horas_usadas);
  const movimientos = async () => (await uno(`SELECT count(*)::int AS n FROM core.permiso_movimiento WHERE servidor_id = $1`, [SV])).n;
  const cuantas = async (tabla) => (await uno(`SELECT count(*)::int AS n FROM core.${tabla} WHERE servidor_id = $1`, [SV])).n;

  // «Personal» es el nombre que descuenta saldo; el fixture no trae ese tipo.
  const permiso = async () => (await uno(
    `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso, horas_solicitadas, jefe_firmante_id, estado)
     SELECT $1, id, $3, '2026-05-04', '08:00', '10:00', 2, $2, 'PENDIENTE' FROM core.permiso_tipo WHERE nombre = 'Personal' LIMIT 1 RETURNING id`,
    [SV, ID.jefeArea.id, UNIDAD.LABORATORIO])).id;
  const vacacion = async (estado, aprobadaPorJefe) => (await uno(
    `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado, jefe_firmante_id, gerente_id, fecha_respuesta_jefe)
     VALUES ($1, 'VACACION_PROGRAMADA', '2026-05-04', '2026-05-05', 2, $2, $3, $4, CASE WHEN $5 THEN now() END) RETURNING id`,
    [SV, estado, ID.jefeArea.id, ID.gerente.id, aprobadaPorJefe])).id;

  /** Lanza las peticiones con la fila retenida y la libera cuando todas esperan. */
  async function aLaVez(bloqueo, params, ...peticiones) {
    await barrera.query("BEGIN");
    await barrera.query(bloqueo, params);
    const ps = peticiones.map((f) => f());
    const fin = Date.now() + 8000;
    for (;;) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (rows[0].n >= ps.length) break;
      assert.ok(Date.now() < fin, "las peticiones no llegaron a esperar el bloqueo");
      await new Promise((r) => setTimeout(r, 20));
    }
    await barrera.query("COMMIT");
    return (await Promise.all(ps)).map((r) => r.status).sort();
  }
  const FILA_PERMISO = `SELECT 1 FROM core.permiso_solicitud WHERE id = $1 FOR UPDATE`;
  const FILA_VACACION = `SELECT 1 FROM core.vacacion_solicitud WHERE id = $1 FOR UPDATE`;
  const FILA_SALDO = `SELECT 1 FROM core.saldo_permiso WHERE servidor_id = $1 FOR UPDATE`;

  test("N-16: permiso aprobado dos veces a la vez → un solo descuento", { skip: sinPg }, async () => {
    const id = await permiso();
    const aprobar = () => pedir("PUT", `/api/permisos/${id}/responder`, t.jefeArea, { estado: "APROBADO" });
    assert.deepEqual(await aLaVez(FILA_PERMISO, [id], aprobar, aprobar), [200, 409]);
    assert.equal(await usadas(), 42);
    assert.equal(await movimientos(), 1);
  });

  test("N-16: vacación negada por el jefe superior dos veces a la vez → una sola devolución", { skip: sinPg }, async () => {
    const id = await vacacion("PENDIENTE_GERENTE", true);
    const negar = () => pedir("PUT", `/api/permisos/${id}/responder-vacacion`, t.gerente, { aprobado: false });
    assert.deepEqual(await aLaVez(FILA_VACACION, [id], negar, negar), [200, 403]);
    assert.equal(await usadas(), 24);
    assert.equal(await movimientos(), 1);
  });

  test("N-16: vacación cancelada dos veces a la vez → una sola devolución", { skip: sinPg }, async () => {
    const id = await vacacion("PENDIENTE_GERENTE", true);
    const cancelar = () => pedir("PUT", `/api/permisos/${id}/cancelar-vacacion`, t.servidor3);
    assert.deepEqual(await aLaVez(FILA_VACACION, [id], cancelar, cancelar), [200, 404]);
    assert.equal(await usadas(), 24);
  });

  // Negada por el superior (ya se devolvió) o por el jefe (nunca se descontó):
  // en ambos casos la fila queda NEGADO con fecha_respuesta_jefe.
  test("N-16: una vacación ya negada no se puede cancelar ni devuelve saldo", { skip: sinPg }, async () => {
    const id = await vacacion("NEGADO", true);
    const r = await pedir("PUT", `/api/permisos/${id}/cancelar-vacacion`, t.servidor3);
    assert.equal(r.status, 409, r.texto);
    assert.equal(await usadas(), 40);
    assert.equal(await cuantas("vacacion_solicitud"), 1);
  });

  const solicitar = (extra = {}) => pedir("POST", "/api/permisos/solicitar-vacacion", t.servidor3, {
    tipo: "VACACION_PROGRAMADA", fecha_inicio: "2026-08-03", fecha_fin: "2026-08-04", dias_solicitados: 2, ...extra,
  });

  test("N-16: doble envío de la misma solicitud de vacaciones → se crea una", { skip: sinPg }, async () => {
    assert.deepEqual(await aLaVez(FILA_SALDO, [SV], solicitar, solicitar), [201, 409]);
    assert.equal(await cuantas("vacacion_solicitud"), 1);
  });

  test("N-06: los días los calcula el servidor; el valor del navegador no cuenta", { skip: sinPg }, async () => {
    for (const dias_solicitados of [0.5, 99, -3, undefined]) {
      const r = await solicitar({ fecha_inicio: "2026-08-03", fecha_fin: "2026-08-07", dias_solicitados });
      assert.equal(r.status, 201, r.texto);
      const v = await uno(`SELECT dias_solicitados::float8 AS dias FROM core.vacacion_solicitud WHERE servidor_id = $1`, [SV]);
      assert.equal(v.dias, 5, `enviado: ${dias_solicitados}`);
      await limpiar();
    }
  });

  test("N-06: el saldo se compara con los días reales, no con los enviados", { skip: sinPg }, async () => {
    const r = await solicitar({ fecha_inicio: "2026-08-01", fecha_fin: "2026-08-26", dias_solicitados: 1 });
    assert.equal(r.status, 400, r.texto);
    assert.match(r.json.message, /Solicitado: 26 días/);
  });

  test("N-06: fechas inexistentes → 400 sin crear nada; año bisiesto y cambio de año bien contados", { skip: sinPg }, async () => {
    for (const f of ["2026-02-30", "03/08/2026", "ayer"]) {
      const r = await solicitar({ fecha_inicio: f, fecha_fin: f });
      assert.equal(r.status, 400, `${f}: ${r.texto}`);
    }
    assert.equal(await cuantas("vacacion_solicitud"), 0);
    const { diasCalendario } = await import("../../../src/shared/utils/saldoVacaciones.js");
    assert.equal(diasCalendario("2028-02-28", "2028-03-01"), 3);
    assert.equal(diasCalendario("2026-12-31", "2027-01-01"), 2);
    assert.equal(diasCalendario("2026-08-04", "2026-08-03"), null);
  });

  // Decisión del PO (2026-12-26): solo «Personal» descuenta, así que solo él
  // exige saldo; igual para el servidor y para quien tiene cuenta de firmante.
  const pedirPermiso = async (tipo, quien = "servidor", hora = "08:00", conDocumento = tipo !== "Personal") => {
    const tipoId = (await uno(`SELECT id FROM core.permiso_tipo WHERE nombre = $1 LIMIT 1`, [tipo])).id;
    const [ruta, token] = quien === "servidor"
      ? ["/api/permisos/solicitar", t.servidor3]
      : ["/api/permisos/solicitar-firmante", t.jefeArea];
    const datos = {
      permiso_tipo_id: tipoId, fecha: "2026-09-07", hora_salida: hora, hora_regreso: `${hora.slice(0, 2)}:59`, motivo: "Prueba ficticia",
    };
    if (!conDocumento) return pedir("POST", ruta, token, datos);
    // Formulario con adjunto, como lo envía el navegador.
    const SEP = "sith-prueba";
    const partes = Object.entries(datos).map(([k, v]) => `--${SEP}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
    partes.push(`--${SEP}\r\nContent-Disposition: form-data; name="archivo_evidencia"; filename="prueba.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4 ficticio\r\n--${SEP}--\r\n`);
    return peticion(e.port, {
      method: "POST", path: ruta, body: partes.join(""),
      headers: { authorization: `Bearer ${token}`, "content-type": `multipart/form-data; boundary=${SEP}` },
    });
  };

  test("permisos sin saldo: Enfermedad y Calamidad se admiten; Personal no", { skip: sinPg }, async () => {
    await e.sql(`UPDATE core.saldo_permiso SET horas_usadas = horas_totales WHERE servidor_id = $1`, [SV]);
    assert.equal((await pedirPermiso("Enfermedad", "servidor", "08:00")).status, 201);
    assert.equal((await pedirPermiso("Calamidad Doméstica", "servidor", "09:00")).status, 201);
    const r = await pedirPermiso("Personal", "servidor", "10:00");
    assert.equal(r.status, 400);
    assert.match(r.json.message, /Saldo insuficiente/);
    assert.equal(await cuantas("permiso_solicitud"), 2);
  });

  // Decisión del PO (2026-12-26): sin documento no hay permiso por Enfermedad.
  test("Enfermedad y Calamidad exigen el documento; Personal no", { skip: sinPg }, async () => {
    const vincular = (cedula) => e.sql(`UPDATE core.firmante SET numero_identificacion = $1 WHERE id = $2`, [cedula, ID.jefeArea.id]);
    await vincular(ID.servidor3.cedula);
    try {
      for (const quien of ["servidor", "firmante"]) {
        for (const tipo of ["Enfermedad", "Calamidad Doméstica"]) {
          const r = await pedirPermiso(tipo, quien, "08:00", false);
          assert.equal(r.status, 400, `${quien}/${tipo}: ${r.texto}`);
          assert.match(r.json.message, /documento de evidencia: es obligatorio/);
        }
      }
      assert.equal(await cuantas("permiso_solicitud"), 0);
      assert.equal((await pedirPermiso("Personal", "servidor", "08:00", false)).status, 201);
      assert.equal((await pedirPermiso("Enfermedad", "firmante", "10:00")).status, 201);
      const { archivo_evidencia } = await uno(
        `SELECT archivo_evidencia FROM core.permiso_solicitud WHERE servidor_id = $1 AND hora_salida = '10:00'`, [SV]);
      assert.match(archivo_evidencia, /^\/uploads\/evidencias\/.+\.pdf$/);
    } finally {
      await vincular(ID.jefeArea.cedula);
    }
  });

  test("permisos sin fila de saldo: Enfermedad se admite (una sola vez con doble envío); Personal no", { skip: sinPg }, async () => {
    await e.sql(`DELETE FROM core.saldo_permiso WHERE servidor_id = $1`, [SV]);
    const [a, b] = await Promise.all([pedirPermiso("Enfermedad"), pedirPermiso("Enfermedad")]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const r = await pedirPermiso("Personal", "servidor", "10:00");
    assert.equal(r.status, 400);
    assert.match(r.json.message, /No tiene saldo asignado/);
  });

  test("permisos sin saldo: misma regla para quien tiene cuenta de firmante", { skip: sinPg }, async () => {
    // La cuenta de firmante se vincula a la persona por la cédula.
    const vincular = (cedula) => e.sql(`UPDATE core.firmante SET numero_identificacion = $1 WHERE id = $2`, [cedula, ID.jefeArea.id]);
    await e.sql(`UPDATE core.saldo_permiso SET horas_usadas = horas_totales WHERE servidor_id = $1`, [SV]);
    await vincular(ID.servidor3.cedula);
    try {
      const ok = await pedirPermiso("Enfermedad", "firmante", "08:00");
      assert.equal(ok.status, 201, ok.texto);
      const r = await pedirPermiso("Personal", "firmante", "10:00");
      assert.equal(r.status, 400);
      assert.match(r.json.message, /Saldo insuficiente/);
    } finally {
      await vincular(ID.jefeArea.cedula);
    }
  });

  test("permiso de quien no tiene puesto asignado → 409 con motivo, no error interno", { skip: sinPg }, async () => {
    await e.sql(`UPDATE core.asignacion_puesto SET estado = 'CERRADA', fecha_fin = '2026-01-01' WHERE servidor_id = $1`, [SV]);
    try {
      const r = await pedirPermiso("Enfermedad");
      assert.equal(r.status, 409, r.texto);
      assert.match(r.json.message, /puesto asignado/);
    } finally {
      await e.sql(`UPDATE core.asignacion_puesto SET estado = 'ACTIVA', fecha_fin = NULL WHERE servidor_id = $1`, [SV]);
    }
  });
});
