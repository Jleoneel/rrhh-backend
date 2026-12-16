// 01B.4A — Dominios 2 a 5: alcance de la información por cargo (D-06).
// Regresión LEGÍTIMA sobre la aplicación real y el PostgreSQL efímero, con
// identidades y datos ficticios. Solo reglas RATIFICADAS por el PO:
//   P4-01  Saldos ajenos: los consultan ADM, RESP, ASIS y equivalentes.
//   P4-02  Distributivo y cronograma: lectura global ADM, RESP, ASIS y Gerente;
//          jefe, sus unidades; tablero: los servidores no tienen acceso.
//   P4-03  Unidades del jefe: jefe_id o jefe_superior_id, sin subunidades.
//   P4-05  Recurso ajeno, inexistente o identificador inválido → misma 404.
//   CA4-5  El recuento, el resumen y la página usan el mismo predicado.
//   CA4-10 Un cambio de jefatura surte efecto en la petición siguiente.
// Las decisiones ratificadas el 2026-12-16 se prueban aparte: Q-D2-1, Q-D2-2
// y Q-D5-1 en regresion/alcance-acciones; Q-D5-2 en regresion/duplicados;
// Q-D1-1 en regresion/traslados. B-01 (alcance operativo frente a documental en
// el reporte, la descarga y el ZIP de vacaciones) en regresion/vacaciones-documental.
import "../../support/aislamiento.js";

import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sinPg } from "../../support/bd.js";
import { iniciarEscenario, ID, CARGO, UNIDAD, ACCION } from "../../support/escenario-auth.js";

const uid = (s) => `00000000-0000-4000-8000-${s.padStart(12, "0")}`;
// Firmante con cargo de jefe pero sin ninguna jefatura asignada.
const SIN_JEFATURA = { cedula: "9999999928", id: uid("f108") };
// Servidor con la MISMA cédula que el Gerente (sus solicitudes «propias»).
const GERENTE_SERVIDOR = uid("5101");
const UUID_INEXISTENTE = "00000000-0000-4000-8000-0000000fffff";

