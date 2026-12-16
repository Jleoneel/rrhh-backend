// 01B.3 — Seguridad de sesiones (D-05; decisiones T1…T9 del PO). Regresión
// LEGÍTIMA sobre la aplicación real y el PostgreSQL efímero, con datos
// ficticios. Sustituye a la caracterización de SEC-08 (02C.1): una sesión ya
// no conserva privilegios que la BD no respalda.
//
// Cubre: SEC-08.1…08.4 corregidas; vigencia absoluta de 8 h (T2); logout solo
// de la sesión actual (T3); permisos recalculados con la BD (T4); baja del
// servidor → revocación de ambas cuentas vinculadas (T5); SSE revalidado y
// cerrado de forma segura (T6); sin caché (T7, efectos inmediatos); cambio de
// contraseña → nuevo inicio de sesión (T8); revocación administrativa con la
// jerarquía D-01 (T9); protecciones de la BD; concurrencia con barreras.
import "../../support/aislamiento.js";

// Revalidación SSE acelerada SOLO en esta prueba (proceso propio).
process.env.SSE_REVALIDACION_MS = "150";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import jwt from "jsonwebtoken";
import { sinPg, conectar } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, ACCION, CLAVE, UNIDAD } from "../../support/escenario-auth.js";

const RUTA_AUTENTICADA = "/api/tipos-accion"; // solo requireAuth
const CLAVE_NUEVA = "Sesion#Ficticia2026";

