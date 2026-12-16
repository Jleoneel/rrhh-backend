// 01B.4A — Dominio 2 (y tablero del dominio 5): alcance de las Acciones de
// Personal (D-06). Regresión LEGÍTIMA sobre la aplicación real y el
// PostgreSQL efímero, con identidades y datos ficticios. Decisiones del PO
// ratificadas el 2026-12-16:
//   Q-D2-1  Unidad de una acción = unidad del PUESTO registrado en la acción
//           y unidad de la SITUACIÓN PROPUESTA; nunca la asignación actual.
//   Q-D2-2  Participación (P4-04): firmante histórico y titular del cargo del
//           paso VIGENTE; los pasos posteriores no vigentes no dan acceso.
//   Q-D5-1  Tablero del firmante sin jefatura: sus trámites y en los que
//           participa (mismo predicado que el listado).
//   P4-02   Tablero global para ADM, RESP, ASIS y Gerente.
//   P4-05   Ajeno, inexistente o id inválido → la misma 404.
//   CA4-5   Listado, objeto, documentos, firmas y tablero coherentes.
//   CA4-10  Cambio de paso vigente, de cargo o de jefatura → efecto inmediato.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD, ACCION } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
const SIN_JEFATURA = { cedula: "9999999928", id: uid("f108") }; // cargo de jefe, sin jefaturas
const REVISOR = { cedula: "9999999930", id: uid("f110") }; // cargo REVISOR FICTICIO, sin jefaturas
const EX_ELABORADOR = { cedula: "9999999931", id: uid("f111") }; // elaboró una acción; hoy sin cargo UATH
const CARGO_REVISOR = uid("c0a1");
const TIPO = uid("b0a1");
const GERENTE_SERVIDOR = uid("5101"); // servidor con la cédula del Gerente
const PUESTO = { ENF: uid("e0001"), DIR: uid("e0002"), LAB: uid("e0004") };
const UUID_INEXISTENTE = "00000000-0000-4000-8000-0000000fffff";

const A = {
  labBorrador: uid("ad01"), // servidor3, puesto LAB, BORRADOR: paso 1 (ASIS) vigente
  trasladoALab: uid("ad02"), // servidor1, puesto ENF, propuesta LAB; paso 2 (REVISOR) vigente
  dirAutoridad: uid("ad03"), // servidor2, puesto DIR; paso 3 (GERENTE) vigente; REVISOR firmó el 2
  aprobada: uid("ad04"), // servidor2, puesto DIR, APROBADO; firmaron REVISOR y GERENTE
  insubsistente: uid("ad05"), // servidor2, puesto DIR, INSUBSISTENTE con el paso 3 PENDIENTE; REVISOR firmó
  historicaDir: uid("ad06"), // servidor3 (HOY en LAB), puesto y propuesta DIR; elaborada por EX_ELABORADOR
  propiaGerente: uid("ad07"), // GERENTE_SERVIDOR, puesto ENF, BORRADOR
};
const TODAS = Object.values(A);
const ESCENARIO = Object.values(ACCION); // ac01–ac03: DIRECCION/ENFERMERIA, sin firmas

// Visibilidad esperada sobre las acciones de esta prueba.
const ESPERADO = {
  jefeArea: [A.labBorrador, A.trasladoALab], // LAB por puesto y por propuesta; NO historicaDir (asignación actual)
  director: [A.trasladoALab, A.dirAutoridad, A.aprobada, A.insubsistente, A.historicaDir, A.propiaGerente], // DIR y ENF
  gerente: [A.dirAutoridad, A.aprobada, A.propiaGerente], // vigente, histórica, propia; sin unidades
  revisor: [A.trasladoALab, A.dirAutoridad, A.aprobada, A.insubsistente], // vigente e históricas
  sinJefatura: [],
  exElaborador: [A.historicaDir],
};

