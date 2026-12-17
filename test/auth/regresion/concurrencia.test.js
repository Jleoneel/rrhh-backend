// 01B.1 — B-02 (revisión Codex): consistencia entre la autorización vigente
// y las escrituras administrativas, sobre el PostgreSQL efímero.
//
// Barreras DETERMINISTAS (sin esperas temporales arbitrarias): una conexión
// "barrera" bloquea filas con FOR UPDATE; la petición HTTP queda esperando
// ese bloqueo, lo que se CONFIRMA en pg_stat_activity (wait_event_type =
// 'Lock') desde una conexión "monitor"; entonces la barrera confirma un
// cambio concurrente y libera. Semántica verificada
// (src/shared/autorizacion/transaccionAdministrativa.js):
// - cambio del actor/objetivo confirmado antes de que la operación obtenga
//   su bloqueo → la operación lo ve y se deniega (403), sin efectos;
// - operación que YA tiene el bloqueo del actor → se completa; el cambio
//   concurrente espera y se aplica después; las operaciones iniciadas tras
//   la revocación se deniegan;
// - esperas que superan lock_timeout, interbloqueos y fallos de
//   serialización → reintento completo; si persisten, 409 reintentable y
//   sin efectos;
// - fallos inyectados (disparadores en la BD efímera) → ROLLBACK completo;
// - IDENTIFICACIONES (identificaciones.js): un alta de firmante o un cambio
//   de cédula concurrente no puede intercalarse con una decisión sobre
//   cuentas vinculadas: una de las dos espera a la otra (vínculos SIN fila
//   que bloquear: O-02, O-03 y verificación puntual de la revisión final).
//
// Aislamiento entre pruebas (O-05): tras cada prueba se revierte cualquier
// transacción abierta de las conexiones auxiliares y se restaura el estado
// de las cuentas del escenario, para que un fallo no arrastre a las demás.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";
import { sinPg, conectar } from "../../support/bd.js";
import { peticion } from "../../support/http.js";
import { iniciarEscenario, ID, CARGO, UNIDAD } from "../../support/escenario-auth.js";
import { ESPACIO_GLOBAL, ESPACIO_CEDULA } from "../../../src/shared/autorizacion/identificaciones.js";


