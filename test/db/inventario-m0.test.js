// 01B.5-M0 — Validación de la plantilla de inventario con datos FICTICIOS
// (plan M0 §5, criterios V1–V9). Solo en el PostgreSQL efímero del ejecutor
// aislado: cada base es nueva (baseline + migraciones), recibe el conjunto
// ficticio de db/inventario-m0/conjunto y se elimina al terminar. Ninguna
// prueba se conecta a bases existentes ni lee configuración real.
import "../support/aislamiento.js";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { sinPg, pgEfimero, crearBd, eliminarBd, conectar, migrar, RAIZ } from "../support/bd.js";
import { analizarSql } from "../../db/sql-analisis.js";
import { verificarSalida, leerCsv, CABECERA, CATALOGO, BANDAS } from "../../db/inventario-m0/verificar-salida.js";

const DIR = path.join(RAIZ, "db/inventario-m0");
const leer = (f) => fs.readFileSync(path.join(DIR, f), "utf8");
const AGREGADO = leer("m0_agregado.sql");
const LISTAS = leer("m0_listas_resolucion.sql");
const COMPAT = leer("m0_compatibilidad.sql");
const CONJUNTO = leer("conjunto/m0_conjunto.sql");
const VARIANTE = leer("conjunto/m0_variante_sin_indice.sql");
const ESPERADOS = JSON.parse(leer("esperados.json"));
const CORTE = ESPERADOS.corte;
const sinNota = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")));

const bases = [];
let principal = null; // baseline + 0001–0004 + conjunto
let variante = null; // sin ux_firmante_cedula ni chk_permiso_estado + conjunto + variante
let legado = null; // solo baseline (sin 0001–0004) + datos mínimos

async function nuevaBd({ dirMigraciones, ddl = [], datos = [] } = {}) {
  const nombre = await crearBd();
  bases.push(nombre);
  await migrar(nombre, dirMigraciones ? { dirMigraciones } : {});
  const c = await conectar(nombre);
  try {
    for (const s of ddl) await c.query(s);
    for (const s of datos) await c.query(s);
  } finally {
    await c.end();
  }
  return nombre;
}

/** Ejecuta una plantilla con parámetros `sith_m0.*` de sesión; devuelve las filas del SELECT. */
async function ejecutar(bd, sql, guc = {}) {
  const c = await conectar(bd);
  try {
    for (const [k, v] of Object.entries(guc)) await c.query("SELECT set_config($1, $2, false)", [`sith_m0.${k}`, v]);
    const res = await c.query(sql);
    const sel = (Array.isArray(res) ? res : [res]).filter((r) => r.command === "SELECT");
    assert.equal(sel.length, 1, "la plantilla produce un único resultado");
    return sel[0].rows;
  } finally {
    await c.end();
  }
}

/** Igual que `ejecutar`, pero espera un error y devuelve su mensaje. */
async function ejecutarConError(bd, sql, guc = {}) {
  const c = await conectar(bd);
  try {
    for (const [k, v] of Object.entries(guc)) await c.query("SELECT set_config($1, $2, false)", [`sith_m0.${k}`, v]);
    let mensaje = null;
    await assert.rejects(c.query(sql), (e) => {
      mensaje = e.message;
      return true;
    });
    await c.query("ROLLBACK");
    return mensaje;
  } finally {
    await c.end();
  }
}

const porId = (filas) => Object.fromEntries(filas.map((f) => [f.id, f.valor]));
const verificacion = (bd, extra = {}) => ejecutar(bd, AGREGADO, { modo: "verificacion", corte: CORTE, ...extra });
const protegido = (bd, extra = {}) => ejecutar(bd, AGREGADO, { corte: CORTE, ...extra });

/** CSV con la forma de `psql --csv` (para V3/V4 sobre el texto que se compartiría). */
function aCsv(filas, columnas) {
  const q = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [columnas.join(","), ...filas.map((f) => columnas.map((c) => q(f[c])).join(","))].join("\n") + "\n";
}

/** Catálogo de salida y grupos de cuadre, leídos de la propia plantilla. */
function grupos() {
  const re = /^\s*\((\d+), '([^']+)', '(\w+)', '(?:[^']|'')*', (NULL|'[^']+'), (NULL|'[^']+')\),?$/gm;
  const g = {};
  let m;
  while ((m = re.exec(AGREGADO))) {
    const [, , id, , total, parte] = m;
    const add = (grupo, rol) => ((g[grupo.slice(1, -1)] ??= { total: null, partes: [] }), rol === "T" ? (g[grupo.slice(1, -1)].total = id) : g[grupo.slice(1, -1)].partes.push(id));
    if (total !== "NULL") add(total, "T");
    if (parte !== "NULL") add(parte, "P");
  }
  return g;
}

before(async () => {
  if (sinPg) return;
  principal = await nuevaBd({ datos: [CONJUNTO] });
  variante = await nuevaBd({
    ddl: [
      "DROP INDEX core.ux_firmante_cedula",
      "ALTER TABLE core.permiso_solicitud DROP CONSTRAINT chk_permiso_estado",
      "ALTER TABLE core.servidor ALTER COLUMN tipo_identificacion DROP NOT NULL",
    ],
    datos: [CONJUNTO, VARIANTE],
  });
  legado = await nuevaBd({
    dirMigraciones: path.join(os.tmpdir(), "m0-sin-migraciones"),
    datos: [
      `SET search_path = core;
       INSERT INTO servidor (id, numero_identificacion, nombres, activo)
         VALUES ('00000000-0000-4000-8000-b51000000001', '9999900001', 'M0 FICTICIO S01', true);
       INSERT INTO usuario_servidor (servidor_id, password_hash, activo, debe_cambiar_password)
         VALUES ('00000000-0000-4000-8000-b51000000001', '$2b$10$NoBg2Yr1O.GZCj6WcVOkOO8/o1I1thmr00IX7/Tefya3ATe3XbiHG', true, true);
       INSERT INTO firmante (nombre, numero_identificacion, activo, debe_cambiar_password)
         VALUES ('M0 FICTICIO F06', '9999900006', true, false);
       RESET search_path;`,
    ],
  });
});

