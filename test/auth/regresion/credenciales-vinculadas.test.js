// 01B.4C — Corrección B-01 (revisión de Codex): cuentas vinculadas por cédula.
//
// I1 (aceptada por el PO como solución transitoria hasta 01B.5): el login usa
// la cuenta de FIRMANTE de una cédula y no continúa con la de servidor. Por eso:
// - el alta individual de una cuenta de servidor para una persona con cuenta de
//   firmante se rechaza (409 CUENTA_FIRMANTE_VINCULADA) sin crear cuentas ni
//   emitir credenciales, conservando credenciales y sesiones;
// - con la cuenta de firmante INACTIVA ninguna credencial serviría:
//   409 CUENTA_FIRMANTE_INACTIVA_VINCULADA (alta y «Generar credencial
//   temporal»), y 409 CUENTA_INACTIVA en el restablecimiento del firmante;
// - la recuperación de acceso es «Generar credencial temporal» del servidor:
//   sin cuenta de servidor, la credencial va SOLO a la cuenta de firmante, con
//   la que la persona inicia sesión;
// - la jerarquía (01B.1) prevalece: cuenta propia o de rango igual o superior → 403;
// - la creación masiva omite a las personas con cuenta de firmante.
// Datos ficticios; PostgreSQL efímero (escenario 02C.1).
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CLAVE } from "../../support/escenario-auth.js";

const RUTA = "/api/tipos-accion";
const CREDENCIAL_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789]{20}$/;
const HORA = 3600 * 1000;
const CLAVE_NUEVA = "Vinculada#Ficticia#2026";
const AUDITORIA_EMISION = "SELECT count(*)::int AS n FROM core.auditoria WHERE accion = 'CREDENCIAL_TEMPORAL_EMITIDA'";

