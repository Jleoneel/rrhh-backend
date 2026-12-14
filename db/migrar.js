// Ejecutor de migraciones SITH (ADR-003).
//
// - Baseline `db/baseline/0000_baseline.sql` + `db/migrations/NNNN_nombre.sql`.
// - Registro en `public.sith_schema_migrations` con checksum SHA-256.
// - SQL admitido: lista PERMITIDA explícita (db/sql-analisis.js): DDL
//   CREATE/ALTER/DROP/COMMENT sobre tipos de objeto listados y SET de
//   parámetros de sesión. Todo archivo se valida ANTES de tocar la base;
//   control de transacción, DML, DO, CALL, GRANT, etc. se rechazan.
// - Atomicidad (corrección B-01), con tres capas independientes:
//   1. Validación léxica previa (rechaza COMMIT/ROLLBACK/END/… explícitos).
//   2. Cada sentencia se ejecuta mediante EXECUTE de PL/pgSQL dentro de la
//      transacción del ejecutor: PostgreSQL NO permite comandos de control de
//      transacción en ese contexto, aunque la validación fallara.
//   3. Antes de registrar y antes del COMMIT se verifica que la transacción es
//      la misma (pg_current_xact_id) y que el bloqueo consultivo sigue tomado.
//   Una sola transacción por ejecución, serializada con pg_advisory_xact_lock:
//   si algo falla no queda nada aplicado ni registrado.
// - Rechaza checksums modificados, versiones registradas que no existen en
//   disco, migraciones fuera de orden y bases no vacías sin registro.
// - FASE 02B: solo opera sobre la instancia efímera validada
//   (cluster_name `sith-test-<id>` y conexión por socket Unix). La adopción en
//   bases existentes requiere una fase y una autorización propias.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { validarScript } from "./sql-analisis.js";

const RAIZ_DB = path.dirname(fileURLToPath(import.meta.url));
export const DIR_BASELINE = path.join(RAIZ_DB, "baseline");
export const DIR_MIGRACIONES = path.join(RAIZ_DB, "migrations");
export const ARCHIVO_BASELINE = "0000_baseline.sql";
/** Clave fija del bloqueo consultivo (entero de 64 bits, como texto). */
export const CLAVE_BLOQUEO = "7272026020200001";
const PATRON_MIGRACION = /^(\d{4})_([a-z0-9_]+)\.sql$/;
export const PATRON_CLUSTER_EFIMERO = /^sith-test-[a-f0-9]{16}$/;

export class ErrorMigracion extends Error {}

const sha256 = (texto) => crypto.createHash("sha256").update(texto).digest("hex");

function cargar(version, nombre, sql) {
  let sentencias;
  try {
    sentencias = validarScript(sql, `${version}_${nombre}`);
  } catch (e) {
    throw new ErrorMigracion(e.message);
  }
  if (sentencias.length === 0) throw new ErrorMigracion(`${version}_${nombre}: no contiene sentencias.`);
  return { version, nombre, sql, checksum: sha256(sql), sentencias: sentencias.map((s) => s.texto) };
}

/** Lee y VALIDA baseline y migraciones (sin tocar la base). */
export function leerMigraciones({ dirBaseline = DIR_BASELINE, dirMigraciones = DIR_MIGRACIONES } = {}) {
  const rutaBaseline = path.join(dirBaseline, ARCHIVO_BASELINE);
  if (!fs.existsSync(rutaBaseline)) throw new ErrorMigracion(`No existe ${rutaBaseline}.`);
  const lista = [cargar("0000", "baseline", fs.readFileSync(rutaBaseline, "utf8"))];

  const archivos = fs.existsSync(dirMigraciones) ? fs.readdirSync(dirMigraciones).sort() : [];
  const vistas = new Set(["0000"]);
  for (const archivo of archivos) {
    if (!archivo.endsWith(".sql")) continue; // README u otros documentos
    const m = PATRON_MIGRACION.exec(archivo);
    if (!m) throw new ErrorMigracion(`Nombre de migración inválido: ${archivo} (esperado NNNN_nombre.sql).`);
    const [, version, nombre] = m;
    if (vistas.has(version)) throw new ErrorMigracion(`Versión duplicada: ${version}.`);
    vistas.add(version);
    lista.push(cargar(version, nombre, fs.readFileSync(path.join(dirMigraciones, archivo), "utf8")));
  }
  return lista;
}

