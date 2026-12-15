// Utilidades de BD para pruebas (Fase 02B).
//
// Solo funcionan sobre la instancia PostgreSQL efímera que el ejecutor
// aislado declaró y el guardián validó (`aislamiento.pg`). Cada prueba crea
// su propia base `sith_t_<aleatorio>` y la elimina al terminar, de modo que
// archivos de prueba en paralelo no comparten estado.
import { aislamiento } from "./aislamiento.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { aplicarMigraciones } from "../../db/migrar.js";
import { analizarSql } from "../../db/sql-analisis.js";
import { MOTIVO_SIN_PG } from "./contabilidad.js";

export const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const DIR_FIXTURES = path.join(RAIZ, "db", "fixtures");

/** false si hay PG efímero; si no, motivo para `skip` (npm test sin ejecutor). Ojo: node:test trata `skip: null` como omitida. */
// El motivo es la única omisión legítima del modo sin BD (02AB-O-03): el ejecutor lo exige literalmente.
export const sinPg = aislamiento.pg ? false : MOTIVO_SIN_PG;
export const pgEfimero = aislamiento.pg;

const NOMBRE_BD = /^sith_t_[a-f0-9]{12}$/;

export async function conectar(bd = aislamiento.pg.bd) {
  const c = new pg.Client({ connectionString: aislamiento.pg.url(bd) });
  await c.connect();
  return c;
}

export async function crearBd() {
  const nombre = `sith_t_${crypto.randomBytes(6).toString("hex")}`;
  const admin = await conectar();
  try {
    await admin.query(`CREATE DATABASE ${nombre}`);
  } finally {
    await admin.end();
  }
  return nombre;
}

export async function eliminarBd(nombre) {
  if (!NOMBRE_BD.test(nombre)) throw new Error(`Nombre de base de prueba inválido: ${nombre}`);
  const admin = await conectar();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${nombre} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

export async function migrar(bd, opciones = {}) {
  const c = await conectar(bd);
  try {
    return await aplicarMigraciones({ cliente: c, clusterEsperado: aislamiento.pg.cluster, ...opciones });
  } finally {
    await c.end();
  }
}

export async function cargarFixtures(bd) {
  const archivos = fs.readdirSync(DIR_FIXTURES).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const c = await conectar(bd);
  try {
    const textos = archivos.map((f) => [f, fs.readFileSync(path.join(DIR_FIXTURES, f), "utf8")]);
    // Los fixtures no pueden cerrar la transacción que los envuelve.
    for (const [f, sql] of textos) {
      for (const s of analizarSql(sql).sentencias) {
        if (["BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE"].includes(s.tokens[0]?.valor)) {
          throw new Error(`${f}: control de transacción no permitido en fixtures (línea ${s.linea}).`);
        }
      }
    }
    await c.query("BEGIN");
    for (const [, sql] of textos) await c.query(sql);
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
  return archivos;
}

/** Base nueva con baseline + migraciones (+ fixtures si se piden). */
export async function prepararBd({ fixtures = false } = {}) {
  const nombre = await crearBd();
  try {
    await migrar(nombre);
    if (fixtures) await cargarFixtures(nombre);
  } catch (e) {
    await eliminarBd(nombre);
    throw e;
  }
  return { nombre, url: aislamiento.pg.url(nombre), eliminar: () => eliminarBd(nombre) };
}