describe("01B.4C — B-01: cuentas de servidor vinculadas a una cuenta de firmante", () => {
  let e;
  const t = {};
  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    for (const k of ["admin", "responsable", "asistente"]) t[k] = await e.sesion(ID[k]);
  });
  after(async () => { await e?.cerrar(); });
  afterEach(async () => { if (!sinPg) await e.renovarRevocadas(t); });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const n = async (sql, p) => (await uno(sql, p)).n;
  let secuencia = 0;
  const cedulaNueva = () => `99999996${String(++secuencia).padStart(2, "0")}`;

  async function servidor(cedula = cedulaNueva()) {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2021-01-01', 30, true) RETURNING id`,
      [cedula, `SERVIDOR VINCULADO ${cedula} FICTICIO`, `v${cedula}@sith.test`],
    );
    return { cedula, servidorId: sv.id };
  }

  async function cuentaServidor(servidorId) {
    return uno(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
       VALUES ($1, $2, true, false) RETURNING id`,
      [servidorId, await bcrypt.hash(CLAVE, 4)],
    );
  }

  /** Firmante ficticio inferior (Asistente UATH) con la cédula dada. */
  async function firmante(cedula, { activo = true } = {}) {
    const cargo = await uno("SELECT cargo_id FROM core.firmante WHERE id = $1", [ID.asistente.id]);
    return uno(
      `INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash, debe_cambiar_password)
       VALUES ($1, $2, $3, $4, $5, false) RETURNING id`,
      [cedula, `FIRMANTE VINCULADO ${cedula} FICTICIO`, activo, cargo.cargo_id, await bcrypt.hash(CLAVE, 4)],
    );
  }

  /** Persona con cuenta de firmante y servidor sin cuenta (el caso de B-01). */
  async function personaVinculada({ activo = true, conCuenta = false } = {}) {
    const sv = await servidor();
    const f = await firmante(sv.cedula, { activo });
    const cuenta = conCuenta ? await cuentaServidor(sv.servidorId) : null;
    return { ...sv, firmanteId: f.id, cuentaId: cuenta?.id ?? null };
  }

  const estadoFirmante = (id) =>
    uno(
      `SELECT password_hash, debe_cambiar_password, credencial_expira_en, version_sesion::text, activo
         FROM core.firmante WHERE id = $1`,
      [id],
    );
  const estadoCuentas = (servidorId) =>
    e.sql(
      `SELECT id, password_hash, debe_cambiar_password, credencial_expira_en, version_sesion::text, activo
         FROM core.usuario_servidor WHERE servidor_id = $1`,
      [servidorId],
    ).then((r) => r.rows);
  const fotografia = async (p) => ({
    firmante: await estadoFirmante(p.firmanteId),
    cuentas: await estadoCuentas(p.servidorId),
    auditoria: await n(AUDITORIA_EMISION),
  });

  function comprobarCredencial(r) {
    const c = r.json?.credencial_temporal;
    assert.ok(c, `credencial en la respuesta: ${r.texto}`);
    assert.match(c.valor, CREDENCIAL_RE);
    assert.equal(c.vigencia_horas, 72);
    const restante = new Date(c.expira_en).getTime() - Date.now();
    assert.ok(restante > 71.9 * HORA && restante <= 72 * HORA + 60_000, `vigencia de 72 h (${restante} ms)`);
    assert.match(r.headers["cache-control"] ?? "", /no-store/);
    return c.valor;
  }

  function sinCredencial(r, status, codigo) {
    assert.equal(r.status, status, r.texto);
    if (codigo) assert.equal(r.json.codigo, codigo);
    assert.equal(r.json.credencial_temporal, undefined, "sin credencial");
    assert.ok(!/[A-HJ-NP-Za-km-z2-9]{20}/.test(JSON.stringify(r.json).replace(r.json.message ?? "", "")), "sin valores secretos");
  }

  /** Primer acceso con la credencial: restringido, cambio obligatorio y operación normal. */
  async function cicloCompleto(cedula, credencial, { tipo }) {
    const l = await e.login(cedula, credencial);
    assert.equal(l.status, 200, l.texto);
    assert.equal(l.json.firmante.tipo_usuario, tipo);
    assert.equal(l.json.firmante.debe_cambiar_password, true);
    assert.equal((await pedir("GET", RUTA, l.token)).json.codigo, "CAMBIO_PASSWORD_REQUERIDO");
    const c = await pedir("PUT", "/api/auth/cambiar-password", l.token, { passwordActual: credencial, passwordNueva: CLAVE_NUEVA });
    assert.equal(c.status, 200, c.texto);
    const l2 = await e.login(cedula, CLAVE_NUEVA);
    assert.equal(l2.status, 200, l2.texto);
    assert.equal(l2.json.firmante.debe_cambiar_password, false);
    assert.equal((await pedir("GET", RUTA, l2.token)).status, 200);
  }

  // ── Alta individual ──────────────────────────────────────────────────
  test("alta vinculada a un firmante ACTIVO administrable → 409 CUENTA_FIRMANTE_VINCULADA sin efectos; credenciales y sesiones intactas (ADM y RESP)", { skip: sinPg }, async () => {
    for (const actor of ["responsable", "admin"]) {
      const p = await personaVinculada();
      const sesion = await e.sesion(p.cedula);
      const antes = await fotografia(p);
      const r = await pedir("POST", "/api/permisos/usuarios-servidor", t[actor], { servidor_id: p.servidorId });
      sinCredencial(r, 409, "CUENTA_FIRMANTE_VINCULADA");
      assert.match(r.json.message, /Generar credencial temporal/);
      assert.deepEqual(await fotografia(p), antes, `${actor}: sin cuentas nuevas, sin cambios ni auditoría`);
      assert.equal((await pedir("GET", RUTA, sesion)).status, 200, "la sesión abierta sigue vigente");
      const l = await e.login(p.cedula, CLAVE);
      assert.equal(l.status, 200, "su contraseña sigue sirviendo");
      assert.equal(l.json.firmante.tipo_usuario, "FIRMANTE");
    }
  });

  test("alta vinculada a un firmante INACTIVO → 409 CUENTA_FIRMANTE_INACTIVA_VINCULADA sin efectos, con el procedimiento", { skip: sinPg }, async () => {
    const p = await personaVinculada({ activo: false });
    const antes = await fotografia(p);
    const r = await pedir("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: p.servidorId });
    sinCredencial(r, 409, "CUENTA_FIRMANTE_INACTIVA_VINCULADA");
    assert.match(r.json.message, /reactivar/);
    assert.match(r.json.message, /01B\.5/);
    assert.deepEqual(await fotografia(p), antes);
  });

  test("jerarquía prevalece: firmante de rango superior o cuenta propia → 403 sin efectos; ASIS → 403", { skip: sinPg }, async () => {
    const gerente = await servidor(ID.gerente.cedula);
    const propia = await servidor(ID.responsable.cedula);
    const antesG = await estadoFirmante(ID.gerente.id);
    const antesR = await estadoFirmante(ID.responsable.id);
    for (const sv of [gerente, propia]) {
      const r = await pedir("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: sv.servidorId });
      sinCredencial(r, 403);
      assert.deepEqual(await estadoCuentas(sv.servidorId), []);
      const reset = await pedir("PATCH", `/api/servidores/${sv.servidorId}/reset-password`, t.responsable);
      sinCredencial(reset, 403);
    }
    assert.deepEqual(await estadoFirmante(ID.gerente.id), antesG);
    assert.deepEqual(await estadoFirmante(ID.responsable.id), antesR);
    const p = await personaVinculada();
    sinCredencial(await pedir("POST", "/api/permisos/usuarios-servidor", t.asistente, { servidor_id: p.servidorId }), 403);
    sinCredencial(await pedir("PATCH", `/api/servidores/${p.servidorId}/reset-password`, t.asistente), 403);
  });

  test("servidor NO vinculado: alta con credencial utilizable (primer acceso, cambio obligatorio, operación)", { skip: sinPg }, async () => {
    const sv = await servidor();
    const r = await pedir("POST", "/api/permisos/usuarios-servidor", t.responsable, { servidor_id: sv.servidorId });
    assert.equal(r.status, 201, r.texto);
    await cicloCompleto(sv.cedula, comprobarCredencial(r), { tipo: "SERVIDOR" });
  });

  // ── Recuperación de acceso («Generar credencial temporal») ───────────
  test("recuperación de una persona vinculada SIN cuenta de servidor: credencial solo para su cuenta de firmante, utilizable; sin cuenta de servidor nueva", { skip: sinPg }, async () => {
    const p = await personaVinculada();
    const sesionPrevia = await e.sesion(p.cedula);
    const audit0 = await n(AUDITORIA_EMISION);
    const r = await pedir("PATCH", `/api/servidores/${p.servidorId}/reset-password`, t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.solo_firmante, true);
    assert.equal(r.json.tambien_firmante, true);
    assert.match(r.json.message, /cuenta de firmante/);
    const credencial = comprobarCredencial(r);
    assert.deepEqual(await estadoCuentas(p.servidorId), [], "no se crea cuenta de servidor");
    const f = await estadoFirmante(p.firmanteId);
    assert.equal(await bcrypt.compare(credencial, f.password_hash), true);
    assert.equal(f.debe_cambiar_password, true);
    assert.equal(new Date(f.credencial_expira_en).toISOString(), r.json.credencial_temporal.expira_en);
    assert.equal((await pedir("GET", RUTA, sesionPrevia)).status, 401, "el restablecimiento revoca sus sesiones");
    const filas = (await e.sql(
      `SELECT firmante_id, recurso_tipo, recurso_id, detalle FROM core.auditoria
        WHERE accion = 'CREDENCIAL_TEMPORAL_EMITIDA' ORDER BY id DESC LIMIT 1`,
    )).rows;
    assert.equal(await n(AUDITORIA_EMISION), audit0 + 1);
    assert.equal(filas[0].firmante_id, ID.responsable.id);
    assert.equal(filas[0].recurso_tipo, "FIRMANTE");
    assert.equal(filas[0].recurso_id, p.firmanteId);
    assert.equal(filas[0].detalle.propagada_desde, "SERVIDOR_SIN_CUENTA");
    assert.ok(!JSON.stringify(filas).includes(credencial) && !JSON.stringify(filas).includes(f.password_hash));
    await cicloCompleto(p.cedula, credencial, { tipo: "FIRMANTE" });
  });

  test("recuperación de una persona vinculada CON cuenta de servidor: la misma credencial en ambas; inicia sesión con su firmante", { skip: sinPg }, async () => {
    const p = await personaVinculada({ conCuenta: true });
    const r = await pedir("PATCH", `/api/servidores/${p.servidorId}/reset-password`, t.admin);
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.solo_firmante, false);
    assert.equal(r.json.tambien_firmante, true);
    const credencial = comprobarCredencial(r);
    const [cuenta] = await estadoCuentas(p.servidorId);
    assert.equal(await bcrypt.compare(credencial, cuenta.password_hash), true);
    assert.equal(await bcrypt.compare(credencial, (await estadoFirmante(p.firmanteId)).password_hash), true);
    await cicloCompleto(p.cedula, credencial, { tipo: "FIRMANTE" });
  });

  test("«Generar credencial temporal» con el firmante vinculado INACTIVO → 409 sin efectos en ninguna cuenta ni sesión (con y sin cuenta de servidor)", { skip: sinPg }, async () => {
    for (const conCuenta of [true, false]) {
      const p = await personaVinculada({ activo: false, conCuenta });
      const antes = await fotografia(p);
      const r = await pedir("PATCH", `/api/servidores/${p.servidorId}/reset-password`, t.responsable);
      sinCredencial(r, 409, "CUENTA_FIRMANTE_INACTIVA_VINCULADA");
      assert.deepEqual(await fotografia(p), antes, `conCuenta=${conCuenta}`);
    }
  });

  test("servidor sin cuenta y sin firmante: «Generar credencial temporal» → 404 como antes, sin efectos", { skip: sinPg }, async () => {
    const sv = await servidor();
    const audit0 = await n(AUDITORIA_EMISION);
    sinCredencial(await pedir("PATCH", `/api/servidores/${sv.servidorId}/reset-password`, t.responsable), 404);
    assert.deepEqual(await estadoCuentas(sv.servidorId), []);
    assert.equal(await n(AUDITORIA_EMISION), audit0);
  });

  test("restablecimiento directo de un firmante INACTIVO → 409 CUENTA_INACTIVA sin efectos; activo → credencial utilizable", { skip: sinPg }, async () => {
    const inactivo = await firmante(cedulaNueva(), { activo: false });
    const antes = await estadoFirmante(inactivo.id);
    const audit0 = await n(AUDITORIA_EMISION);
    const r = await pedir("PATCH", `/api/firmantes/${inactivo.id}/reset-password`, t.responsable);
    sinCredencial(r, 409, "CUENTA_INACTIVA");
    assert.match(r.json.message, /Reactívela/);
    assert.deepEqual(await estadoFirmante(inactivo.id), antes);
    assert.equal(await n(AUDITORIA_EMISION), audit0);

    const cedula = cedulaNueva();
    const activo = await firmante(cedula);
    const ok = await pedir("PATCH", `/api/firmantes/${activo.id}/reset-password`, t.responsable);
    assert.equal(ok.status, 200, ok.texto);
    await cicloCompleto(cedula, comprobarCredencial(ok), { tipo: "FIRMANTE" });
  });

  // ── Creación masiva (último: crea cuentas para todos los candidatos) ──
  test("creación masiva: omite a las personas con cuenta de firmante (activa o inactiva) e informa; crea las demás pendientes de entrega", { skip: sinPg }, async () => {
    const activa = await personaVinculada();
    const inactiva = await personaVinculada({ activo: false });
    const libre = await servidor();
    const fa = await estadoFirmante(activa.firmanteId);
    const r = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable);
    assert.equal(r.status, 200, r.texto);
    assert.ok(r.json.omitidos_con_cuenta_firmante >= 2, r.texto);
    assert.match(r.json.message, /ya tienen cuenta de firmante/);
    assert.equal(r.json.credencial_temporal, undefined);
    assert.deepEqual(await estadoCuentas(activa.servidorId), []);
    assert.deepEqual(await estadoCuentas(inactiva.servidorId), []);
    assert.deepEqual(await estadoFirmante(activa.firmanteId), fa, "la cuenta de firmante no cambia");
    const [pendiente] = await estadoCuentas(libre.servidorId);
    assert.ok(pendiente, "el servidor sin firmante recibe cuenta");
    assert.equal(pendiente.debe_cambiar_password, true);
    assert.equal(pendiente.credencial_expira_en, null);
    // La persona vinculada sigue entrando con su cuenta de firmante.
    assert.equal((await e.login(activa.cedula, CLAVE)).json.firmante.tipo_usuario, "FIRMANTE");
  });
});
