// 01B.4C — Gestión de credenciales (D-08; P4-08, P4-09, P4-10; Q-C1…Q-C5).
//
// Regresión ordinaria sobre la aplicación real (escenario 02C.1, PostgreSQL
// efímero, datos ficticios):
// - CA4-8 (N-05): una sesión cuya cuenta debe cambiar la contraseña solo puede
//   cambiarla o cerrarse; el resto de rutas (todas, incluidos SSE y ?token=)
//   responden 403 CAMBIO_PASSWORD_REQUERIDO sin efectos.
// - CA4-9 (SEC-09, P4-08): las altas y restablecimientos emiten una credencial
//   temporal aleatoria (20 caracteres), vigente 72 h, devuelta una vez
//   (no-store), nunca en logs ni auditoría; el operador no puede elegirla.
// - CA4-C1 (P4-10, Q-C3): política de 15 caracteres, máximo 72 bytes, distinta
//   de la actual y sin la cédula; caducidad de la credencial temporal.
// - CA4-C2 (P4-09, Q-C2 A): cuentas anteriores con cambio pendiente y sin
//   vigencia → sin acceso hasta una credencial nueva; restablecimiento
//   autorizado; creación masiva sin credencial entregable (Q-C1).
// - Q-C5: auditoría de la emisión sin la credencial ni su hash.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CLAVE, UNIDAD } from "../../support/escenario-auth.js";
import { inventarioRutas } from "../../support/rutas-app.js";

const RUTA = "/api/tipos-accion"; // solo requireAuth (firmantes y servidores)
const CREDENCIAL_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789]{20}$/;
const HORA = 3600 * 1000;
const CLAVE_NUEVA = "Credencial#Ficticia#2026"; // 24 caracteres
const PERMITIDAS = new Set(["PUT /api/auth/cambiar-password", "POST /api/auth/logout"]);

