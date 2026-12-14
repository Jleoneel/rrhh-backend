// Ejecutor de migraciones (ADR-003): idempotencia, checksums, orden,
// atomicidad, protección de bases existentes, instancia autorizada y
// bloqueo de concurrencia. Migraciones de prueba ficticias en directorios
// temporales; nunca se modifican db/migrations ni el baseline versionado.
import "../support/aislamiento.js";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sinPg, pgEfimero, crearBd, eliminarBd, conectar, migrar, RAIZ } from "../support/bd.js";
import {
  aplicarMigraciones,
  leerMigraciones,
  instalarEjecutorProtegido,
  verificarIntegridad,
  xidTransaccion,
  objetosDeUsuario,
  CLAVE_BLOQUEO,
  ErrorMigracion,
} from "../../db/migrar.js";

const BASELINE_REAL = path.join(RAIZ, "db/baseline");
const temporales = [];
after(() => {
  for (const d of temporales) fs.rmSync(d, { recursive: true, force: true });
});

/** Directorio de migraciones ficticio: { "0001_x.sql": "SQL", ... } */
function dirMigraciones(archivos = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sith-migraciones-"));
  temporales.push(dir);
  for (const [nombre, sql] of Object.entries(archivos)) fs.writeFileSync(path.join(dir, nombre), sql);
  return dir;
}

async function registro(bd) {
  const c = await conectar(bd);
  try {
    const { rows } = await c.query(
      "SELECT version FROM public.sith_schema_migrations ORDER BY version",
    ).catch(() => ({ rows: null }));
    return rows?.map((r) => r.version) ?? null;
  } finally {
    await c.end();
  }
}

async function existe(bd, regclass) {
  const c = await conectar(bd);
  try {
    const { rows } = await c.query("SELECT to_regclass($1) IS NOT NULL AS e", [regclass]);
    return rows[0].e;
  } finally {
    await c.end();
  }
}

/** DDL ficticio válido. */
const ddl = (n) => `CREATE TABLE core.prueba_${n} (id int);`;

const opts = (dirMig) => ({ dirBaseline: BASELINE_REAL, dirMigraciones: dirMig });
const conBd = async (fn) => {
  const bd = await crearBd();
  try {
    await fn(bd);
  } finally {
    await eliminarBd(bd);
  }
};

// --- Lectura de archivos (sin BD) ------------------------------------------

test("lectura: rechaza nombres inválidos y versiones duplicadas; ignora documentos", () => {
  assert.throws(() => leerMigraciones(opts(dirMigraciones({ "1_x.sql": ddl("x") }))), /Nombre de migración inválido/);
  assert.throws(() => leerMigraciones(opts(dirMigraciones({ "0001_Mayus.sql": ddl("x") }))), /inválido/);
  assert.throws(
    () => leerMigraciones(opts(dirMigraciones({ "0001_a.sql": ddl("a"), "0001_b.sql": ddl("b") }))),
    /Versión duplicada/,
  );
  assert.throws(() => leerMigraciones(opts(dirMigraciones({ "0001_vacia.sql": "-- nada\n" }))), /no contiene sentencias/);
  const lista = leerMigraciones(opts(dirMigraciones({ "README.md": "doc", "0002_b.sql": ddl("b"), "0001_a.sql": ddl("a") })));
  assert.deepEqual(lista.map((m) => m.version), ["0000", "0001", "0002"]);
  assert.match(lista[0].checksum, /^[0-9a-f]{64}$/);
});

test("db/migrations versionado: nombres válidos y sin duplicados", () => {
  const lista = leerMigraciones();
  assert.equal(lista[0].version, "0000");
});

// --- Con BD efímera --------------------------------------------------------

test("instalación nueva: aplica baseline y migraciones; segunda ejecución no hace nada", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const dir = dirMigraciones({ "0001_tabla_ficticia.sql": "CREATE TABLE core.prueba_ficticia (id int PRIMARY KEY);" });
    assert.deepEqual((await migrar(bd, opts(dir))).aplicadas, ["0000", "0001"]);
    assert.deepEqual((await migrar(bd, opts(dir))).aplicadas, []);
    assert.deepEqual(await registro(bd), ["0000", "0001"]);
    assert.ok(await existe(bd, "core.prueba_ficticia"));
  });
});

test("actualización: una migración nueva se aplica sobre una base ya migrada", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    await migrar(bd, opts(dirMigraciones()));
    const dir = dirMigraciones({ "0001_tabla_ficticia.sql": "CREATE TABLE core.prueba_ficticia (id int);" });
    assert.deepEqual((await migrar(bd, opts(dir))).aplicadas, ["0001"]);
  });
});

