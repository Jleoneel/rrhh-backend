// Baseline de esquema (Fase 02B): sanitización, reconstrucción completa desde
// cero, reproducibilidad, ausencia de datos y cobertura de los objetos que usa
// el código. Las pruebas con BD usan solo el PostgreSQL efímero validado.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { sinPg, prepararBd, conectar, RAIZ } from "../support/bd.js";
import { sanitizarBaseline, inspeccionarBaseline, PROHIBIDOS } from "../../db/herramientas/sanitizar-baseline.js";
import { obtenerInventario, resumirInventario } from "../../db/inventario.js";
import { leerMigraciones } from "../../db/migrar.js";

const RUTA_BASELINE = path.join(RAIZ, "db/baseline/0000_baseline.sql");
const BASELINE = fs.readFileSync(RUTA_BASELINE, "utf8");
const INVENTARIO = JSON.parse(fs.readFileSync(path.join(RAIZ, "db/baseline/inventario.json"), "utf8"));

// --- Sanitización (sin BD) -------------------------------------------------

test("baseline: solo DDL, sin datos, propietarios, privilegios, roles ni conexiones", () => {
  for (const [patron, motivo] of PROHIBIDOS) assert.doesNotMatch(BASELINE, patron, motivo);
  assert.doesNotMatch(BASELINE, /^\\/m, "sin metainstrucciones psql");
  assert.match(BASELINE, /^-- Equivalencia con producción: NO verificada/m);
});

