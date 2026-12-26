// 01B.1 — Regresión de SEGURIDAD de la administración (D-01, D-02, D-03).
//
// Sustituye a las caracterizaciones corregidas SEC-02.1…02.9 y
// SEC-12.1…12.4 (test/auth/vulnerabilidades/, eliminadas en el mismo
// cambio). Cada prueba cubre actores NO autorizados (401/403 exacto y
// ausencia de efectos sobre recursos existentes, verificada en la BD) y
// actores AUTORIZADOS (Administrador del Sistema y Responsable UATH, con
// efecto verificado). Identidades, privilegios y jerarquía se evalúan con
// el estado VIGENTE de la BD.
//
// Jerarquía aplicada (src/shared/autorizacion/jerarquiaCuentas.js):
// ADM (3) > RESP y Gerente (2) > resto (1). ADM actúa sobre cualquier otra
// cuenta; RESP solo sobre rango 1; nadie altera su propio cargo/estado ni
// restablece su propia clave por la vía administrativa; solo ADM asigna
// cargos privilegiados (ADM, RESP, Gerente, Asistente UATH y equivalentes).
//
// Fuera de alcance (no se afirma aquí): revocación de sesiones previas
// (D-05, SEC-08) y credenciales no predecibles / cambio obligatorio en
// backend (D-08, SEC-09).
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD, CLAVE } from "../../support/escenario-auth.js";

const CLAVE_NUEVA = "Nueva#Ficticia2026";
const RUTA_UATH = "/api/permisos/configuracion-notificaciones"; // requireCargo([ASISTENTE_UATH])