describe("01B.4A — Dominios 2 a 5: alcance de la información (D-06)", () => {
  let e;
  const t = {};
  const IDENT = { ...ID, sinJefatura: SIN_JEFATURA };
  const P = {}; // permisos ficticios por clave
  const V = {}; // vacaciones ficticias por clave

  before(async () => {
    if (sinPg) return;
    e = await iniciarEscenario();
    await e.sql(
      `INSERT INTO core.firmante (id, nombre, numero_identificacion, cargo_id, password_hash, email, debe_cambiar_password, activo)
       SELECT $1, 'FIRMANTE SIN JEFATURA FICTICIO', $2, $3, password_hash, 'sinjefatura@sith.test', false, true
         FROM core.firmante WHERE id = $4`,
      [SIN_JEFATURA.id, SIN_JEFATURA.cedula, CARGO.JEFE_AREA, ID.jefeArea.id],
    );
    await e.sql(
      `INSERT INTO core.servidor (id, numero_identificacion, nombres, estado_servidor, origen, email, fecha_ingreso, dias_vacacion_anual, activo)
       VALUES ($1, $2, 'GERENTE COMO SERVIDOR FICTICIO', 'ACTIVO', 'manual', 'gerente-servidor@sith.test', '2018-01-02', 30, true)`,
      [GERENTE_SERVIDOR, ID.gerente.cedula],
    );
    const permiso = async (clave, servidor, unidad, jefe) => {
      const { rows } = await e.sql(
        `INSERT INTO core.permiso_solicitud (servidor_id, permiso_tipo_id, unidad_organica_id, fecha, hora_salida, hora_regreso,
                                             horas_solicitadas, motivo, estado, jefe_firmante_id)
         SELECT $1, permiso_tipo_id, $2, '2026-04-01', hora_salida, hora_regreso, horas_solicitadas, 'MOTIVO FICTICIO',
                'APROBADO', $3
           FROM core.permiso_solicitud LIMIT 1
         RETURNING id`,
        [servidor, unidad, jefe],
      );
      P[clave] = rows[0].id;
    };
    P.servidor1 = (await e.sql("SELECT id FROM core.permiso_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId])).rows[0].id;
    await permiso("servidor3", ID.servidor3.servidorId, UNIDAD.LABORATORIO, ID.jefeArea.id);
    // Asignada al Gerente para responder, en una unidad que NO es suya.
    await permiso("asignadaGerente", ID.servidor2.servidorId, UNIDAD.DIRECCION, ID.gerente.id);
    // Propia del Gerente (como servidor), en una unidad ajena y con otro jefe.
    await permiso("propiaGerente", GERENTE_SERVIDOR, UNIDAD.ENFERMERIA, ID.director.id);
    // Asignada al jefe de LABORATORIO para responder, fuera de su unidad (participación).
    await permiso("asignadaJefeArea", ID.servidor2.servidorId, UNIDAD.DIRECCION, ID.jefeArea.id);

    V.servidor1 = (await e.sql("SELECT id FROM core.vacacion_solicitud WHERE servidor_id = $1", [ID.servidor1.servidorId])).rows[0].id;
    V.servidor3 = (await e.sql(
      `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado, jefe_firmante_id, gerente_id)
       VALUES ($1, 'VACACION_PROGRAMADA', '2026-09-07', '2026-09-11', 5, 'PENDIENTE_GERENTE', $2, $3) RETURNING id`,
      [ID.servidor3.servidorId, ID.jefeArea.id, ID.gerente.id],
    )).rows[0].id;

    for (const k of ["admin", "asistente", "auxiliar", "responsable", "jefeArea", "director", "gerente", "sinJefatura", "servidor1", "servidor2", "servidor3"]) {
      t[k] = await e.sesion(IDENT[k]);
    }
  });
  after(async () => { await e?.cerrar(); });

  const pedir = (method, ruta, token, body) => e.pedir(method, ruta, { token, body });
  const status = async (...a) => (await pedir(...a)).status;
  const nombres = (lista, campo) => lista.map((x) => x[campo]).sort();

  // ── Dominio 2: acciones de personal (P4-05) ─────────────────────────────
  test("D2 P4-05: acción ajena, inexistente o id inválido → la misma 404 (detalle, propuesta, PDF, firma pendiente y anexos)", { skip: sinPg }, async () => {
    const SUFIJOS = ["", "/propuesta", "/pdf", "/firma-pendiente", "/anexos", `/anexos/${UUID_INEXISTENTE}/descargar`];
    for (const sufijo of SUFIJOS) {
      const ajena = await pedir("GET", `/api/acciones/${ACCION.borradorServidor2}${sufijo}`, t.servidor1);
      const inexistente = await pedir("GET", `/api/acciones/${UUID_INEXISTENTE}${sufijo}`, t.servidor1);
      const invalida = await pedir("GET", `/api/acciones/no-es-un-uuid${sufijo}`, t.servidor1);
      for (const r of [ajena, inexistente, invalida]) assert.equal(r.status, 404, `${sufijo}: ${r.texto.slice(0, 80)}`);
      assert.deepEqual(ajena.json, inexistente.json);
      assert.deepEqual(invalida.json, inexistente.json);
    }
    // Sin ampliación: el dueño y el personal UATH siguen viéndola.
    assert.equal(await status("GET", `/api/acciones/${ACCION.borradorServidor2}`, t.servidor2), 200);
    assert.equal(await status("GET", `/api/acciones/${ACCION.borradorServidor2}`, t.asistente), 200);
  });

  // ── Dominio 3: saldos (P4-01) ───────────────────────────────────────────
  test("D3 P4-01: ADM, RESP, ASIS y equivalentes consultan saldos ajenos; jefes, Gerente y servidores 403", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable", "asistente", "auxiliar"]) {
      const r = await pedir("GET", "/api/permisos/saldos", t[k]);
      assert.equal(r.status, 200, k);
      assert.ok(Array.isArray(r.json) && r.json.length >= 3, k);
    }
    for (const k of ["jefeArea", "director", "gerente", "sinJefatura", "servidor1"]) {
      const r = await pedir("GET", "/api/permisos/saldos", t[k]);
      assert.equal(r.status, 403, k);
      assert.ok(!r.texto.includes("9999999911"), `${k}: sin datos en la denegación`);
    }
  });

  test("D3 P4-01: la consulta no concede administración (ASIS sigue sin alta ni corrección de saldos)", { skip: sinPg }, async () => {
    const saldo = (await e.sql("SELECT id, horas_totales FROM core.saldo_permiso WHERE servidor_id = $1", [ID.servidor3.servidorId])).rows[0];
    assert.equal(await status("PUT", `/api/permisos/saldos/${saldo.id}`, t.asistente, { horas_totales: 1 }), 403);
    const despues = (await e.sql("SELECT horas_totales FROM core.saldo_permiso WHERE id = $1", [saldo.id])).rows[0];
    assert.equal(String(despues.horas_totales), String(saldo.horas_totales));
  });

  // ── Dominio 3: reporte de permisos (D-06, P4-03, CA4-5) ─────────────────
  const reportePermisos = async (token, extra = "") => {
    const r = await pedir("GET", `/api/permisos/reporte?todos=true&limit=100${extra}`, token);
    assert.equal(r.status, 200, r.texto.slice(0, 120));
    const ids = r.json.data.map((x) => x.id).sort();
    // CA4-5: el recuento y el resumen aplican el mismo predicado que la página.
    assert.equal(r.json.total, r.json.data.length);
    const resumen = Array.isArray(r.json.resumen)
      ? r.json.resumen.reduce((a, x) => a + Number(x.n ?? x.total ?? 0), 0)
      : Object.values(r.json.resumen ?? {}).reduce((a, x) => a + (Number(x) || 0), 0);
    assert.equal(resumen, r.json.total, `resumen incoherente: ${JSON.stringify(r.json.resumen)}`);
    return ids;
  };
  const ordenar = (...ids) => ids.sort();

  test("D3 reporte de permisos: global para ADM, RESP y ASIS", { skip: sinPg }, async () => {
    const todos = ordenar(P.servidor1, P.servidor3, P.asignadaGerente, P.propiaGerente, P.asignadaJefeArea);
    for (const k of ["admin", "responsable", "asistente", "auxiliar"]) assert.deepEqual(await reportePermisos(t[k]), todos, k);
  });

  test("D3 reporte de permisos: jefe → sus unidades (jefe_id o jefe_superior_id, sin subunidades) y su participación", { skip: sinPg }, async () => {
    // director: jefe de DIRECCION y ENFERMERIA; LABORATORIO es subunidad de DIRECCION y NO se hereda.
    assert.deepEqual(await reportePermisos(t.director), ordenar(P.servidor1, P.asignadaGerente, P.propiaGerente, P.asignadaJefeArea));
    // jefeArea: su unidad (servidor3) y la asignada a él en DIRECCION (participación).
    assert.deepEqual(await reportePermisos(t.jefeArea), ordenar(P.servidor3, P.asignadaJefeArea));
    // Un filtro por unidad ajena no amplía el alcance.
    assert.deepEqual(await reportePermisos(t.jefeArea, `&unidad_organica_id=${UNIDAD.ENFERMERIA}`), []);
  });

  test("D3 reporte de permisos: Gerente → solo propias y en las que participa; sin unidades aunque sea jefe superior", { skip: sinPg }, async () => {
    // El Gerente es jefe superior de LABORATORIO, pero no ve servidor3 (asignada al jefeArea).
    assert.deepEqual(await reportePermisos(t.gerente), ordenar(P.asignadaGerente, P.propiaGerente));
  });

  test("D3 reporte de permisos: firmante sin jefatura → vacío (recuento 0), sin 500", { skip: sinPg }, async () => {
    assert.deepEqual(await reportePermisos(t.sinJefatura), []);
    assert.equal(await status("GET", "/api/permisos/reporte", t.servidor1), 403);
  });

  test("D3 CA4-10: un cambio de jefatura surte efecto en la petición siguiente (sin caché)", { skip: sinPg }, async () => {
    await e.sql("UPDATE core.unidad_organica SET jefe_id = $1 WHERE id = $2", [SIN_JEFATURA.id, UNIDAD.LABORATORIO]);
    try {
      assert.deepEqual(await reportePermisos(t.sinJefatura), [P.servidor3]);
      // jefeArea pierde la unidad, pero conserva lo que tiene asignado
      // (participación: servidor3 y la asignada en DIRECCION).
      assert.deepEqual(await reportePermisos(t.jefeArea), ordenar(P.servidor3, P.asignadaJefeArea));
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_id = $1 WHERE id = $2", [ID.jefeArea.id, UNIDAD.LABORATORIO]);
    }
    assert.deepEqual(await reportePermisos(t.sinJefatura), []);
    assert.deepEqual(await reportePermisos(t.jefeArea), ordenar(P.servidor3, P.asignadaJefeArea));
  });

  test("D3 P4-03: figurar solo como jefe superior también da la unidad (permisos y distributivo)", { skip: sinPg }, async () => {
    await e.sql("UPDATE core.unidad_organica SET jefe_superior_id = $1 WHERE id = $2", [SIN_JEFATURA.id, UNIDAD.LABORATORIO]);
    try {
      assert.deepEqual(await reportePermisos(t.sinJefatura), [P.servidor3]);
      const r = await pedir("GET", "/api/permisos/jefes", t.sinJefatura);
      assert.deepEqual(nombres(r.json, "id"), [UNIDAD.LABORATORIO]);
    } finally {
      await e.sql("UPDATE core.unidad_organica SET jefe_superior_id = $1 WHERE id = $2", [ID.gerente.id, UNIDAD.LABORATORIO]);
    }
  });

  // ── Dominio 4: vacaciones ───────────────────────────────────────────────
  const reporteVacaciones = async (token) => {
    const r = await pedir("GET", "/api/permisos/reporte-vacaciones?todos=true&limit=100", token);
    assert.equal(r.status, 200, r.texto.slice(0, 120));
    assert.equal(r.json.total, r.json.data.length);
    return r.json.data.map((x) => x.id).sort((a, b) => a - b);
  };
  const vac = (...ids) => ids.sort((a, b) => a - b);

  test("D4 reporte de vacaciones: global ADM, RESP y ASIS; jefe, sus unidades y su participación", { skip: sinPg }, async () => {
    for (const k of ["admin", "responsable", "asistente"]) assert.deepEqual(await reporteVacaciones(t[k]), vac(V.servidor1, V.servidor3), k);
    assert.deepEqual(await reporteVacaciones(t.director), [V.servidor1]);
    assert.deepEqual(await reporteVacaciones(t.jefeArea), [V.servidor3]);
    assert.deepEqual(await reporteVacaciones(t.sinJefatura), []);
  });

  test("D4 reporte de vacaciones: Gerente → solo propias y aquellas en que participa (no por unidades)", { skip: sinPg }, async () => {
    assert.deepEqual(await reporteVacaciones(t.gerente), [V.servidor3]);
    await e.sql("UPDATE core.vacacion_solicitud SET gerente_id = NULL WHERE id = $1", [V.servidor3]);
    try {
      // Sin participación ya no la ve, aunque sea jefe superior de LABORATORIO.
      assert.deepEqual(await reporteVacaciones(t.gerente), []);
    } finally {
      await e.sql("UPDATE core.vacacion_solicitud SET gerente_id = $1 WHERE id = $2", [ID.gerente.id, V.servidor3]);
    }
  });

  test("D4 ZIP del reporte: mismo alcance que el listado (fuera de alcance → sin solicitudes)", { skip: sinPg }, async () => {
    assert.equal(await status("GET", "/api/permisos/reporte-vacaciones/zip?todos=true", t.sinJefatura), 404);
    assert.equal(await status("GET", `/api/permisos/reporte-vacaciones/zip?todos=true&unidad_organica_id=${UNIDAD.ENFERMERIA}`, t.jefeArea), 404);
  });

  test("D4 P4-05: PDF y archivos de una vacación ajena, inexistente o id inválido → la misma 404", { skip: sinPg }, async () => {
    const casos = [
      [t.servidor2, V.servidor1],
      [t.jefeArea, V.servidor1],
      [t.sinJefatura, V.servidor3],
      [t.servidor1, 987654321],
      [t.servidor1, "no-valido"],
      [t.servidor1, "99999999999999"],
    ];
    let referencia;
    for (const [token, id] of casos) {
      for (const ruta of [`/api/permisos/${id}/pdf-vacacion`, `/api/permisos/${id}/descargar-vacacion/jefe`]) {
        const r = await pedir("GET", ruta, token);
        assert.equal(r.status, 404, `${ruta}: ${r.texto.slice(0, 80)}`);
        referencia ??= r.json;
        assert.deepEqual(r.json, referencia);
      }
    }
  });

  test("D4 P4-05: el cronograma global del Gerente NO concede PDF ajenos; su participación sí", { skip: sinPg }, async () => {
    assert.equal(await status("GET", `/api/permisos/${V.servidor1}/pdf-vacacion`, t.gerente), 404);
    // Participa (gerente_id): pasa el control de acceso y llega a la búsqueda del archivo.
    const participa = await pedir("GET", `/api/permisos/${V.servidor3}/descargar-vacacion/jefe`, t.gerente);
    assert.equal(participa.status, 404);
    assert.match(participa.json.message, /Archivo no encontrado/);
    // El dueño y UATH siguen pasando el control de acceso (archivo inexistente → 404 «Archivo no encontrado»).
    for (const token of [t.servidor1, t.asistente, t.director]) {
      const r = await pedir("GET", `/api/permisos/${V.servidor1}/descargar-vacacion/jefe`, token);
      assert.equal(r.status, 404);
      assert.match(r.json.message, /Archivo no encontrado/);
    }
  });

  // Q-D4-1 (ratificada por el PO, 2026-12-16): participación COMPLETA del
  // Gerente (jefe_firmante_id, gerente_id o uath_id), coherente entre el
  // listado y los documentos.
  const accesoDocumento = async (token, id) => {
    const r = await pedir("GET", `/api/permisos/${id}/descargar-vacacion/jefe`, token);
    assert.equal(r.status, 404, r.texto.slice(0, 80));
    // «Archivo no encontrado» = pasó el control de acceso; «Solicitud no encontrada» = fuera de alcance.
    return /Archivo no encontrado/.test(r.json.message);
  };

  test("Q-D4-1: el Gerente participa por cualquiera de sus asignaciones (jefe, gerente o UATH), en el listado y en los documentos", { skip: sinPg }, async () => {
    const ids = [];
    try {
      for (const columna of ["jefe_firmante_id", "uath_id"]) {
        const { rows } = await e.sql(
          `INSERT INTO core.vacacion_solicitud (servidor_id, tipo, fecha_inicio, fecha_fin, dias_solicitados, estado, ${columna})
           VALUES ($1, 'VACACION_PROGRAMADA', '2026-10-05', '2026-10-09', 5, 'PENDIENTE_JEFE', $2) RETURNING id`,
          [ID.servidor2.servidorId, ID.gerente.id],
        );
        ids.push(rows[0].id);
      }
      assert.deepEqual(await reporteVacaciones(t.gerente), vac(V.servidor3, ...ids));
      for (const id of ids) assert.equal(await accesoDocumento(t.gerente, id), true, `documento ${id}`);
      // Quien no participa ni tiene la unidad (DIRECCION) no las ve en ningún sitio.
      assert.deepEqual(await reporteVacaciones(t.jefeArea), [V.servidor3]);
      for (const id of ids) assert.equal(await accesoDocumento(t.jefeArea, id), false);
    } finally {
      if (ids.length) await e.sql(`DELETE FROM core.vacacion_solicitud WHERE id = ANY($1::int[])`, [ids]);
    }
  });

  // B-01 (política documental ratificada el 2026-12-16): el listado sigue el
  // alcance OPERATIVO y los documentos el DOCUMENTAL. La coherencia exigible no
  // es «listada ⇔ documento» (el jefe lista su unidad sin sus documentos), sino:
  // la marca `documento_disponible` de cada fila coincide con el acceso real, y
  // lo que no se lista tampoco se abre. Escenario con unidad sin participación:
  // regresion/vacaciones-documental.
  test("Q-D4-1 y B-01 coherencia: para cada cargo, la marca documento_disponible coincide con el acceso al documento y lo no listado no se abre", { skip: sinPg }, async () => {
    const todas = (await e.sql(`SELECT id FROM core.vacacion_solicitud ORDER BY id`)).rows.map((x) => x.id);
    for (const k of ["gerente", "jefeArea", "director", "sinJefatura", "asistente"]) {
      const r = await pedir("GET", "/api/permisos/reporte-vacaciones?todos=true&limit=100", t[k]);
      assert.equal(r.status, 200);
      const marca = new Map(r.json.data.map((f) => [f.id, f.documento_disponible]));
      for (const id of todas) {
        const esperado = marca.has(id) ? marca.get(id) : false;
        assert.equal(typeof esperado, "boolean", `${k} ${id}`);
        assert.equal(await accesoDocumento(t[k], id), esperado, `${k} ${id}`);
      }
    }
  });

  test("D4 cronograma: lectura global para ADM, RESP, ASIS y Gerente; jefe, sus unidades; sin jefatura, nada", { skip: sinPg }, async () => {
    const lista = async (token) => {
      const r = await pedir("GET", "/api/cronograma-vacaciones?anio=2026&limit=100", token);
      assert.equal(r.status, 200, r.texto.slice(0, 120));
      return nombres(r.json.data, "servidor_id");
    };
    const global = [ID.servidor1.servidorId, ID.servidor2.servidorId, ID.servidor3.servidorId].sort();
    for (const k of ["admin", "asistente", "responsable", "gerente"]) assert.deepEqual(await lista(t[k]), global, k);
    assert.deepEqual(await lista(t.jefeArea), [ID.servidor3.servidorId]);
    assert.deepEqual(await lista(t.sinJefatura), []);

    const unidades = async (token) => {
      const r = await pedir("GET", "/api/cronograma-vacaciones/unidades-resumen?anio=2026", token);
      assert.equal(r.status, 200);
      return nombres(r.json, "id");
    };
    assert.deepEqual(await unidades(t.gerente), [UNIDAD.DIRECCION, UNIDAD.ENFERMERIA, UNIDAD.LABORATORIO].sort());
    assert.deepEqual(await unidades(t.jefeArea), [UNIDAD.LABORATORIO]);

    const exportar = async (token) => {
      const r = await pedir("GET", "/api/cronograma-vacaciones/exportar?anio=2026", token);
      assert.equal(r.status, 200);
      return new Set(r.json.data.map((x) => x.cedula ?? x.numero_identificacion ?? x.servidor_id)).size;
    };
    assert.equal(await exportar(t.gerente), 3);
    assert.equal(await exportar(t.jefeArea), 1);

    const porServidor = `/api/cronograma-vacaciones/servidor/${ID.servidor1.servidorId}?anio=2026`;
    assert.equal(await status("GET", porServidor, t.gerente), 200);
    assert.equal(await status("GET", porServidor, t.jefeArea), 403);
    assert.equal(await status("GET", porServidor, t.sinJefatura), 403);
  });

  test("D4 cronograma: la lectura global del Gerente no concede escritura fuera de sus unidades; ADM y ASIS escriben", { skip: sinPg }, async () => {
    const contar = async () => (await e.sql("SELECT count(*)::int AS n FROM core.cronograma_vacaciones_bloque")).rows[0].n;
    const antes = await contar();
    const bloque = (desde, hasta) => ({ servidor_id: ID.servidor1.servidorId, fecha_desde: desde, fecha_hasta: hasta });
    assert.equal((await pedir("POST", "/api/cronograma-vacaciones", t.gerente, bloque("2026-10-05", "2026-10-09"))).status, 403);
    assert.equal((await pedir("POST", "/api/cronograma-vacaciones", t.jefeArea, bloque("2026-10-05", "2026-10-09"))).status, 403);
    assert.equal(await contar(), antes);
    // Sin restricción colateral: la escritura de ADM y ASIS no cambia. servidor3
    // (LABORATORIO): ni el admin ni el asistente son jefes de esa unidad, así que
    // solo pueden entrar por el acceso total (no por una jefatura).
    for (const [k, desde, hasta] of [["admin", "2026-11-02", "2026-11-03"], ["asistente", "2026-11-09", "2026-11-10"]]) {
      const r = await pedir("POST", "/api/cronograma-vacaciones", t[k], { ...bloque(desde, hasta), servidor_id: ID.servidor3.servidorId });
      assert.ok(r.status === 200 || r.status === 201, `${k}: ${r.status} ${r.texto.slice(0, 80)}`);
    }
    assert.equal(await contar(), antes + 2);
    // Sin limpieza: la creación notifica (FK desde notificacion_permiso) y
    // ninguna prueba posterior depende de los bloques.
  });

  // ── Dominio 5: distributivo y tablero ───────────────────────────────────
  test("D5 jefes por unidad: global ADM, RESP, ASIS y Gerente; jefe, solo sus unidades; sin jefatura, ninguna", { skip: sinPg }, async () => {
    const unidades = async (token) => {
      const r = await pedir("GET", "/api/permisos/jefes", token);
      assert.equal(r.status, 200);
      return nombres(r.json, "id");
    };
    const todas = [UNIDAD.DIRECCION, UNIDAD.ENFERMERIA, UNIDAD.LABORATORIO].sort();
    for (const k of ["admin", "responsable", "asistente", "gerente"]) assert.deepEqual(await unidades(t[k]), todas, k);
    assert.deepEqual(await unidades(t.director), [UNIDAD.DIRECCION, UNIDAD.ENFERMERIA].sort());
    assert.deepEqual(await unidades(t.jefeArea), [UNIDAD.LABORATORIO]);
    assert.deepEqual(await unidades(t.sinJefatura), []);
  });

  test("D5 servidores de una unidad: fuera de alcance, inexistente o id inválido → la misma 404", { skip: sinPg }, async () => {
    const ruta = (u) => `/api/permisos/unidades-organicas/${u}/servidores`;
    assert.equal(await status("GET", ruta(UNIDAD.LABORATORIO), t.jefeArea), 200);
    assert.equal(await status("GET", ruta(UNIDAD.ENFERMERIA), t.gerente), 200);
    assert.equal(await status("GET", ruta(UNIDAD.ENFERMERIA), t.asistente), 200);
    const ajena = await pedir("GET", ruta(UNIDAD.ENFERMERIA), t.jefeArea);
    const inexistente = await pedir("GET", ruta(UUID_INEXISTENTE), t.jefeArea);
    const invalida = await pedir("GET", ruta("no-valida"), t.jefeArea);
    for (const r of [ajena, inexistente, invalida]) assert.equal(r.status, 404);
    assert.deepEqual(ajena.json, inexistente.json);
    assert.deepEqual(invalida.json, inexistente.json);
    assert.ok(!ajena.texto.includes(ID.servidor1.cedula));
  });

  test("D5 situación actual: global ADM, RESP, ASIS y Gerente; jefe, servidores de sus unidades; fuera → 404", { skip: sinPg }, async () => {
    const ruta = (c) => `/api/servidores/${c}/situacion-actual`;
    for (const k of ["asistente", "responsable", "gerente"]) assert.equal(await status("GET", ruta(ID.servidor1.cedula), t[k]), 200, k);
    assert.equal(await status("GET", ruta(ID.servidor3.cedula), t.jefeArea), 200);
    const ajeno = await pedir("GET", ruta(ID.servidor1.cedula), t.jefeArea);
    const inexistente = await pedir("GET", ruta("9999990000"), t.jefeArea);
    assert.equal(ajeno.status, 404);
    assert.deepEqual(ajeno.json, inexistente.json);
    assert.ok(!ajeno.texto.includes("SERVIDOR FICTICIO UNO"));
    assert.equal(await status("GET", ruta(ID.servidor3.cedula), t.sinJefatura), 404);
  });

  test("D5 tablero: los servidores no tienen acceso (403); ADM, ASIS y Gerente sí (alcance completo en alcance-acciones)", { skip: sinPg }, async () => {
    for (const k of ["servidor1", "servidor3"]) {
      const r = await pedir("GET", "/api/dashboard/acciones-resumen", t[k]);
      assert.equal(r.status, 403, k);
      assert.ok(!("total" in (r.json ?? {})), k);
    }
    for (const k of ["admin", "asistente", "gerente"]) assert.equal(await status("GET", "/api/dashboard/acciones-resumen", t[k]), 200, k);
  });
});