after(async () => {
  for (const b of bases) await eliminarBd(b);
});

// ── V8 Aislamiento ─────────────────────────────────────────────────────────
test("V8: solo se ejecuta sobre el PostgreSQL efímero del ejecutor aislado", { skip: sinPg }, async () => {
  assert.ok(pgEfimero, "PG efímero declarado por el ejecutor");
  const c = await conectar(principal);
  try {
    const { rows } = await c.query(
      "SELECT current_database() AS bd, current_setting('cluster_name') AS cluster, inet_server_addr() IS NULL AS socket",
    );
    assert.match(rows[0].bd, /^sith_t_[0-9a-f]{12}$/);
    assert.match(rows[0].cluster, /^sith-test-/);
    assert.equal(rows[0].socket, true);
  } finally {
    await c.end();
  }
  for (const [nombre, sql] of [["agregado", AGREGADO], ["listas", LISTAS], ["compatibilidad", COMPAT]]) {
    const codigo = sql.replace(/--.*$/gm, ""); // los comentarios pueden mencionar lo que NO se hace
    assert.doesNotMatch(codigo, /\.env|process\.env|DATABASE_URL|PGPASSWORD|pg_read_file|lo_import|COPY\s/i, `${nombre}: sin configuración real ni archivos`);
  }
});

// ── V1 Exactitud ───────────────────────────────────────────────────────────
test("V1: los recuentos coinciden con la tabla de resultados esperados escrita antes", { skip: sinPg }, async () => {
  const v = porId(await verificacion(principal));
  const esperado = Object.fromEntries(Object.entries(ESPERADOS.principal).map(([k, n]) => [k, String(n)]));
  const cifras = Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith("K") && !k.startsWith("A.")));
  assert.deepEqual(cifras, esperado, "todas las cifras, ni más ni menos");
  for (const [k, val] of Object.entries(ESPERADOS.alerta_principal)) assert.equal(v[k], val, k);
  for (const [k, val] of Object.entries(ESPERADOS.capacidades_principal)) assert.equal(v[k], val, k);
  assert.match(v["K02"], /^SI \(/, "pgcrypto presente en el baseline");
  assert.match(v["K08.VERSION"], /^\d{5,6}$/);
  assert.match(v["K03.ROLES_ESCRITURA"], /^\d+$/);
});

test("V1: los cargos equivalentes declarados cambian el titular único posible (C20)", { skip: sinPg }, async () => {
  const v = porId(await verificacion(principal, { cargos_equivalentes: ESPERADOS.cargos_equivalentes_prueba }));
  for (const [k, n] of Object.entries(sinNota(ESPERADOS.con_equivalencias))) assert.equal(v[k], String(n), k);
});

// ── V2 Solo lectura ────────────────────────────────────────────────────────
test("V2: la plantilla solo contiene BEGIN READ ONLY, SET LOCAL, una consulta y ROLLBACK", () => {
  for (const [nombre, sql] of [["agregado", AGREGADO], ["listas", LISTAS], ["compatibilidad", COMPAT]]) {
    const primeras = analizarSql(sql).sentencias.map((s) => s.tokens[0]?.valor);
    assert.equal(primeras[0], "BEGIN", nombre);
    assert.match(analizarSql(sql).sentencias[0].texto, /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;?$/, nombre);
    assert.equal(primeras.at(-1), "ROLLBACK", nombre);
    assert.deepEqual([...new Set(primeras.slice(1, -1))].sort(), ["SET", "WITH"], `${nombre}: sin DDL ni DML`);
    for (const s of analizarSql(sql).sentencias.filter((x) => x.tokens[0]?.valor === "SET")) {
      assert.equal(s.tokens[1]?.valor, "LOCAL", `${nombre}: SET siempre LOCAL`);
    }
  }
});

test("V2: cualquier escritura inyectada falla por la transacción READ ONLY", { skip: sinPg }, async () => {
  const punto = "SET LOCAL lock_timeout = '10s';";
  for (const inyeccion of [
    "INSERT INTO core.cargo (nombre) VALUES ('M0 FICTICIO INYECTADO');",
    "UPDATE core.firmante SET activo = activo;",
    "CREATE TEMP TABLE m0_inyectada (x int);",
  ]) {
    const mutada = AGREGADO.replace(punto, `${punto}\n${inyeccion}`);
    assert.notEqual(mutada, AGREGADO);
    assert.match(await ejecutarConError(principal, mutada, { corte: CORTE }), /read-only transaction/);
  }
});

