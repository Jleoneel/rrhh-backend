// Revisión y migración de la base en uso. Lo ejecuta quien despliega, en el
// servidor y con el .env de producción:
//
//   node db/produccion.js             solo lectura: qué falta
//   node db/produccion.js --aplicar   aplica las migraciones pendientes
//
// Las migraciones se aplican en una sola transacción: si algo falla, la base
// queda como estaba. db/migrar.js es solo para la base desechable de pruebas.
// Una migración se da por aplicada si existe el objeto que crea: algunas pudieron
// aplicarse antes a mano con los scripts de sql/. No imprime datos ni claves.
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { leerMigraciones } from "./migrar.js";
import { cargarJerarquia } from "../src/shared/autorizacion/jerarquiaCuentas.js";
import { marcarRolesCargo } from "../src/shared/autorizacion/rolesCargo.js";

const columna = (tabla, nombre) => `EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema = 'core' AND table_name = '${tabla}' AND column_name = '${nombre}')`;
const tabla = (nombre) => `to_regclass('core.${nombre}') IS NOT NULL`;
const indice = (nombre) => `to_regclass('core.${nombre}') IS NOT NULL`;

/** Objeto que demuestra que cada migración ya está aplicada. */
export const MARCAS = {
  "0001": columna("accion_personal", "elaborado_por"),
  "0002": tabla("sesion"),
  "0003": tabla("notificacion_firma_lectura"),
  "0004": columna("firmante", "credencial_expira_en"),
  "0005": columna("unidad_organica", "notificar_aprobaciones"),
  "0006": tabla("saldo_acumulacion"),
  "0007": columna("auditoria", "servidor_actor_id"),
  "0008": columna("cargo", "rol_sistema"),
  "0009": ["dispositivo", "usuario", "marcacion", "comando", "horario_config"].map((n) => tabla(`biometrico_${n}`)).join(" AND "),
  "0010": indice("idx_biometrico_marcacion_dispositivo_pin"),
  "0011": indice("idx_permiso_movimiento_servidor"),
  "0012": ["idx_vacacion_solicitud_jefe_firmante", "idx_vacacion_solicitud_gerente", "idx_vacacion_solicitud_uath"]
    .map(indice).join(" AND "),
};

/** Migraciones de esta versión que la base aún no tiene. No modifica nada. */
export async function pendientes(cliente) {
  const migraciones = leerMigraciones().filter((m) => m.version !== "0000");
  const sinMarca = migraciones.filter((m) => !MARCAS[m.version]).map((m) => m.version);
  if (sinMarca.length) throw new Error(`Falta indicar en MARCAS cómo reconocer: ${sinMarca.join(", ")}`);

  const base = await cliente.query(`SELECT ${tabla("accion_personal")} AS es_sith`);
  if (!base.rows[0].es_sith) throw new Error("Esta base no es la de SITH: no existe core.accion_personal.");

  const { rows } = await cliente.query(
    `SELECT ${migraciones.map((m) => `${MARCAS[m.version]} AS "${m.version}"`).join(", ")}`);
  // 0005 pudo crearse a mano: solo vale si tiene la misma definición.
  if (rows[0]["0005"]) {
    const { rows: [c] } = await cliente.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'core' AND table_name = 'unidad_organica' AND column_name = 'notificar_aprobaciones'`);
    if (c.data_type !== "boolean" || c.is_nullable !== "NO" || c.column_default !== "true") {
      throw new Error("core.unidad_organica.notificar_aprobaciones existe con otra definición: revísela antes de seguir.");
    }
  }
  return migraciones.filter((m) => !rows[0][m.version]);
}

/** Aplica las pendientes, todas o ninguna, y marca los roles de cargo. Devuelve sus versiones. */
export async function aplicar(cliente) {
  await cliente.query("BEGIN");
  try {
    await cliente.query("SET LOCAL lock_timeout = '10s'");
    await cliente.query("SELECT pg_advisory_xact_lock(hashtext('sith-produccion'))");
    const lista = await pendientes(cliente);
    for (const m of lista) {
      try {
        for (const s of m.sentencias) await cliente.query(s);
      } catch (e) {
        throw new Error(`${m.version}_${m.nombre}: ${e.message}`, { cause: e });
      }
    }
    await marcarRolesCargo(cliente);
    await cliente.query("COMMIT");
    return lista.map((m) => m.version);
  } catch (e) {
    await cliente.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Problemas del .env o de los roles de cargo que impedirían funcionar bien. Nunca incluye valores. */
export async function problemasConfiguracion(cliente, env = process.env) {
  const lista = ["JWT_SECRET", "FRONTEND_URL", "SMTP_HOST"].filter((v) => !env[v]?.trim())
    .map((v) => `${v} no está definida${v === "SMTP_HOST" ? ": no se enviará ningún correo" : ""}`);
  // Sin la 0008 no hay roles que revisar: se marcan al aplicarla.
  const { rows: [r] } = await cliente.query(`SELECT ${MARCAS["0008"]} AS hay`);
  if (r.hay) {
    const jerarquia = await cargarJerarquia(cliente);
    if (!jerarquia.valida) lista.push(...jerarquia.motivo.split("; "));
  }
  return lista;
}

async function principal() {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== "--aplicar")) throw new Error("Uso: node db/produccion.js [--aplicar]");
  dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env"), override: true, quiet: true });
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL no está definida en el .env.");
  const cliente = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await cliente.connect();
  try {
    const { rows: [bd] } = await cliente.query("SELECT current_database() AS nombre");
    console.log(`Base de datos: ${bd.nombre}`);
    if (args.length) {
      const hechas = await aplicar(cliente);
      console.log(hechas.length ? `Migraciones aplicadas: ${hechas.join(", ")}` : "No había migraciones pendientes.");
    } else {
      const lista = await pendientes(cliente);
      console.log(lista.length
        ? `Migraciones pendientes: ${lista.map((m) => m.version).join(", ")}. Haga un respaldo y ejecute: node db/produccion.js --aplicar`
        : "Migraciones: al día.");
      if (lista.length) process.exitCode = 1;
    }
    const problemas = await problemasConfiguracion(cliente);
    console.log(problemas.length ? `Configuración por corregir:\n- ${problemas.join("\n- ")}` : "Configuración: correcta.");
    if (problemas.length) process.exitCode = 1;
    if (problemas.some((x) => x.includes("ningún cargo tiene el rol"))) {
      const { rows } = await cliente.query(`SELECT id, nombre FROM core.cargo WHERE nombre ~* 'gerente|administrador' ORDER BY nombre`);
      console.log(["Marque el cargo con: UPDATE core.cargo SET rol_sistema = 'GERENTE' (o 'ADMINISTRADOR') WHERE id = '…'. Candidatos:",
        ...rows.map((c) => `  ${c.id}  ${c.nombre}`)].join("\n"));
    }
  } finally {
    await cliente.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  principal().catch((e) => {
    console.error(`ERROR: ${e.message}. No se aplicó nada.`);
    process.exitCode = 1;
  });
}