test("checksum modificado: se rechaza y no se aplica nada más", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const dir = dirMigraciones({ "0001_a.sql": "CREATE TABLE core.prueba_a (id int);" });
    await migrar(bd, opts(dir));
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE core.prueba_a (id int, extra int);");
    fs.writeFileSync(path.join(dir, "0002_b.sql"), "CREATE TABLE core.prueba_b (id int);");
    await assert.rejects(migrar(bd, opts(dir)), /Checksum modificado en la versión 0001/);
    assert.equal(await existe(bd, "core.prueba_b"), false);
    assert.deepEqual(await registro(bd), ["0000", "0001"]);
  });
});

test("versión registrada que no existe en disco: se rechaza", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    await migrar(bd, opts(dirMigraciones({ "0001_a.sql": ddl("a") })));
    await assert.rejects(migrar(bd, opts(dirMigraciones())), /0001 está registrada pero no existe/);
  });
});

test("fuera de orden: una pendiente anterior a la última aplicada se rechaza", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    await migrar(bd, opts(dirMigraciones({ "0002_b.sql": ddl("b") })));
    await assert.rejects(
      migrar(bd, opts(dirMigraciones({ "0001_a.sql": ddl("a"), "0002_b.sql": ddl("b") }))),
      /fuera de orden/,
    );
  });
});

test("atomicidad: si una migración falla, no queda nada aplicado ni registrado", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const dir = dirMigraciones({
      "0001_ok.sql": "CREATE TABLE core.prueba_ok (id int);",
      "0002_falla.sql": "SELECT * FROM core.tabla_inexistente;",
    });
    await assert.rejects(migrar(bd, opts(dir)));
    assert.equal(await registro(bd), null, "sin tabla de registro");
    assert.equal(await existe(bd, "core.servidor"), false, "ni siquiera el baseline");
  });
});

test("base existente sin registro: no se migra (la adopción requiere su propia fase)", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const c = await conectar(bd);
    await c.query("CREATE TABLE public.tabla_preexistente (id int)");
    await c.end();
    await assert.rejects(migrar(bd, opts(dirMigraciones())), /no está vacía/);
    assert.equal(await existe(bd, "core.servidor"), false);
  });
});

test("instancia no autorizada: cluster_name distinto o no efímero se rechaza sin tocar nada", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    for (const cluster of ["18/main", "sith-test-0000000000000000", "", undefined]) {
      const c = await conectar(bd);
      try {
        await assert.rejects(
          aplicarMigraciones({ cliente: c, clusterEsperado: cluster, ...opts(dirMigraciones()) }),
          ErrorMigracion,
        );
      } finally {
        await c.end();
      }
    }
    assert.equal(await registro(bd), null);
  });
});

test("concurrencia: 6 ejecuciones simultáneas aplican cada versión exactamente una vez", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const dir = dirMigraciones({ "0001_a.sql": "CREATE TABLE core.prueba_concurrente (id int);" });
    const resultados = await Promise.all(Array.from({ length: 6 }, () => migrar(bd, opts(dir))));
    const todas = resultados.flatMap((r) => r.aplicadas).sort();
    assert.deepEqual(todas, ["0000", "0001"]);
    assert.equal(resultados.filter((r) => r.aplicadas.length > 0).length, 1);
    assert.deepEqual(await registro(bd), ["0000", "0001"]);
  });
});

test("bloqueo: con el bloqueo consultivo tomado por otra sesión, el ejecutor espera y agota lock_timeout", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const otra = await conectar(bd);
    try {
      await otra.query("BEGIN");
      await otra.query("SELECT pg_advisory_xact_lock($1::bigint)", [CLAVE_BLOQUEO]);
      const c = await conectar(bd);
      try {
        await assert.rejects(
          aplicarMigraciones({ cliente: c, clusterEsperado: pgEfimero.cluster, lockTimeout: "300ms", ...opts(dirMigraciones()) }),
          (e) => e.code === "55P03",
        );
      } finally {
        await c.end();
      }
      await otra.query("ROLLBACK");
      assert.deepEqual((await migrar(bd, opts(dirMigraciones()))).aplicadas, ["0000"]);
    } finally {
      await otra.end();
    }
  });
});

test("aislamiento entre bases: cada prueba usa su propia base sith_t_*", { skip: sinPg }, async () => {
  const a = await crearBd();
  const b = await crearBd();
  try {
    assert.notEqual(a, b);
    assert.match(a, /^sith_t_[a-f0-9]{12}$/);
    await migrar(a, opts(dirMigraciones()));
    assert.equal(await registro(b), null);
  } finally {
    await eliminarBd(a);
    await eliminarBd(b);
  }
});

// --- B-01: SQL permitido y atomicidad (revisión independiente 02A/02B) ------

