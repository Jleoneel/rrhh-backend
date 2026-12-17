// 01B.4A — Dominio 1: traslado de servidores entre unidades orgánicas
// (A-05, ratificada por el PO el 2026-12-16; cédula completa en el buscador,
// solo para los cargos de A-05). Regresión LEGÍTIMA sobre la aplicación real
// y el PostgreSQL efímero, con identidades y datos ficticios.
//   CA4-T1  ADM, RESP, ASIS, AUX y ANALISTA_TH buscan y trasladan; jefe,
//           Gerente, firmante sin esos cargos y servidor → 403 sin efectos.
//   CA4-T2  La búsqueda devuelve exactamente los campos mínimos, ≤ 20, texto
//           de 5 caracteres o más; sin dados de baja ni sin asignación activa.
//   CA4-T3  Sin ampliación colateral: el ASIS sigue sin cuentas ni jefaturas.
//   CA4-T4  Traslado válido; unidad inactiva, servidor de baja o misma unidad
//           → error controlado sin efectos; concurrencia serializada (una sola
//           asignación activa, nunca 500).
//   CA4-T5  Sesión revocada mientras el traslado espera su bloqueo → 401 sin
//           efectos (revalidación en la transacción, 01B.3).
//   CA4-T7  La cédula no sale hacia cargos no autorizados ni a los registros.
//   Q-D1-1  Concurrencia optimista (ratificada por el PO, 2026-12-16):
//           unidad_origen_id obligatoria; si ya no es la actual → 409
//           TRASLADO_DESACTUALIZADO sin efectos.
import "../../support/aislamiento.js";

import { describe, test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sinPg, conectar } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const ANALISTA = { cedula: "9999999927", id: uid("f107") };
const UNIDAD_INACTIVA = uid("d0a1");
const UNIDAD_DESTINO_2 = uid("d0a2");
const CAMPOS = ["cedula", "nombres", "servidor_id", "unidad_actual_id", "unidad_actual_nombre"];
const BUSQUEDA = "/api/permisos/servidores/busqueda-traslado";
const trasladar = (unidad) => `/api/permisos/unidades-organicas/${unidad}/asignar-servidor`;
const ESPERA_SERVIDOR = "FROM core.servidor WHERE id = $1 FOR UPDATE";
const ESPERA_FIRMANTES = "numero_identificacion = ANY($2::text[])";