/** Comprueba que la conexión es la instancia efímera esperada. */
export async function verificarInstanciaEfimera(cliente, clusterEsperado) {
  if (!PATRON_CLUSTER_EFIMERO.test(clusterEsperado ?? "")) {
    throw new ErrorMigracion("Fase 02B: solo se migran instancias efímeras sith-test-<id> validadas.");
  }
  const { rows } = await cliente.query(
    "SELECT current_setting('cluster_name') AS cluster, inet_server_addr() IS NULL AS por_socket",
  );
  if (rows[0].cluster !== clusterEsperado || rows[0].por_socket !== true) {
    throw new ErrorMigracion(
      `Instancia no autorizada (cluster_name=${rows[0].cluster}, socket=${rows[0].por_socket}). No se aplica nada.`,
    );
  }
}

/**
 * Objetos de usuario de la base actual (corrección O-06). Cuenta todo objeto
 * con OID de usuario (>= 16384) en los catálogos por base de datos, excluidos
 * los espacios temporales de sesión. Una base recién creada devuelve {}.
 */
const CATALOGOS_USUARIO = [
  ["esquemas", "pg_namespace", "nspname NOT LIKE 'pg\\_temp\\_%' AND nspname NOT LIKE 'pg\\_toast\\_temp\\_%'"],
  ["relaciones", "pg_class", "relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\\_%temp\\_%')"],
  ["funciones", "pg_proc", "pronamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\\_%temp\\_%')"],
  ["tipos", "pg_type", "typnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg\\_%temp\\_%')"],
  ["operadores", "pg_operator"], ["clases_operador", "pg_opclass"], ["familias_operador", "pg_opfamily"],
  ["colaciones", "pg_collation"], ["conversiones", "pg_conversion"],
  ["ts_configuraciones", "pg_ts_config"], ["ts_diccionarios", "pg_ts_dict"],
  ["ts_analizadores", "pg_ts_parser"], ["ts_plantillas", "pg_ts_template"],
  ["extensiones", "pg_extension"], ["event_triggers", "pg_event_trigger"], ["publicaciones", "pg_publication"],
  ["fdw", "pg_foreign_data_wrapper"], ["servidores_externos", "pg_foreign_server"],
  ["conversiones_tipo", "pg_cast"], ["lenguajes", "pg_language"], ["metodos_acceso", "pg_am"],
  ["estadisticas_ext", "pg_statistic_ext"], ["acl_por_defecto", "pg_default_acl"],
  ["objetos_grandes", "pg_largeobject_metadata"], ["politicas", "pg_policy"], ["transformaciones", "pg_transform"],
];

export async function objetosDeUsuario(cliente) {
  const partes = CATALOGOS_USUARIO.map(
    ([nombre, cat, extra]) => `(SELECT count(*) FROM pg_catalog.${cat} WHERE oid >= 16384${extra ? ` AND ${extra}` : ""})::int AS ${nombre}`,
  );
  const { rows } = await cliente.query(`SELECT ${partes.join(", ")}`);
  return Object.fromEntries(Object.entries(rows[0]).filter(([, n]) => n > 0));
}

const SQL_EJECUTOR_PROTEGIDO = `
  CREATE OR REPLACE FUNCTION pg_temp.sith_ejecutar(sentencia text) RETURNS void
  LANGUAGE plpgsql AS $sith$ BEGIN EXECUTE sentencia; END $sith$`;

/** Instala el ejecutor protegido (función temporal de la sesión). */
export async function instalarEjecutorProtegido(cliente) {
  await cliente.query(SQL_EJECUTOR_PROTEGIDO);
}

// En pg_locks, un bloqueo de clave bigint se ve como classid = 32 bits altos,
// objid = 32 bits bajos, objsubid = 1.
const PARTES_CLAVE = { alta: String(BigInt(CLAVE_BLOQUEO) >> 32n), baja: String(BigInt(CLAVE_BLOQUEO) & 0xffffffffn) };

/** Identificador de la transacción en curso (lo asigna si aún no tiene). */
export async function xidTransaccion(cliente) {
  const { rows } = await cliente.query("SELECT pg_catalog.pg_current_xact_id()::text AS xid");
  return rows[0].xid;
}