describe("01B.4A — Dominio 2: alcance de las Acciones de Personal (Q-D2-1, Q-D2-2, Q-D5-1)", () => {
  let e;
  const t = {};
  const IDENT = { ...ID, sinJefatura: SIN_JEFATURA, revisor: REVISOR, exElaborador: EX_ELABORADOR };

  const firmante = (f, nombre, cargo) =>
    e.sql(
      `INSERT INTO core.firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo)
       SELECT $1, $2, $3, $4, password_hash, $5, false, true FROM core.firmante WHERE id = $6`,
      [f.id, nombre, f.cedula, cargo, `f${f.cedula}@sith.test`, ID.jefeArea.id],
    );

  /** firmas: [rol, orden, cargo|null, servidor|null, estado, firmante|null] */
  async function accion(id, { servidor, puesto, estado, propuesta = null, elaborador = null, firmas }) {
    await e.sql(
      `INSERT INTO core.accion_personal (id, tipo_accion_id, servidor_id, puesto_id, motivo, estado, elaborado_por)
       VALUES ($1, $2, $3, $4, 'MOTIVO FICTICIO', $5, $6)`,
      [id, TIPO, servidor, puesto, estado, elaborador],
    );
    if (propuesta) {
      await e.sql(`INSERT INTO core.accion_situacion_propuesta (accion_id, unidad_organica_id) VALUES ($1, $2)`, [id, propuesta]);
    }
    for (const [rol, orden, cargo, sv, est, fir] of firmas) {
      await e.sql(
        `INSERT INTO core.accion_firma (accion_id, rol_firma, orden, cargo_id, servidor_id, estado, firmante_id, firmado_en)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $6 = 'FIRMADO' THEN now() END)`,
        [id, rol, orden, cargo, sv, est, fir],
      );
    }
  }
  const P = "PENDIENTE";
  const F = "FIRMADO";
  const flujo = (servidor, [e1, f1], [e2, f2], [e3, f3]) => [
    ["ELABORA", 1, CARGO.ASISTENTE_UATH, null, e1, f1],
    ["REVISA", 2, CARGO_REVISOR, null, e2, f2],
    ["APRUEBA_AUTORIDAD", 3, CARGO.GERENTE, null, e3, f3],
    ["RECIBIDO", 4, null, servidor, P, null],
  ];

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(`INSERT INTO core.cargo (id, nombre) VALUES ($1, 'REVISOR FICTICIO 4A')`, [CARGO_REVISOR]);
    await e.sql(`INSERT INTO core.tipo_accion (id, nombre, requiere_propuesta) VALUES ($1, 'TIPO FICTICIO 4A', false)`, [TIPO]);
    await firmante(SIN_JEFATURA, "FIRMANTE SIN JEFATURA FICTICIO", CARGO.JEFE_AREA);
    await firmante(REVISOR, "REVISOR FICTICIO", CARGO_REVISOR);
    await firmante(EX_ELABORADOR, "EX ELABORADOR FICTICIO", CARGO.JEFE_AREA);
    await e.sql(
      `INSERT INTO core.servidor (id, numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'GERENTE COMO SERVIDOR FICTICIO', 'ACTIVO', 'manual', 'gerente-servidor@sith.test', '2018-01-02', 30, true)`,
      [GERENTE_SERVIDOR, ID.gerente.cedula],
    );
    const s1 = ID.servidor1.servidorId;
    const s2 = ID.servidor2.servidorId;
    const s3 = ID.servidor3.servidorId;
    const asis = ID.asistente.id;
    await accion(A.labBorrador, { servidor: s3, puesto: PUESTO.LAB, estado: "BORRADOR", elaborador: asis, firmas: flujo(s3, [P], [P], [P]) });
    await accion(A.trasladoALab, {
      servidor: s1, puesto: PUESTO.ENF, estado: "EN_FIRMA", propuesta: UNIDAD.LABORATORIO, elaborador: asis,
      firmas: flujo(s1, [F, asis], [P], [P]),
    });
    await accion(A.dirAutoridad, { servidor: s2, puesto: PUESTO.DIR, estado: "EN_FIRMA", firmas: flujo(s2, [F, asis], [F, REVISOR.id], [P]) });
    await accion(A.aprobada, { servidor: s2, puesto: PUESTO.DIR, estado: "APROBADO", firmas: flujo(s2, [F, asis], [F, REVISOR.id], [F, ID.gerente.id]) });
    await accion(A.insubsistente, { servidor: s2, puesto: PUESTO.DIR, estado: "INSUBSISTENTE", firmas: flujo(s2, [F, asis], [F, REVISOR.id], [P]) });
    await accion(A.historicaDir, {
      servidor: s3, puesto: PUESTO.DIR, estado: "APROBADO", propuesta: UNIDAD.DIRECCION, elaborador: EX_ELABORADOR.id,
      firmas: flujo(s3, [F, asis], [F, ID.responsable.id], [F, ID.admin.id]),
    });
    await accion(A.propiaGerente, { servidor: GERENTE_SERVIDOR, puesto: PUESTO.ENF, estado: "BORRADOR", elaborador: asis, firmas: flujo(GERENTE_SERVIDOR, [P], [P], [P]) });

    for (const k of ["admin", "asistente", "auxiliar", "responsable", "jefeArea", "director", "gerente", "sinJefatura", "revisor", "exElaborador", "servidor1", "servidor3"]) {
      t[k] = await e.sesion(IDENT[k]);
    }
  });
  after(async () => { await e?.cerrar(); });

  const pedir = (method, ruta, token, body) => e.pedir(method, ruta, { token, body });
  const ordenar = (xs) => [...xs].sort();
  const listado = async (k, query = "") => {
    const r = await pedir("GET", `/api/acciones${query}`, t[k]);
    assert.equal(r.status, 200, `${k}: ${r.texto}`);
    return r.json.map((x) => x.id);
  };
  const deEstaPrueba = (ids) => ordenar(ids.filter((x) => TODAS.includes(x)));

  // ── Listado ─────────────────────────────────────────────────────────────
  test("listado: ADM, RESP, ASIS y equivalentes ven TODAS (global, P4-01)", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable", "asistente", "auxiliar"]) {
      const ids = await listado(k);
      assert.deepEqual(deEstaPrueba(ids), ordenar(TODAS), k);
      for (const x of ESCENARIO) assert.ok(ids.includes(x), `${k}: ${x}`);
    }
  });

  test("listado: jefe, Gerente, revisor, firmante sin jefatura y ex elaborador ven EXACTAMENTE su alcance (contenido, no solo el código)", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "gerente", "revisor", "sinJefatura", "exElaborador"]) {
      assert.deepEqual(ordenar(await listado(k)), ordenar(ESPERADO[k]), k);
    }
    // El director ve además las acciones del escenario de sus unidades (DIRECCION y ENFERMERIA).
    const dir = await listado("director");
    assert.deepEqual(deEstaPrueba(dir), ordenar(ESPERADO.director));
    for (const x of ESCENARIO) assert.ok(dir.includes(x), x);
  });

  test("Q-D2-1: la unidad es la del PUESTO de la acción o la de su PROPUESTA; la asignación actual del servidor no cuenta", { skip: sinPg }, async () => {
    const jefe = await listado("jefeArea");
    assert.ok(jefe.includes(A.labBorrador), "puesto en LABORATORIO");
    assert.ok(jefe.includes(A.trasladoALab), "propuesta en LABORATORIO (el puesto es de ENFERMERIA)");
    assert.ok(!jefe.includes(A.historicaDir), "servidor3 está HOY en LABORATORIO, pero la acción es de DIRECCION");
    const dir = await listado("director");
    assert.ok(dir.includes(A.historicaDir), "documento histórico de DIRECCION: lo ve su jefe");
    assert.ok(dir.includes(A.trasladoALab), "puesto en ENFERMERIA");
    assert.ok(!dir.includes(A.labBorrador));
    // Jefe superior de LABORATORIO que es el Gerente: no suma unidades (§2.1).
    assert.ok(!(await listado("gerente")).includes(A.labBorrador));
  });

  test("Q-D2-2: el titular del paso VIGENTE participa; los de pasos posteriores no; los históricos conservan el acceso; INSUBSISTENTE sin paso vigente", { skip: sinPg }, async () => {
    const ger = await listado("gerente");
    assert.ok(ger.includes(A.dirAutoridad), "paso 3 vigente: el Gerente participa");
    assert.ok(!ger.includes(A.trasladoALab), "paso 3 PENDIENTE pero no vigente (vigente: 2)");
    assert.ok(!ger.includes(A.labBorrador), "paso 3 PENDIENTE pero no vigente (vigente: 1)");
    assert.ok(ger.includes(A.aprobada), "firmó el paso 3: histórico");
    assert.ok(!ger.includes(A.insubsistente), "insubsistente: el flujo terminó y no firmó");
    const rev = await listado("revisor");
    assert.ok(rev.includes(A.trasladoALab), "paso 2 vigente");
    assert.ok(!rev.includes(A.labBorrador), "paso 2 aún no vigente");
    for (const x of [A.dirAutoridad, A.aprobada, A.insubsistente]) assert.ok(rev.includes(x), `histórico ${x}`);
  });

  test("listado con filtros: el alcance se combina con estado y búsqueda (parámetros coherentes)", { skip: sinPg }, async () => {
    assert.deepEqual(await listado("jefeArea", "?estado=BORRADOR&busqueda=FICTICIO%20TRES"), [A.labBorrador]);
    assert.deepEqual(ordenar(await listado("revisor", "?estado=EN_FIRMA")), ordenar([A.trasladoALab, A.dirAutoridad]));
    assert.deepEqual(await listado("gerente", "?estado=INSUBSISTENTE"), []);
    assert.deepEqual(await listado("gerente", `?cedula=${ID.gerente.cedula}`), [A.propiaGerente]);
  });

  // ── Objeto, documentos y firmas (misma regla; P4-05) ─────────────────────
  const RUTAS_LECTURA = (id) => [
    `/api/acciones/${id}`,
    `/api/acciones/${id}/propuesta`,
    `/api/acciones/${id}/firma-pendiente`,
    `/api/acciones/${id}/anexos`,
    `/api/firmas/acciones/${id}`,
    `/api/firmas/acciones/${id}/pendiente`,
  ];

  test("CA4-5: lo que figura en el listado se abre (detalle, propuesta, firma pendiente, anexos y firmas) y lo que no, da la MISMA 404 que lo inexistente", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "director", "gerente", "revisor", "sinJefatura", "exElaborador"]) {
      const visibles = new Set(await listado(k));
      for (const id of TODAS) {
        for (const ruta of RUTAS_LECTURA(id)) {
          const r = await pedir("GET", ruta, t[k]);
          if (visibles.has(id)) {
            assert.equal(r.status, 200, `${k} ${ruta}: ${r.texto.slice(0, 120)}`);
          } else {
            const inexistente = await pedir("GET", ruta.replace(id, UUID_INEXISTENTE), t[k]);
            assert.equal(r.status, 404, `${k} ${ruta}`);
            assert.deepEqual(r.json, inexistente.json, `${k} ${ruta}`);
          }
        }
        if (!visibles.has(id)) {
          // PDF y descarga de anexos: mismo 404 antes de generar o leer nada.
          for (const ruta of [`/api/acciones/${id}/pdf`, `/api/acciones/${id}/anexos/${UUID_INEXISTENTE}/descargar`]) {
            const r = await pedir("GET", ruta, t[k]);
            assert.equal(r.status, 404, `${k} ${ruta}`);
            assert.deepEqual(r.json, { message: "Acción no encontrada" });
          }
        }
      }
    }
  });

  test("detalle: el contenido de una acción visible llega completo; la ajena no revela datos del servidor", { skip: sinPg }, async () => {
    const r = await pedir("GET", `/api/acciones/${A.trasladoALab}`, t.jefeArea);
    assert.equal(r.status, 200);
    assert.equal(r.json.accion.id, A.trasladoALab);
    assert.equal(r.json.accion.cedula, ID.servidor1.cedula);
    const ajena = await pedir("GET", `/api/acciones/${A.dirAutoridad}`, t.jefeArea);
    assert.equal(ajena.status, 404);
    assert.ok(!ajena.texto.includes(ID.servidor2.cedula));
  });

  test("servidor: solo sus acciones (sin cambios); el listado de firmantes le sigue cerrado (403)", { skip: sinPg }, async () => {
    assert.equal((await pedir("GET", `/api/acciones/${A.labBorrador}`, t.servidor3)).status, 200);
    assert.equal((await pedir("GET", `/api/acciones/${A.historicaDir}`, t.servidor3)).status, 200);
    assert.equal((await pedir("GET", `/api/acciones/${A.trasladoALab}`, t.servidor3)).status, 404);
    assert.equal((await pedir("GET", `/api/acciones/${A.trasladoALab}`, t.servidor1)).status, 200);
    assert.equal((await pedir("GET", "/api/acciones", t.servidor3)).status, 403);
  });

  // ── Tablero (P4-02, Q-D5-1) ─────────────────────────────────────────────
  const tablero = async (k) => {
    const r = await pedir("GET", "/api/dashboard/acciones-resumen", t[k]);
    assert.equal(r.status, 200, `${k}: ${r.texto}`);
    return Object.fromEntries(Object.entries(r.json).map(([c, v]) => [c, Number(v)]));
  };
  const resumenDe = async (ids) => {
    const { rows } = await e.sql(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE estado = 'BORRADOR')::int AS borrador,
              count(*) FILTER (WHERE estado = 'EN_FIRMA')::int AS en_revision,
              count(*) FILTER (WHERE estado = 'APROBADO')::int AS aprobadas,
              count(*) FILTER (WHERE estado = 'INSUBSISTENTE')::int AS rechazadas
         FROM core.accion_personal WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return rows[0];
  };

  test("tablero: ADM, RESP, ASIS y Gerente → indicadores globales (P4-02)", { skip: sinPg }, async () => {
    const { rows } = await e.sql(`SELECT array_agg(id) AS ids FROM core.accion_personal`);
    const global = await resumenDe(rows[0].ids);
    for (const k of ["admin", "responsable", "asistente", "gerente"]) assert.deepEqual(await tablero(k), global, k);
  });

  test("Q-D5-1 y jefes: los indicadores cuentan EXACTAMENTE las acciones de su listado (sus trámites, participación y, el jefe, sus unidades)", { skip: sinPg }, async () => {
    for (const k of ["jefeArea", "director", "revisor", "sinJefatura", "exElaborador"]) {
      assert.deepEqual(await tablero(k), await resumenDe(await listado(k)), k);
    }
    assert.deepEqual(await tablero("sinJefatura"), { total: 0, borrador: 0, en_revision: 0, aprobadas: 0, rechazadas: 0 });
    assert.equal((await tablero("revisor")).total, ESPERADO.revisor.length);
  });

  // ── CA4-10: sin caché ───────────────────────────────────────────────────
  test("CA4-10: al firmarse el paso vigente, el siguiente titular gana el acceso y quien firmó lo conserva (petición siguiente)", { skip: sinPg }, async () => {
    const id = uid("ad08");
    const s1 = ID.servidor1.servidorId;
    await accion(id, { servidor: s1, puesto: PUESTO.ENF, estado: "EN_FIRMA", firmas: flujo(s1, [F, ID.asistente.id], [P], [P]) });
    assert.ok((await listado("revisor")).includes(id));
    assert.ok(!(await listado("gerente")).includes(id));
    assert.equal((await pedir("GET", `/api/acciones/${id}`, t.gerente)).status, 404);
    await e.sql(
      `UPDATE core.accion_firma SET estado = 'FIRMADO', firmante_id = $2, firmado_en = now() WHERE accion_id = $1 AND orden = 2`,
      [id, REVISOR.id],
    );
    assert.ok((await listado("gerente")).includes(id), "paso 3 ahora vigente");
    assert.equal((await pedir("GET", `/api/acciones/${id}`, t.gerente)).status, 200);
    assert.ok((await listado("revisor")).includes(id), "firmante histórico");
  });

  test("CA4-10: un cambio de cargo retira el acceso del paso vigente (no el histórico); un cambio de jefatura cambia las unidades", { skip: sinPg }, async () => {
    try {
      await e.sql(`UPDATE core.firmante SET cargo_id = $2 WHERE id = $1`, [REVISOR.id, CARGO.JEFE_AREA]);
      t.revisor = await e.sesion(REVISOR);
      const rev = await listado("revisor");
      assert.ok(!rev.includes(A.trasladoALab), "ya no es titular del cargo del paso vigente");
      for (const x of [A.dirAutoridad, A.aprobada, A.insubsistente]) assert.ok(rev.includes(x), `histórico ${x}`);
    } finally {
      await e.sql(`UPDATE core.firmante SET cargo_id = $2 WHERE id = $1`, [REVISOR.id, CARGO_REVISOR]);
      t.revisor = await e.sesion(REVISOR);
    }
    try {
      await e.sql(`UPDATE core.unidad_organica SET jefe_id = $2 WHERE id = $1`, [UNIDAD.LABORATORIO, SIN_JEFATURA.id]);
      assert.deepEqual(ordenar(await listado("sinJefatura")), ordenar([A.labBorrador, A.trasladoALab]));
      assert.deepEqual(await listado("jefeArea"), []);
      assert.equal((await pedir("GET", `/api/acciones/${A.labBorrador}`, t.jefeArea)).status, 404);
    } finally {
      await e.sql(`UPDATE core.unidad_organica SET jefe_id = $2 WHERE id = $1`, [UNIDAD.LABORATORIO, ID.jefeArea.id]);
    }
    assert.deepEqual(ordenar(await listado("jefeArea")), ordenar(ESPERADO.jefeArea));
  });
});