test("V2: el catálogo y los datos no cambian al ejecutar las tres plantillas", { skip: sinPg }, async () => {
  const huella = async () => {
    const c = await conectar(principal);
    try {
      const cat = await c.query(`SELECT md5(string_agg(x, ',' ORDER BY x)) AS h FROM (
          SELECT 'c' || oid::text || relname::text || relkind::text FROM pg_class
          UNION ALL SELECT 'p' || oid::text || proname::text FROM pg_proc
          UNION ALL SELECT 'r' || oid::text || rolname::text FROM pg_roles
          UNION ALL SELECT 'n' || oid::text || nspname::text FROM pg_namespace) t(x)`);
      const tablas = await c.query("SELECT schemaname || '.' || tablename AS t FROM pg_tables WHERE schemaname IN ('core', 'public') ORDER BY 1");
      const datos = [];
      for (const { t } of tablas.rows) {
        const r = await c.query(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x`);
        datos.push(`${t}:${r.rows[0].h}`);
      }
      return { catalogo: cat.rows[0].h, datos };
    } finally {
      await c.end();
    }
  };
  const antes = await huella();
  await protegido(principal);
  await verificacion(principal);
  await ejecutar(principal, LISTAS, { listas_autorizadas: "si" });
  await ejecutar(principal, COMPAT);
  assert.deepEqual(await huella(), antes);
});

// ── V3 Sin datos individuales ──────────────────────────────────────────────
test("V3: la salida protegida no contiene cédulas, UUID, hashes, rutas ni nombres", { skip: sinPg }, async () => {
  const csv = aCsv(await protegido(principal), CABECERA);
  const r = verificarSalida(csv);
  assert.deepEqual(r.errores, [], "verificador automático");
  assert.equal(r.ok, true);
  // Además, ningún valor concreto del conjunto ficticio aparece en el texto.
  const c = await conectar(principal);
  try {
    const { rows } = await c.query(`
      SELECT numero_identificacion AS v FROM core.servidor UNION SELECT nombres FROM core.servidor
      UNION SELECT id::text FROM core.servidor UNION SELECT numero_identificacion FROM core.firmante
      UNION SELECT nombre FROM core.firmante UNION SELECT id::text FROM core.firmante
      UNION SELECT password_hash FROM core.firmante UNION SELECT password_hash FROM core.usuario_servidor
      UNION SELECT p12_path FROM core.servidor UNION SELECT p12_path FROM core.firmante
      UNION SELECT nombre FROM core.unidad_organica UNION SELECT id::text FROM core.accion_personal`);
    for (const { v } of rows) {
      const t = v?.trim();
      if (t && t.length >= 6) assert.equal(csv.includes(t), false, "un valor individual del conjunto aparece en la salida");
    }
  } finally {
    await c.end();
  }
});

test("V3: el catálogo cerrado del verificador coincide fila a fila con la plantilla (B-03)", { skip: sinPg }, async () => {
  const filas = await protegido(principal);
  assert.deepEqual(
    filas.map((f) => ({ orden: Number(f.orden), id: f.id, tipo: f.tipo, etiqueta: f.etiqueta })),
    CATALOGO.filas.map((f) => ({ orden: f.orden, id: f.id, tipo: f.tipo, etiqueta: f.etiqueta })),
  );
  // También en el esquema legado (N/D) y en la variante: mismo catálogo.
  for (const bd of [legado, variante]) {
    assert.deepEqual((await protegido(bd)).map((f) => f.id), CATALOGO.filas.map((f) => f.id));
  }
  assert.deepEqual(Object.keys(filas[0]), CABECERA);
});

test("V3: el verificador rechaza la salida en modo verificación y la de las listas", { skip: sinPg }, async () => {
  const cruda = verificarSalida(aCsv(await verificacion(principal), CABECERA));
  assert.equal(cruda.ok, false);
  assert.ok(cruda.errores.some((e) => /fuera de las bandas/.test(e)));
  const filas = await ejecutar(principal, LISTAS, { listas_autorizadas: "si" });
  const listas = verificarSalida(aCsv(filas, Object.keys(filas[0])));
  assert.equal(listas.ok, false);
  for (const regla of [/UUID/, /posible cédula/, /listas/, /cabecera/]) assert.ok(listas.errores.some((e) => regla.test(e)), String(regla));
  // El informe de errores no reproduce el contenido que incumple.
  assert.equal(listas.errores.join("\n").includes("FICTICIO S"), false);
});

test("V3 (B-03): rechaza nombres genéricos y alteraciones sin patrones especiales, sin reproducirlos", { skip: sinPg }, async () => {
  const base = await protegido(principal);
  const csv = (filas) => aCsv(filas, CABECERA);
  assert.equal(verificarSalida(csv(base)).ok, true);
  const clon = () => base.map((f) => ({ ...f }));
  const con = (fn) => {
    const f = clon();
    fn(f);
    return f;
  };
  const casos = {
    // Caso de la revisión de Codex: solo la cabecera y T.PERSONAS con un nombre como etiqueta.
    "nombre como única fila": [{ orden: 100, id: "T.PERSONAS", tipo: "CONTROL", etiqueta: "MARIA DE PRUEBA", valor: "5" }],
    "nombre en una etiqueta": con((f) => (f[0].etiqueta = "MARIA DE PRUEBA")),
    "nombre como valor": con((f) => (f[1].valor = "JUAN PRUEBA")),
    "nombre en una capacidad": con((f) => (f.find((x) => x.id === "K03.SUPERUSUARIOS").valor = "postgres admin")),
    "nombre en migraciones": con((f) => (f.find((x) => x.id === "K08.MIGRACIONES").valor = "0000,ana")),
    "fila añadida": con((f) => f.splice(3, 0, { ...f[3], id: "C99", etiqueta: "PEDRO DE PRUEBA" })),
    "fila añadida con formato válido": con((f) => f.push({ orden: 999, id: "X", tipo: "ALERTA", etiqueta: "x", valor: "NO" })),
    "fila omitida": con((f) => f.splice(5, 1)),
    "fila repetida": con((f) => f.splice(5, 0, { ...f[5] })),
    "filas reordenadas": con((f) => ([f[1], f[2]] = [f[2], f[1]])),
    "tipo alterado": con((f) => (f[1].tipo = "COMPLEMENTARIA")),
    "orden alterado": con((f) => (f[1].orden = 777)),
    "recuento exacto": con((f) => (f[0].valor = "42")),
    "recuento pequeño exacto": con((f) => (f[1].valor = "3")),
    "marca de protección antigua": con((f) => (f[1].valor = "<5")),
    "N/D fuera de C19": con((f) => (f[1].valor = "N/D")),
    "alerta alterada": con((f) => (f.find((x) => x.id === "A.NO_PREVISTOS").valor = "QUIZA")),
  };
  for (const [nombre, filas] of Object.entries(casos)) {
    const r = verificarSalida(csv(filas));
    assert.equal(r.ok, false, nombre);
    // Cada mensaje sigue una plantilla fija (número de línea o fila + regla): nunca reproduce el contenido.
    for (const e of r.errores) {
      assert.match(
        e,
        /^(línea \d+: [^\d"]+|faltan \d+ filas del catálogo al final del archivo|número de filas distinto del catálogo|cabecera distinta [^\d"]+|línea \d+: valor fuera del formato [A-Z_]+)$/,
        `${nombre}: mensaje con plantilla fija`,
      );
      for (const t of ["MARIA", "JUAN", "PEDRO", "postgres", "QUIZA"]) assert.equal(e.includes(t), false, nombre);
    }
  }
  // Columna adicional (p. ej. la antigua «proteccion») o cabecera alterada.
  assert.equal(verificarSalida(aCsv(base.map((f) => ({ ...f, proteccion: "" })), [...CABECERA, "proteccion"])).ok, false);
});

// ── V4 Publicación por bandas e inferencia (B-02) ──────────────────────────
const banda = (n) => {
  const cortes = [10, 20, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
  const i = cortes.findIndex((c) => n < c);
  return i === -1 ? BANDAS.at(-1) : BANDAS[i];
};
const intervalo = (v) => {
  if (v === "10000+") return [10000, Infinity];
  const m = /^(\d+)-(\d+)$/.exec(v);
  if (m) return [Number(m[1]), Number(m[2])];
  if (/^\d+$/.test(v)) return [Number(v), Number(v)];
  if (v === "<5") return [1, 4]; // política anterior (rev. 1), solo para demostrar la fuga
  if (v === "PROTEGIDO") return [5, Infinity];
  throw new Error("valor sin intervalo");
};

/**
 * Cotas deducibles por un tercero que conoce la salida y las relaciones entre
 * cifras: propagación de cotas enteras hasta punto fijo sobre restricciones
 * lineales Σ a·x = c o Σ a·x ≤ c (a = ±1) y x ≥ 0.
 */
function deducir(valores, restricciones) {
  const b = new Map(Object.entries(valores).map(([k, v]) => [k, [...v]]));
  const term = (a, k, extremo) => {
    const [lo, hi] = b.get(k);
    return a > 0 ? (extremo === "max" ? hi : lo) : extremo === "max" ? -lo : -hi;
  };
  for (let vuelta = 0, cambio = true; cambio && vuelta < 500; vuelta++) {
    cambio = false;
    for (const { coef, op, c } of restricciones) {
      const ks = Object.keys(coef);
      for (const j of ks) {
        const otros = ks.filter((k) => k !== j);
        const sMax = otros.reduce((s, k) => s + term(coef[k], k, "max"), 0);
        const sMin = otros.reduce((s, k) => s + term(coef[k], k, "min"), 0);
        let [lo, hi] = b.get(j);
        const rMax = c - sMin; // a_j·x_j ≤ rMax
        const rMin = c - sMax; // a_j·x_j ≥ rMin (solo en igualdades)
        if (coef[j] > 0) {
          hi = Math.min(hi, rMax);
          if (op === "=") lo = Math.max(lo, rMin);
        } else {
          lo = Math.max(lo, -rMax);
          if (op === "=") hi = Math.min(hi, -rMin);
        }
        lo = Math.max(lo, 0);
        if (lo !== b.get(j)[0] || hi !== b.get(j)[1]) {
          b.set(j, [lo, hi]);
          cambio = true;
        }
      }
    }
  }
  return Object.fromEntries(b);
}

/** Relaciones que un tercero conoce: grupos de cuadre, subconjuntos y la alerta. */
function relaciones(sufijo = "") {
  const r = [];
  const x = (id) => id + sufijo;
  for (const { total, partes } of Object.values(grupos())) {
    r.push({ op: "=", c: 0, coef: { [x(total)]: -1, ...Object.fromEntries(partes.map((p) => [x(p), 1])) } });
  }
  const menor = (a, bs) => r.push({ op: "<=", c: 0, coef: { [x(a)]: 1, ...Object.fromEntries(bs.map((y) => [x(y), -1])) } });
  menor("C18.PERMISO", ["C17.PERMISO.PENDIENTE"]);
  menor("C26.PERMISO", ["C17.PERMISO.PENDIENTE"]);
  const vacEnCurso = ["C17.VACACION.PENDIENTE_JEFE", "C17.VACACION.PENDIENTE_GERENTE", "C17.VACACION.PENDIENTE_UATH"];
  menor("C18.VACACION", vacEnCurso);
  menor("C26.VACACION", vacEnCurso);
  menor("C18.ACCION", ["C17.ACCION.EN_FIRMA"]);
  menor("C26.ACCION", ["C17.ACCION.BORRADOR", "C17.ACCION.EN_FIRMA"]);
  menor("C20", ["C17.ACCION.BORRADOR", "C17.ACCION.EN_FIRMA"]);
  menor("C28.FIRMANTES", ["C28.REFERENCIAS"]);
  for (const id of ["C11", "C14"]) menor(id, ["T.PERSONAS"]);
  return r;
}
/**
 * Lo que la alerta A.NO_PREVISTOS revela (contrato documentado, rev. 3):
 * SI ⇒ Σ componentes ≥ 1 (al menos uno es ≥ 1); NO ⇒ Σ componentes ≤ 0, es
 * decir, cada componente (C00 y cada OTRO publicado) vale exactamente 0.
 */
const componentesAlerta = (pub) => Object.keys(pub).filter((k) => (k === "C00" || k.endsWith(".OTRO")) && pub[k] !== "N/D");
const alerta = (pub, sufijo = "") => {
  const coef = Object.fromEntries(componentesAlerta(pub).map((k) => [k + sufijo, -1]));
  if (pub["A.NO_PREVISTOS"] === "SI") return [{ op: "<=", c: -1, coef }];
  if (pub["A.NO_PREVISTOS"] === "NO") return [{ op: "<=", c: 0, coef: Object.fromEntries(Object.keys(coef).map((k) => [k, 1])) }];
  throw new Error("alerta sin valor admitido");
};
const cotasDe = (pub, sufijo = "") =>
  Object.fromEntries(
    CATALOGO.filas.filter((f) => f.formato.startsWith("BANDA") && pub[f.id] !== "N/D").map((f) => [f.id + sufijo, intervalo(pub[f.id])]),
  );

/**
 * Extracto mínimo para destinatarios fuera de la custodia (equipo técnico y
 * revisión independiente), según el instructivo §4.1. Excluye la alerta, sus
 * componentes (C00 y OTRO), K03 y los desgloses no necesarios para planificar.
 */
const EXTRACTO = [
  "T.PERSONAS", "C01", "C02", "C03", "C04", "C05", "C06", "C09", "C10", "C12", "C21", "C22", "C23", "C24", "C25",
  "C25.TIPO_NO_ADMITIDO", "C25.NUMERO_NO_VALIDO", "C11",
  "T.CUENTAS_ACTIVAS.SERVIDOR", "C07.SERVIDOR", "C08.SERVIDOR", "T.CUENTAS_ACTIVAS.FIRMANTE", "C07.FIRMANTE", "C08.FIRMANTE",
  "C18", "C20", "C26", "C27", "C28.FIRMANTES", "T.PERMISO", "T.VACACION", "T.ACCION",
  "K01", "K02", "K08.VERSION", "K08.MIGRACIONES", "K09", "K10", "K11",
];

test("V4 (B-02): toda cifra se publica solo como la banda de su valor; ninguna exacta", { skip: sinPg }, async () => {
  const crudo = porId(await verificacion(principal));
  const filas = await protegido(principal);
  const pub = porId(filas);
  for (const [k, v] of Object.entries(sinNota(ESPERADOS.bandas_principal))) assert.equal(pub[k], v, k);
  for (const f of CATALOGO.filas) {
    if (f.formato.startsWith("BANDA")) assert.equal(pub[f.id], banda(Number(crudo[f.id])), f.id);
    else assert.equal(pub[f.id], crudo[f.id], `${f.id}: capacidades y alerta iguales en ambos modos`);
  }
  // Las partes de cada grupo suman el total en los valores reales (cuadre).
  for (const [nombre, { total, partes }] of Object.entries(grupos())) {
    assert.ok(total && partes.length >= 2, `${nombre}: total y partes`);
    assert.equal(partes.reduce((s, p) => s + Number(crudo[p]), 0), Number(crudo[total]), `${nombre}: cuadre`);
  }
});

test("V4 (B-02): el caso 6 = 1 + 5 era deducible con la política anterior y no lo es con bandas", () => {
  const coef = { T: -1, A: 1, B: 1, C: 1, D: 1 };
  const grupo = [{ op: "=", c: 0, coef }];
  // Política rev. 1: total 6 publicado, A «<5», B «PROTEGIDO», C y D en 0.
  const antes = deducir({ T: intervalo("6"), A: intervalo("<5"), B: intervalo("PROTEGIDO"), C: [0, 0], D: [0, 0] }, grupo);
  assert.deepEqual(antes.A, [1, 1], "la revisión 1 permitía deducir A = 1 (hallazgo B-02)");
  assert.deepEqual(antes.B, [5, 5]);
  // Política rev. 2: todo como banda (sin alerta en este grupo).
  const valores = { T: 6, A: 1, B: 5, C: 0, D: 0 };
  const despues = deducir(Object.fromEntries(Object.entries(valores).map(([k, v]) => [k, intervalo(banda(v))])), grupo);
  for (const k of Object.keys(valores)) assert.ok(despues[k][1] >= 9, `${k}: cota superior ≥ 9`);
});

test("V4 (B-02 residual): la alerta revela información exacta — NO ⇒ ceros exactos; SI ⇒ presencia sin identificar cuál", () => {
  // Tres componentes publicados en «0-9» y la alerta (modelo sintético del contrato documentado).
  const pub = { C00: "0-9", "C17.PERMISO.OTRO": "0-9", "C19.OTRO": "0-9", X: "0-9" };
  const cotas = { C00: [0, 9], "C17.PERMISO.OTRO": [0, 9], "C19.OTRO": [0, 9], X: [0, 9] };
  const no = deducir(cotas, alerta({ ...pub, "A.NO_PREVISTOS": "NO" }));
  for (const k of ["C00", "C17.PERMISO.OTRO", "C19.OTRO"]) assert.deepEqual(no[k], [0, 0], `${k}: con NO vale exactamente 0`);
  assert.deepEqual(no.X, [0, 9], "la alerta no afecta a cifras ajenas a ella");
  const si = deducir(cotas, alerta({ ...pub, "A.NO_PREVISTOS": "SI" }));
  for (const k of ["C00", "C17.PERMISO.OTRO", "C19.OTRO"]) assert.deepEqual(si[k], [0, 9], `${k}: con SI no se identifica cuál es ≥ 1`);
  // Si solo quedara un componente publicado, SI revelaría su presencia (≥ 1): por eso la alerta
  // queda bajo custodia. En la plantilla hay siempre al menos 5 (C00 y los 4 OTRO de trámites).
  const uno = deducir({ C00: [0, 9] }, alerta({ C00: "0-9", "A.NO_PREVISTOS": "SI" }));
  assert.deepEqual(uno.C00, [1, 9]);
  assert.ok(CATALOGO.filas.filter((f) => f.id === "C00" || (f.id.endsWith(".OTRO") && !f.id.startsWith("C19"))).length >= 5);
});

test("V4 (B-02): con las relaciones modeladas, fuera de la alerta ninguna cota superior baja de 9; con NO sus componentes son 0", { skip: sinPg }, async () => {
  const vistos = new Set();
  for (const bd of [principal, variante, legado]) {
    const crudo = porId(await verificacion(bd));
    const pub = porId(await protegido(bd));
    vistos.add(pub["A.NO_PREVISTOS"]);
    const conocidas = cotasDe(pub);
    const cotas = deducir(conocidas, [...relaciones(), ...alerta(pub)].filter((r) => Object.keys(r.coef).every((k) => k in conocidas)));
    const comp = new Set(componentesAlerta(pub));
    for (const [id, [lo, hi]] of Object.entries(cotas)) {
      assert.ok(lo <= Number(crudo[id]) && Number(crudo[id]) <= hi, `${id}: cotas coherentes con el valor real`);
      if (comp.has(id) && pub["A.NO_PREVISTOS"] === "NO") {
        assert.deepEqual([lo, hi], [0, 0], `${id}: con alerta NO se deduce exactamente 0 (revelación documentada)`);
      } else {
        assert.ok(hi >= 9, `${id}: la cota superior deducible no baja de 9 (relaciones modeladas)`);
        if (comp.has(id)) assert.equal(lo, 0, `${id}: con alerta SI no se identifica el componente presente`);
      }
    }
  }
  assert.deepEqual([...vistos].sort(), ["NO", "SI"], "se ejercitan ambos valores de la alerta");
});

test("V4 (B-02): el extracto mínimo para destinatarios externos excluye la alerta y sus componentes", { skip: sinPg }, async () => {
  const ids = new Set(CATALOGO.filas.map((f) => f.id));
  for (const id of EXTRACTO) assert.ok(ids.has(id), `${id}: pertenece al catálogo`);
  for (const id of EXTRACTO) assert.ok(id !== "A.NO_PREVISTOS" && id !== "C00" && !id.endsWith(".OTRO") && !id.startsWith("K03"), id);
  for (const bd of [principal, variante, legado]) {
    const pub = porId(await protegido(bd));
    // Un tercero que solo recibe el extracto conoce la estructura (grupos y subconjuntos) pero no
    // las demás cifras: se modelan como desconocidas, [0, ∞).
    const cotas = Object.fromEntries(
      CATALOGO.filas.filter((f) => f.formato.startsWith("BANDA")).map((f) => [f.id, EXTRACTO.includes(f.id) && pub[f.id] !== "N/D" ? intervalo(pub[f.id]) : [0, Infinity]]),
    );
    const r = deducir(cotas, relaciones());
    for (const id of EXTRACTO.filter((x) => x in r)) assert.ok(r[id][1] >= 9, `${id}: cota superior ≥ 9 dentro del extracto`);
  }
});

test("V4 (B-02): dos entregas sucesivas con cambios conocidos de 1–4 no acotan a 1–4 ninguna cifra ajena a la alerta", { skip: sinPg }, async () => {
  // Primera entrega: conjunto principal; segunda: variante (cambios declarados en esperados.json,
  // supuestos conocidos con exactitud por el tercero: es el peor caso de comparación de entregas).
  // Comprobación sobre relaciones modeladas, no demostración: otras inferencias son posibles.
  const pub1 = porId(await protegido(principal));
  const pub2 = porId(await protegido(variante));
  const crudo1 = porId(await verificacion(principal));
  const crudo2 = porId(await verificacion(variante));
  const cotas = { ...cotasDe(pub1, "@1"), ...cotasDe(pub2, "@2") };
  const delta = [];
  for (const f of CATALOGO.filas.filter((x) => x.formato.startsWith("BANDA"))) {
    const d = Number(crudo2[f.id]) - Number(crudo1[f.id]);
    assert.ok(d >= 0 && d <= 4, `${f.id}: los cambios entre entregas del conjunto son de 0 a 4`);
    delta.push({ op: "=", c: d, coef: { [`${f.id}@2`]: 1, [`${f.id}@1`]: -1 } });
  }
  assert.equal(pub1["A.NO_PREVISTOS"], "SI");
  assert.equal(pub2["A.NO_PREVISTOS"], "SI");
  const r = deducir(cotas, [...relaciones("@1"), ...relaciones("@2"), ...alerta(pub1, "@1"), ...alerta(pub2, "@2"), ...delta]);
  for (const [id, [, hi]] of Object.entries(r)) assert.ok(hi >= 5, `${id}: no queda acotada a 1–4`);
});

// ── V5 Exclusividad ────────────────────────────────────────────────────────
test("V5: cada persona del conjunto cae en exactamente una categoría excluyente", { skip: sinPg }, async () => {
  const c = await conectar(principal);
  let servidores, cuentas, firmantes;
  try {
    servidores = (
      await c.query("SELECT id, tipo_identificacion AS tipo, numero_identificacion AS ced, nombres AS nombre, activo FROM core.servidor")
    ).rows;
    cuentas = new Map((await c.query("SELECT servidor_id, activo FROM core.usuario_servidor")).rows.map((r) => [r.servidor_id, r]));
    firmantes = (await c.query("SELECT id, numero_identificacion AS ced, nombre, activo FROM core.firmante")).rows;
  } finally {
    await c.end();
  }
  // Oráculo independiente en JS de las definiciones del plan (no reutiliza el SQL).
  const recorte = (s) => (s == null ? null : s.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, ""));
  const unidades = new Map();
  const unidad = (k, valida) => unidades.get(k) ?? (unidades.set(k, { valida, S: [], F: [] }), unidades.get(k));
  for (const s of servidores) {
    const t = recorte(s.ced);
    // Q-R5: solo el tipo cédula (literal canónico 'Cedula', sin otra transformación que los espacios exteriores).
    const v = recorte(s.tipo) === "Cedula" && /^\d{10}$/.test(t ?? "");
    unidad(v ? `C:${t}` : `S:${s.id}`, v).S.push(s);
  }
  for (const f of firmantes) {
    const t = recorte(f.ced);
    const v = /^\d{10}$/.test(t ?? "");
    unidad(v ? `C:${t}` : `F:${f.id}`, v).F.push(f);
  }
  const clasificar = (u) => {
    const fAct = u.F.filter((f) => f.activo);
    if (!u.valida) return u.F.length ? (fAct.length ? "C10" : "C12") : "C25";
    if (u.F.length > 1 && fAct.length) return "C09";
    if (u.S.length > 1) return "C00";
    const s = u.S[0];
    if (fAct.length) return !s ? "C03" : s.activo ? "C04" : "C06";
    if (!s) return u.F.length > 1 ? "C12" : "C22";
    if (!s.activo) return "C21";
    const cta = cuentas.get(s.id);
    if (!cta) return u.F.length ? "C23" : "C02";
    if (!cta.activo) return "C24";
    return u.F.length ? "C05" : "C01";
  };
  const marca = (x) => x.nombre.replace("M0 FICTICIO ", "");
  const obtenido = {};
  for (const u of unidades.values()) {
    const clave = [...u.S.map(marca).sort(), ...u.F.map(marca).sort()].join("+");
    assert.equal(obtenido[clave], undefined, "cada persona aparece una sola vez");
    obtenido[clave] = clasificar(u);
  }
  assert.deepEqual(obtenido, sinNota(ESPERADOS.personas), "clasificación individual esperada");

  // La plantilla coincide con el oráculo en cada categoría y la partición es exhaustiva.
  const v = porId(await verificacion(principal));
  const excluyentes = (await verificacion(principal)).filter((f) => f.tipo === "EXCLUYENTE").map((f) => f.id);
  assert.deepEqual(
    excluyentes.sort(),
    ["C00", "C01", "C02", "C03", "C04", "C05", "C06", "C09", "C10", "C12", "C21", "C22", "C23", "C24", "C25"],
  );
  const cuenta = (cat) => Object.values(obtenido).filter((x) => x === cat).length;
  for (const cat of excluyentes) assert.equal(v[cat], String(cuenta(cat)), cat);
  assert.equal(excluyentes.reduce((s, cat) => s + Number(v[cat]), 0), Number(v["T.PERSONAS"]));
  assert.equal(Number(v["T.PERSONAS"]), unidades.size);
});

// ── V6 Esquemas ────────────────────────────────────────────────────────────
test("V6: variante sin ux_firmante_cedula (C09 exacto) y con estado no previsto (OTRO)", { skip: sinPg }, async () => {
  const v = porId(await verificacion(variante));
  const esperado = { ...ESPERADOS.principal, ...sinNota(ESPERADOS.variante_sin_indice) };
  for (const [k, n] of Object.entries(esperado)) assert.equal(v[k], String(n), k);
  for (const [k, val] of Object.entries(ESPERADOS.capacidades_variante_sin_indice)) assert.equal(v[k], val, k);
  assert.equal(verificarSalida(aCsv(await protegido(variante), CABECERA)).ok, true);
  // Tipo nulo (solo posible sin NOT NULL): no se vincula y cuenta como tipo no admitido.
  const listas = await ejecutar(variante, LISTAS, { listas_autorizadas: "si" });
  const s42 = listas.find((f) => f.nombre === "M0 FICTICIO S42");
  assert.equal(s42.categoria, "C25");
  assert.match(s42.detalle, /^TIPO_NO_ADMITIDO; tipo NULL$/);
});

test("V6: esquema solo con el baseline (sin 0001–0004): compatible, con N/D donde falta", { skip: sinPg }, async () => {
  const compat = await ejecutar(legado, COMPAT);
  const resumen = compat.find((f) => f.objeto === "RESUMEN");
  assert.equal(resumen.estado, "APTO");
  const ausentes = compat.filter((f) => f.estado === "AUSENTE");
  assert.ok(ausentes.length > 0 && ausentes.every((f) => f.requisito === "OPCIONAL"));
  const v = porId(await verificacion(legado));
  assert.equal(v.C19, "N/D");
  assert.equal(v["C19.SERVIDOR"], "N/D");
  assert.equal(v.K09, "NO");
  assert.equal(v.K10, "NO");
  assert.equal(v.K11, "NO");
  assert.equal(v["A.NO_PREVISTOS"], "NO", "sin C00 ni OTRO (C19 N/D no cuenta)");
  assert.equal(v["T.PERSONAS"], "2");
  assert.equal(v.C01, "1");
  assert.equal(v.C03, "1");
  assert.equal(v["C07.SERVIDOR.PENDIENTE_ENTREGA"], "1", "sin vigencia en el esquema → pendiente de entrega");
  const pub = await protegido(legado);
  assert.equal(verificarSalida(aCsv(pub, CABECERA)).ok, true);
  assert.equal(porId(pub).C19, "N/D");
  // Compatibilidad del esquema completo: todo presente.
  const completo = await ejecutar(principal, COMPAT);
  assert.ok(completo.every((f) => f.estado === "PRESENTE" || f.objeto === "RESUMEN"));
  assert.equal(completo.find((f) => f.objeto === "RESUMEN").estado, "APTO");
});

// ── V7 Determinismo ────────────────────────────────────────────────────────
test("V7: dos ejecuciones dan el mismo resultado", { skip: sinPg }, async () => {
  assert.deepEqual(await verificacion(principal), await verificacion(principal));
  assert.deepEqual(await protegido(principal), await protegido(principal));
  const listas = () => ejecutar(principal, LISTAS, { listas_autorizadas: "si" });
  assert.deepEqual(await listas(), await listas());
});

// ── V9 Listas de resolución ────────────────────────────────────────────────
test("V9: la plantilla de listas exige autorización expresa", { skip: sinPg }, async () => {
  assert.match(await ejecutarConError(principal, LISTAS), /listas de resolucion no autorizadas/);
  assert.match(
    await ejecutarConError(principal, LISTAS, { listas_autorizadas: "si", bd_esperada: "otra_base" }),
    /no es la declarada/,
  );
});

test("V9: produce los casos individuales esperados, coherentes con el agregado", { skip: sinPg }, async () => {
  const filas = await ejecutar(principal, LISTAS, { listas_autorizadas: "si" });
  assert.ok(filas.every((f) => f.marca === "LISTA_RESOLUCION_CUSTODIA_UATH"));
  const marca = (f) => {
    const corta = (f.nombre ?? "").replace("M0 FICTICIO ", "");
    if (f.categoria === "C20" || (f.categoria === "C26" && f.tabla === "core.accion_personal")) return `A${Number(f.ref.slice(-2))}`;
    if (f.categoria === "C26" && f.tabla === "core.permiso_solicitud") return `P:${corta}:${f.detalle.split(";")[0].replace("estado ", "")}`;
    if (f.categoria === "C26" && f.tabla === "core.vacacion_solicitud") return `V:${corta}:${f.detalle.split(";")[0].replace("estado ", "")}`;
    return corta;
  };
  const obtenido = {};
  for (const f of filas.filter((x) => x.categoria !== "K03")) (obtenido[f.categoria] ??= []).push(marca(f));
  for (const k of Object.keys(obtenido)) obtenido[k].sort();
  const esperado = Object.fromEntries(Object.entries(sinNota(ESPERADOS.listas_resolucion)).map(([k, v]) => [k, [...v].sort()]));
  assert.deepEqual(obtenido, esperado);
  assert.ok(filas.some((f) => f.categoria === "K03"), "roles con escritura para la declaración §9.7");

  // Coherencia con el agregado: mismos recuentos.
  const v = porId(await verificacion(principal));
  for (const cat of ["C10", "C25", "C20", "C26", "C27"]) assert.equal(String(obtenido[cat].length), v[cat], cat);
  // B-01: el motivo de cada C25 coincide con el esperado y con el desglose del agregado.
  const motivo = Object.fromEntries(
    filas.filter((f) => f.categoria === "C25").map((f) => [f.nombre.replace("M0 FICTICIO ", ""), f.detalle.split(";")[0]]),
  );
  assert.deepEqual(motivo, sinNota(ESPERADOS.listas_c25_motivo));
  for (const m of ["TIPO_NO_ADMITIDO", "NUMERO_NO_VALIDO"]) {
    assert.equal(String(Object.values(motivo).filter((x) => x === m).length), v[`C25.${m}`], m);
  }
  // La colisión de número entre tipos distintos (S36 pasaporte / F36) es un grupo C11, sin vinculación.
  const c11 = filas.filter((f) => f.categoria === "C11");
  const g36 = c11.find((f) => f.nombre === "M0 FICTICIO S36").detalle.split(";")[0];
  assert.deepEqual(c11.filter((f) => f.detalle.startsWith(g36 + ";") || f.detalle === g36).map((f) => f.nombre).sort(), ["M0 FICTICIO F36", "M0 FICTICIO S36"]);
  assert.equal(String(new Set(filas.filter((f) => f.categoria === "C11").map((f) => f.detalle.split(";")[0])).size), v.C11, "C11");
  // Las listas no forman parte del informe agregado: ninguna marca de lista en él.
  const agregado = aCsv(await protegido(principal), CABECERA);
  assert.equal(agregado.includes("LISTA_RESOLUCION"), false);
});

// ── Salvaguardas internas (cuadre, definiciones, modo y base declarada) ────
test("Salvaguardas: aborta si una cifra no cuadra, falta su definición, el modo o la base no son los admitidos", { skip: sinPg }, async () => {
  const sinCuadre = AGREGADO.replace(
    "SELECT 'T.PERMISO', count(*), false FROM core.permiso_solicitud",
    "SELECT 'T.PERMISO', count(*), false FROM core.permiso_solicitud WHERE estado <> 'RECHAZADO'",
  );
  assert.notEqual(sinCuadre, AGREGADO);
  assert.match(await ejecutarConError(principal, sinCuadre, { corte: CORTE }), /grupo sin cuadre: PERM/);

  const sinDefinicion = AGREGADO.replace(/^\s*\(124, 'C24',.*$/m, "");
  assert.notEqual(sinDefinicion, AGREGADO);
  assert.match(await ejecutarConError(principal, sinDefinicion, { corte: CORTE }), /cifra sin definicion: C24/);

  assert.match(await ejecutarConError(principal, AGREGADO, { modo: "crudo" }), /modo no admitido/);
  assert.match(await ejecutarConError(principal, AGREGADO, { bd_esperada: "gestion_rrhh_dev" }), /no es la declarada/);
  assert.equal((await ejecutar(principal, AGREGADO, { bd_esperada: principal, corte: CORTE })).length > 0, true);

  // El modo verificación se rechaza fuera de una base sith_t_<hex> (aunque sea efímera).
  const otra = "m0_guarda_" + Math.random().toString(16).slice(2, 10);
  const admin = await conectar();
  try {
    await admin.query(`CREATE DATABASE ${otra}`);
  } finally {
    await admin.end();
  }
  try {
    await migrar(otra);
    assert.match(await ejecutarConError(otra, AGREGADO, { modo: "verificacion" }), /modo verificacion solo se admite/);
  } finally {
    const a = await conectar();
    try {
      await a.query(`DROP DATABASE IF EXISTS ${otra} WITH (FORCE)`);
    } finally {
      await a.end();
    }
  }
});

test("verificar-salida: analizador CSV, cabecera y formatos cerrados", () => {
  assert.deepEqual(leerCsv('a,"b,c",""\n1,"x ""y""",\n'), [["a", "b,c", ""], ["1", 'x "y"', ""]]);
  assert.equal(verificarSalida("x,y\n1,2\n").ok, false);
  // Salida sintética conforme al catálogo: bandas, N/D en C19, capacidades y alerta.
  const valorDe = { BANDA: "0-9", BANDA_O_ND: "N/D", SI_NO: "NO", SI_NO_PARCIAL: "PARCIAL", PGCRYPTO: "SI (1.3)", ENTERO_ROLES: "2", VERSION_PG: "180007", MIGRACIONES: "0000,0001" };
  const filas = CATALOGO.filas.map((f) => ({ ...f, valor: valorDe[f.formato] }));
  assert.deepEqual(verificarSalida(aCsv(filas, CABECERA)).errores, []);
  for (const b of BANDAS) {
    const otra = filas.map((f) => (f.id === "T.PERSONAS" ? { ...f, valor: b } : f));
    assert.equal(verificarSalida(aCsv(otra, CABECERA)).ok, true, b);
  }
  for (const malo of ["9999900001", "00000000-0000-4000-8000-b51000000001", "$2b$10$x", "uploads/a/b.pdf", "2026-06-01", "a@b.test", "5", "<5", "PROTEGIDO", "0-10", " 0-9"]) {
    const otra = filas.map((f) => (f.id === "C01" ? { ...f, valor: malo } : f));
    assert.equal(verificarSalida(aCsv(otra, CABECERA)).ok, false, malo);
  }
});
