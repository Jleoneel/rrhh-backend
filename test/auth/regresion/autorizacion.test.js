// 02C.1 — Regresión LEGÍTIMA de autorización sobre la aplicación real y el
// PostgreSQL efímero: acceso por tipo de usuario, por cargo (requireCargo),
// privilegios administrativos, propiedad del recurso, estado de la entidad
// y efecto de los cambios de cargo/estado en los controles que consultan la
// BD. Solo se afirma comportamiento correcto por sí mismo. Las
// vulnerabilidades (SEC-02, SEC-03, SEC-08) se caracterizan aparte, en
// test/auth/vulnerabilidades/.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, ACCION, UNIDAD } from "../../support/escenario-auth.js";

const R = {
  soloFirmante: "/api/permisos/bandeja",
  soloServidor: "/api/permisos/mi-saldo",
  soloAdmin: "/api/auditoria",
  cargoAsistente: "/api/permisos/configuracion-notificaciones", // requireCargo([ASISTENTE_UATH])
  cargoNumeracion: "/api/acciones/numeracion/proximo", // requireCargo([RESPONSABLE_UATH, ADMINISTRADOR_SISTEMA])
};
const UUID_INEXISTENTE = "00000000-0000-4000-8000-0000000fffff";

describe("02C.1 autorización — regresión", () => {
  let e;
  const t = {}; // tokens por identidad, obtenidos con login real
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "asistente", "auxiliar", "responsable", "jefeArea", "director", "gerente", "servidor1", "servidor2", "servidor3"]) {
      t[k] = await e.sesion(ID[k]);
    }
  });
  after(async () => { await e?.cerrar(); });

  const status = async (method, ruta, token, body) => (await e.pedir(method, ruta, { token, body })).status;

  // ── Tipo de usuario ──────────────────────────────────────────────────
  test("requireFirmante: firmante 200; servidor 403", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.soloFirmante, t.jefeArea), 200);
    assert.equal(await status("GET", R.soloFirmante, t.servidor1), 403);
  });

  test("requireServidor: servidor 200; firmante (incluido admin) 403", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.soloServidor, t.servidor1), 200);
    assert.equal(await status("GET", R.soloServidor, t.asistente), 403);
    assert.equal(await status("GET", R.soloServidor, t.admin), 403);
  });

  test("servidor: sin acceso a escrituras administrativas protegidas con requireFirmante", { skip: sinPg }, async () => {
    const intentos = [
      ["PUT", `/api/firmantes/${ID.asistente.id}`, { activo: false }],
      ["POST", "/api/firmantes/uath", { cedula: "9999999990", nombre: "X FICTICIO", password: "Ficticia#9", cargo: "JEFE DE AREA" }],
      ["PUT", "/api/permisos/saldos/1", { horas_totales: 1, horas_usadas: 0 }],
      ["PUT", "/api/permisos/usuarios-servidor/1", { activo: false }],
      ["POST", "/api/permisos/usuarios-servidor", { servidor_id: ID.servidor1.servidorId, password: "Ficticia#9" }],
      ["POST", "/api/auth/crear-cuentas-masivo", {}],
      ["PUT", `/api/permisos/jefes/${UNIDAD.ENFERMERIA}`, { jefe_id: null }],
      ["POST", "/api/permisos/jefes-firmante", { cedula: "9999999990", nombre: "X", password: "Ficticia#9", unidad_organica_id: UNIDAD.ENFERMERIA }],
    ];
    // Hoy (requireFirmante) la denegación es 403. Se afirma "denegado y sin
    // efecto", no el código exacto: con requireCargo una sesión de servidor
    // recibe 500 (observación N-01), y la corrección de SEC-02 no debe
    // romper esta regresión.
    for (const [m, ruta, body] of intentos) {
      const s = await status(m, ruta, t.servidor1, body);
      assert.ok(s === 403 || s === 401 || s === 500, `${m} ${ruta}: ${s}`);
    }
    const firm = await e.sql("SELECT activo FROM core.firmante WHERE id = $1", [ID.asistente.id]);
    assert.equal(firm.rows[0].activo, true);
    const nuevos = await e.sql("SELECT count(*)::int AS n FROM core.firmante WHERE numero_identificacion = '9999999990'");
    assert.equal(nuevos.rows[0].n, 0);
    const jefe = await e.sql("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA]);
    assert.equal(jefe.rows[0].jefe_id, ID.director.id);
    const saldo = await e.sql("SELECT horas_totales FROM core.saldo_permiso WHERE id = 1");
    assert.notEqual(Number(saldo.rows[0]?.horas_totales ?? 120), 1);
  });

  // ── Administrador ────────────────────────────────────────────────────
  test("requireAdmin: admin 200; UATH, jefe y servidor 403", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.soloAdmin, t.admin), 200);
    for (const k of ["asistente", "responsable", "jefeArea", "servidor1"]) {
      assert.equal(await status("GET", R.soloAdmin, t[k]), 403, k);
    }
  });

  test("admin: bypass explícito de requireCargo aunque su cargo no esté en la lista", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.cargoAsistente, t.admin), 200);
    assert.equal(await status("GET", R.cargoNumeracion, t.admin), 200);
  });

  test("insubsistente: solo admin; cambia el estado una vez (409 si se repite)", { skip: sinPg }, async () => {
    const ruta = `/api/acciones/${ACCION.borradorServidor1}/insubsistente`;
    assert.equal(await status("PUT", ruta, t.responsable, { motivo: "PRUEBA" }), 403);
    assert.equal(await status("PUT", ruta, t.asistente, { motivo: "PRUEBA" }), 403);
    assert.equal(await status("PUT", ruta, t.admin, { motivo: "MOTIVO FICTICIO" }), 200);
    const { rows } = await e.sql("SELECT estado FROM core.accion_personal WHERE id = $1", [ACCION.borradorServidor1]);
    assert.equal(rows[0].estado, "INSUBSISTENTE");
    assert.equal(await status("PUT", ruta, t.admin, { motivo: "OTRA VEZ" }), 409);
    assert.equal(await status("PUT", `/api/acciones/${UUID_INEXISTENTE}/insubsistente`, t.admin, {}), 404);
  });

  // ── Cargo (requireCargo consulta la BD) ──────────────────────────────
  test("requireCargo([ASISTENTE_UATH]): asistente y equivalente (auxiliar) 200; responsable, jefe y gerente 403", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.cargoAsistente, t.asistente), 200);
    assert.equal(await status("GET", R.cargoAsistente, t.auxiliar), 200);
    for (const k of ["responsable", "jefeArea", "gerente", "director"]) {
      assert.equal(await status("GET", R.cargoAsistente, t[k]), 403, k);
    }
  });

  test("requireCargo([RESPONSABLE, ADMIN]): responsable 200; asistente y jefe 403", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.cargoNumeracion, t.responsable), 200);
    assert.equal(await status("GET", R.cargoNumeracion, t.asistente), 403);
    assert.equal(await status("GET", R.cargoNumeracion, t.jefeArea), 403);
  });

  test("requireCargo con sesión de servidor: denegado, nunca 2xx", { skip: sinPg }, async () => {
    const s = await status("GET", R.cargoAsistente, t.servidor1);
    assert.ok(s >= 400, `obtuvo ${s}`);
  });

  test("cambio de cargo en la BD: requireCargo lo aplica de inmediato (retira y concede)", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente2);
    assert.equal(await status("GET", R.cargoAsistente, token), 200);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.JEFE_AREA]);
    try {
      assert.equal(await status("GET", R.cargoAsistente, token), 403, "cargo retirado: denegado con el mismo token");
    } finally {
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.ASISTENTE_UATH]);
    }
    assert.equal(await status("GET", R.cargoAsistente, token), 200, "cargo restituido");
  });

  test("firmante desactivado en la BD: requireCargo lo deniega de inmediato y el login se rechaza", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente2);
    await e.sql("UPDATE core.firmante SET activo = false WHERE id = $1", [ID.asistente2.id]);
    try {
      // 401 o 403: ambas son denegaciones válidas (una revalidación de la
      // sesión, como la que pide SEC-08, responde 401 antes de requireCargo).
      assert.ok([401, 403].includes(await status("GET", R.cargoAsistente, token)));
      assert.equal((await e.login(ID.asistente2)).status, 403);
    } finally {
      await e.sql("UPDATE core.firmante SET activo = true WHERE id = $1", [ID.asistente2.id]);
    }
  });

  // ── Propiedad del recurso: Acciones de Personal ──────────────────────
  test("acción de personal: el servidor dueño la ve; otro servidor 403; inexistente 404", { skip: sinPg }, async () => {
    const ruta = (id) => `/api/acciones/${id}`;
    assert.equal(await status("GET", ruta(ACCION.borradorServidor2), t.servidor2), 200);
    assert.equal(await status("GET", ruta(ACCION.borradorServidor2), t.servidor1), 403);
    assert.equal(await status("GET", `${ruta(ACCION.borradorServidor2)}/propuesta`, t.servidor1), 403);
    assert.equal(await status("GET", `${ruta(ACCION.borradorServidor2)}/pdf`, t.servidor1), 403);
    assert.equal(await status("GET", ruta(UUID_INEXISTENTE), t.servidor1), 404);
  });

  test("acción de personal: admin pasa por bypass explícito", { skip: sinPg }, async () => {
    assert.equal(await status("GET", `/api/acciones/${ACCION.borradorServidor2}`, t.admin), 200);
  });

  test("propuesta: estado distinto de BORRADOR 409; acción inexistente 404 (control de estado)", { skip: sinPg }, async () => {
    const body = { rmu_puesto: 1 };
    assert.equal(await status("PUT", `/api/acciones/${ACCION.enFirmaServidor2}/propuesta`, t.asistente, body), 409);
    assert.equal(await status("PUT", `/api/acciones/${UUID_INEXISTENTE}/propuesta`, t.asistente, body), 404);
    const { rows } = await e.sql("SELECT count(*)::int AS n FROM core.accion_situacion_propuesta WHERE accion_id = $1", [ACCION.enFirmaServidor2]);
    assert.equal(rows[0].n, 0);
  });

  test("editar acción (PUT /acciones/:id): jefe y servidor 403", { skip: sinPg }, async () => {
    const ruta = `/api/acciones/${ACCION.borradorServidor2}`;
    assert.equal(await status("PUT", ruta, t.jefeArea, { motivo: "X" }), 403);
    assert.ok((await status("PUT", ruta, t.servidor1, { motivo: "X" })) >= 400);
  });

  // ── Propiedad del recurso: permisos y vacaciones ─────────────────────
  test("mi-saldo: cada servidor recibe solo el suyo", { skip: sinPg }, async () => {
    const r1 = (await e.pedir("GET", R.soloServidor, { token: t.servidor1 })).json;
    const r3 = (await e.pedir("GET", R.soloServidor, { token: t.servidor3 })).json;
    assert.equal(Number(r1.horas_usadas), 8);
    assert.equal(Number(r3.horas_usadas), 16);
  });

  test("responder permiso: un jefe que no es el asignado no puede (404 'no autorizado') y no cambia el estado", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.permiso_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    const r = await e.pedir("PUT", `/api/permisos/${rows[0].id}/responder`, { token: t.jefeArea, body: { estado: "APROBADO" } });
    assert.equal(r.status, 404);
    const despues = await e.sql("SELECT estado FROM core.permiso_solicitud WHERE id = $1", [rows[0].id]);
    assert.equal(despues.rows[0].estado, "PENDIENTE");
  });

  test("cancelar permiso: servidor ajeno 403; no PENDIENTE 409; el dueño 200 (la solicitud se elimina)", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.permiso_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    const ruta = `/api/permisos/${rows[0].id}/cancelar`;
    assert.equal(await status("PUT", ruta, t.servidor2), 403);
    const aprobada = await e.sql(
      `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                                           horas_solicitadas, motivo, estado, jefe_firmante_id)
       SELECT servidor_id, permiso_tipo_id, unidad_organica_id, '2026-03-03', hora_salida, hora_regreso,
              horas_solicitadas, motivo, 'APROBADO', jefe_firmante_id FROM core.permiso_solicitud WHERE id = $1
       RETURNING id`,
      [rows[0].id],
    );
    assert.equal(await status("PUT", `/api/permisos/${aprobada.rows[0].id}/cancelar`, t.servidor1), 409);
    assert.equal(await status("PUT", ruta, t.servidor1), 200);
    const quedan = await e.sql("SELECT count(*)::int AS n FROM core.permiso_solicitud WHERE id = $1", [rows[0].id]);
    assert.equal(quedan.rows[0].n, 0);
    assert.equal(await status("PUT", ruta, t.servidor1), 404);
  });

  test("vacaciones: un servidor ajeno no puede cancelar (403) ni descargar el PDF (403)", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.vacacion_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    const id = rows[0].id;
    assert.equal(await status("PUT", `/api/permisos/${id}/cancelar-vacacion`, t.servidor2), 403);
    assert.equal(await status("GET", `/api/permisos/${id}/pdf-vacacion`, t.servidor2), 403);
  });

  test("vacaciones: un jefe que no participa en la cadena no descarga el PDF (403)", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.vacacion_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    assert.equal(await status("GET", `/api/permisos/${rows[0].id}/pdf-vacacion`, t.jefeArea), 403);
  });

  test("cronograma por servidor: jefe de otra unidad 403; jefe de la unidad y UATH 200", { skip: sinPg }, async () => {
    const ruta = `/api/cronograma-vacaciones/servidor/${ID.servidor1.servidorId}`;
    assert.equal(await status("GET", ruta, t.jefeArea), 403);
    assert.equal(await status("GET", ruta, t.director), 200);
    assert.equal(await status("GET", ruta, t.asistente), 200);
  });

  test("reporte de vacaciones: un jefe sin la unidad del solicitante no ve esa solicitud; UATH sí", { skip: sinPg }, async () => {
    const filas = async (token) => {
      const r = await e.pedir("GET", "/api/permisos/reporte-vacaciones", { token });
      assert.equal(r.status, 200);
      const lista = Array.isArray(r.json) ? r.json : r.json.data ?? r.json.rows ?? r.json.solicitudes;
      assert.ok(Array.isArray(lista), `forma inesperada: ${r.texto.slice(0, 120)}`);
      return lista.filter((x) => JSON.stringify(x).includes("SERVIDOR FICTICIO UNO")).length;
    };
    assert.equal(await filas(t.jefeArea), 0);
    assert.ok((await filas(t.asistente)) >= 1);
  });
});