const CONTROL_TRANSACCION = {
  commit: "COMMIT;",
  commit_minusculas_comentado: "/* antes */ commit -- después\n;",
  commit_work: "COMMIT WORK;",
  end: "END;",
  end_transaction: "end transaction;",
  rollback: "ROLLBACK;",
  abort: "ABORT;",
  begin: "BEGIN;",
  start_transaction: "START TRANSACTION;",
  savepoint: "SAVEPOINT s1;",
  release: "RELEASE SAVEPOINT s1;",
  prepare_transaction: "PREPARE TRANSACTION 'x';",
  commit_prepared: "COMMIT PREPARED 'x';",
  set_transaction: "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;",
  do_con_commit: "DO $$ BEGIN COMMIT; END $$;",
  call: "CALL core.procedimiento();",
  unlock: "SELECT pg_catalog.pg_advisory_unlock_all();",
};
const NO_PERMITIDAS = {
  insert: "INSERT INTO core.cargo (nombre) VALUES ('x');",
  update_cte: "WITH x AS (DELETE FROM core.cargo RETURNING 1) SELECT 1;",
  grant: "GRANT ALL ON SCHEMA core TO PUBLIC;",
  set_role: "SET ROLE postgres;",
  reset: "RESET ALL;",
  vacuum: "VACUUM;",
  concurrently: "CREATE INDEX CONCURRENTLY i_x ON core.cargo (nombre);",
  ctas: "CREATE TABLE core.copia AS SELECT * FROM core.cargo;",
  create_database: "CREATE DATABASE otra;",
  owner: "ALTER TABLE core.cargo OWNER TO postgres;",
  sin_terminar: "CREATE FUNCTION core.f() RETURNS int LANGUAGE sql AS $$ SELECT 1;",
  meta_psql: "\\i otro.sql",
};

for (const [nombre, sql] of Object.entries({ ...CONTROL_TRANSACCION, ...NO_PERMITIDAS })) {
  test(`B-01 lista permitida: rechaza «${nombre}» antes de tocar la base`, () => {
    const dir = dirMigraciones({ "0001_a.sql": ddl("a"), [`0002_${nombre}.sql`]: `${ddl("b")}\n${sql}\n${ddl("c")}` });
    assert.throws(() => leerMigraciones(opts(dir)), ErrorMigracion);
  });
}

test("B-01: COMMIT a mitad de migración no aplica nada (ni baseline, ni registro, ni lo anterior)", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const dir = dirMigraciones({
      "0001_a.sql": ddl("a"),
      "0002_b.sql": `${ddl("b")}\nCOMMIT;\nCREATE TABLE core.prueba_b (id int); -- duplicada: fallaría`,
    });
    await assert.rejects(migrar(bd, opts(dir)), /no permitida.*COMMIT/s);
    assert.equal(await registro(bd), null);
    assert.equal(await existe(bd, "core.servidor"), false);
    assert.equal(await existe(bd, "core.prueba_a"), false);
    assert.equal(await existe(bd, "core.prueba_b"), false);
  });
});

test("B-01: palabras de control en cadenas, comentarios y cuerpos de función están permitidas", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const sql = [
      "-- COMMIT; ROLLBACK;",
      "/* END; /* anidado: ABORT; */ BEGIN; */",
      "CREATE TABLE core.prueba_lexico (nota text DEFAULT 'COMMIT; ROLLBACK', e text DEFAULT E'a\\'; COMMIT;');",
      "COMMENT ON TABLE core.prueba_lexico IS 'END; -- no es comentario';",
      "CREATE FUNCTION core.prueba_fn() RETURNS text LANGUAGE plpgsql AS $cuerpo$ BEGIN RETURN 'COMMIT'; END $cuerpo$;",
      'CREATE TABLE core."commit" (id int);',
    ].join("\n");
    assert.deepEqual((await migrar(bd, opts(dirMigraciones({ "0001_lexico.sql": sql })))).aplicadas, ["0000", "0001"]);
    assert.ok(await existe(bd, "core.prueba_lexico"));
    assert.ok(await existe(bd, 'core."commit"'));
  });
});