describe("01B.3 — seguridad de sesiones (D-05)", () => {
  let e;
  let barrera;
  let monitor;
  const t = {};
  const CUENTAS = ["admin", "responsable", "asistente", "asistente2", "jefeArea", "gerente", "auxiliar", "servidor3"];
  let inicial;

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    for (const k of CUENTAS) t[k] = await e.sesion(ID[k]);
    inicial = (await e.sql("SELECT id, activo, cargo_id, password_hash, debe_cambiar_password FROM core.firmante")).rows;
  });
  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });
  afterEach(async () => {
    if (sinPg) return;
    await barrera.query("ROLLBACK").catch(() => {});
    for (const f of inicial) {
      await e.sql(
        "UPDATE core.firmante SET activo = $2, cargo_id = $3, password_hash = $4, debe_cambiar_password = $5 WHERE id = $1",
        [f.id, f.activo, f.cargo_id, f.password_hash, f.debe_cambiar_password],
      );
    }
    await e.sql("UPDATE core.servidor SET activo = true WHERE id = $1", [ID.servidor3.servidorId]);
    await e.sql("UPDATE core.usuario_servidor SET activo = true WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    await e.renovarRevocadas(t);
  });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const sid = (token) => jwt.decode(token).sid;
  const revocada401 = (r, codigo = "SESION_REVOCADA") => {
    assert.equal(r.status, 401, r.texto);
    assert.equal(r.json.codigo, codigo, r.texto);
  };

  async function esperarBloqueadas(fragmento, n = 1) {
    for (let i = 0; i < 2000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragmento],
      );
      if (rows[0].n >= n) return;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error(`ninguna sesión llegó a esperar el bloqueo (${fragmento})`);
  }

  /** Cliente SSE mínimo: acumula el texto y resuelve `fin` cuando el servidor cierra. */
  function abrirSse(ruta, token) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: e.port, path: ruta, headers: { authorization: `Bearer ${token}` } }, (res) => {
        let texto = "";
        let finalizar;
        const fin = new Promise((r) => { finalizar = r; });
        res.setEncoding("utf8");
        res.on("data", (d) => { texto += d; });
        res.on("end", () => finalizar(texto));
        res.on("close", () => finalizar(texto));
        resolve({ status: res.statusCode, fin, cerrar: () => req.destroy(), get texto() { return texto; } });
      });
      req.on("error", reject);
    });
  }
  const conLimite = (p, ms, msg) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

  // ── SEC-08 corregida (antes: caracterización 02C.1) ──────────────────
  test("SEC-08.1 corregida: un firmante DESACTIVADO pierde de inmediato el acceso con su token (401, sin escritura)", { skip: sinPg }, async () => {
    await e.sql("UPDATE core.firmante SET activo = false WHERE id = $1", [ID.jefeArea.id]);
    revocada401(await pedir("GET", "/api/permisos/saldos", t.jefeArea));
    const r = await pedir("POST", "/api/cronograma-vacaciones", t.jefeArea,
      { servidor_id: ID.servidor3.servidorId, fecha_desde: "2026-10-05", fecha_hasta: "2026-10-09" });
    revocada401(r);
    const n = await uno("SELECT count(*)::int AS n FROM core.cronograma_vacaciones_bloque WHERE created_by = $1", [ID.jefeArea.id]);
    assert.equal(n.n, 0);
    // La reactivación no restablece sesiones revocadas: hace falta un nuevo login.
    await e.sql("UPDATE core.firmante SET activo = true WHERE id = $1", [ID.jefeArea.id]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, t.jefeArea));
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, await e.sesion(ID.jefeArea))).status, 200);
  });

  test("SEC-08.2 corregida: un administrador DEGRADADO pierde de inmediato requireAdmin: su sesión se revoca (401) y una nueva no es admin (403)", { skip: sinPg }, async () => {
    assert.equal((await pedir("GET", "/api/auditoria", t.admin)).status, 200);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.admin.id, CARGO.JEFE_AREA]);
    revocada401(await pedir("GET", "/api/auditoria", t.admin));
    revocada401(await pedir("PUT", `/api/acciones/${ACCION.enFirmaServidor2}/insubsistente`, t.admin, { motivo: "MOTIVO FICTICIO" }));
    const nuevo = await e.sesion(ID.admin);
    assert.equal((await pedir("GET", "/api/auditoria", nuevo)).status, 403);
    const r = await pedir("PUT", `/api/acciones/${ACCION.enFirmaServidor2}/insubsistente`, nuevo, { motivo: "MOTIVO FICTICIO" });
    assert.equal(r.status, 403, r.texto);
    assert.equal((await uno("SELECT estado FROM core.accion_personal WHERE id = $1", [ACCION.enFirmaServidor2])).estado, "EN_FIRMA");
    // Restaurar el cargo no reactiva la sesión revocada.
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.admin.id, CARGO.ADMIN]);
    revocada401(await pedir("GET", "/api/auditoria", t.admin));
  });

  test("SEC-08.3 corregida: tras el cambio de cargo el token anterior queda revocado y el alcance se calcula con el cargo vigente", { skip: sinPg }, async () => {
    const cuenta = async (token) => {
      const r = await pedir("GET", "/api/permisos/reporte-vacaciones", token);
      assert.equal(r.status, 200, r.texto);
      const lista = Array.isArray(r.json) ? r.json : r.json.data ?? r.json.rows ?? r.json.solicitudes;
      return lista.filter((x) => JSON.stringify(x).includes("SERVIDOR FICTICIO UNO")).length;
    };
    const antes = await cuenta(t.asistente);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente.id, CARGO.JEFE_AREA]);
    const nuevo = await e.sesion(ID.asistente);
    assert.equal(await cuenta(nuevo), 0, "con el cargo actual no ve solicitudes de otras unidades");
    revocada401(await pedir("GET", "/api/permisos/reporte-vacaciones", t.asistente));
    assert.equal(typeof antes, "number");
  });

  test("SEC-08.4 corregida: un servidor DADO DE BAJA pierde de inmediato el acceso (401)", { skip: sinPg }, async () => {
    assert.equal((await pedir("GET", "/api/permisos/mi-saldo", t.servidor3)).status, 200);
    await e.sql("UPDATE core.servidor SET activo = false WHERE id = $1", [ID.servidor3.servidorId]);
    revocada401(await pedir("GET", "/api/permisos/mi-saldo", t.servidor3));
    revocada401(await pedir("GET", "/api/permisos/mis-permisos", t.servidor3));
    assert.equal((await e.login(ID.servidor3)).status, 403, "control: login rechazado");
  });

  // ── T5: baja → ambas cuentas vinculadas ──────────────────────────────
  test("T5: la baja del servidor (vía la aplicación) revoca su cuenta de servidor Y la cuenta de firmante vinculada", { skip: sinPg }, async () => {
    // El jefe de área también existe como servidor (misma cédula) con cuenta.
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'JEFE VINCULADO FICTICIO', 'ACTIVO', 'manual', 'vinc-t5@sith.test', '2020-01-01', 30, true) RETURNING id`,
      [ID.jefeArea.cedula],
    );
    try {
      const firmanteToken = t.jefeArea;
      assert.equal((await pedir("GET", RUTA_AUTENTICADA, firmanteToken)).status, 200);
      const r = await pedir("PATCH", `/api/servidores/${sv.id}/activo`, t.asistente, { activo: false });
      assert.equal(r.status, 200, r.texto);
      revocada401(await pedir("GET", RUTA_AUTENTICADA, firmanteToken));
      // La reactivación tampoco restablece la sesión revocada.
      assert.equal((await pedir("PATCH", `/api/servidores/${sv.id}/activo`, t.asistente, { activo: true })).status, 200);
      revocada401(await pedir("GET", RUTA_AUTENTICADA, firmanteToken));
    } finally {
      await e.sql("DELETE FROM core.servidor WHERE id = $1", [sv.id]);
    }
  });

  test("T5: la baja del servidor revoca la sesión de su cuenta de servidor aunque la cuenta siga activa", { skip: sinPg }, async () => {
    const token = t.servidor3;
    await e.sql("UPDATE core.servidor SET activo = false WHERE id = $1", [ID.servidor3.servidorId]);
    await e.sql("UPDATE core.servidor SET activo = true WHERE id = $1", [ID.servidor3.servidorId]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, token));
  });

  // ── T2: vigencia absoluta de 8 h ─────────────────────────────────────
  test("T2: la sesión vence a las 8 h de creada; al vencer → 401 SESION_EXPIRADA (no se amplía con el uso)", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.auxiliar);
    const s = await uno("SELECT expira_en - creada_en AS v, expira_en FROM core.sesion WHERE id = $1", [sid(token)]);
    assert.equal(s.v.hours, 8);
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, token)).status, 200);
    const despues = await uno("SELECT expira_en FROM core.sesion WHERE id = $1", [sid(token)]);
    assert.equal(despues.expira_en.getTime(), s.expira_en.getTime(), "el uso no amplía la vigencia");
    // Simula el vencimiento acortando la sesión (el trigger solo admite acortar).
    await e.sql("UPDATE core.sesion SET expira_en = creada_en + interval '1 millisecond' WHERE id = $1", [sid(token)]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, token), "SESION_EXPIRADA");
  });

  // ── T3: logout solo de la sesión actual ──────────────────────────────
  test("T3: el logout revoca SOLO la sesión actual; otra sesión de la misma cuenta sigue vigente", { skip: sinPg }, async () => {
    const dispositivoA = await e.sesion(ID.auxiliar);
    const dispositivoB = await e.sesion(ID.auxiliar);
    const r = await pedir("POST", "/api/auth/logout", dispositivoA);
    assert.equal(r.status, 204, r.texto);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, dispositivoA));
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, dispositivoB)).status, 200, "otro dispositivo no se ve afectado");
    const fila = await uno("SELECT revocada_en IS NOT NULL AS r, motivo_revocacion FROM core.sesion WHERE id = $1", [sid(dispositivoA)]);
    assert.deepEqual(fila, { r: true, motivo_revocacion: "LOGOUT" });
    revocada401(await pedir("POST", "/api/auth/logout", dispositivoA));
    assert.equal((await pedir("POST", "/api/auth/logout")).status, 401);
  });

  // ── T8: cambio de contraseña ─────────────────────────────────────────
  test("T8: cambiar la contraseña revoca TODAS las sesiones de la cuenta (también la actual) y exige un nuevo login", { skip: sinPg }, async () => {
    const otra = await e.sesion(ID.asistente2);
    const actual = await e.sesion(ID.asistente2);
    const r = await pedir("PUT", "/api/auth/cambiar-password", actual, { passwordActual: CLAVE, passwordNueva: CLAVE_NUEVA });
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.reautenticacion_requerida, true);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, actual));
    revocada401(await pedir("GET", RUTA_AUTENTICADA, otra));
    assert.equal((await e.login(ID.asistente2, CLAVE_NUEVA)).status, 200);
  });

  test("T8 concurrencia: sesión cerrada mientras el cambio de contraseña espera el bloqueo de la cuenta → 401 y la clave no cambia", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente2);
    const antes = await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [ID.asistente2.id]);
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente2.id]);
    const p = pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: CLAVE, passwordNueva: CLAVE_NUEVA });
    await esperarBloqueadas("SELECT password_hash FROM core.firmante WHERE id = $1 FOR UPDATE");
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204);
    await barrera.query("COMMIT");
    revocada401(await p);
    assert.deepEqual(await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [ID.asistente2.id]), antes);
  });

  test("T8: contraseña actual incorrecta → 401 PASSWORD_ACTUAL_INCORRECTA, la sesión sigue vigente y nada cambia", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente2);
    const antes = await uno("SELECT password_hash, version_sesion FROM core.firmante WHERE id = $1", [ID.asistente2.id]);
    const r = await pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: "Incorrecta#1", passwordNueva: CLAVE_NUEVA });
    assert.equal(r.status, 401);
    assert.equal(r.json.codigo, "PASSWORD_ACTUAL_INCORRECTA");
    assert.deepEqual(await uno("SELECT password_hash, version_sesion FROM core.firmante WHERE id = $1", [ID.asistente2.id]), antes);
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, token)).status, 200);
  });

  test("T8: el restablecimiento administrativo de la contraseña también revoca las sesiones de la cuenta objetivo", { skip: sinPg }, async () => {
    const victima = t.jefeArea;
    assert.equal((await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA })).status, 200);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, victima));
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, t.responsable)).status, 200, "el actor no se ve afectado");
  });

  // ── T9: revocación administrativa (D-01) ─────────────────────────────
  test("T9: RESP y ADM revocan las sesiones de cuentas inferiores; jerarquía D-01 respetada; el resto 403", { skip: sinPg }, async () => {
    const ruta = (id) => `/api/firmantes/${id}/revocar-sesiones`;
    for (const k of ["asistente", "auxiliar", "jefeArea", "gerente"]) {
      assert.equal((await pedir("POST", ruta(ID.asistente2.id), t[k])).status, 403, k);
    }
    assert.equal((await pedir("POST", ruta(ID.asistente2.id), t.servidor3)).status, 403, "servidor");
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, t.asistente2)).status, 200, "las denegaciones no revocan");

    assert.equal((await pedir("POST", ruta(ID.responsable.id), t.responsable)).status, 403, "propia");
    assert.equal((await pedir("POST", ruta(ID.gerente.id), t.responsable)).status, 403, "superior");
    assert.equal((await pedir("POST", ruta(ID.admin.id), t.responsable)).status, 403, "administrador");
    assert.equal((await pedir("POST", ruta(ID.admin.id), t.admin)).status, 403, "propia del administrador");
    assert.equal((await pedir("POST", ruta("00000000-0000-4000-8000-00000000ffff"), t.admin)).status, 404);

    const r = await pedir("POST", ruta(ID.asistente2.id), t.responsable);
    assert.equal(r.status, 200, r.texto);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, t.asistente2));
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, t.responsable)).status, 200);
    assert.equal((await pedir("POST", ruta(ID.responsable.id), t.admin)).status, 200, "ADM sobre el Responsable");
    revocada401(await pedir("GET", RUTA_AUTENTICADA, t.responsable));
  });

  test("T9: revocación de las sesiones de una cuenta de servidor (D-01 sobre la cuenta de firmante vinculada)", { skip: sinPg }, async () => {
    const us = await uno("SELECT id FROM core.usuario_servidor WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    const ruta = (id) => `/api/permisos/usuarios-servidor/${id}/revocar-sesiones`;
    for (const k of ["asistente", "jefeArea", "gerente"]) assert.equal((await pedir("POST", ruta(us.id), t[k])).status, 403, k);
    assert.equal((await pedir("POST", ruta("abc"), t.responsable)).status, 404);
    assert.equal((await pedir("POST", ruta(999999), t.responsable)).status, 404);
    const r = await pedir("POST", ruta(us.id), t.responsable);
    assert.equal(r.status, 200, r.texto);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, t.servidor3));

    // Cuenta de servidor vinculada (misma cédula) a la del Gerente: el RESP no la administra.
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'GERENTE VINCULADO FICTICIO', 'ACTIVO', 'manual', 'vinc-t9@sith.test', '2020-01-01', 30, true) RETURNING id`,
      [ID.gerente.cedula],
    );
    try {
      const cuenta = await uno(
        `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
         SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2 RETURNING id, version_sesion`,
        [sv.id, ID.gerente.id],
      );
      assert.equal((await pedir("POST", ruta(cuenta.id), t.responsable)).status, 403);
      assert.equal((await uno("SELECT version_sesion FROM core.usuario_servidor WHERE id = $1", [cuenta.id])).version_sesion, cuenta.version_sesion);
      assert.equal((await pedir("POST", ruta(cuenta.id), t.admin)).status, 200);
    } finally {
      await e.sql("DELETE FROM core.usuario_servidor WHERE servidor_id = $1", [sv.id]);
      await e.sql("DELETE FROM core.servidor WHERE id = $1", [sv.id]);
    }
  });

  // ── T4 / T7: estado vigente en cada petición ─────────────────────────
  test("T4/T7: la unidad del servidor se recalcula con la BD en cada petición (misma sesión, sin caché ni revocación)", { skip: sinPg }, async () => {
    const PUESTO = "00000000-0000-4000-8000-0000000e0004"; // puesto de servidor3 (LABORATORIO)
    const tipo = await uno("SELECT id FROM core.permiso_tipo WHERE nombre = 'PERMISO PERSONAL (FICTICIO)'");
    const solicitar = (fecha) => pedir("POST", "/api/permisos/solicitar", t.servidor3,
      { permiso_tipo_id: tipo.id, fecha, hora_salida: "09:00", hora_regreso: "10:00", motivo: "T4 FICTICIO" });
    const creadas = [];
    try {
      const r1 = await solicitar("2026-11-03");
      assert.equal(r1.status, 201, r1.texto);
      creadas.push(r1.json.id ?? r1.json.solicitud?.id);
      const mov = await e.sql("UPDATE core.puesto SET unidad_organica_id = $2 WHERE id = $1", [PUESTO, UNIDAD.ENFERMERIA]);
      assert.equal(mov.rowCount, 1, "el puesto del servidor cambia de unidad");
      const r2 = await solicitar("2026-11-04");
      assert.equal(r2.status, 201, r2.texto);
      creadas.push(r2.json.id ?? r2.json.solicitud?.id);
      const filas = (await e.sql(
        "SELECT fecha::text, unidad_organica_id, jefe_firmante_id FROM core.permiso_solicitud WHERE servidor_id = $1 AND motivo = 'T4 FICTICIO' ORDER BY fecha",
        [ID.servidor3.servidorId],
      )).rows;
      assert.deepEqual(filas.map((f) => [f.unidad_organica_id, f.jefe_firmante_id]), [
        [UNIDAD.LABORATORIO, ID.jefeArea.id],
        [UNIDAD.ENFERMERIA, ID.director.id],
      ]);
    } finally {
      await e.sql("UPDATE core.puesto SET unidad_organica_id = $2 WHERE id = $1", [PUESTO, UNIDAD.LABORATORIO]);
      await e.sql(
        "DELETE FROM core.notificacion_permiso WHERE solicitud_id IN (SELECT id FROM core.permiso_solicitud WHERE servidor_id = $1 AND motivo = 'T4 FICTICIO')",
        [ID.servidor3.servidorId],
      );
      await e.sql("DELETE FROM core.permiso_solicitud WHERE servidor_id = $1 AND motivo = 'T4 FICTICIO'", [ID.servidor3.servidorId]);
    }
  });

  test("T4: un cambio de cargo revoca las sesiones del firmante (401); la nueva sesión obtiene el privilegio vigente", { skip: sinPg }, async () => {
    assert.equal((await pedir("GET", "/api/auditoria", t.asistente2)).status, 403);
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.ADMIN]);
    revocada401(await pedir("GET", "/api/auditoria", t.asistente2));
    assert.equal((await pedir("GET", "/api/auditoria", await e.sesion(ID.asistente2))).status, 200);
  });

  test("tokens: firma, algoritmo, claims y sesión inexistente se rechazan (401); claims de privilegio se ignoran", { skip: sinPg }, async () => {
    const valido = jwt.decode(t.auxiliar);
    const firmar = (p, opciones) => jwt.sign(p, process.env.JWT_SECRET, opciones);
    // Sin sid (formato anterior a 01B.3: T1, reautenticación tras el despliegue).
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ sub: ID.auxiliar.id, tipo_usuario: "FIRMANTE", es_admin: true }, { expiresIn: "5m" })), "SESION_INVALIDA");
    // sid inexistente.
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ ...valido, sid: "00000000-0000-4000-8000-00000000eeee" })), "SESION_REVOCADA");
    // sid de otra cuenta.
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ ...valido, sub: ID.asistente.id })), "SESION_INVALIDA");
    // Vencimiento natural (exp del token = expira_en de la sesión): 401 SESION_EXPIRADA.
    const ahora = Math.floor(Date.now() / 1000);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ ...valido, exp: ahora - 5 })), "SESION_EXPIRADA");
    // Vencido pero con firma ajena: no se distingue (SESION_INVALIDA).
    revocada401(await pedir("GET", RUTA_AUTENTICADA, jwt.sign({ ...valido, exp: ahora - 5 }, "otro-secreto-ficticio")), "SESION_INVALIDA");
    // Vencido con claims mal formados: SESION_INVALIDA.
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ sub: ID.auxiliar.id, tipo_usuario: "FIRMANTE", exp: ahora - 5 })), "SESION_INVALIDA");
    // HS512 con el mismo secreto (algoritmo no admitido).
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar(valido, { algorithm: "HS512" })), "SESION_INVALIDA");
    // Claims de privilegio añadidos y firmados con el secreto: se ignoran.
    const inflado = firmar({ ...valido, es_admin: true, cargo_id: CARGO.ADMIN });
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, inflado)).status, 200);
    assert.equal((await pedir("GET", "/api/auditoria", inflado)).status, 403);
    // Sesión con versión anterior de la cuenta (p. ej. login concurrente con un cambio de clave).
    await e.sql("UPDATE core.firmante SET version_sesion = version_sesion + 1 WHERE id = $1", [ID.auxiliar.id]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, t.auxiliar));
  });

  // M20 (revisión Codex): la comprobación del estado de la cuenta es una
  // defensa INDEPENDIENTE de la versión. Una sesión creada por una vía SQL
  // (restauración, importación, escritura directa) para una cuenta inactiva y
  // con la versión vigente no debe dar acceso.
  test("estado independiente de la versión: una sesión insertada por SQL para una cuenta inactiva (versión coincidente) → 401", { skip: sinPg }, async () => {
    const insertar = async (tipo, columna, cuenta) => {
      const tabla = tipo === "FIRMANTE" ? "core.firmante" : "core.usuario_servidor";
      const v = (await uno(`SELECT version_sesion::text AS v FROM ${tabla} WHERE id = $1`, [cuenta])).v;
      return (await uno(
        `INSERT INTO core.sesion (tipo_usuario, ${columna}, version_cuenta, expira_en)
         VALUES ($1, $2, $3::bigint, now() + interval '1 hour') RETURNING id`,
        [tipo, cuenta, v],
      )).id;
    };
    const firmar = (p) => jwt.sign({ ...p, jti: "00000000-0000-4000-8000-0000000000aa" }, process.env.JWT_SECRET, { expiresIn: "1h" });

    // Firmante inactivo (fixture) con una sesión de su versión vigente.
    const sidF = await insertar("FIRMANTE", "firmante_id", ID.firmanteInactivo.id);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, firmar({ sub: ID.firmanteInactivo.id, tipo_usuario: "FIRMANTE", sid: sidF })));

    // Servidor dado de baja: la cuenta sigue activa, el servidor no.
    const us = (await uno("SELECT id FROM core.usuario_servidor WHERE servidor_id = $1", [ID.servidor3.servidorId])).id;
    const tokenServidor = async () =>
      firmar({ sub: us, tipo_usuario: "SERVIDOR", servidor_id: ID.servidor3.servidorId, sid: await insertar("SERVIDOR", "usuario_servidor_id", us) });
    const control = await tokenServidor();
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, control)).status, 200, "control: la sesión insertada vale con la cuenta activa");
    await e.sql("UPDATE core.servidor SET activo = false WHERE id = $1", [ID.servidor3.servidorId]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, await tokenServidor()));
    // Cuenta de servidor inactiva con el servidor activo.
    await e.sql("UPDATE core.servidor SET activo = true WHERE id = $1", [ID.servidor3.servidorId]);
    await e.sql("UPDATE core.usuario_servidor SET activo = false WHERE id = $1", [us]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, await tokenServidor()));
  });

  // ── Protecciones en la BD ────────────────────────────────────────────
  test("BD: version_sesion solo se incrementa de uno en uno; la sesión no se reactiva, no se amplía ni cambia de cuenta", { skip: sinPg }, async () => {
    const falla = async (sql, p) => assert.rejects(e.sql(sql, p), (err) => err.code === "23514", sql);
    await falla("UPDATE core.firmante SET version_sesion = version_sesion + 2 WHERE id = $1", [ID.auxiliar.id]);
    await e.sql("UPDATE core.firmante SET version_sesion = version_sesion + 1 WHERE id = $1", [ID.auxiliar.id]);
    await falla("UPDATE core.firmante SET version_sesion = version_sesion - 1 WHERE id = $1", [ID.auxiliar.id]);
    await falla("UPDATE core.usuario_servidor SET version_sesion = version_sesion + 5 WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    // Un cambio de estado/contraseña incrementa la versión aunque la sentencia intente fijarla.
    const v0 = (await uno("SELECT version_sesion::int AS v FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).v;
    await e.sql("UPDATE core.firmante SET activo = false, version_sesion = 0 WHERE id = $1", [ID.auxiliar.id]);
    assert.equal((await uno("SELECT version_sesion::int AS v FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).v, v0 + 1);
    // Cambio de cargo: revoca. Cambio de nombre (no vigilado): no.
    await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.auxiliar.id, CARGO.JEFE_AREA]);
    assert.equal((await uno("SELECT version_sesion::int AS v FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).v, v0 + 2);
    await e.sql("UPDATE core.firmante SET nombre = nombre WHERE id = $1", [ID.auxiliar.id]);
    await e.sql("UPDATE core.firmante SET email = email, activo = activo WHERE id = $1", [ID.auxiliar.id]);
    assert.equal((await uno("SELECT version_sesion::int AS v FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).v, v0 + 2);

    const token = await e.sesion(ID.asistente);
    const s = sid(token);
    await falla("UPDATE core.sesion SET expira_en = expira_en + interval '1 hour' WHERE id = $1", [s]);
    await falla("UPDATE core.sesion SET version_cuenta = version_cuenta + 1 WHERE id = $1", [s]);
    await falla("UPDATE core.sesion SET firmante_id = $2 WHERE id = $1", [s, ID.admin.id]);
    await e.sql("UPDATE core.sesion SET revocada_en = now(), motivo_revocacion = 'PRUEBA' WHERE id = $1", [s]);
    await falla("UPDATE core.sesion SET revocada_en = NULL, motivo_revocacion = NULL WHERE id = $1", [s]);
    await falla("UPDATE core.sesion SET motivo_revocacion = 'OTRO' WHERE id = $1", [s]);
    await falla(
      "INSERT INTO core.sesion (tipo_usuario, firmante_id, usuario_servidor_id, version_cuenta, expira_en) VALUES ('FIRMANTE', $1, 1, 0, now() + interval '1 hour')",
      [ID.admin.id],
    );
    await falla("INSERT INTO core.sesion (tipo_usuario, firmante_id, version_cuenta, expira_en) VALUES ('FIRMANTE', $1, 0, now() - interval '1 hour')", [ID.admin.id]);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, token));
  });

  // ── Concurrencia: revocación frente a escrituras críticas ────────────
  test("concurrencia: revocación administrativa confirmada mientras un reset espera el bloqueo del actor → 401 y sin efectos", { skip: sinPg }, async () => {
    const objetivo = await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [ID.jefeArea.id]);
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.responsable.id]);
    const p = pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable, { password: CLAVE_NUEVA });
    await esperarBloqueadas("numero_identificacion = ANY($2::text[])");
    await barrera.query("UPDATE core.firmante SET version_sesion = version_sesion + 1 WHERE id = $1", [ID.responsable.id]);
    await barrera.query("COMMIT");
    revocada401(await p);
    assert.deepEqual(await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [ID.jefeArea.id]), objetivo);
  });

  test("concurrencia: logout confirmado mientras una edición de acción espera el bloqueo del actor → 401 y sin efectos", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.asistente);
    // La sesión se revalida con el actor bloqueado, ANTES de leer la acción:
    // el resultado no depende de la autoría ni del contenido.
    const id = ACCION.borradorServidor2;
    const propuesta = () => uno("SELECT grado, rmu_puesto::text FROM core.accion_situacion_propuesta WHERE accion_id = $1", [id]);
    const antes = await propuesta();
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente.id]);
    const p = pedir("PUT", `/api/acciones/${id}/propuesta`, token, { grado: "9" });
    await esperarBloqueadas("FROM core.firmante WHERE id = $1 FOR SHARE");
    const salida = pedir("POST", "/api/auth/logout", token); // no bloquea: solo la fila de la sesión
    assert.equal((await salida).status, 204);
    await barrera.query("COMMIT");
    revocada401(await p);
    assert.deepEqual(await propuesta(), antes);
  });

  test("concurrencia (orden inverso): una escritura que ya validó su sesión se completa; el logout espera y aplica después", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.auxiliar);
    // La barrera retiene la sesión como lo hace una escritura en curso (FOR SHARE).
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.sesion WHERE id = $1 FOR SHARE", [sid(token)]);
    const salida = pedir("POST", "/api/auth/logout", token);
    await esperarBloqueadas("UPDATE core.sesion SET revocada_en");
    await barrera.query("COMMIT");
    assert.equal((await salida).status, 204);
    revocada401(await pedir("GET", RUTA_AUTENTICADA, token));
  });

  // ── Disponibilidad: fallo seguro ─────────────────────────────────────
  test("disponibilidad: si la verificación no termina a tiempo → 503 SESION_NO_VERIFICABLE (nunca se usan los claims)", { skip: sinPg }, async () => {
    await barrera.query("BEGIN");
    await barrera.query("LOCK TABLE core.sesion IN ACCESS EXCLUSIVE MODE");
    try {
      const r = await pedir("GET", RUTA_AUTENTICADA, t.auxiliar);
      assert.equal(r.status, 503, r.texto);
      assert.equal(r.json.codigo, "SESION_NO_VERIFICABLE");
      assert.equal(r.headers["retry-after"], "5");
    } finally {
      await barrera.query("ROLLBACK");
    }
    assert.equal((await pedir("GET", RUTA_AUTENTICADA, t.auxiliar)).status, 200, "al recuperarse, la sesión sigue vigente");
  });

  // ── T6: SSE ──────────────────────────────────────────────────────────
  test("T6: el logout cierra de inmediato el SSE de esa sesión (evento sesion-revocada); otras sesiones siguen conectadas", { skip: sinPg }, async () => {
    const a = await e.sesion(ID.jefeArea);
    const b = await e.sesion(ID.jefeArea);
    const sa = await abrirSse("/api/permisos/notificaciones/stream-firmante", a);
    const sb = await abrirSse("/api/permisos/notificaciones/stream-firmante", b);
    try {
      assert.equal(sa.status, 200);
      assert.equal((await pedir("POST", "/api/auth/logout", a)).status, 204);
      const texto = await conLimite(sa.fin, 3000, "el SSE no se cerró tras el logout");
      assert.match(texto, /event: sesion-revocada/);
      await new Promise((r) => setTimeout(r, 400)); // > 2 revalidaciones
      assert.doesNotMatch(sb.texto, /event:/, "la otra sesión no recibe cierre");
    } finally {
      sa.cerrar();
      sb.cerrar();
    }
  });

  test("T6: revocación administrativa, cambio de cargo, vencimiento y baja cierran el SSE en la revalidación periódica", { skip: sinPg }, async () => {
    const revocar = await abrirSse("/api/permisos/notificaciones/stream-firmante", await e.sesion(ID.jefeArea));
    const cargo = await abrirSse("/api/firma-notificaciones/stream", await e.sesion(ID.asistente2));
    const vence = await e.sesion(ID.auxiliar);
    const vencer = await abrirSse("/api/permisos/notificaciones/stream-firmante", vence);
    const servidor = await abrirSse("/api/permisos/notificaciones/stream-servidor", t.servidor3);
    try {
      for (const s of [revocar, cargo, vencer, servidor]) assert.equal(s.status, 200);
      assert.equal((await pedir("POST", `/api/firmantes/${ID.jefeArea.id}/revocar-sesiones`, t.responsable)).status, 200);
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.AUXILIAR_UATH]);
      await e.sql("UPDATE core.sesion SET expira_en = creada_en + interval '1 millisecond' WHERE id = $1", [sid(vence)]);
      await e.sql("UPDATE core.servidor SET activo = false WHERE id = $1", [ID.servidor3.servidorId]);
      assert.match(await conLimite(revocar.fin, 3000, "revocación"), /event: sesion-revocada/);
      assert.match(await conLimite(cargo.fin, 3000, "cargo"), /event: sesion-revocada/);
      assert.match(await conLimite(vencer.fin, 3000, "vencimiento"), /event: sesion-revocada/);
      assert.match(await conLimite(servidor.fin, 3000, "baja"), /event: sesion-revocada/);
    } finally {
      for (const s of [revocar, cargo, vencer, servidor]) s.cerrar();
    }
  });

  test("T6: si la revalidación SSE no puede completarse, las conexiones se cierran (servicio-no-disponible)", { skip: sinPg }, async () => {
    const s = await abrirSse("/api/permisos/notificaciones/stream-firmante", await e.sesion(ID.jefeArea));
    assert.equal(s.status, 200);
    await barrera.query("BEGIN");
    await barrera.query("LOCK TABLE core.sesion IN ACCESS EXCLUSIVE MODE");
    try {
      assert.match(await conLimite(s.fin, 5000, "el SSE no se cerró ante el fallo"), /event: servicio-no-disponible/);
    } finally {
      await barrera.query("ROLLBACK");
      s.cerrar();
    }
  });

  test("T6: un token revocado no puede abrir un SSE (401 antes de abrir el flujo)", { skip: sinPg }, async () => {
    const token = await e.sesion(ID.jefeArea);
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204);
    const r = await pedir("GET", "/api/permisos/notificaciones/stream-firmante", token);
    revocada401(r);
  });
});