async function estadoTransaccion(cliente) {
  const { rows } = await cliente.query(
    `SELECT pg_catalog.pg_current_xact_id()::text AS xid,
            EXISTS (SELECT 1 FROM pg_catalog.pg_locks
                    WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid() AND granted
                      AND classid = $1::oid AND objid = $2::oid AND objsubid = 1) AS bloqueo`,
    [PARTES_CLAVE.alta, PARTES_CLAVE.baja],
  );
  return rows[0];
}

export async function verificarIntegridad(cliente, xidInicial, momento) {
  const e = await estadoTransaccion(cliente);
  if (e.xid !== xidInicial || !e.bloqueo) {
    throw new ErrorMigracion(`Integridad transaccional perdida ${momento} (xid ${xidInicial}→${e.xid}, bloqueo=${e.bloqueo}).`);
  }
}

/**
 * Aplica las migraciones pendientes. Devuelve { aplicadas: [versiones] }.
 * `cliente` debe ser una conexión dedicada (pg.Client) que el llamador cierra.
 */
export async function aplicarMigraciones({ cliente, clusterEsperado, dirBaseline, dirMigraciones, lockTimeout = "60s" }) {
  await verificarInstanciaEfimera(cliente, clusterEsperado);
  // Validación completa antes de abrir la transacción.
  const migraciones = leerMigraciones({ dirBaseline, dirMigraciones });

  await cliente.query("BEGIN");
  try {
    await cliente.query(`SET LOCAL lock_timeout = '${/^\d+(ms|s)$/.test(lockTimeout) ? lockTimeout : "60s"}'`);
    await cliente.query("SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)", [CLAVE_BLOQUEO]);
    const xidInicial = await xidTransaccion(cliente);

    const { rows: reg } = await cliente.query(
      "SELECT pg_catalog.to_regclass('public.sith_schema_migrations') IS NOT NULL AS existe",
    );
    if (!reg[0].existe) {
      const objetos = await objetosDeUsuario(cliente);
      if (Object.keys(objetos).length > 0) {
        throw new ErrorMigracion(
          `La base no está vacía y no tiene registro de migraciones (${JSON.stringify(objetos)}): no se aplica nada (la adopción de bases existentes requiere su propia fase).`,
        );
      }
      await cliente.query(`
        CREATE TABLE public.sith_schema_migrations (
          version text PRIMARY KEY CHECK (version ~ '^[0-9]{4}$'),
          nombre text NOT NULL,
          checksum_sha256 text NOT NULL CHECK (checksum_sha256 ~ '^[0-9a-f]{64}$'),
          aplicada_en timestamptz NOT NULL DEFAULT now()
        )`);
    }

    const { rows: aplicadas } = await cliente.query(
      "SELECT version, checksum_sha256 FROM public.sith_schema_migrations ORDER BY version",
    );
    const porVersion = new Map(migraciones.map((m) => [m.version, m]));
    for (const a of aplicadas) {
      const m = porVersion.get(a.version);
      if (!m) throw new ErrorMigracion(`La versión ${a.version} está registrada pero no existe en disco.`);
      if (m.checksum !== a.checksum_sha256) {
        throw new ErrorMigracion(`Checksum modificado en la versión ${a.version}: las migraciones aplicadas son inmutables.`);
      }
    }
    const maxAplicada = aplicadas.at(-1)?.version ?? null;
    const yaAplicadas = new Set(aplicadas.map((a) => a.version));
    const pendientes = migraciones.filter((m) => !yaAplicadas.has(m.version));
    if (maxAplicada && pendientes.some((m) => m.version < maxAplicada)) {
      throw new ErrorMigracion("Hay migraciones pendientes anteriores a la última aplicada (fuera de orden).");
    }

    if (pendientes.length > 0) await instalarEjecutorProtegido(cliente);
    for (const m of pendientes) {
      for (const sentencia of m.sentencias) {
        await cliente.query("SELECT pg_temp.sith_ejecutar($1)", [sentencia]);
      }
      await verificarIntegridad(cliente, xidInicial, `tras ${m.version}`);
      await cliente.query(
        "INSERT INTO public.sith_schema_migrations (version, nombre, checksum_sha256) VALUES ($1, $2, $3)",
        [m.version, m.nombre, m.checksum],
      );
    }
    await verificarIntegridad(cliente, xidInicial, "antes del COMMIT");
    await cliente.query("COMMIT");
    return { aplicadas: pendientes.map((m) => m.version) };
  } catch (e) {
    await cliente.query("ROLLBACK").catch(() => {});
    throw e;
  }
}