test("B-01 capa 2: el ejecutor protegido impide COMMIT/ROLLBACK aunque se salte la validación", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const c = await conectar(bd);
    try {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock($1::bigint)", [CLAVE_BLOQUEO]);
      const xid = await xidTransaccion(c);
      await instalarEjecutorProtegido(c);
      for (const control of ["COMMIT", "ROLLBACK", "END", "SAVEPOINT s"]) {
        await c.query("SAVEPOINT prueba");
        await assert.rejects(c.query("SELECT pg_temp.sith_ejecutar($1)", [control]), (e) => ["2D000", "0A000"].includes(e.code));
        await c.query("ROLLBACK TO SAVEPOINT prueba");
      }
      await verificarIntegridad(c, xid, "tras los intentos"); // misma transacción y bloqueo tomado
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

test("B-01 capa 3: la verificación detecta otra transacción o la falta del bloqueo", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const c = await conectar(bd);
    try {
      await c.query("BEGIN");
      const xid = await xidTransaccion(c);
      await assert.rejects(verificarIntegridad(c, xid, "sin bloqueo"), /bloqueo=false/);
      await c.query("SELECT pg_advisory_xact_lock($1::bigint)", [CLAVE_BLOQUEO]);
      await verificarIntegridad(c, xid, "con bloqueo");
      await c.query("COMMIT"); // simula un COMMIT intermedio: el bloqueo se libera
      await c.query("BEGIN");
      await assert.rejects(verificarIntegridad(c, xid, "tras COMMIT"), /Integridad transaccional perdida/);
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });
});

test("B-01: el bloqueo se mantiene hasta el COMMIT final (otra sesión no lo obtiene a mitad)", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    // Migración lenta (la vista materializada ejecuta su consulta) para observar el bloqueo en curso.
    const dir = dirMigraciones({ "0001_lenta.sql": "CREATE MATERIALIZED VIEW core.prueba_lenta AS SELECT 1 AS x FROM pg_catalog.pg_sleep(1.5);" });
    const sonda = await conectar(bd);
    try {
      let terminado = false;
      const enCurso = migrar(bd, opts(dir)).finally(() => {
        terminado = true;
      });
      const observaciones = [];
      while (!terminado) {
        await new Promise((r) => setTimeout(r, 50));
        // Fuera de transacción: si lo obtiene, se libera al terminar la sentencia.
        const { rows } = await sonda.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS libre", [CLAVE_BLOQUEO]);
        if (!terminado) observaciones.push(rows[0].libre);
      }
      assert.deepEqual((await enCurso).aplicadas, ["0000", "0001"]);
      const primeraOcupada = observaciones.indexOf(false);
      assert.ok(primeraOcupada >= 0, "la sonda encontró el bloqueo tomado durante la migración");
      // Tras la primera observación ocupada solo puede aparecer «libre» como última
      // muestra (ventana entre el COMMIT final y la resolución de la promesa).
      const tras = observaciones.slice(primeraOcupada, -1);
      assert.ok(tras.length >= 10 && !tras.includes(true), `el bloqueo se mantuvo durante toda la migración: ${observaciones.join(",")}`);
    } finally {
      await sonda.end();
    }
  });
});

// --- O-06: base vacía = sin ningún objeto de usuario -------------------------

const OBJETOS_PREEXISTENTES = {
  funcion: "CREATE FUNCTION public.f_previa() RETURNS int LANGUAGE sql AS 'SELECT 1'",
  tipo: "CREATE TYPE public.t_previo AS ENUM ('a')",
  dominio: "CREATE DOMAIN public.d_previo AS int",
  secuencia: "CREATE SEQUENCE public.s_previa",
  vista: "CREATE VIEW public.v_previa AS SELECT 1 AS x",
  esquema: "CREATE SCHEMA otro_esquema",
  colacion: "CREATE COLLATION public.c_previa (locale = 'C')",
  operador:
    "CREATE FUNCTION public.f_op(int, int) RETURNS bool LANGUAGE sql AS 'SELECT true'; CREATE OPERATOR public.=== (LEFTARG = int, RIGHTARG = int, FUNCTION = public.f_op)",
  configuracion_ts: "CREATE TEXT SEARCH CONFIGURATION public.ts_previa (COPY = pg_catalog.simple)",
  tabla_en_otro_esquema: "CREATE SCHEMA x; CREATE TABLE x.t (id int)",
};

test("O-06: una base recién creada no tiene objetos de usuario", { skip: sinPg }, async () => {
  await conBd(async (bd) => {
    const c = await conectar(bd);
    try {
      assert.deepEqual(await objetosDeUsuario(c), {});
    } finally {
      await c.end();
    }
  });
});

for (const [nombre, sql] of Object.entries(OBJETOS_PREEXISTENTES)) {
  test(`O-06: base con ${nombre} preexistente y sin registro no se migra`, { skip: sinPg }, async () => {
    await conBd(async (bd) => {
      const c = await conectar(bd);
      await c.query(sql);
      await c.end();
      await assert.rejects(migrar(bd, opts(dirMigraciones())), /no está vacía/);
      assert.equal(await existe(bd, "core.servidor"), false);
      assert.equal(await registro(bd), null);
    });
  });
}