describe("01B.4A — Dominio 1: traslados (A-05)", () => {
  let e;
  let barrera;
  let monitor;
  let n = 0;
  const t = {};
  const AUTORIZADOS = ["admin", "responsable", "asistente", "auxiliar", "analista"];
  const DENEGADOS = ["jefeArea", "gerente", "director", "servidor3"];
  const IDENT = { ...ID, analista: ANALISTA };

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    barrera = await conectar(e.bd.nombre);
    monitor = await conectar(e.bd.nombre);
    await e.sql(
      `INSERT INTO core.firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo)
       SELECT $1, 'ANALISTA TH FICTICIO', $2, $3, password_hash, 'analista-th@sith.test', false, true FROM core.firmante WHERE id = $4`,
      [ANALISTA.id, ANALISTA.cedula, CARGO.ANALISTA_TH, ID.asistente.id],
    );
    await e.sql(
      `INSERT INTO core.unidad_organica (id, codigo_legacy, nombre, origen, activo) VALUES
         ($1, 'UO-FA01', 'UNIDAD FICTICIA DESACTIVADA', 'manual', false),
         ($2, 'UO-FA02', 'UNIDAD FICTICIA DESTINO DOS', 'manual', true)`,
      [UNIDAD_INACTIVA, UNIDAD_DESTINO_2],
    );
    for (const k of [...AUTORIZADOS, ...DENEGADOS, "asistente2"]) t[k] = await e.sesion(IDENT[k]);
  });
  after(async () => {
    for (const c of [barrera, monitor]) await c?.end().catch(() => {});
    await e?.cerrar();
  });
  afterEach(async () => {
    if (sinPg) return;
    await barrera.query("ROLLBACK").catch(() => {});
    await e.renovarRevocadas(t, IDENT);
  });

  const pedir = (m, ruta, token, body) => e.pedir(m, ruta, { token, body });
  const uno = async (sql, p) => (await e.sql(sql, p)).rows[0];
  const buscar = (k, q, extra = {}) => pedir("POST", BUSQUEDA, t[k], { q, ...extra });

  /** Servidor ficticio nuevo con asignación ACTIVA en `unidad`. */
  async function servidorEn(unidad, { nombre, activo = true } = {}) {
    n += 1;
    const cedula = `99777${String(n).padStart(5, "0")}`;
    const sv = await uno(
      `INSERT INTO core.servidor (numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'ACTIVO', 'manual', $3, '2021-01-01', 30, $4) RETURNING id`,
      [cedula, nombre ?? `TRASLADO FICTICIO ${String(n).padStart(3, "0")}`, `traslado${n}@sith.test`, activo],
    );
    const pu = await uno(
      `INSERT INTO core.puesto (regimen_laboral_id, partida_individual, estado_puesto, grado, rmu_puesto, unidad_organica_id,
                                denominacion_puesto_id, origen, escala_ocupacional_id, nivel_gestion_id, modalidad_laboral, codigo_modalidad_laboral)
       VALUES ($1, $2, 'OCUPADO', '7', 1000.00, $3, $4, 'manual', $5, $6, 'NOMBRAMIENTO FICTICIO', 'MF-1') RETURNING id`,
      [uid("a001"), `PT-${n}`, unidad, uid("a302"), uid("a101"), uid("a201")],
    );
    await e.sql(`INSERT INTO core.asignacion_puesto (puesto_id, servidor_id, fecha_inicio, estado) VALUES ($1, $2, '2021-01-01', 'ACTIVA')`, [pu.id, sv.id]);
    return { id: sv.id, cedula, origen: unidad, puesto: pu.id, partida: `PT-${n}` };
  }
  /** Cuerpo del traslado con la unidad de origen que vio el cliente (Q-D1-1). */
  const cuerpo = (sv, origen = sv.origen) => ({ servidor_id: sv.id, unidad_origen_id: origen });
  /** Asignaciones del servidor: unidad de la ACTIVA y recuentos. */
  const estado = async (servidorId) =>
    uno(
      `SELECT count(*) FILTER (WHERE ap.estado = 'ACTIVA')::int AS activas,
              count(*) FILTER (WHERE ap.estado = 'CERRADA')::int AS cerradas,
              max(p.unidad_organica_id::text) FILTER (WHERE ap.estado = 'ACTIVA') AS unidad
         FROM core.asignacion_puesto ap JOIN core.puesto p ON p.id = ap.puesto_id WHERE ap.servidor_id = $1`,
      [servidorId],
    );
  /**
   * INT-MASTER-1217 (fix 9ad4f84 de master): el traslado actualiza la unidad sobre el MISMO
   * puesto. La asignación activa sigue en el puesto original, con su partida real, y no se
   * crea ningún puesto ni partida sintética (MANUAL-…).
   */
  async function mismoPuesto(sv, msg = "") {
    const r = await uno(
      `SELECT ap.puesto_id, p.partida_individual, p.codigo_modalidad_laboral,
              (SELECT count(*)::int FROM core.asignacion_puesto x WHERE x.servidor_id = $1) AS asignaciones,
              (SELECT count(*)::int FROM core.puesto q WHERE q.partida_individual LIKE 'MANUAL-%') AS sinteticos
         FROM core.asignacion_puesto ap JOIN core.puesto p ON p.id = ap.puesto_id
        WHERE ap.servidor_id = $1 AND ap.estado = 'ACTIVA'`,
      [sv.id],
    );
    assert.deepEqual(
      r,
      { puesto_id: sv.puesto, partida_individual: sv.partida, codigo_modalidad_laboral: "MF-1", asignaciones: 1, sinteticos: 0 },
      `${msg}: mismo puesto, partida real, sin puestos sintéticos`,
    );
  }
  const jefaturas = () => e.sql(`SELECT id, jefe_id, jefe_superior_id FROM core.unidad_organica ORDER BY id`).then((r) => r.rows);

  async function esperarBloqueadas(fragmento, cuantas = 1) {
    for (let i = 0; i < 2000; i++) {
      const { rows } = await monitor.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND position($1 in query) > 0`,
        [fragmento],
      );
      if (rows[0].n >= cuantas) return;
      await new Promise((r) => setTimeout(r, 2));
    }
    throw new Error(`ninguna sesión llegó a esperar el bloqueo (${fragmento})`);
  }

  // ── CA4-T1 ────────────────────────────────────────────────────────────
  test("CA4-T1: ADM, RESP, ASIS, AUX y ANALISTA_TH buscan y trasladan (la unidad destino conserva su jefatura)", { skip: sinPg }, async () => {
    for (const k of AUTORIZADOS) {
      const sv = await servidorEn(UNIDAD.ENFERMERIA, { nombre: `AUTORIZADO ${k.toUpperCase()} FICTICIO` });
      const b = await buscar(k, `AUTORIZADO ${k.toUpperCase()}`);
      assert.equal(b.status, 200, `${k}: ${b.texto}`);
      assert.deepEqual(b.json.map((x) => x.servidor_id), [sv.id], k);
      const antes = await jefaturas();
      const r = await pedir("POST", trasladar(UNIDAD.LABORATORIO), t[k], cuerpo(sv));
      assert.equal(r.status, 201, `${k}: ${r.texto}`);
      assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.LABORATORIO }, k);
      await mismoPuesto(sv, k);
      assert.deepEqual(await jefaturas(), antes, `${k}: el traslado no toca jefaturas`);
    }
  });

  test("CA4-T1: jefe, Gerente, firmante sin esos cargos y servidor → 403 en la búsqueda y en el traslado, sin efectos ni datos", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA, { nombre: "OBJETIVO DENEGADO FICTICIO" });
    for (const k of DENEGADOS) {
      const b = await buscar(k, "OBJETIVO DENEGADO");
      assert.equal(b.status, 403, `${k}: ${b.texto}`);
      assert.doesNotMatch(b.texto, new RegExp(sv.cedula), `${k}: el 403 no lleva datos`);
      const r = await pedir("POST", trasladar(UNIDAD.LABORATORIO), t[k], cuerpo(sv));
      assert.equal(r.status, 403, `${k}: ${r.texto}`);
    }
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
  });

  // ── CA4-T2 ────────────────────────────────────────────────────────────
  test("CA4-T2: campos EXACTOS (sin cuenta, correo, saldos ni puesto); por nombre o por parte de la cédula; cédula completa", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA, { nombre: "CAMPOS MINIMOS FICTICIO" });
    const porNombre = await buscar("asistente", "campos minimos");
    assert.equal(porNombre.status, 200);
    assert.equal(porNombre.json.length, 1);
    assert.deepEqual(Object.keys(porNombre.json[0]).sort(), CAMPOS);
    assert.deepEqual(porNombre.json[0], {
      servidor_id: sv.id,
      nombres: "CAMPOS MINIMOS FICTICIO",
      cedula: sv.cedula,
      unidad_actual_id: UNIDAD.ENFERMERIA,
      unidad_actual_nombre: "UNIDAD FICTICIA DE ENFERMERIA",
    });
    const porCedula = await buscar("asistente", sv.cedula.slice(3));
    assert.deepEqual(porCedula.json.map((x) => x.servidor_id), [sv.id]);
    for (const prohibido of ["email", "@sith.test", "usuario", "password", "saldo", "rmu", "grado", "regimen", "denominacion"]) {
      assert.ok(!porNombre.texto.toLowerCase().includes(prohibido), `no expone «${prohibido}»`);
    }
  });

  test("CA4-T2: texto de menos de 5 caracteres (o vacío, o no texto) → 400 sin consultar; como máximo 20 resultados", { skip: sinPg }, async () => {
    for (const q of ["", "    ", "abcd", "  abc  ", 12345, null]) {
      const r = await buscar("asistente", q);
      assert.equal(r.status, 400, `${JSON.stringify(q)}: ${r.texto}`);
      assert.ok(!Array.isArray(r.json));
    }
    assert.equal((await buscar("asistente", "x".repeat(101))).status, 400, "texto desmesurado");
    assert.equal((await pedir("POST", BUSQUEDA, t.asistente, { q: "LOTE FICTICIO", unidad_destino: "no-uuid" })).status, 400);
    for (let i = 0; i < 25; i++) await servidorEn(UNIDAD.ENFERMERIA, { nombre: `LOTE FICTICIO ${String(i).padStart(2, "0")}` });
    const r = await buscar("asistente", "LOTE FICTICIO");
    assert.equal(r.status, 200);
    assert.equal(r.json.length, 20);
    assert.equal(r.json[0].nombres, "LOTE FICTICIO 00", "orden estable por nombre");
  });

  test("CA4-T2: sin dados de baja ni servidores sin asignación activa; con unidad_destino, sin quienes ya están en ella; comodines literales", { skip: sinPg }, async () => {
    assert.deepEqual((await buscar("asistente", "FICTICIO DE BAJA")).json, [], "fixture dado de baja");
    assert.deepEqual((await buscar("asistente", "CUENTA INACTIVA")).json, [], "servidor sin asignación activa");
    const baja = await servidorEn(UNIDAD.ENFERMERIA, { nombre: "BAJA CON ASIGNACION FICTICIO", activo: false });
    assert.deepEqual((await buscar("asistente", "BAJA CON ASIGNACION")).json, [], `baja ${baja.id}`);
    const enLab = await servidorEn(UNIDAD.LABORATORIO, { nombre: "DESTINO FILTRO FICTICIO" });
    const enEnf = await servidorEn(UNIDAD.ENFERMERIA, { nombre: "DESTINO FILTRO FICTICIO B" });
    const conDestino = await buscar("asistente", "DESTINO FILTRO", { unidad_destino: UNIDAD.LABORATORIO });
    assert.deepEqual(conDestino.json.map((x) => x.servidor_id), [enEnf.id]);
    const sinDestino = await buscar("asistente", "DESTINO FILTRO");
    assert.deepEqual(sinDestino.json.map((x) => x.servidor_id).sort(), [enLab.id, enEnf.id].sort());
    for (const q of ["%%%%%", "_____", "\\\\\\\\\\"]) {
      assert.deepEqual((await buscar("asistente", q)).json, [], `«${q}» se busca literalmente`);
    }
  });

  // ── CA4-T3 ────────────────────────────────────────────────────────────
  test("CA4-T3: sin ampliación colateral — el ASIS sigue sin cuentas, contraseñas ni jefaturas (403 sin efectos)", { skip: sinPg }, async () => {
    const antes = await jefaturas();
    const fila = await uno(`SELECT id FROM core.usuario_servidor WHERE servidor_id = $1`, [ID.servidor3.servidorId]);
    const operaciones = [
      ["GET", "/api/permisos/usuarios-servidor"],
      ["POST", "/api/permisos/usuarios-servidor", { servidor_id: ID.servidor1.servidorId }],
      ["PUT", `/api/permisos/usuarios-servidor/${fila.id}`, { activo: false }],
      ["POST", `/api/permisos/usuarios-servidor/${fila.id}/revocar-sesiones`],
      ["PATCH", `/api/servidores/${ID.servidor3.servidorId}/reset-password`],
      ["PATCH", `/api/firmantes/${ID.jefeArea.id}/reset-password`],
      ["GET", "/api/permisos/firmantes-disponibles"],
      ["PUT", `/api/permisos/jefes/${UNIDAD.LABORATORIO}`, { jefe_id: ID.asistente.id, jefe_superior_id: null }],
      ["POST", "/api/permisos/jefes-firmante", { nombre: "X", numero_identificacion: "9999999999" }],
      ["POST", "/api/permisos/unidades-organicas", { nombre: "UNIDAD CON JEFE FICTICIA", jefe_id: ID.asistente.id }],
    ];
    for (const k of ["asistente", "auxiliar", "analista"]) {
      for (const [m, ruta, body] of operaciones) {
        const r = await pedir(m, ruta, t[k], body);
        assert.equal(r.status, 403, `${k} ${m} ${ruta}: ${r.status} ${r.texto}`);
      }
    }
    assert.deepEqual(await jefaturas(), antes);
    assert.equal((await uno(`SELECT activo FROM core.usuario_servidor WHERE id = $1`, [fila.id])).activo, true);
  });

  // ── CA4-T4 ────────────────────────────────────────────────────────────
  test("CA4-T4: unidad inactiva o inexistente, servidor de baja o inexistente, misma unidad, identificadores inválidos → error controlado sin efectos", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    const casos = [
      [UNIDAD_INACTIVA, sv.id, 409],
      [uid("dfff"), sv.id, 404],
      ["no-es-uuid", sv.id, 404],
      [UNIDAD.ENFERMERIA, sv.id, 400],
      [UNIDAD.LABORATORIO, uid("5fff"), 404],
      [UNIDAD.LABORATORIO, "no-es-uuid", 404],
      [UNIDAD.LABORATORIO, undefined, 400],
    ];
    for (const [unidad, servidor, esperado] of casos) {
      const r = await pedir("POST", trasladar(unidad), t.asistente, servidor === undefined ? {} : { servidor_id: servidor, unidad_origen_id: UNIDAD.ENFERMERIA });
      assert.equal(r.status, esperado, `${unidad}/${servidor}: ${r.texto}`);
    }
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
    const baja = await servidorEn(UNIDAD.ENFERMERIA, { activo: false });
    const r = await pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente, cuerpo(baja));
    assert.equal(r.status, 409, r.texto);
    assert.deepEqual(await estado(baja.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
    const sinAsignacion = await pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente, { servidor_id: ID.servidorCuentaInactiva.servidorId, unidad_origen_id: UNIDAD.ENFERMERIA });
    assert.equal(sinAsignacion.status, 400, "regla de negocio previa conservada");
  });

  test("CA4-T4 + Q-D1-1: dos traslados concurrentes del mismo servidor se serializan — mismo destino: uno 201 y otro 409 TRASLADO_DESACTUALIZADO; nunca 500 ni dos asignaciones activas", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.servidor WHERE id = $1 FOR UPDATE", [sv.id]);
    const a = pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente, cuerpo(sv));
    const b = pedir("POST", trasladar(UNIDAD.LABORATORIO), t.responsable, cuerpo(sv));
    await esperarBloqueadas(ESPERA_SERVIDOR, 2);
    await barrera.query("ROLLBACK");
    const resp = await Promise.all([a, b]);
    assert.deepEqual(resp.map((r) => r.status).sort(), [201, 409]);
    assert.equal(resp.find((r) => r.status === 409).json?.codigo, "TRASLADO_DESACTUALIZADO");
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.LABORATORIO });
    await mismoPuesto(sv, "concurrencia, mismo destino");
  });

  test("Q-D1-1: destinos distintos en concurrencia con el mismo origen → se aplica uno; el otro, 409 TRASLADO_DESACTUALIZADO sin efectos (una sola asignación activa)", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.servidor WHERE id = $1 FOR UPDATE", [sv.id]);
    const a = pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente, cuerpo(sv));
    const b = pedir("POST", trasladar(UNIDAD_DESTINO_2), t.auxiliar, cuerpo(sv));
    await esperarBloqueadas(ESPERA_SERVIDOR, 2);
    await barrera.query("ROLLBACK");
    const r = await Promise.all([a, b]);
    assert.deepEqual(r.map((x) => x.status).sort(), [201, 409], r.map((x) => x.texto).join(" | "));
    const rechazado = r.find((x) => x.status === 409);
    assert.equal(rechazado.json?.codigo, "TRASLADO_DESACTUALIZADO");
    const final = await estado(sv.id);
    assert.equal(final.activas, 1);
    assert.equal(final.cerradas, 0, "el rechazado no deja efectos");
    const aplicado = r[0].status === 201 ? UNIDAD.LABORATORIO : UNIDAD_DESTINO_2;
    assert.equal(final.unidad, aplicado, "la unidad es la del traslado aplicado, no la del rechazado");
    await mismoPuesto(sv, "concurrencia, destinos distintos");
  });

  test("CA4-T4: la unidad desactivada mientras el traslado espera su bloqueo → 409 sin efectos", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    await barrera.query("BEGIN");
    await barrera.query("UPDATE core.unidad_organica SET activo = false WHERE id = $1", [UNIDAD_DESTINO_2]);
    const r = pedir("POST", trasladar(UNIDAD_DESTINO_2), t.asistente, cuerpo(sv));
    await esperarBloqueadas("FROM core.unidad_organica WHERE id = $1 FOR SHARE");
    await barrera.query("COMMIT");
    try {
      assert.equal((await r).status, 409);
      assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
    } finally {
      await e.sql("UPDATE core.unidad_organica SET activo = true WHERE id = $1", [UNIDAD_DESTINO_2]);
    }
  });

  // ── Q-D1-1: concurrencia optimista ────────────────────────────────────
  test("Q-D1-1: sin unidad_origen_id, o con uno inválido → 400 TRASLADO_ORIGEN_REQUERIDO sin efectos ni bloqueo", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    for (const cuerpoMalo of [{ servidor_id: sv.id }, { servidor_id: sv.id, unidad_origen_id: null }, { servidor_id: sv.id, unidad_origen_id: "no-es-uuid" }, { servidor_id: sv.id, unidad_origen_id: 7 }]) {
      const r = await pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente, cuerpoMalo);
      assert.equal(r.status, 400, r.texto);
      assert.equal(r.json?.codigo, "TRASLADO_ORIGEN_REQUERIDO");
    }
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
  });

  test("Q-D1-1: la unidad de origen enviada ya no es la actual (otro traslado intermedio) → 409 TRASLADO_DESACTUALIZADO sin efectos; con la actual → 201", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    // Primer traslado ENF → LAB con la situación vista.
    assert.equal((await pedir("POST", trasladar(UNIDAD.LABORATORIO), t.responsable, cuerpo(sv))).status, 201);
    // Un segundo usuario con la vista anterior (origen ENF) intenta llevarlo a otra unidad.
    const viejo = await pedir("POST", trasladar(UNIDAD_DESTINO_2), t.asistente, cuerpo(sv));
    assert.equal(viejo.status, 409, viejo.texto);
    assert.equal(viejo.json?.codigo, "TRASLADO_DESACTUALIZADO");
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.LABORATORIO });
    await mismoPuesto(sv, "tras el 409");
    // Un origen que nunca fue el suyo, tampoco.
    const ajeno = await pedir("POST", trasladar(UNIDAD_DESTINO_2), t.asistente, cuerpo(sv, UNIDAD.DIRECCION));
    assert.equal(ajeno.status, 409);
    // Tras volver a consultar (la búsqueda devuelve la unidad actual), procede.
    const b = await buscar("asistente", sv.cedula);
    const fila = b.json.find((x) => x.servidor_id === sv.id);
    assert.equal(fila.unidad_actual_id, UNIDAD.LABORATORIO);
    const nuevo = await pedir("POST", trasladar(UNIDAD_DESTINO_2), t.asistente, cuerpo(sv, fila.unidad_actual_id));
    assert.equal(nuevo.status, 201, nuevo.texto);
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD_DESTINO_2 });
    await mismoPuesto(sv, "segundo traslado");
  });

  // ── CA4-T5 ────────────────────────────────────────────────────────────
  test("CA4-T5: sesión revocada mientras el traslado espera el bloqueo de la cuenta → 401 SESION_REVOCADA sin efectos; control con sesión nueva → 201", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente2.id]);
    const r = pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente2, cuerpo(sv));
    await esperarBloqueadas(ESPERA_FIRMANTES);
    const sid = JSON.parse(Buffer.from(t.asistente2.split(".")[1], "base64url").toString()).sid;
    await e.sql(`UPDATE core.sesion SET revocada_en = now(), motivo_revocacion = 'LOGOUT' WHERE id = $1`, [sid]);
    await barrera.query("ROLLBACK");
    const resp = await r;
    assert.equal(resp.status, 401, resp.texto);
    assert.equal(resp.json?.codigo, "SESION_REVOCADA");
    assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
    const nueva = await e.sesion(ID.asistente2);
    assert.equal((await pedir("POST", trasladar(UNIDAD.LABORATORIO), nueva, cuerpo(sv))).status, 201);
  });

  test("CA4-T5: el cargo del actor cambia (a uno sin traslado) mientras la operación espera el bloqueo de su cuenta → 403 sin efectos", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA);
    const original = (await uno(`SELECT cargo_id FROM core.firmante WHERE id = $1`, [ID.asistente2.id])).cargo_id;
    await barrera.query("BEGIN");
    await barrera.query("SELECT id FROM core.firmante WHERE id = $1 FOR UPDATE", [ID.asistente2.id]);
    const r = pedir("POST", trasladar(UNIDAD.LABORATORIO), t.asistente2, cuerpo(sv));
    await esperarBloqueadas(ESPERA_FIRMANTES);
    // Cambio de cargo sin cambiar la versión de la sesión: lo detecta la
    // revalidación del actor bajo bloqueo, no requireAuth.
    await barrera.query("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, CARGO.JEFE_AREA]);
    await barrera.query("COMMIT");
    try {
      const resp = await r;
      assert.ok([401, 403].includes(resp.status), resp.texto);
      assert.deepEqual(await estado(sv.id), { activas: 1, cerradas: 0, unidad: UNIDAD.ENFERMERIA });
    } finally {
      await e.sql("UPDATE core.firmante SET cargo_id = $2 WHERE id = $1", [ID.asistente2.id, original]);
    }
  });

  // ── CA4-T7 ────────────────────────────────────────────────────────────
  test("CA4-T7: la búsqueda no escribe el texto ni la cédula en los registros, ni siquiera ante un error interno (500 sin datos)", { skip: sinPg }, async () => {
    const sv = await servidorEn(UNIDAD.ENFERMERIA, { nombre: "REGISTRO FICTICIO" });
    const capturado = [];
    const originales = {};
    for (const m of ["log", "info", "warn", "error", "debug"]) {
      originales[m] = console[m];
      console[m] = (...a) => capturado.push(a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
    }
    let ok;
    let fallo;
    try {
      ok = await buscar("asistente", sv.cedula);
      // Error inyectado solo en la consulta de la búsqueda: la autenticación
      // no usa el nombre de la unidad.
      await e.sql(`ALTER TABLE core.unidad_organica RENAME COLUMN nombre TO nombre_renombrado_prueba`);
      try {
        fallo = await buscar("asistente", sv.cedula);
      } finally {
        await e.sql(`ALTER TABLE core.unidad_organica RENAME COLUMN nombre_renombrado_prueba TO nombre`);
      }
    } finally {
      Object.assign(console, originales);
    }
    assert.equal(ok.status, 200);
    assert.equal(fallo.status, 500);
    assert.doesNotMatch(fallo.texto, new RegExp(sv.cedula));
    assert.ok(capturado.length >= 1, "el error interno sí se registra");
    assert.ok(capturado.every((l) => !l.includes(sv.cedula) && !l.includes("REGISTRO FICTICIO")), capturado.join("\n"));
  });
});
