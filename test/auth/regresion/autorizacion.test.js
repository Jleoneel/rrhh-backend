// 02C.1 — Regresión LEGÍTIMA de autorización sobre la aplicación real y el
// PostgreSQL efímero: acceso por tipo de usuario, por cargo (requireCargo),
// privilegios administrativos, propiedad del recurso, estado de la entidad
// y efecto de los cambios de cargo/estado en los controles que consultan la
// BD. Solo se afirma comportamiento correcto por sí mismo. Las
// vulnerabilidades pendientes (SEC-08) se caracterizan aparte, en
// test/auth/vulnerabilidades/; SEC-02 y SEC-12, corregidas en 01B.1, tienen
// su regresión de seguridad en regresion/administracion.test.js, y SEC-03,
// corregida en 01B.2 (D-04), en regresion/acciones-integridad.test.js.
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

  test("servidor: 403 exacto en todas las escrituras administrativas y ningún efecto sobre los recursos existentes (I-04/N-01)", { skip: sinPg }, async () => {
    // Recursos EXISTENTES de referencia (no IDs supuestos).
    const saldo = (await e.sql("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId])).rows[0];
    const cuenta = (await e.sql("SELECT id, activo FROM core.usuario_servidor WHERE servidor_id = $1", [ID.servidor3.servidorId])).rows[0];
    const sinCuenta = (await e.sql(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ('9999999943', 'SERVIDOR FICTICIO SIN CUENTA C', 'ACTIVO', 'manual', 'sincuenta-c@sith.test', '2024-01-02', 30, true) RETURNING id`,
    )).rows[0];
    const foto = async () => ({
      firmantes: (await e.sql("SELECT id, activo, cargo_id, password_hash FROM core.firmante ORDER BY id")).rows,
      cuentas: (await e.sql("SELECT id, servidor_id, activo, password_hash FROM core.usuario_servidor ORDER BY id")).rows,
      saldos: (await e.sql("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso ORDER BY id")).rows,
      movimientos: (await e.sql("SELECT count(*)::int AS n FROM core.permiso_movimiento")).rows[0].n,
      unidades: (await e.sql("SELECT id, jefe_id, jefe_superior_id FROM core.unidad_organica ORDER BY id")).rows,
    });
    const antes = await foto();
    const intentos = [
      ["PUT", `/api/firmantes/${ID.asistente.id}`, { activo: false }],
      ["POST", "/api/firmantes/uath", { cedula: "9999999990", nombre: "X FICTICIO", password: "Ficticia#9", cargo: "JEFE DE AREA" }],
      ["PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, { password: "Ficticia#9" }],
      ["PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, { password: "Ficticia#9" }],
      ["PUT", `/api/permisos/saldos/${saldo.id}`, { horas_totales: 1, horas_usadas: 0 }],
      ["POST", "/api/permisos/saldos", { servidor_id: ID.servidor3.servidorId, dias: 5 }],
      ["PUT", `/api/permisos/usuarios-servidor/${cuenta.id}`, { activo: false }],
      ["POST", "/api/permisos/usuarios-servidor", { servidor_id: sinCuenta.id, password: "Ficticia#9" }],
      ["POST", "/api/auth/crear-cuentas-masivo", {}],
      ["PUT", `/api/permisos/jefes/${UNIDAD.ENFERMERIA}`, { jefe_id: null }],
      ["POST", "/api/permisos/jefes-firmante", { cedula: "9999999990", nombre: "X", password: "Ficticia#9", unidad_organica_id: UNIDAD.ENFERMERIA }],
      ["POST", "/api/permisos/unidades-organicas", { nombre: "UNIDAD FICTICIA DE SERVIDOR" }],
      ["POST", "/api/distributivo/import", {}],
      ["POST", "/api/distributivo/import-posicional", {}],
    ];
    for (const [m, ruta, body] of intentos) {
      assert.equal(await status(m, ruta, t.servidor1, body), 403, `${m} ${ruta}`);
    }
    assert.deepEqual(await foto(), antes, "ninguna escritura tuvo efecto");
    const unidad = await e.sql("SELECT count(*)::int AS n FROM core.unidad_organica WHERE nombre = 'UNIDAD FICTICIA DE SERVIDOR'");
    assert.equal(unidad.rows[0].n, 0);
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

  test("requireCargo con sesión de servidor: 403 exacto, nunca 500 (N-01)", { skip: sinPg }, async () => {
    assert.equal(await status("GET", R.cargoAsistente, t.servidor1), 403);
    assert.equal(await status("GET", R.cargoNumeracion, t.servidor1), 403);
  });

  // 01B.3: un cambio de cargo revoca las sesiones de la cuenta (401); la nueva sesión aplica el cargo vigente.
  test("cambio de cargo en la BD: se aplica de inmediato (retira y concede)", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente2);
    assert.equal(await status("GET", R.cargoAsistente, token), 200);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.JEFE_AREA]);
    try {
      assert.equal(await status("GET", R.cargoAsistente, token), 401, "cargo retirado: la sesión anterior queda revocada");
      assert.equal(await status("GET", R.cargoAsistente, await e.sesion(ID.asistente2)), 403, "cargo retirado: requireCargo deniega");
    } finally {
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.ASISTENTE_UATH]);
    }
    assert.equal(await status("GET", R.cargoAsistente, await e.sesion(ID.asistente2)), 200, "cargo restituido");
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
  // 01B.4A (P4-05, ratificada): lo ajeno responde 404, igual que lo inexistente
  // (antes 403); la equivalencia completa está en regresion/alcance-informacion.
  test("acción de personal: el servidor dueño la ve; otro servidor 404 (P4-05); inexistente 404", { skip: sinPg }, async () => {
    const ruta = (id) => `/api/acciones/${id}`;
    assert.equal(await status("GET", ruta(ACCION.borradorServidor2), t.servidor2), 200);
    assert.equal(await status("GET", ruta(ACCION.borradorServidor2), t.servidor1), 404);
    assert.equal(await status("GET", `${ruta(ACCION.borradorServidor2)}/propuesta`, t.servidor1), 404);
    assert.equal(await status("GET", `${ruta(ACCION.borradorServidor2)}/pdf`, t.servidor1), 404);
    assert.equal(await status("GET", ruta(UUID_INEXISTENTE), t.servidor1), 404);
  });

  test("acción de personal: admin pasa por bypass explícito", { skip: sinPg }, async () => {
    assert.equal(await status("GET", `/api/acciones/${ACCION.borradorServidor2}`, t.admin), 200);
  });

  test("propuesta: estado distinto de BORRADOR 409 para el ELABORADOR; acción inexistente 404 (control de estado, I-02)", { skip: sinPg }, async () => {
    const body = { rmu_puesto: 1 };
    // I-02 (01B.2): el 409 por estado se comprueba con el elaborador; un no
    // elaborador recibiría antes 403 (regresion/acciones-integridad).
    const creada = await e.pedir("POST", "/api/acciones", {
      token: t.asistente,
      body: { cedula: ID.servidor1.cedula, tipoAccionNombre: "TIPO DE ACCION FICTICIO B", rigeDesde: "2026-01-05" },
    });
    assert.equal(creada.status, 201);
    await e.sql("UPDATE core.accion_personal SET estado = 'EN_FIRMA' WHERE id = $1", [creada.json.accion_id]);
    assert.equal(await status("PUT", `/api/acciones/${creada.json.accion_id}/propuesta`, t.asistente, body), 409);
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

  test("vacaciones: un servidor ajeno no puede cancelar (403) ni descargar el PDF (404, P4-05)", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.vacacion_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    const id = rows[0].id;
    assert.equal(await status("PUT", `/api/permisos/${id}/cancelar-vacacion`, t.servidor2), 403);
    assert.equal(await status("GET", `/api/permisos/${id}/pdf-vacacion`, t.servidor2), 404);
  });

  test("vacaciones: un jefe que no participa en la cadena no descarga el PDF (404, P4-05)", { skip: sinPg }, async () => {
    const { rows } = await e.sql("SELECT id FROM core.vacacion_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    assert.equal(await status("GET", `/api/permisos/${rows[0].id}/pdf-vacacion`, t.jefeArea), 404);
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