test("baseline: no contiene identificadores de catálogo institucional (UUID literales)", () => {
  assert.doesNotMatch(BASELINE, /'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i);
});

const VOLCADO_FICTICIO = "--\n-- PostgreSQL database dump\n--\n\\restrict abc123\nCREATE SCHEMA core;\n\\unrestrict abc123\n";

test("sanitizador: elimina solo \\restrict/\\unrestrict y conserva el DDL", () => {
  const { sql, metaEliminadas } = sanitizarBaseline(VOLCADO_FICTICIO, "fuente ficticia");
  assert.equal(metaEliminadas, 2);
  assert.match(sql, /^CREATE SCHEMA core;$/m);
  assert.doesNotMatch(sql, /^\\(un)?restrict/m);
});

for (const [nombre, extra] of [
  ["datos COPY", "COPY core.servidor (id) FROM stdin;\n\\.\n"],
  ["INSERT", "INSERT INTO core.cargo VALUES ('x');\n"],
  ["OWNER", "ALTER TABLE core.x OWNER TO postgres;\n"],
  ["GRANT", "GRANT ALL ON SCHEMA core TO alguien;\n"],
  ["roles", "CREATE ROLE ficticio;\n"],
  ["contraseñas", "ALTER USER x WITH PASSWORD 'y';\n"],
  ["\\connect", "\\connect otra_base\n"],
  ["setval", "SELECT pg_catalog.setval('core.s', 10, true);\n"],
  ["CREATE DATABASE", "CREATE DATABASE otra;\n"],
  ["USER MAPPING", "CREATE USER MAPPING FOR x SERVER y;\n"],
]) {
  test(`sanitizador: rechaza volcados con ${nombre}`, () => {
    assert.throws(() => sanitizarBaseline(VOLCADO_FICTICIO + extra, "fuente ficticia"));
  });
}

// --- O-05: inspección de sentencias, comentarios, literales y cuerpos -------

test("O-05: el baseline versionado supera la inspección completa (lista permitida, comentarios, literales)", () => {
  const r = inspeccionarBaseline(BASELINE, { conCabecera: true });
  assert.equal(r.sentencias, 254);
  assert.ok(r.literales <= 80, `inventario de literales acotado y revisable (${r.literales})`);
});

test("O-05: la cabecera de procedencia no puede alterarse ni omitirse", () => {
  assert.throws(() => inspeccionarBaseline(BASELINE.replace("NO verificada", "verificada"), { conCabecera: true }), /Cabecera/);
  assert.throws(() => inspeccionarBaseline(BASELINE.split("\n").slice(6).join("\n"), { conCabecera: true }), /Cabecera/);
});

const NOMBRE_OBJETO = "--\n-- Name: t; Type: TABLE; Schema: core; Owner: -\n--\n";
for (const [nombre, extra, motivo] of [
  ["INSERT no anclado a inicio de línea", "CREATE SCHEMA a; INSERT INTO core.cargo VALUES ('x');\n", /INSERT no está en la lista permitida/],
  ["COPY no anclado", "CREATE SCHEMA a;   COPY core.servidor (id) FROM stdin;\n", /COPY/],
  ["DO con datos", "DO $$ BEGIN INSERT INTO core.cargo VALUES ('x'); END $$;\n", /DO no está en la lista permitida/],
  ["CREATE TABLE AS", "CREATE TABLE core.copia AS SELECT * FROM core.servidor;\n", /CREATE TABLE … AS/],
  ["comentario libre con datos", "-- Juan Pérez, cédula 0912345678\nCREATE SCHEMA a;\n", /Comentario no reconocido/],
  ["comentario de bloque", "/* volcado de datos */\nCREATE SCHEMA a;\n", /Comentario no reconocido/],
  ["comentario con propietario", "--\n-- Name: t; Type: TABLE; Schema: core; Owner: postgres\n--\n", /Comentario no reconocido/],
  ["DEFAULT con correo", NOMBRE_OBJETO + "CREATE TABLE core.t (c text DEFAULT 'persona@hospital.gob.ec');\n", /correo/],
  ["CHECK con cédula", "CREATE TABLE core.t (c text CHECK (c <> '1312345678'));\n", /10 dígitos/],
  ["COMMENT ON con hash bcrypt", "COMMENT ON SCHEMA core IS '$2b$10$abcdefghijklmnopqrstuv';\n", /hash de contraseña/],
  ["literal con PEM", "COMMENT ON SCHEMA core IS '-----BEGIN PRIVATE KEY-----';\n", /PEM/],
  ["literal con JWT", "COMMENT ON SCHEMA core IS 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0';\n", /JWT/],
  ["literal con URI con credenciales", "COMMENT ON SCHEMA core IS 'postgres://u:clave@db/x';\n", /URI con credenciales/],
  ["literal con IP", "COMMENT ON SCHEMA core IS 'servidor 10.0.0.5';\n", /IP/],
  ["literal con secreto hexadecimal", `COMMENT ON SCHEMA core IS '${"ab".repeat(20)}';\n`, /hexadecimal/],
  ["cuerpo de función con pg_read_file", "CREATE FUNCTION core.f() RETURNS text LANGUAGE sql AS $$ SELECT pg_read_file('/etc/passwd') $$;\n", /archivos o red/],
  ["cuerpo de función con dblink", "CREATE FUNCTION core.f() RETURNS void LANGUAGE sql AS $f$ SELECT dblink_exec('x', 'y') $f$;\n", /archivos o red/],
  ["cuerpo de función con correo", "CREATE FUNCTION core.f() RETURNS text LANGUAGE sql AS $$ SELECT 'a@b.ec' $$;\n", /correo/],
  ["GRANT dentro de la misma línea", "CREATE SCHEMA a; GRANT USAGE ON SCHEMA a TO PUBLIC;\n", /privilegios|GRANT/],
  ["cadena sin terminar", "COMMENT ON SCHEMA core IS 'abierta;\n", /sin terminar/],
]) {
  test(`O-05: el sanitizador rechaza ${nombre}`, () => {
    assert.throws(() => sanitizarBaseline(VOLCADO_FICTICIO + extra, "fuente ficticia"), motivo);
  });
}

test("O-05: literales y cuerpos benignos del esquema se aceptan", () => {
  const extra = NOMBRE_OBJETO + "CREATE TABLE core.t (estado text DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE', 'FIRMADO')), h time DEFAULT '08:00:00');\n" +
    "CREATE FUNCTION core.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = NOW(); RETURN NEW; END; $$;\n";
  assert.doesNotThrow(() => sanitizarBaseline(VOLCADO_FICTICIO + extra, "fuente ficticia"));
});

test("sanitizador: rechaza entradas que no son volcados de pg_dump", () => {
  assert.throws(() => sanitizarBaseline("CREATE TABLE x();", "x"), /no parece un volcado/);
});

// --- Reconstrucción (PG efímero) -------------------------------------------

test("reconstrucción desde cero: el catálogo coincide exactamente con el inventario versionado", { skip: sinPg }, async () => {
  const bd = await prepararBd();
  const c = await conectar(bd.nombre);
  try {
    const inv = await obtenerInventario(c);
    assert.deepEqual(resumirInventario(inv), resumirInventario(INVENTARIO));
    assert.deepEqual(inv, INVENTARIO);
  } finally {
    await c.end();
    await bd.eliminar();
  }
});

test("reproducibilidad: dos reconstrucciones independientes producen el mismo catálogo", { skip: sinPg }, async () => {
  const [a, b] = await Promise.all([prepararBd(), prepararBd()]);
  const [ca, cb] = [await conectar(a.nombre), await conectar(b.nombre)];
  try {
    assert.deepEqual(await obtenerInventario(ca), await obtenerInventario(cb));
  } finally {
    await ca.end();
    await cb.end();
    await a.eliminar();
    await b.eliminar();
  }
});

test("baseline sin datos: todas las tablas quedan vacías (salvo el registro de migraciones)", { skip: sinPg }, async () => {
  const bd = await prepararBd();
  const c = await conectar(bd.nombre);
  try {
    const { rows: tablas } = await c.query(`
      SELECT format('%I.%I', schemaname, relname) AS t FROM pg_stat_user_tables ORDER BY 1`);
    assert.ok(tablas.length >= 39);
    for (const { t } of tablas) {
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${t}`);
      // El registro tiene una fila por versión aplicada (baseline + migraciones).
      const esperado = t === "public.sith_schema_migrations" ? leerMigraciones().length : 0;
      assert.equal(rows[0].n, esperado, `${t} debe tener ${esperado} filas`);
    }
    const { rows: seq } = await c.query("SELECT count(*)::int AS n FROM pg_sequences WHERE last_value IS NOT NULL");
    assert.equal(seq[0].n, 0, "ninguna secuencia avanzada (sin setval)");
  } finally {
    await c.end();
    await bd.eliminar();
  }
});

/** Referencias esquema.objeto que aparecen en el código fuente. */
function referenciasDelCodigo() {
  const refs = new Set();
  const recorrer = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const ruta = path.join(dir, e.name);
      if (e.isDirectory()) recorrer(ruta);
      else if (e.name.endsWith(".js")) {
        for (const m of fs.readFileSync(ruta, "utf8").matchAll(/\b(core|staging)\.([a-z_][a-z0-9_]*)\b/g)) refs.add(`${m[1]}.${m[2]}`);
      }
    }
  };
  recorrer(path.join(RAIZ, "src"));
  return [...refs].sort();
}

test("cobertura: todo objeto core.*/staging.* que usa el backend existe tras la reconstrucción", { skip: sinPg }, async () => {
  const refs = referenciasDelCodigo();
  assert.ok(refs.length >= 30, `referencias encontradas: ${refs.length}`);
  const bd = await prepararBd();
  const c = await conectar(bd.nombre);
  try {
    const faltantes = [];
    for (const ref of refs) {
      const [esquema, nombre] = ref.split(".");
      const { rows } = await c.query(
        `SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = $1 AND c.relname = $2)
             OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                         WHERE n.nspname = $1 AND p.proname = $2) AS existe`,
        [esquema, nombre],
      );
      if (!rows[0].existe) faltantes.push(ref);
    }
    assert.deepEqual(faltantes, [], `objetos sin definición en el baseline: ${faltantes.join(", ")}`);
    // Los 11 objetos que faltaban en el esquema de desarrollo anterior (informe 02B §3).
    for (const t of ["usuario_servidor", "vacacion_solicitud", "permiso_solicitud", "permiso_tipo", "permiso_movimiento",
      "saldo_permiso", "notificacion_permiso", "notificacion_firma", "notificacion_recibido_servidor",
      "unidad_duplicado_descartado"]) {
      const { rows } = await c.query("SELECT to_regclass($1) IS NOT NULL AS e", [`core.${t}`]);
      assert.ok(rows[0].e, `core.${t}`);
    }
    const { rows: fn } = await c.query("SELECT to_regprocedure('core.sync_distributivo()') IS NOT NULL AS e");
    assert.ok(fn[0].e, "core.sync_distributivo()");
    const { rows: ext } = await c.query("SELECT array_agg(extname::text ORDER BY extname) AS e FROM pg_extension WHERE extname <> 'plpgsql'");
    assert.deepEqual(ext[0].e, ["pg_trgm", "pgcrypto"]);
  } finally {
    await c.end();
    await bd.eliminar();
  }
});