describe("01B.1 B-02 — autorización y escritura en la misma transacción", () => {
  let e;
  let barrera;
  let monitor;
  let tercera;
  let tx;
  const t = {};
  let svJefe; // cuenta de servidor vinculada al jefe de área (misma cédula)
  const inicial = {}; // estado de las cuentas del escenario (O-05)

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    tercera = await conectar(e.bd.nombre);
    for (const k of ["admin", "responsable", "asistente"]) t[k] = await e.sesion(ID[k]);
    for (const k of ["admin", "responsable", "jefeArea", "auxiliar"]) inicial[k] = await firmante(ID[k].id);
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, 'VINCULADO JEFE FICTICIO', 'ACTIVO', 'manual', 'vinculado@sith.test', '2020-01-01', 30, true) RETURNING id`,
      [ID.jefeArea.cedula],
    );
    svJefe = sv.id;
    await e.sql(
      `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
       SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2`,
      [svJefe, ID.admin.id],
    );
    await e.sql(`CREATE FUNCTION public.t_fallo_inyectado() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fallo inyectado (prueba)'; END $$`);
    tx = await import("../../../src/shared/autorizacion/transaccionAdministrativa.js");
  });
  after(async () => {
    for (const c of [barrera, monitor, tercera]) await c?.end().catch(() => {});
    await e?.cerrar();
  });
  afterEach(async () => {
    if (sinPg) return;
    for (const c of [barrera, tercera]) await c.query("ROLLBACK").catch(() => {});
    for (const [k, f] of Object.entries(inicial)) await restaurar(ID[k].id, f);
    // 01B.3: desactivar o cambiar la contraseña (y restaurarlas) revoca las sesiones.
    await e.renovarRevocadas(t);
  });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  async function uno(sql, p) { return (await e.sql(sql, p)).rows[0]; }
  const firmante = (id) => uno("SELECT activo, cargo_id, password_hash, debe_cambiar_password FROM core.firmante WHERE id = $1", [id]);
  const restaurar = (id, f) =>
    e.sql("UPDATE core.firmante SET activo = $2, cargo_id = $3, password_hash = $4, debe_cambiar_password = $5 WHERE id = $1",
      [id, f.activo, f.cargo_id, f.password_hash, f.debe_cambiar_password]);
  const hashServidor = async (svId) => (await uno("SELECT password_hash FROM core.usuario_servidor WHERE servidor_id = $1", [svId])).password_hash;

  /** Espera (por evento, consultando pg_stat_activity) a que `n` sesiones esperen un bloqueo con una consulta que contenga `fragmento`. */
  async function esperarBloqueadas(fragmento, n = 1) {
    for (let i = 0; i < 1000; i++) {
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
  // Texto de la sentencia de bloqueo ordenado de firmantes (bloquearFirmantes).
  const ESPERA_FIRMANTES = "numero_identificacion = ANY($2::text[])";

  /** Espera (por evento) a que `n` sesiones esperen un bloqueo CONSULTIVO (identificaciones). */
  async function esperarConsultivos(n = 1) {
    for (let i = 0; i < 1000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      );
      if (rows[0].n >= n) return;
      await new Promise((r) => setImmediate(r));
    }
    throw new Error("ninguna sesión llegó a esperar un bloqueo de identificaciones");
  }
  /** La barrera retiene identificaciones con el mismo protocolo que la aplicación. */
  async function identificacionesEnBarrera(cedulas) {
    await barrera.query("BEGIN");
    await barrera.query("SELECT pg_advisory_xact_lock_shared($1, 0)", [ESPACIO_GLOBAL]);
    for (const c of cedulas) await barrera.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [ESPACIO_CEDULA, c]);
  }
  async function servidorConCuenta(cedula, nombre, { conCuenta = true } = {}) {
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2020-01-01', 30, true) RETURNING id`,
      [cedula, nombre, `${cedula}@sith.test`],
    );
    if (conCuenta) {
      await e.sql(
        `INSERT INTO core.usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
         SELECT $1, password_hash, true, false FROM core.firmante WHERE id = $2`,
        [sv.id, ID.admin.id],
      );
    }
    return sv.id;
  }
  const ALTA_GERENTE = (cedula) => ({ cedula, nombre: `GERENTE CONCURRENTE FICTICIO ${cedula}`, cargo: "GERENTE HOSPITALARIO ENCARGADO" });

  /** Bloquea filas de firmante en la barrera (transacción abierta). */
  async function bloquearEnBarrera(ids) {
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.firmante WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]);
  }

  // ── Revocación del ACTOR mientras la operación espera ─────────────────
  // 01B.3: la degradación (cambio de cargo) revoca además la sesión del actor:
  // con la cuenta bloqueada se revalida la sesión → 401 (antes 403), sin efectos.
  test("degradación del Responsable confirmada mientras su reset espera → 401 (sesión revocada) y sin efectos", { skip: sinPg }, async () => {
    const resp = await firmante(ID.responsable.id);
    const objetivo = await firmante(ID.jefeArea.id);
    await bloquearEnBarrera([ID.responsable.id]);
    const peticion = pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable);
    await esperarBloqueadas(ESPERA_FIRMANTES);
    await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.responsable.id, CARGO.JEFE_AREA]);
    await barrera.query("COMMIT");
    const r = await peticion;
    assert.equal(r.status, 401, r.texto);
    assert.equal(r.json.codigo, "SESION_REVOCADA");
    assert.deepEqual(await firmante(ID.jefeArea.id), objetivo);
    await restaurar(ID.responsable.id, resp);
  });

  // 01B.3: la desactivación revoca además la sesión del actor; con la cuenta
  // bloqueada se revalida la sesión → 401 SESION_REVOCADA (antes 403), sin alta.
  test("desactivación del Responsable confirmada mientras su alta de firmante espera → 401 (sesión revocada) y sin alta", { skip: sinPg }, async () => {
    const resp = await firmante(ID.responsable.id);
    await bloquearEnBarrera([ID.responsable.id]);
    const peticion = pedir("POST", "/api/firmantes/uath", t.responsable, { cedula: "9999999971", nombre: "ALTA CONCURRENTE", cargo: "JEFE DE AREA" });
    await esperarBloqueadas(ESPERA_FIRMANTES);
    await barrera.query("UPDATE core.firmante SET activo = false WHERE id = $1", [ID.responsable.id]);
    await barrera.query("COMMIT");
    const r = await peticion;
    assert.equal(r.status, 401, r.texto);
    assert.equal(r.json.codigo, "SESION_REVOCADA");
    assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999971'")).rowCount, 0);
    await restaurar(ID.responsable.id, resp);
  });

  test("degradación concurrente en saldos y jefaturas → 401 (sesión revocada) y sin efectos", { skip: sinPg }, async () => {
    const resp = await firmante(ID.responsable.id);
    const saldo = await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    const movs = (await uno("SELECT count(*)::int AS n FROM core.permiso_movimiento")).n;
    const unidad = await uno("SELECT jefe_id, jefe_superior_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.LABORATORIO]);
    for (const [m, ruta, body] of [
      ["PUT", `/api/permisos/saldos/${saldo.id}`, { horas_totales: 100, horas_usadas: 10 }],
      ["POST", "/api/permisos/saldos", { servidor_id: ID.servidor3.servidorId, dias: 2 }],
      ["PUT", `/api/permisos/jefes/${UNIDAD.LABORATORIO}`, { jefe_id: ID.auxiliar.id, jefe_superior_id: null }],
    ]) {
      await bloquearEnBarrera([ID.responsable.id]);
      const peticion = pedir(m, ruta, t.responsable, body);
      await esperarBloqueadas(ESPERA_FIRMANTES);
      await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.responsable.id, CARGO.JEFE_AREA]);
      await barrera.query("COMMIT");
      const r = await peticion;
      assert.equal(r.status, 401, `${m} ${ruta}: ${r.texto}`);
      assert.equal(r.json.codigo, "SESION_REVOCADA");
      await restaurar(ID.responsable.id, resp);
      t.responsable = await e.sesion(ID.responsable); // 01B.3: restaurar no reactiva la sesión
    }
    assert.deepEqual(await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]), saldo);
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.permiso_movimiento")).n, movs);
    assert.deepEqual(await uno("SELECT jefe_id, jefe_superior_id FROM core.unidad_organica WHERE id = $1", [UNIDAD.LABORATORIO]), unidad);
  });

  // ── Cambio del OBJETIVO mientras la operación espera ──────────────────
  test("objetivo promovido a cargo protegido durante la edición → 403 y estado intacto", { skip: sinPg }, async () => {
    const objetivo = await firmante(ID.jefeArea.id);
    await bloquearEnBarrera([ID.jefeArea.id]);
    const peticion = pedir("PUT", `/api/firmantes/${ID.jefeArea.id}`, t.responsable, { activo: false });
    await esperarBloqueadas(ESPERA_FIRMANTES);
    await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.jefeArea.id, CARGO.GERENTE]);
    await barrera.query("COMMIT");
    const r = await peticion;
    assert.equal(r.status, 403, r.texto);
    const despues = await firmante(ID.jefeArea.id);
    assert.equal(despues.activo, true);
    assert.equal(despues.cargo_id, CARGO.GERENTE);
    await restaurar(ID.jefeArea.id, objetivo);
  });

  test("cuenta vinculada promovida durante el reset de servidor → 403; ninguna de las dos cuentas cambia", { skip: sinPg }, async () => {
    const objetivo = await firmante(ID.jefeArea.id);
    const hashSv = await hashServidor(svJefe);
    await bloquearEnBarrera([ID.jefeArea.id]);
    const peticion = pedir("PATCH", `/api/servidores/${svJefe}/reset-password`, t.responsable);
    await esperarBloqueadas(ESPERA_FIRMANTES);
    await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.jefeArea.id, CARGO.RESPONSABLE_UATH]);
    await barrera.query("COMMIT");
    const r = await peticion;
    assert.equal(r.status, 403, r.texto);
    assert.equal(await hashServidor(svJefe), hashSv);
    assert.equal((await firmante(ID.jefeArea.id)).password_hash, objetivo.password_hash);
    await restaurar(ID.jefeArea.id, objetivo);
  });

  // ── Operación en curso que ya tiene el bloqueo del actor ──────────────
  test("operación en curso con el actor bloqueado se completa; la degradación espera y las operaciones posteriores se deniegan", { skip: sinPg }, async () => {
    const resp = await firmante(ID.responsable.id);
    const hashSv3 = await hashServidor(ID.servidor3.servidorId);
    // La barrera retiene la cuenta de servidor: la operación obtiene el
    // bloqueo del actor y queda esperando la cuenta.
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.usuario_servidor WHERE servidor_id = $1 FOR UPDATE", [ID.servidor3.servidorId]);
    const peticion = pedir("PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, t.responsable);
    await esperarBloqueadas("FOR UPDATE OF sv, us");
    // Degradación concurrente: espera al bloqueo del actor que tiene la operación.
    const degradacion = tercera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.responsable.id, CARGO.JEFE_AREA]);
    await esperarBloqueadas("UPDATE core.firmante SET cargo_id");
    await barrera.query("COMMIT");
    const r = await peticion;
    assert.equal(r.status, 200, r.texto);
    await degradacion;
    assert.notEqual(await hashServidor(ID.servidor3.servidorId), hashSv3);
    assert.equal((await firmante(ID.responsable.id)).cargo_id, CARGO.JEFE_AREA);
    // Iniciada después de la revocación: denegada (01B.3: la sesión quedó
    // revocada → 401; con una sesión nueva, el cargo vigente → 403).
    const despues = await pedir("PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, t.responsable);
    assert.equal(despues.status, 401);
    const nueva = await pedir("PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`, await e.sesion(ID.responsable));
    assert.equal(nueva.status, 403);
    await restaurar(ID.responsable.id, resp);
    await e.sql("UPDATE core.usuario_servidor SET password_hash = $2 WHERE servidor_id = $1", [ID.servidor3.servidorId, hashSv3]);
  });

  // ── Resets vinculados concurrentes ────────────────────────────────────
  test("resets concurrentes de cuentas vinculadas: ambos se serializan sin interbloqueo y el estado final es coherente", { skip: sinPg }, async () => {
    const objetivo = await firmante(ID.jefeArea.id);
    const hashSv = await hashServidor(svJefe);
    await bloquearEnBarrera([ID.jefeArea.id]);
    const a = pedir("PATCH", `/api/servidores/${svJefe}/reset-password`, t.admin);
    const b = pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable);
    await esperarBloqueadas(ESPERA_FIRMANTES, 2);
    await barrera.query("ROLLBACK");
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.status, 200, ra.texto);
    assert.equal(rb.status, 200, rb.texto);
    // 01B.4C: cada restablecimiento emite su propia credencial temporal.
    const claveA = ra.json.credencial_temporal.valor;
    const claveB = rb.json.credencial_temporal.valor;
    assert.equal(await bcrypt.compare(claveA, await hashServidor(svJefe)), true);
    const f = await firmante(ID.jefeArea.id);
    const finalA = await bcrypt.compare(claveA, f.password_hash);
    const finalB = await bcrypt.compare(claveB, f.password_hash);
    assert.equal(finalA !== finalB, true, "la cuenta de firmante queda con exactamente una de las dos claves");
    assert.equal(f.debe_cambiar_password, true);
    await restaurar(ID.jefeArea.id, objetivo);
    await e.sql("UPDATE core.usuario_servidor SET password_hash = $2, debe_cambiar_password = false WHERE servidor_id = $1", [svJefe, hashSv]);
  });

  // ── Interbloqueos, tiempo de espera y reintentos ──────────────────────
  test("espera de bloqueo que supera lock_timeout → reintentos y 409 reintentable, sin efectos", { skip: sinPg }, async () => {
    const objetivo = await firmante(ID.jefeArea.id);
    const previo = process.env.ADMIN_TX_LOCK_TIMEOUT_MS;
    process.env.ADMIN_TX_LOCK_TIMEOUT_MS = "100";
    try {
      await bloquearEnBarrera([ID.jefeArea.id]);
      const r = await pedir("PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`, t.responsable);
      await barrera.query("ROLLBACK");
      assert.equal(r.status, 409, r.texto);
      assert.equal(r.json?.reintentable, true);
      assert.deepEqual(await firmante(ID.jefeArea.id), objetivo);
    } finally {
      process.env.ADMIN_TX_LOCK_TIMEOUT_MS = previo;
    }
  });

  test("interbloqueo (40P01) en un intento: se revierte y la transacción completa se reintenta", { skip: sinPg }, async () => {
    const { nombre } = await uno("SELECT nombre FROM core.firmante WHERE id = $1", [ID.auxiliar.id]);
    let intentos = 0;
    // 01B.3: la transacción administrativa revalida la sesión del actor (req.sesion).
    const sid = JSON.parse(Buffer.from(t.admin.split(".")[1], "base64url").toString()).sid;
    const req = { user: { firmante_id: ID.admin.id }, sesion: { sid, tipo: "FIRMANTE", cuentaId: ID.admin.id } };
    const r = await tx.ejecutarAdministrativa(req, { autorizarActor: () => {} }, async ({ client }) => {
      intentos++;
      if (intentos === 1) {
        await client.query("UPDATE core.firmante SET nombre = 'ESCRITURA DEL INTENTO FALLIDO' WHERE id = $1", [ID.auxiliar.id]);
        throw Object.assign(new Error("deadlock simulado"), { code: "40P01" });
      }
      return (await client.query("SELECT nombre FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).rows[0].nombre;
    });
    assert.equal(intentos, 2);
    assert.equal(r, nombre, "el segundo intento no ve la escritura revertida del primero");
    assert.equal((await uno("SELECT nombre FROM core.firmante WHERE id = $1", [ID.auxiliar.id])).nombre, nombre);

    // Persistente: se agotan los intentos y la respuesta es 409 controlado.
    intentos = 0;
    let error;
    try {
      await tx.ejecutarAdministrativa(req, { autorizarActor: () => {} }, async () => {
        intentos++;
        throw Object.assign(new Error("serialización simulada"), { code: "40001" });
      });
    } catch (err) { error = err; }
    assert.equal(intentos, tx.INTENTOS);
    const res = { status(c) { this.c = c; return this; }, json(b) { this.b = b; return this; } };
    tx.responderError(res, error, "prueba");
    assert.equal(res.c, 409);
    assert.equal(res.b.reintentable, true);
  });

  // ── Identificaciones: vínculos que aún no tienen fila ─────────────────
  test("alta concurrente de un firmante protegido con la misma cédula, ANTES de la decisión: el reset de servidor espera y se deniega (403, sin efectos)", { skip: sinPg }, async () => {
    const cedula = "9999999981";
    const sv = await servidorConCuenta(cedula, "SIN FIRMANTE AUN");
    const hashSv = await hashServidor(sv);
    // El alta del administrador obtiene la cédula y queda retenida en el
    // bloqueo de su propia fila de actor (barrera).
    await bloquearEnBarrera([ID.admin.id]);
    const alta = pedir("POST", "/api/firmantes/uath", t.admin, ALTA_GERENTE(cedula));
    await esperarBloqueadas(ESPERA_FIRMANTES);
    // El reset del Responsable sobre la cuenta de servidor de esa cédula
    // espera la identificación (el firmante todavía no existe).
    const reset = pedir("PATCH", `/api/servidores/${sv}/reset-password`, t.responsable);
    await esperarConsultivos();
    await barrera.query("ROLLBACK");
    const ra = await alta;
    assert.equal(ra.status, 201, ra.texto);
    const rr = await reset;
    assert.equal(rr.status, 403, rr.texto);
    assert.equal(await hashServidor(sv), hashSv);
    const nuevo = await uno("SELECT password_hash FROM core.firmante WHERE numero_identificacion = $1", [cedula]);
    assert.equal(await bcrypt.compare(ra.json.credencial_temporal.valor, nuevo.password_hash), true, "la cuenta del Gerente conserva su credencial");
  });

  test("alta concurrente de un firmante con la misma cédula, DESPUÉS de bloquearla: el alta espera a que termine el reset (sin intercalarse)", { skip: sinPg }, async () => {
    const cedula = "9999999982";
    const sv = await servidorConCuenta(cedula, "RESET EN CURSO");
    // El reset obtiene la identificación y los firmantes, y queda retenido
    // en la cuenta de servidor (barrera).
    await barrera.query("BEGIN");
    await barrera.query("SELECT 1 FROM core.usuario_servidor WHERE servidor_id = $1 FOR UPDATE", [sv]);
    const reset = pedir("PATCH", `/api/servidores/${sv}/reset-password`, t.responsable);
    await esperarBloqueadas("FOR UPDATE OF sv, us");
    // Un alta de firmante protegido con esa cédula NO puede intercalarse.
    const alta = pedir("POST", "/api/firmantes/uath", t.admin, ALTA_GERENTE(cedula));
    await esperarConsultivos();
    await barrera.query("COMMIT");
    const rr = await reset;
    assert.equal(rr.status, 200, rr.texto);
    assert.equal(rr.json.tambien_firmante, false, "el reset decidió sin vinculada: el alta aún no existía para él");
    const ra = await alta;
    assert.equal(ra.status, 201, ra.texto);
    assert.equal(await bcrypt.compare(rr.json.credencial_temporal.valor, await hashServidor(sv)), true);
    const nuevo = await uno("SELECT password_hash FROM core.firmante WHERE numero_identificacion = $1", [cedula]);
    assert.equal(await bcrypt.compare(ra.json.credencial_temporal.valor, nuevo.password_hash), true, "el reset no alcanzó a la cuenta creada después");
    assert.equal(await bcrypt.compare(rr.json.credencial_temporal.valor, nuevo.password_hash), false);
  });

  test("cambio de identificación durante la creación masiva: no se crea NINGUNA cuenta (409 reintentable); al reintentar, la cuenta queda pendiente de entrega (01B.4C)", { skip: sinPg }, async () => {
    const sv = await servidorConCuenta("9999999983", "MASIVO CAMBIA CEDULA", { conCuenta: false });
    const cuentasAntes = (await uno("SELECT count(*)::int AS n FROM core.usuario_servidor")).n;
    // La barrera participa en el protocolo (como una edición de servidor):
    // la creación masiva calcula candidatos y hashes y queda esperando el
    // bloqueo global de identificaciones.
    await identificacionesEnBarrera(["9999999983", "9999999984"]);
    const masivo = pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable);
    await esperarConsultivos();
    await barrera.query("UPDATE core.servidor SET numero_identificacion = '9999999984' WHERE id = $1", [sv]);
    await barrera.query("COMMIT");
    const r = await masivo;
    assert.equal(r.status, 409, r.texto);
    assert.equal(r.json?.reintentable, true);
    assert.equal((await uno("SELECT count(*)::int AS n FROM core.usuario_servidor")).n, cuentasAntes, "ninguna cuenta creada");

    const r2 = await pedir("POST", "/api/auth/crear-cuentas-masivo", t.responsable);
    assert.equal(r2.status, 200, r2.texto);
    // 01B.4C (Q-C1): sin credencial entregable; ninguna cédula es credencial.
    const cuenta = await uno("SELECT password_hash, debe_cambiar_password, credencial_expira_en FROM core.usuario_servidor WHERE servidor_id = $1", [sv]);
    assert.equal(await bcrypt.compare("9999999984", cuenta.password_hash), false);
    assert.equal(await bcrypt.compare("9999999983", cuenta.password_hash), false);
    assert.equal(cuenta.debe_cambiar_password, true);
    assert.equal(cuenta.credencial_expira_en, null, "pendiente de entrega");
  });

  test("importación posicional con alta concurrente de un firmante protegido: espera y omite la fila completa (correo del servidor intacto)", { skip: sinPg }, async () => {
    const cedula = "9999999985";
    const sv = await servidorConCuenta(cedula, "POSICIONAL CONCURRENTE", { conCuenta: false });
    const { email } = await uno("SELECT email FROM core.servidor WHERE id = $1", [sv]);
    // Alta concurrente (protocolo completo) de un Gerente con esa cédula, sin confirmar.
    await identificacionesEnBarrera([cedula]);
    await barrera.query(
      `INSERT INTO core.firmante (nombre, numero_identificacion, cargo_id, password_hash, activo)
       SELECT 'GERENTE POSICIONAL FICTICIO', $1, $2, password_hash, true FROM core.firmante WHERE id = $3`,
      [cedula, CARGO.GERENTE, ID.admin.id],
    );
    const XLSX = (await import("xlsx")).default;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["CEDULA", "CORREO INSTITUCIONAL", "FECHA INGRESO"], [cedula, "desvio@sith.test", 44270]]), "H");
    const archivo = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const limite = "----sith-concurrencia";
    const cuerpo = Buffer.concat([
      Buffer.from(`--${limite}\r\nContent-Disposition: form-data; name="file"; filename="f.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      archivo, Buffer.from(`\r\n--${limite}--\r\n`),
    ]);
    const imp = peticion(e.port, {
      method: "POST", path: "/api/distributivo/import-posicional",
      headers: { authorization: `Bearer ${t.responsable}`, "content-type": `multipart/form-data; boundary=${limite}`, "content-length": cuerpo.length },
      body: cuerpo,
    });
    await esperarConsultivos();
    await barrera.query("COMMIT");
    const r = await imp;
    assert.equal(r.status, 200, r.texto);
    assert.equal(r.json.omitidos_por_jerarquia, 1);
    assert.equal((await uno("SELECT email FROM core.servidor WHERE id = $1", [sv])).email, email);
  });

  test("las rutas que crean o cambian identificaciones de servidor participan en el protocolo (alta y edición manual esperan)", { skip: sinPg }, async () => {
    const cuerpo = (cedula) => ({
      numero_identificacion: cedula, nombres: "MANUAL FICTICIO", email: `${cedula}@sith.test`, fecha_ingreso: "2024-01-02",
      canton: "CANTON FICTICIO", regimen_laboral_id: "00000000-0000-4000-8000-00000000a001",
      unidad_organica_id: UNIDAD.LABORATORIO, denominacion_puesto_id: "00000000-0000-4000-8000-00000000a302",
      partida_individual: `PF-${cedula}`,
    });
    await identificacionesEnBarrera(["9999999986"]);
    const alta = pedir("POST", "/api/servidores/manual", t.asistente, cuerpo("9999999986"));
    await esperarConsultivos();
    await barrera.query("COMMIT");
    const ra = await alta;
    assert.equal(ra.status, 201, ra.texto);

    await identificacionesEnBarrera(["9999999987"]);
    const edicion = pedir("PUT", `/api/servidores/manual/${ra.json.servidor_id}`, t.asistente, cuerpo("9999999987"));
    await esperarConsultivos();
    await barrera.query("COMMIT");
    const re = await edicion;
    assert.equal(re.status, 200, re.texto);
    assert.equal((await uno("SELECT numero_identificacion FROM core.servidor WHERE id = $1", [ra.json.servidor_id])).numero_identificacion, "9999999987");
  });

  // ── Fallos inyectados: rollback completo ──────────────────────────────
  async function conFallo(tabla, condicion, fn) {
    await e.sql(`CREATE TRIGGER t_fallo BEFORE INSERT OR UPDATE ON ${tabla} FOR EACH ROW WHEN (${condicion}) EXECUTE FUNCTION public.t_fallo_inyectado()`);
    try { await fn(); } finally { await e.sql(`DROP TRIGGER t_fallo ON ${tabla}`); }
  }

  test("fallo inyectado al propagar el reset a la cuenta vinculada → 500 genérico; la cuenta de servidor tampoco cambia", { skip: sinPg }, async () => {
    const hashSv = await hashServidor(svJefe);
    const f = await firmante(ID.jefeArea.id);
    await conFallo("core.firmante", `NEW.id = '${ID.jefeArea.id}'`, async () => {
      const r = await pedir("PATCH", `/api/servidores/${svJefe}/reset-password`, t.admin);
      assert.equal(r.status, 500);
      assert.doesNotMatch(r.texto, /fallo inyectado/);
    });
    assert.equal(await hashServidor(svJefe), hashSv);
    assert.deepEqual(await firmante(ID.jefeArea.id), f);
  });

  test("fallo inyectado en el movimiento de saldo → el saldo no cambia", { skip: sinPg }, async () => {
    const saldo = await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]);
    await conFallo("core.permiso_movimiento", "true", async () => {
      assert.equal((await pedir("PUT", `/api/permisos/saldos/${saldo.id}`, t.responsable, { horas_totales: 90, horas_usadas: 5 })).status, 500);
      assert.equal((await pedir("POST", "/api/permisos/saldos", t.responsable, { servidor_id: ID.servidor3.servidorId, dias: 1 })).status, 500);
    });
    assert.deepEqual(await uno("SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId]), saldo);
  });

  test("fallo inyectado al asignar la jefatura → tampoco se crea el firmante (alta y asignación atómicas)", { skip: sinPg }, async () => {
    await conFallo("core.unidad_organica", "true", async () => {
      const r = await pedir("POST", "/api/permisos/jefes-firmante", t.responsable, {
        cedula: "9999999972", nombre: "JEFE ATOMICO FICTICIO", unidad_organica_id: UNIDAD.LABORATORIO,
      });
      assert.equal(r.status, 500);
    });
    assert.equal((await e.sql("SELECT 1 FROM core.firmante WHERE numero_identificacion = '9999999972'")).rowCount, 0);
  });
});