describe("01B.1 administración — regresión de seguridad (D-01/D-02/D-03)", () => {
  let e;
  const t = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "responsable", "asistente", "auxiliar", "jefeArea", "gerente", "servidor1"]) {
      t[k] = await e.sesion(ID[k]);
    }
  });
  after(async () => { await e?.cerrar(); });
  // 01B.3: un reset/desactivación (y su restauración) revoca legítimamente las
  // sesiones de la cuenta; la prueba siguiente parte de sesiones vigentes.
  afterEach(async () => { if (!sinPg) await e.renovarRevocadas(t); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const status = async (m, ruta, token, body) => (await pedir(m, ruta, token, body)).status;
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const firmante = (id) => uno("SELECT activo, cargo_id, nombre, password_hash, debe_cambiar_password FROM core.firmante WHERE id = $1", [id]);
  const restaurarFirmante = (id, f) =>
    e.sql("UPDATE core.firmante SET activo = $2, cargo_id = $3, nombre = $4, password_hash = $5, debe_cambiar_password = $6 WHERE id = $1",
      [id, f.activo, f.cargo_id, f.nombre, f.password_hash, f.debe_cambiar_password]);
  const NO_AUTORIZADOS = ["jefeArea", "asistente", "auxiliar", "gerente", "servidor1"];

  /** Todos los no autorizados reciben 403 exacto. */
  async function denegadoA(m, ruta, body, quienes = NO_AUTORIZADOS) {
    for (const k of quienes) assert.equal(await status(m, ruta, t[k], body), 403, `${k}: ${m} ${ruta}`);
  }

  async function servidorConCuenta(cedula, nombre) {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2020-01-01', 30, true) RETURNING id`,
      [cedula, nombre, `${cedula}@sith.test`],
    );
    await e.sql(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
       SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2`,
      [sv.id, ID.admin.id],
    );
    return sv.id;
  }
  const hashCuentaServidor = async (servidorId) =>
    (await uno("SELECT password_hash FROM core.usuario_servidor WHERE servidor_id = $1", [servidorId])).password_hash;

  // ── Acceso según el cargo vigente en la BD ───────────────────────────
  test("listado de firmantes: solo Responsable UATH y administrador (resto 403)", { skip: sinPg }, async () => {
    await denegadoA("GET", "/api/firmantes/uath");
    assert.equal(await status("GET", "/api/firmantes/uath", t.responsable), 200);
    assert.equal(await status("GET", "/api/firmantes/uath", t.admin), 200);
  });

  // 01B.3: un cambio de cargo revoca las sesiones de la cuenta (401); la nueva sesión aplica el cargo vigente.
  test("privilegio vigente: un Responsable UATH degradado en la BD pierde la administración (su sesión se revoca; una nueva recibe 403)", { skip: sinPg }, async () => {
    const antes = await firmante(ID.responsable.id);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.responsable.id, CARGO.JEFE_AREA]);
    try {
      assert.equal(await status("GET", "/api/firmantes/uath", t.responsable), 401);
      assert.equal(await status("GET", "/api/firmantes/uath", await e.sesion(ID.responsable)), 403);
    } finally {
      await restaurarFirmante(ID.responsable.id, antes);
    }
    assert.equal(await status("GET", "/api/firmantes/uath", t.responsable), 401, "restaurar no reactiva la sesión");
    assert.equal(await status("GET", "/api/firmantes/uath", await e.sesion(ID.responsable)), 200);
  });

  // ── SEC-02 (D-01): firmantes ─────────────────────────────────────────
  test("SEC-02.1 corregida: un jefe de área no puede asignarse el cargo de administrador (403, cargo intacto, sin privilegios)", { skip: sinPg }, async () => {
    const r = await pedir("PUT", `/api/firmantes/${ID.jefeArea.id}`, t.jefeArea, { cargo: "ADMINISTRADOR DEL SISTEMA" });
    assert.equal(r.status, 403);
    assert.equal((await firmante(ID.jefeArea.id)).cargo_id, CARGO.JEFE_AREA);
    assert.equal(await status("GET", RUTA_UATH, t.jefeArea), 403);
    const nuevo = await e.login(ID.jefeArea);
    assert.equal(nuevo.json.firmante.es_admin, false); // 01B.3: el token ya no lleva privilegios
    assert.equal(await status("GET", "/api/auditoria", nuevo.token), 403);
  });

  test("SEC-02.2 corregida: jefe de área y Asistente UATH no desactivan cuentas de firmantes (403, la víctima sigue entrando)", { skip: sinPg }, async () => {
    await denegadoA("PUT", `/api/firmantes/${ID.asistente2.id}`, { activo: false });
    assert.equal((await firmante(ID.asistente2.id)).activo, true);
    assert.equal((await e.login(ID.asistente2)).status, 200);
  });

  test("SEC-02.3 corregida: alta de firmantes solo por RESP/ADM; los cargos privilegiados solo los asigna el administrador", { skip: sinPg }, async () => {
    const cuenta = (cedula, cargo) => ({ cedula, nombre: `CUENTA ${cedula} FICTICIA`, cargo });
    const existe = async (cedula) => (await uno("SELECT count(*)::int AS n FROM core.firmante WHERE numero_identificacion = $1", [cedula])).n;

    await denegadoA("POST", "/api/firmantes/uath", cuenta("9999999931", "RESPONSABLE DE LA UATH"));
    assert.equal(await existe("9999999931"), 0);

    for (const cargo of ["RESPONSABLE DE LA UATH", "ADMINISTRADOR DEL SISTEMA", "GERENTE HOSPITALARIO ENCARGADO", "ASISTENTE DE LA UATH"]) {
      assert.equal(await status("POST", "/api/firmantes/uath", t.responsable, cuenta("9999999931", cargo)), 403, `RESP asigna ${cargo}`);
    }
    assert.equal(await existe("9999999931"), 0);

    const r = await pedir("POST", "/api/firmantes/uath", t.responsable, cuenta("9999999933", "JEFE DE AREA"));
    assert.equal(r.status, 201);
    assert.equal(r.json.firmante.cargo_id, CARGO.JEFE_AREA);

    const a = await pedir("POST", "/api/firmantes/uath", t.admin, cuenta("9999999934", "RESPONSABLE DE LA UATH"));
    assert.equal(a.status, 201);
    assert.equal(a.json.firmante.cargo_id, CARGO.RESPONSABLE_UATH);
  });

  test("D-01: el Responsable UATH no modifica cuentas superiores (admin, Gerente) ni asigna cargos privilegiados; sí administra cuentas inferiores", { skip: sinPg }, async () => {
    const admin = await firmante(ID.admin.id);
    const gerente = await firmante(ID.gerente.id);
    assert.equal(await status("PUT", `/api/firmantes/${ID.admin.id}`, t.responsable, { nombre: "RENOMBRADO" }), 403);
    assert.equal(await status("PUT", `/api/firmantes/${ID.gerente.id}`, t.responsable, { activo: false }), 403);
    assert.deepEqual(await firmante(ID.admin.id), admin);
    assert.deepEqual(await firmante(ID.gerente.id), gerente);

    assert.equal(await status("PUT", `/api/firmantes/${ID.jefeArea.id}`, t.responsable, { cargo: "ASISTENTE DE LA UATH" }), 403);
    assert.equal((await firmante(ID.jefeArea.id)).cargo_id, CARGO.JEFE_AREA);

    const asis2 = await firmante(ID.asistente2.id);
    try {
      assert.equal(await status("PUT", `/api/firmantes/${ID.asistente2.id}`, t.responsable, { activo: false }), 200);
      assert.equal((await firmante(ID.asistente2.id)).activo, false);
      assert.equal(await status("PUT", `/api/firmantes/${ID.asistente2.id}`, t.responsable, { cargo: "JEFE DE AREA" }), 200);
      assert.equal((await firmante(ID.asistente2.id)).cargo_id, CARGO.JEFE_AREA);
    } finally {
      await restaurarFirmante(ID.asistente2.id, asis2);
    }
  });

  test("D-01: autoescalada prohibida — nadie altera su propio cargo ni estado (sí su nombre)", { skip: sinPg }, async () => {
    const resp = await firmante(ID.responsable.id);
    const admin = await firmante(ID.admin.id);
    try {
      assert.equal(await status("PUT", `/api/firmantes/${ID.responsable.id}`, t.responsable, { cargo: "ADMINISTRADOR DEL SISTEMA" }), 403);
      assert.equal(await status("PUT", `/api/firmantes/${ID.responsable.id}`, t.responsable, { activo: false }), 403);
      assert.equal(await status("PUT", `/api/firmantes/${ID.admin.id}`, t.admin, { activo: false }), 403);
      assert.equal(await status("PUT", `/api/firmantes/${ID.admin.id}`, t.admin, { cargo: "JEFE DE AREA" }), 403);
      const f = await firmante(ID.responsable.id);
      assert.deepEqual([f.cargo_id, f.activo], [resp.cargo_id, true]);
      assert.deepEqual(await firmante(ID.admin.id), admin);

      assert.equal(await status("PUT", `/api/firmantes/${ID.responsable.id}`, t.responsable, { nombre: "RESPONSABLE RENOMBRADO FICTICIO", cargo: "RESPONSABLE DE LA UATH", activo: true }), 200);
      assert.equal((await firmante(ID.responsable.id)).nombre, "RESPONSABLE RENOMBRADO FICTICIO");
    } finally {
      await restaurarFirmante(ID.responsable.id, resp);
    }
  });

  test("D-01: el administrador asigna cargos privilegiados a otras cuentas", { skip: sinPg }, async () => {
    const jefe = await firmante(ID.jefeArea.id);
    try {
      assert.equal(await status("PUT", `/api/firmantes/${ID.jefeArea.id}`, t.admin, { cargo: "ASISTENTE DE LA UATH" }), 200);
      assert.equal((await firmante(ID.jefeArea.id)).cargo_id, CARGO.ASISTENTE_UATH);
    } finally {
      await restaurarFirmante(ID.jefeArea.id, jefe);
    }
  });

  // ── SEC-12 (D-01/D-02): restablecimiento de contraseñas ──────────────
  test("SEC-12.1 corregida: un Asistente UATH no restablece la clave del administrador (403, hash intacto, sin sesión)", { skip: sinPg }, async () => {
    const antes = await firmante(ID.admin.id);
    assert.equal(await status("PATCH", `/api/firmantes/${ID.admin.id}/reset-password`, t.asistente), 403);
    assert.deepEqual(await firmante(ID.admin.id), antes);
    assert.equal((await e.login(ID.admin, CLAVE_NUEVA)).status, 401);
    await denegadoA("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, ["asistente", "auxiliar", "jefeArea", "gerente", "servidor1"]);
  });

  test("SEC-12.2 corregida: el Responsable UATH no restablece cuentas superiores (administrador, Gerente)", { skip: sinPg }, async () => {
    for (const id of [ID.admin.id, ID.gerente.id]) {
      const antes = await firmante(id);
      assert.equal(await status("PATCH", `/api/firmantes/${id}/reset-password`, t.responsable), 403);
      assert.deepEqual(await firmante(id), antes);
    }
    assert.equal((await e.login(ID.admin, CLAVE_NUEVA)).status, 401);
  });

  test("SEC-12.3 corregida: un Asistente UATH no restablece la clave del Responsable UATH", { skip: sinPg }, async () => {
    const antes = await firmante(ID.responsable.id);
    assert.equal(await status("PATCH", `/api/firmantes/${ID.responsable.id}/reset-password`, t.asistente), 403);
    assert.deepEqual(await firmante(ID.responsable.id), antes);
    assert.equal((await e.login(ID.responsable, CLAVE_NUEVA)).status, 401);
  });

  test("SEC-12.4 corregida: el reset de servidor no alcanza cuentas de FIRMANTE vinculadas propias o superiores (403, ninguna de las dos cuentas cambia)", { skip: sinPg }, async () => {
    const svResp = await servidorConCuenta(ID.responsable.cedula, "RESPONSABLE COMO SERVIDOR FICTICIO");
    const svAdmin = await servidorConCuenta(ID.admin.cedula, "ADMIN COMO SERVIDOR FICTICIO");
    const casos = [
      [svResp, ID.responsable.id, "asistente"], // ya no administra cuentas (D-02)
      [svResp, ID.responsable.id, "responsable"], // su propia cuenta vinculada
      [svAdmin, ID.admin.id, "responsable"], // cuenta superior
    ];
    for (const [sv, fid, actor] of casos) {
      const f = await firmante(fid);
      const h = await hashCuentaServidor(sv);
      assert.equal(await status("PATCH", `/api/servidores/${sv}/reset-password`, t[actor]), 403, actor);
      assert.deepEqual(await firmante(fid), f, `${actor}: firmante vinculado intacto`);
      assert.equal(await hashCuentaServidor(sv), h, `${actor}: cuenta de servidor intacta`);
    }
    assert.equal((await e.login(ID.responsable, CLAVE_NUEVA)).status, 401);
  });

  test("reset autorizado: RESP restablece cuentas inferiores y el admin cuentas superiores (efecto en BD y nueva sesión)", { skip: sinPg }, async () => {
    const jefe = await firmante(ID.jefeArea.id);
    const resp = await firmante(ID.responsable.id);
    try {
      // 01B.4C: el restablecimiento emite una credencial temporal (no la elige el operador).
      const rj = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable);
      assert.equal(rj.status, 200);
      const j = await firmante(ID.jefeArea.id);
      assert.notEqual(j.password_hash, jefe.password_hash);
      assert.equal(j.debe_cambiar_password, true);
      assert.equal((await e.login(ID.jefeArea, rj.json.credencial_temporal.valor)).status, 200);

      const rr = await pedir("PATCH", `/api/firmantes/${ID.responsable.id}/reset-password`, t.admin);
      assert.equal(rr.status, 200);
      assert.equal((await e.login(ID.responsable, rr.json.credencial_temporal.valor)).status, 200);
    } finally {
      await restaurarFirmante(ID.jefeArea.id, jefe);
      await restaurarFirmante(ID.responsable.id, resp);
    }
    assert.equal((await e.login(ID.jefeArea, CLAVE)).status, 200);
  });

  test("reset propio por la vía administrativa: 403 (RESP y admin) y sin efecto", { skip: sinPg }, async () => {
    for (const k of ["responsable", "admin"]) {
      const antes = await firmante(ID[k].id);
      assert.equal(await status("PATCH", `/api/firmantes/${ID[k].id}/reset-password`, t[k]), 403, k);
      assert.deepEqual(await firmante(ID[k].id), antes);
    }
  });

  test("reset de servidor autorizado: RESP restablece la cuenta y, si existe, la cuenta de firmante vinculada inferior", { skip: sinPg }, async () => {
    const hServ3 = await hashCuentaServidor(ID.servidor3.servidorId);
    const r = await pedir("PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, t.responsable);
    assert.equal(r.status, 200);
    assert.equal(r.json.tambien_firmante, false);
    assert.notEqual(await hashCuentaServidor(ID.servidor3.servidorId), hServ3);
    assert.equal((await e.login(ID.servidor3, r.json.credencial_temporal.valor)).status, 200);

    const jefe = await firmante(ID.jefeArea.id);
    const svJefe = await servidorConCuenta(ID.jefeArea.cedula, "JEFE COMO SERVIDOR FICTICIO");
    try {
      const v = await pedir("PATCH", `/api/servidores/${svJefe}/reset-password`, t.responsable);
      assert.equal(v.status, 200);
      assert.equal(v.json.tambien_firmante, true);
      assert.notEqual((await firmante(ID.jefeArea.id)).password_hash, jefe.password_hash);
      assert.equal((await e.login(ID.jefeArea, v.json.credencial_temporal.valor)).status, 200, "misma credencial en la cuenta vinculada");
    } finally {
      await restaurarFirmante(ID.jefeArea.id, jefe);
    }
  });

  // ── SEC-02 (D-02): saldos, cuentas de servidores, creación masiva ────
  test("SEC-02.4 corregida: saldos solo por RESP/ADM (403 y saldo intacto para el resto)", { skip: sinPg }, async () => {
    const saldo = await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor1.servidorId]);
    const movs = async () => (await uno("SELECT count(*)::int AS n FROM core.permiso_movimiento")).n;
    const m0 = await movs();
    await denegadoA("PUT", `/api/permisos/saldos/${saldo.id}`, { horas_totales: 120, horas_usadas: 0, descripcion: "AJUSTE FICTICIO" });
    await denegadoA("POST", "/api/permisos/saldos", { servidor_id: ID.servidor1.servidorId, dias: 5 });
    assert.deepEqual(await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE id = $1", [saldo.id]), saldo);
    assert.equal(await movs(), m0, "sin movimientos de saldo");

    assert.equal(await status("PUT", `/api/permisos/saldos/${saldo.id}`, t.responsable, { horas_totales: Number(saldo.horas_totales), horas_usadas: 0, descripcion: "CORRECCION FICTICIA" }), 200);
    assert.equal(Number((await uno("SELECT horas_usadas FROM core.saldo_permiso WHERE id = $1", [saldo.id])).horas_usadas), 0);
    assert.equal(await status("POST", "/api/permisos/saldos", t.admin, { servidor_id: ID.servidor3.servidorId, dias: 1 }), 201);
  });

  test("SEC-02.5 corregida: cuentas de servidores — consulta y desactivación solo por RESP/ADM", { skip: sinPg }, async () => {
    const cuenta = await uno("SELECT id, activo FROM core.usuario_servidor WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    await denegadoA("GET", "/api/permisos/usuarios-servidor");
    await denegadoA("PUT", `/api/permisos/usuarios-servidor/${cuenta.id}`, { activo: false });
    assert.equal((await uno("SELECT activo FROM core.usuario_servidor WHERE id = $1", [cuenta.id])).activo, true);

    assert.equal(await status("GET", "/api/permisos/usuarios-servidor", t.responsable), 200);
    try {
      assert.equal(await status("PUT", `/api/permisos/usuarios-servidor/${cuenta.id}`, t.responsable, { activo: false }), 200);
      assert.equal((await uno("SELECT activo FROM core.usuario_servidor WHERE id = $1", [cuenta.id])).activo, false);
    } finally {
      await e.sql("UPDATE core.usuario_servidor SET activo = true WHERE id = $1", [cuenta.id]);
    }
  });

  test("SEC-02.6 corregida: crear la cuenta de un servidor solo por RESP/ADM (403 y sin cuenta para el resto)", { skip: sinPg }, async () => {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ('9999999941', 'SERVIDOR FICTICIO SIN CUENTA A', 'ACTIVO', 'manual', 'sincuenta-a@sith.test', '2024-01-02', 30, true) RETURNING id`,
    );
    const cuentas = async () => (await uno("SELECT count(*)::int AS n FROM core.usuario_servidor WHERE servidor_id = $1", [sv.id])).n;
    await denegadoA("POST", "/api/permisos/usuarios-servidor", { servidor_id: sv.id });
    assert.equal(await cuentas(), 0);
    assert.equal((await e.login("9999999941", CLAVE_NUEVA)).status, 401, "sin cuenta: no hay sesión posible");

    assert.equal(await status("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: sv.id }), 201);
    assert.equal(await cuentas(), 1);
  });

  test("SEC-02.9 corregida: creación masiva de cuentas solo por RESP/ADM (403 y ninguna cuenta creada para el resto)", { skip: sinPg }, async () => {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ('9999999942', 'SERVIDOR FICTICIO SIN CUENTA B', 'ACTIVO', 'manual', 'sincuenta-b@sith.test', '2024-01-02', 30, true) RETURNING id`,
    );
    const total = async () => (await uno("SELECT count(*)::int AS n FROM core.usuario_servidor")).n;
    const n0 = await total();
    await denegadoA("POST", "/api/auth/crear-cuentas-masivo", {});
    assert.equal(await total(), n0);
    assert.equal((await e.login("9999999942", "9999999942")).status, 401, "sin cuenta: no hay sesión posible");

    const r = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable, {});
    assert.equal(r.status, 200);
    assert.ok(r.json.creados >= 1);
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.usuario_servidor WHERE servidor_id = $1", [sv.id])).n, 1);
    // 01B.4C (SEC-09 corregida, Q-C1): la cuenta queda pendiente de entrega; la cédula no es credencial.
    assert.equal((await e.login("9999999942", "9999999942")).status, 401);
  });

  // ── SEC-02 (D-03): jefaturas ─────────────────────────────────────────
  test("SEC-02.7 corregida: asignar jefaturas solo por RESP/ADM (403 y jerarquía intacta para el resto)", { skip: sinPg }, async () => {
    const antes = await uno("SELECT jefe_id, jefe_superior_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA]);
    await denegadoA("PUT", `/api/permisos/jefes/${UNIDAD.ENFERMERIA}`, { jefe_id: ID.jefeArea.id, jefe_superior_id: ID.jefeArea.id });
    assert.deepEqual(await uno("SELECT jefe_id, jefe_superior_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA]), antes);
    assert.equal(await status("GET", `/api/cronograma-vacaciones/servidor/${ID.servidor1.servidorId}`, t.jefeArea), 403);

    try {
      assert.equal(await status("PUT", `/api/permisos/jefes/${UNIDAD.ENFERMERIA}`, t.responsable, { jefe_id: ID.jefeArea.id, jefe_superior_id: antes.jefe_superior_id }), 200);
      assert.equal((await uno("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA])).jefe_id, ID.jefeArea.id);
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_id = $2, jefe_superior_id = $3 WHERE id = $1", [UNIDAD.ENFERMERIA, antes.jefe_id, antes.jefe_superior_id]);
    }
  });

  test("SEC-02.8 corregida: crear un jefe de área y asignarlo solo por RESP/ADM (403, sin cuenta y unidad intacta para el resto)", { skip: sinPg }, async () => {
    const antes = await uno("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA]);
    const body = (cedula) => ({ cedula, nombre: "JEFE FICTICIO NUEVO", unidad_organica_id: UNIDAD.ENFERMERIA });
    await denegadoA("POST", "/api/permisos/jefes-firmante", body("9999999932"));
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.firmante WHERE numero_identificacion = '9999999932'")).n, 0);
    assert.equal((await uno("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA])).jefe_id, antes.jefe_id);

    try {
      assert.equal(await status("POST", "/api/permisos/jefes-firmante", t.responsable, body("9999999935")), 201);
      const nuevo = await uno("SELECT id FROM core.firmante WHERE numero_identificacion = '9999999935'");
      assert.equal((await uno("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA])).jefe_id, nuevo.id);
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_id = $2 WHERE id = $1", [UNIDAD.ENFERMERIA, antes.jefe_id]);
    }
  });

  test("D-03: una unidad nueva CON jefatura solo la crean RESP/ADM; sin jefatura, también el Asistente UATH", { skip: sinPg }, async () => {
    const existe = async (nombre) => (await uno("SELECT count(*)::int AS n FROM core.unidad_organica WHERE nombre = $1", [nombre])).n;
    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.asistente, { nombre: "UNIDAD FICTICIA CON JEFE A", jefe_id: ID.jefeArea.id }), 403);
    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.auxiliar, { nombre: "UNIDAD FICTICIA CON JEFE A", jefe_superior_id: ID.jefeArea.id }), 403);
    assert.equal(await existe("UNIDAD FICTICIA CON JEFE A"), 0);
    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.jefeArea, { nombre: "UNIDAD FICTICIA SIN JEFE J" }), 403);
    assert.equal(await existe("UNIDAD FICTICIA SIN JEFE J"), 0);

    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.asistente, { nombre: "UNIDAD FICTICIA SIN JEFE" }), 201);
    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.responsable, { nombre: "UNIDAD FICTICIA CON JEFE R", jefe_id: ID.jefeArea.id }), 201);
    assert.equal(await status("POST", "/api/permisos/unidades-organicas", t.admin, { nombre: "UNIDAD FICTICIA CON JEFE ADM", jefe_id: ID.jefeArea.id }), 201);
  });

  // ── D-02: importaciones del distributivo ─────────────────────────────
  test("importaciones del distributivo (general y posicional): 403 antes de leer el archivo para el resto; RESP/ADM autorizados", { skip: sinPg }, async () => {
    const servidores = async () => (await uno("SELECT count(*)::int AS n FROM core.servidor")).n;
    const n0 = await servidores();
    for (const ruta of ["/api/distributivo/import", "/api/distributivo/import-posicional"]) {
      await denegadoA("POST", ruta, {});
      // Autorizados: superan la autorización y llegan a la validación del
      // archivo (400 por falta de archivo; ninguna importación real).
      assert.equal(await status("POST", ruta, t.responsable, {}), 400, `RESP ${ruta}`);
      assert.equal(await status("POST", ruta, t.admin, {}), 400, `ADM ${ruta}`);
    }
    assert.equal(await servidores(), n0);
  });
});