describe("01B.4C — gestión de credenciales (D-08)", () => {
  let e;
  let sesionesVigentes;
  const t = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    ({ sesionesVigentes } = await import("../../../src/shared/autorizacion/sesiones.js"));
    for (const k of ["admin", "responsable", "asistente", "jefeArea", "servidor1"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => { await e?.cerrar(); });
  afterEach(async () => { if (!sinPg) await e.renovarRevocadas(t); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const n = async (sql, p) => (await uno(sql, p)).n;
  let secuencia = 0;
  const cedulaNueva = () => `99999995${String(++secuencia).padStart(2, "0")}`;

  /** Servidor ficticio con cuenta (estado de credencial a elección). */
  async function servidorConCuenta({ clave = CLAVE, debe = false, expira = null } = {}) {
    const cedula = cedulaNueva();
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2021-01-01', 30, true) RETURNING id`,
      [cedula, `SERVIDOR CREDENCIAL ${cedula} FICTICIO`, `${cedula}@sith.test`],
    );
    const cuenta = await uno(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password, credencial_expira_en)
       VALUES ($1, $2, true, $3, $4) RETURNING id`,
      [sv.id, await bcrypt.hash(clave === "cedula" ? cedula : clave, 4), debe, expira],
    );
    return { cedula, servidorId: sv.id, cuentaId: cuenta.id };
  }

  /** Firmante ficticio (Asistente UATH) con estado de credencial a elección. */
  async function firmanteConCuenta({ clave = CLAVE, debe = false, expira = null } = {}) {
    const cedula = cedulaNueva();
    const cargo = await uno("SELECT cargo_id FROM core.firmante WHERE id = $1", [ID.asistente.id]);
    const f = await uno(
      `INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash, debe_cambiar_password, credencial_expira_en)
       VALUES ($1, $2, true, $3, $4, $5, $6) RETURNING id`,
      [cedula, `FIRMANTE CREDENCIAL ${cedula} FICTICIO`, cargo.cargo_id, await bcrypt.hash(clave === "cedula" ? cedula : clave, 4), debe, expira],
    );
    return { cedula, id: f.id };
  }

  const enHoras = (h) => new Date(Date.now() + h * HORA);
  const sesionesDe = (col, id) => n(`SELECT count(*)::int AS n FROM core.sesion WHERE ${col} = $1`, [id]);

  function comprobarCredencial(r, cedula) {
    const c = r.json?.credencial_temporal;
    assert.ok(c, `credencial en la respuesta: ${r.texto}`);
    assert.match(c.valor, CREDENCIAL_RE);
    assert.notEqual(c.valor, cedula);
    assert.ok(!c.valor.includes(cedula));
    assert.equal(c.vigencia_horas, 72);
    const restante = new Date(c.expira_en).getTime() - Date.now();
    assert.ok(restante > 71.9 * HORA && restante <= 72 * HORA + 60_000, `vigencia de 72 h (${restante} ms)`);
    assert.match(r.headers["cache-control"] ?? "", /no-store/);
    assert.equal(r.headers.pragma, "no-cache");
    return c.valor;
  }

  async function restringidaYOperable(cedula, clave) {
    const l = await e.login(cedula, clave);
    assert.equal(l.status, 200, l.texto);
    assert.equal(l.json.firmante.debe_cambiar_password, true);
    const r = await pedir("GET", RUTA, l.token);
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, "CAMBIO_PASSWORD_REQUERIDO");
    return l.token;
  }

  // ── CA4-8 (N-05): sesión restringida ──────────────────────────────────
  test("CA4-8: sesión con cambio pendiente → 403 CAMBIO_PASSWORD_REQUERIDO, sin datos (firmante y servidor); ?token= ya no autentica (N-07)", { skip: sinPg }, async () => {
    const lf = await e.login(ID.analistaFixture);
    assert.equal(lf.status, 200);
    assert.equal(lf.json.firmante.debe_cambiar_password, true);
    const sv = await servidorConCuenta({ debe: true, expira: enHoras(72) });
    const ls = await e.login(sv.cedula);
    assert.equal(ls.status, 200);
    for (const token of [lf.token, ls.token]) {
      for (const ruta of [RUTA, "/api/permisos/mi-saldo", "/api/firmantes/uath", "/api/dashboard/acciones-resumen", "/api/permisos/usuarios-servidor"]) {
        const r = await pedir("GET", ruta, token);
        assert.equal(r.status, 403, ruta);
        assert.deepEqual(Object.keys(r.json).sort(), ["codigo", "message"], `${ruta}: sin datos`);
        assert.equal(r.json.codigo, "CAMBIO_PASSWORD_REQUERIDO");
      }
      const q = await e.pedir("GET", `/uploads/acciones/x/anexos/doc.pdf?token=${encodeURIComponent(token)}`);
      assert.equal(q.status, 401, "el token en la URL no se acepta");
      const d = await pedir("GET", "/uploads/acciones/x/anexos/doc.pdf", token);
      assert.equal(d.status, 403, "descarga");
      assert.equal(d.json.codigo, "CAMBIO_PASSWORD_REQUERIDO");
    }
  });

  test("CA4-8 exhaustivo: TODAS las rutas autenticadas de la aplicación rechazan la sesión restringida, salvo cambiar-password y logout", { skip: sinPg }, async () => {
    const token = (await e.login(ID.analistaFixture)).token;
    const antes = await n("SELECT count(*)::int AS n FROM core.auditoria");
    const rutas = (await inventarioRutas()).filter((r) => r.metodo !== "USE");
    let probadas = 0;
    for (const r of rutas) {
      const clave = `${r.metodo} ${r.ruta}`;
      if (clave === "POST /api/auth/login" || PERMITIDAS.has(clave)) continue;
      const ruta = r.ruta.replace(/:[A-Za-z_]+/g, "00000000-0000-4000-8000-0000000000aa").replace(/\*/g, "x");
      // Cuerpo solo donde HTTP lo admite sin longitud explícita (el cliente de
      // pruebas no envía Content-Length; un DELETE con cuerpo sería inválido).
      const res = await pedir(r.metodo, ruta, token, ["POST", "PUT", "PATCH"].includes(r.metodo) ? {} : undefined);
      assert.equal(res.status, 403, `${clave}: ${res.texto}`);
      assert.equal(res.json?.codigo, "CAMBIO_PASSWORD_REQUERIDO", clave);
      probadas++;
    }
    assert.ok(probadas > 100, `inventario completo (${probadas})`);
    assert.equal(await n("SELECT count(*)::int AS n FROM core.auditoria"), antes, "sin efectos");
    assert.equal(await e.vigente(token), true, "la sesión sigue abierta para cambiar la contraseña");
  });

  test("CA4-8: la sesión restringida sí cambia la contraseña; queda revocada (T8) y el nuevo inicio es normal", { skip: sinPg }, async () => {
    const f = await firmanteConCuenta({ debe: true, expira: enHoras(72) });
    const token = await restringidaYOperable(f.cedula, CLAVE);
    const r = await pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: CLAVE, passwordNueva: CLAVE_NUEVA });
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.reautenticacion_requerida, true);
    assert.equal((await pedir("GET", RUTA, token)).status, 401, "sesión revocada (T8)");
    const cuenta = await uno("SELECT debe_cambiar_password, credencial_expira_en FROM core.firmante WHERE id = $1", [f.id]);
    assert.deepEqual(cuenta, { debe_cambiar_password: false, credencial_expira_en: null });
    const l = await e.login(f.cedula, CLAVE_NUEVA);
    assert.equal(l.json.firmante.debe_cambiar_password, false);
    assert.equal((await pedir("GET", RUTA, l.token)).status, 200);
  });

  test("CA4-8: el logout de una sesión restringida revoca solo esa sesión", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta({ debe: true, expira: enHoras(72) });
    const a = (await e.login(sv.cedula)).token;
    const b = (await e.login(sv.cedula)).token;
    assert.equal((await pedir("POST", "/api/auth/logout", a)).status, 204);
    assert.equal(await e.vigente(a), false);
    assert.equal(await e.vigente(b), true);
  });

  test("CA4-8: una cuenta que pasa a cambio pendiente sin cambiar su clave queda restringida en la petición siguiente y fuera del SSE", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta();
    const token = (await e.login(sv.cedula)).token;
    const sid = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sid;
    assert.equal((await pedir("GET", RUTA, token)).status, 200);
    assert.equal((await sesionesVigentes([sid])).has(sid), true);
    await e.sql("UPDATE core.usuario_servidor SET debe_cambiar_password = true, credencial_expira_en = $2 WHERE id = $1", [sv.cuentaId, enHoras(72)]);
    const r = await pedir("GET", RUTA, token);
    assert.equal(r.status, 403);
    assert.equal(r.json.codigo, "CAMBIO_PASSWORD_REQUERIDO");
    assert.equal((await sesionesVigentes([sid])).has(sid), false, "la revalidación SSE la descarta");
    assert.equal((await pedir("GET", "/api/permisos/notificaciones/stream-servidor", token)).status, 403, "no se abre el SSE");
  });

  // ── CA4-9 (SEC-09, P4-08): emisión de credenciales ────────────────────
  test("CA4-9: las altas individuales emiten una credencial temporal aleatoria, vigente 72 h y no-store; la cuenta entra restringida", { skip: sinPg }, async () => {
    // Firmante UATH (alta por el administrador).
    const c1 = cedulaNueva();
    const a = await pedir("POST", "/api/firmantes/uath", t.admin, { cedula: c1, nombre: "ALTA CREDENCIAL FICTICIA", cargo: "JEFE DE AREA" });
    assert.equal(a.status, 201, a.texto);
    await restringidaYOperable(c1, comprobarCredencial(a, c1));
    // Cuenta de servidor (alta por la Responsable UATH).
    const cedula = cedulaNueva();
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'SERVIDOR ALTA CREDENCIAL FICTICIO', 'ACTIVO', 'manual', $2, '2021-01-01', 30, true) RETURNING id`,
      [cedula, `${cedula}@sith.test`],
    );
    const b = await pedir("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: sv.id });
    assert.equal(b.status, 201, b.texto);
    assert.equal(b.json.password_hash, undefined);
    await restringidaYOperable(cedula, comprobarCredencial(b, cedula));
    // Jefe de área (alta y asignación).
    const jefeAntes = await uno("SELECT jefe_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.ENFERMERIA]);
    try {
      const c3 = cedulaNueva();
      const j = await pedir("POST", "/api/permisos/jefes-firmante", t.responsable, { cedula: c3, nombre: "JEFE CREDENCIAL FICTICIO", unidad_organica_id: UNIDAD.ENFERMERIA });
      assert.equal(j.status, 201, j.texto);
      await restringidaYOperable(c3, comprobarCredencial(j, c3));
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_id = $2 WHERE id = $1", [UNIDAD.ENFERMERIA, jefeAntes.jefe_id]);
    }
  });

  test("CA4-9: los restablecimientos emiten la credencial (también a la cuenta de firmante vinculada) y revocan las sesiones del titular", { skip: sinPg }, async () => {
    const f = await firmanteConCuenta();
    const previa = (await e.login(f.cedula)).token;
    const r = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t.responsable);
    assert.equal(r.status, 200, r.texto);
    const valor = comprobarCredencial(r, f.cedula);
    assert.equal(await e.vigente(previa), false, "sesiones previas revocadas");
    assert.equal((await e.login(f.cedula, CLAVE)).status, 401, "la clave anterior deja de valer");
    await restringidaYOperable(f.cedula, valor);

    // Servidor con cuenta de firmante vinculada (misma cédula).
    const sv = await servidorConCuenta();
    const cargo = await uno("SELECT cargo_id FROM core.firmante WHERE id = $1", [ID.asistente.id]);
    const vinc = await uno(
      `INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash, debe_cambiar_password)
       VALUES ($1, 'VINCULADA CREDENCIAL FICTICIA', true, $2, $3, false) RETURNING id`,
      [sv.cedula, cargo.cargo_id, await bcrypt.hash(CLAVE, 4)],
    );
    const s = await pedir("PATCH", `/api/servidores/${sv.servidorId}/reset-password`, t.responsable);
    assert.equal(s.status, 200, s.texto);
    assert.equal(s.json.tambien_firmante, true);
    const v = comprobarCredencial(s, sv.cedula);
    const cuentas = await e.sql(
      `SELECT debe_cambiar_password AS debe, credencial_expira_en AS expira, password_hash FROM core.usuario_servidor WHERE id = $1
       UNION ALL SELECT debe_cambiar_password, credencial_expira_en, password_hash FROM core.firmante WHERE id = $2`,
      [sv.cuentaId, vinc.id],
    );
    for (const c of cuentas.rows) {
      assert.equal(c.debe, true);
      assert.equal(c.expira.toISOString(), new Date(s.json.credencial_temporal.expira_en).toISOString(), "misma vigencia");
      assert.equal(await bcrypt.compare(v, c.password_hash), true, "misma credencial");
    }
    await restringidaYOperable(sv.cedula, v); // el login revisa primero la cuenta de firmante
  });

  test("CA4-9: el operador ya no elige la contraseña (400 PASSWORD_NO_ADMITIDA, sin efectos)", { skip: sinPg }, async () => {
    const f = await firmanteConCuenta();
    const sv = await servidorConCuenta();
    const sinCuenta = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'SIN CUENTA CREDENCIAL FICTICIO', 'ACTIVO', 'manual', 'sincuenta-cred@sith.test', '2021-01-01', 30, true) RETURNING id`,
      [cedulaNueva()],
    );
    const hashF = (await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [f.id])).password_hash;
    const hashS = (await uno("SELECT password_hash FROM core.usuario_servidor WHERE id = $1", [sv.cuentaId])).password_hash;
    const firmantes = await n("SELECT count(*)::int AS n FROM core.firmante");
    const casos = [
      ["PATCH", `/api/firmantes/${f.id}/reset-password`, { password: CLAVE_NUEVA }],
      ["PATCH", `/api/servidores/${sv.servidorId}/reset-password`, { password: CLAVE_NUEVA }],
      ["POST", "/api/firmantes/uath", { cedula: cedulaNueva(), nombre: "X FICTICIO", password: CLAVE_NUEVA, cargo: "JEFE DE AREA" }],
      ["POST", "/api/permisos/usuarios-servidor", { servidor_id: sinCuenta.id, password: CLAVE_NUEVA }],
      ["POST", "/api/permisos/jefes-firmante", { cedula: cedulaNueva(), nombre: "X FICTICIO", password: CLAVE_NUEVA, unidad_organica_id: UNIDAD.ENFERMERIA }],
    ];
    for (const [m, ruta, body] of casos) {
      const r = await pedir(m, ruta, t.responsable, body);
      assert.equal(r.status, 400, `${m} ${ruta}`);
      assert.equal(r.json.codigo, "PASSWORD_NO_ADMITIDA");
      assert.equal(r.json.credencial_temporal, undefined);
    }
    assert.equal((await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [f.id])).password_hash, hashF);
    assert.equal((await uno("SELECT password_hash FROM core.usuario_servidor WHERE id = $1", [sv.cuentaId])).password_hash, hashS);
    assert.equal(await n("SELECT count(*)::int AS n FROM core.firmante"), firmantes);
    assert.equal(await n("SELECT count(*)::int AS n FROM core.usuario_servidor WHERE servidor_id = $1", [sinCuenta.id]), 0);
    assert.equal((await e.login(f.cedula, CLAVE_NUEVA)).status, 401);
  });

  test("CA4-9: credenciales distintas en cada emisión; la Responsable UATH no emite para cuentas superiores ni propias; ASIS, jefe y servidor no emiten", { skip: sinPg }, async () => {
    const f = await firmanteConCuenta();
    const valores = new Set();
    for (let i = 0; i < 3; i++) {
      const r = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t.responsable);
      valores.add(r.json.credencial_temporal.valor);
    }
    assert.equal(valores.size, 3);
    for (const id of [ID.admin.id, ID.gerente.id, ID.responsable.id]) {
      const r = await pedir("PATCH", `/api/firmantes/${id}/reset-password`, t.responsable);
      assert.equal(r.status, 403, id);
      assert.equal(r.json.credencial_temporal, undefined);
    }
    for (const k of ["asistente", "jefeArea", "servidor1"]) {
      const r = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t[k]);
      assert.equal(r.status, 403, k);
      assert.equal(r.json.credencial_temporal, undefined);
    }
  });

  // ── Q-C5: auditoría sin secretos; sin la credencial en los logs ───────
  test("Q-C5: cada emisión se audita (actor, cuenta, operación, vigencia) sin la credencial ni su hash; nada se escribe en los logs", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta();
    const cargo = await uno("SELECT cargo_id FROM core.firmante WHERE id = $1", [ID.asistente.id]);
    const vinc = await uno(
      `INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash, debe_cambiar_password)
       VALUES ($1, 'VINCULADA AUDITORIA FICTICIA', true, $2, $3, false) RETURNING id`,
      [sv.cedula, cargo.cargo_id, await bcrypt.hash(CLAVE, 4)],
    );
    const desde = await n("SELECT coalesce(max(id), 0)::int AS n FROM core.auditoria");
    const salida = [];
    const originales = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
      originales[m] = console[m];
      console[m] = (...args) => { salida.push(args.map(String).join(" ")); };
    }
    let r;
    let alta;
    try {
      r = await pedir("PATCH", `/api/servidores/${sv.servidorId}/reset-password`, t.admin);
      alta = await pedir("POST", "/api/firmantes/uath", t.admin, { cedula: cedulaNueva(), nombre: "ALTA AUDITADA FICTICIA", cargo: "JEFE DE AREA" });
    } finally {
      for (const m of Object.keys(originales)) console[m] = originales[m];
    }
    assert.equal(r.status, 200, r.texto);
    assert.equal(alta.status, 201, alta.texto);
    const secretos = [r.json.credencial_temporal.valor, alta.json.credencial_temporal.valor];
    for (const s of secretos) assert.ok(!salida.join("\n").includes(s), "la credencial no aparece en los logs");

    const filas = (await e.sql(
      "SELECT accion, firmante_id, servidor_afectado_id, recurso_tipo, recurso_id, detalle, descripcion FROM core.auditoria WHERE id > $1 ORDER BY id",
      [desde],
    )).rows;
    assert.equal(filas.length, 3, "servidor + firmante vinculado + alta");
    for (const f of filas) {
      assert.equal(f.accion, "CREDENCIAL_TEMPORAL_EMITIDA");
      assert.equal(f.firmante_id, ID.admin.id);
      assert.equal(f.detalle.vigencia_horas, 72);
      const texto = JSON.stringify(f);
      for (const s of secretos) assert.ok(!texto.includes(s), "la credencial no se audita");
      assert.ok(!/\$2[aby]\$/.test(texto), "el hash no se audita");
    }
    assert.deepEqual(filas.map((f) => [f.recurso_tipo, f.detalle.operacion]), [
      ["USUARIO_SERVIDOR", "RESTABLECIMIENTO"], ["FIRMANTE", "RESTABLECIMIENTO"], ["FIRMANTE", "ALTA"],
    ]);
    assert.equal(filas[0].recurso_id, String(sv.cuentaId));
    assert.equal(filas[0].servidor_afectado_id, sv.servidorId);
    assert.equal(filas[1].recurso_id, vinc.id);
    assert.equal(filas[1].detalle.propagada_desde, "USUARIO_SERVIDOR");
    assert.equal(filas[2].recurso_id, alta.json.firmante.id);

    // Una emisión denegada no se audita.
    const despues = await n("SELECT count(*)::int AS n FROM core.auditoria");
    assert.equal((await pedir("PATCH", `/api/firmantes/${ID.admin.id}/reset-password`, t.responsable)).status, 403);
    assert.equal(await n("SELECT count(*)::int AS n FROM core.auditoria"), despues);
  });

  // ── CA4-C1 (P4-10, Q-C3): política y caducidad ────────────────────────
  test("CA4-C1: política de la contraseña elegida (15 caracteres, 72 bytes, distinta de la actual, sin la cédula); el valor nunca se devuelve", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta({ clave: "Actual#Ficticia#2026" });
    const token = (await e.login(sv.cedula, "Actual#Ficticia#2026")).token;
    const cambiar = (nueva, actual = "Actual#Ficticia#2026") =>
      pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: actual, passwordNueva: nueva });
    const casos = [
      ["a".repeat(14), ["LONGITUD_MINIMA"]],
      [`   ${"b".repeat(14)}   `, ["LONGITUD_MINIMA"]], // sin espacios iniciales ni finales
      ["ñ".repeat(37), ["LONGITUD_MAXIMA"]], // 37 caracteres, 74 bytes
      ["ñ".repeat(8), ["LONGITUD_MINIMA"]], // 8 caracteres (16 bytes): se cuentan caracteres
      ["Actual#Ficticia#2026", ["IGUAL_A_LA_ACTUAL"]],
      [`Mi${sv.cedula}Clave`, ["CONTIENE_CEDULA"]],
      [sv.cedula, ["LONGITUD_MINIMA"]], // las reglas de forma se deciden antes de leer la cuenta
    ];
    for (const [nueva, reglas] of casos) {
      const r = await cambiar(nueva);
      assert.equal(r.status, 400, nueva);
      assert.equal(r.json.codigo, "PASSWORD_NO_CUMPLE");
      assert.deepEqual(r.json.reglas, reglas, nueva);
      assert.ok(!r.texto.includes(nueva.trim()), "el valor no se devuelve");
      assert.equal(await e.vigente(token), true, "sin cambios: la sesión sigue");
    }
    assert.equal((await e.login(sv.cedula, "Actual#Ficticia#2026")).status, 200, "la clave no cambió");
    const ok = await cambiar("ñ".repeat(15)); // 15 caracteres (30 bytes)
    assert.equal(ok.status, 200, ok.texto);
    assert.equal((await e.login(sv.cedula, "ñ".repeat(15))).status, 200);
  });

  test("CA4-C1: con la credencial temporal caducada no hay sesión; una sesión restringida abierta tampoco puede fijar otra clave", { skip: sinPg }, async () => {
    const f = await firmanteConCuenta({ debe: true, expira: enHoras(1) });
    const token = (await e.login(f.cedula)).token;
    await e.sql("UPDATE core.firmante SET credencial_expira_en = now() - interval '1 second' WHERE id = $1", [f.id]);
    const sesiones = await sesionesDe("firmante_id", f.id);
    const l = await e.login(f.cedula);
    assert.equal(l.status, 403);
    assert.equal(l.json.codigo, "CREDENCIAL_TEMPORAL_CADUCADA");
    assert.equal(l.json.token, undefined);
    assert.equal(await sesionesDe("firmante_id", f.id), sesiones, "no se crea sesión");
    assert.equal((await e.login(f.cedula, "Otra#Clave#Ficticia")).status, 401, "sin la clave correcta no se informa el estado");

    const g = await pedir("GET", RUTA, token);
    assert.equal(g.status, 403);
    assert.equal(g.json.codigo, "CREDENCIAL_TEMPORAL_CADUCADA");
    const hash = (await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [f.id])).password_hash;
    const c = await pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: CLAVE, passwordNueva: CLAVE_NUEVA });
    assert.equal(c.status, 403);
    assert.equal(c.json.codigo, "CREDENCIAL_TEMPORAL_CADUCADA");
    assert.equal((await uno("SELECT password_hash FROM core.firmante WHERE id = $1", [f.id])).password_hash, hash);
    assert.equal((await pedir("POST", "/api/auth/logout", token)).status, 204, "el logout siempre se admite");
  });

  // ── CA4-C2 (P4-09, Q-C2 A) y Q-C1 ─────────────────────────────────────
  test("CA4-C2: cuentas anteriores con cambio pendiente y sin vigencia (clave = cédula) quedan sin acceso hasta una credencial nueva; luego el ciclo es normal", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta({ clave: "cedula", debe: true, expira: null });
    const f = await firmanteConCuenta({ clave: "cedula", debe: true, expira: null });
    for (const c of [sv.cedula, f.cedula]) {
      const l = await e.login(c, c);
      assert.equal(l.status, 403, c);
      assert.equal(l.json.codigo, "CREDENCIAL_TEMPORAL_CADUCADA");
    }
    assert.equal(await sesionesDe("usuario_servidor_id", sv.cuentaId), 0);
    assert.equal(await sesionesDe("firmante_id", f.id), 0);

    const rs = await pedir("PATCH", `/api/servidores/${sv.servidorId}/reset-password`, t.responsable);
    const rf = await pedir("PATCH", `/api/firmantes/${f.id}/reset-password`, t.admin);
    for (const [cedula, r] of [[sv.cedula, rs], [f.cedula, rf]]) {
      assert.equal(r.status, 200, r.texto);
      const valor = comprobarCredencial(r, cedula);
      assert.equal((await e.login(cedula, cedula)).status, 401, "la cédula ya no vale");
      const token = await restringidaYOperable(cedula, valor);
      const cambio = await pedir("PUT", "/api/auth/cambiar-password", token, { passwordActual: valor, passwordNueva: CLAVE_NUEVA });
      assert.equal(cambio.status, 200, cambio.texto);
      const l = await e.login(cedula, CLAVE_NUEVA);
      assert.equal(l.json.firmante.debe_cambiar_password, false);
      assert.equal((await pedir("GET", RUTA, l.token)).status, 200);
    }
  });

  test("Q-C1: la creación masiva crea cuentas PENDIENTES DE ENTREGA (sin credencial, la cédula no entra) y la credencial se emite al entregarla", { skip: sinPg }, async () => {
    const cedula = cedulaNueva();
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'MASIVO CREDENCIAL FICTICIO', 'ACTIVO', 'manual', $2, '2021-01-01', 30, true) RETURNING id`,
      [cedula, `${cedula}@sith.test`],
    );
    const r = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.ok(r.json.creados >= 1);
    assert.equal(r.json.credencial_temporal, undefined);
    assert.ok(!/cédula/i.test(r.json.message));
    const cuenta = await uno("SELECT password_hash, debe_cambiar_password, credencial_expira_en FROM core.usuario_servidor WHERE servidor_id = $1", [sv.id]);
    assert.equal(cuenta.debe_cambiar_password, true);
    assert.equal(cuenta.credencial_expira_en, null);
    assert.equal(await bcrypt.compare(cedula, cuenta.password_hash), false, "SEC-09: la cédula no es credencial");
    assert.equal((await e.login(cedula, cedula)).status, 401);

    const lista = await pedir("GET", `/api/permisos/usuarios-servidor?search=${cedula}`, t.responsable);
    assert.equal(lista.json.data[0].estado_credencial, "PENDIENTE_ENTREGA");

    const entrega = await pedir("PATCH", `/api/servidores/${sv.id}/reset-password`, t.responsable);
    assert.equal(entrega.status, 200, entrega.texto);
    await restringidaYOperable(cedula, comprobarCredencial(entrega, cedula));
  });

  test("estado de la credencial en la lista de cuentas (solo ADM/RESP): ACTIVA, TEMPORAL_VIGENTE, TEMPORAL_CADUCADA, PENDIENTE_ENTREGA; sin hashes", { skip: sinPg }, async () => {
    const casos = [
      [await servidorConCuenta(), "ACTIVA"],
      [await servidorConCuenta({ debe: true, expira: enHoras(10) }), "TEMPORAL_VIGENTE"],
      [await servidorConCuenta({ debe: true, expira: enHoras(-1) }), "TEMPORAL_CADUCADA"],
      [await servidorConCuenta({ debe: true, expira: null }), "PENDIENTE_ENTREGA"],
    ];
    for (const [sv, estado] of casos) {
      const r = await pedir("GET", `/api/permisos/usuarios-servidor?search=${sv.cedula}`, t.responsable);
      assert.equal(r.status, 200);
      assert.equal(r.json.data.length, 1);
      assert.equal(r.json.data[0].estado_credencial, estado, sv.cedula);
      assert.ok(!/\$2[aby]\$|password/.test(r.texto), "sin hashes ni campos de contraseña");
    }
    assert.equal((await pedir("GET", "/api/permisos/usuarios-servidor", t.asistente)).status, 403);
  });
});
