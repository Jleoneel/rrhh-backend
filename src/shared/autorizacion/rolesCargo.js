// Cargos de Administrador, Gerente y Jefe de Área: los marca core.cargo.rol_sistema.
//
// La memoria (cargos.js) solo evita una consulta en los usos síncronos; se
// renueva al arrancar y en cada cálculo de la jerarquía (cargarJerarquia), así
// que un cambio hecho en la base se aplica sin reiniciar.
import { pool } from "../../db.js";
import { CARGO_IDS, CARGO_NOMBRES, ROLES_SISTEMA, fijarRolesCargo } from "../constants/cargos.js";

/** Lee los roles marcados y actualiza la memoria. Devuelve { clave: id | null }. */
export async function cargarRolesCargo(db = pool) {
  const { rows } = await db.query(`SELECT id::text AS id, rol_sistema FROM core.cargo WHERE rol_sistema IS NOT NULL`);
  return fijarRolesCargo(rows);
}

// Dónde buscar el cargo de un rol que nadie ha marcado aún. Las variables son
// las que usaba la versión anterior: si siguen en el .env se aprovechan una vez.
const ORIGEN = {
  ADMINISTRADOR_SISTEMA: { variable: "ADMIN_CARGO_ID", id: CARGO_IDS.ADMINISTRADOR_SISTEMA },
  GERENTE: { variable: "GERENTE_CARGO_ID" },
  JEFE_AREA: {},
};
const RESERVADOS = Object.keys(CARGO_IDS).filter((k) => k !== "ADMINISTRADOR_SISTEMA").map((k) => CARGO_IDS[k]);

/**
 * Marca los roles sin cargo, si se puede determinar sin duda: por el
 * identificador anterior o, si no hay, por el nombre exacto con el que el
 * sistema siempre lo ha buscado. Nunca cambia un rol ya marcado.
 * Devuelve { marcados: [{ rol, nombre }], faltan: [rol] }.
 */
export async function marcarRolesCargo(client, env = process.env) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('sith-roles-cargo'))");
  const { rows: cargos } = await client.query(`SELECT id::text AS id, nombre, activo, rol_sistema FROM core.cargo`);
  const marcados = [];
  const faltan = [];
  for (const [clave, rol] of Object.entries(ROLES_SISTEMA)) {
    if (cargos.some((c) => c.rol_sistema === rol)) continue;
    const libres = cargos.filter((c) => c.activo && !c.rol_sistema && !RESERVADOS.includes(c.id));
    const { variable, id } = ORIGEN[clave];
    const anterior = env[variable]?.trim().toLowerCase();
    const porId = libres.find((c) => c.id === anterior) ?? libres.find((c) => c.id === id);
    const porNombre = libres.filter((c) => c.nombre.trim().toUpperCase() === CARGO_NOMBRES[clave]);
    const elegido = porId ?? (porNombre.length === 1 ? porNombre[0] : null);
    if (!elegido) {
      faltan.push(rol);
      continue;
    }
    await client.query(`UPDATE core.cargo SET rol_sistema = $2 WHERE id = $1`, [elegido.id, rol]);
    elegido.rol_sistema = rol;
    marcados.push({ rol, nombre: elegido.nombre });
  }
  return { marcados, faltan };
}

async function preparar() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { marcados, faltan } = await marcarRolesCargo(client);
    await client.query("COMMIT");
    for (const m of marcados) console.log(`[CARGOS] Rol ${m.rol} marcado en el cargo «${m.nombre}».`);
    for (const rol of faltan) console.error(`[CARGOS] Ningún cargo tiene el rol ${rol}: márquelo en core.cargo.rol_sistema.`);
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await cargarRolesCargo();
}

/** Al arrancar: marca y carga los roles; reintenta mientras la base no responda. */
export async function iniciarRolesCargo({ esperaMs = 5000 } = {}) {
  try {
    await preparar();
  } catch (e) {
    console.error(e.code === "42703"
      ? "[CARGOS] Faltan migraciones en la base. Ejecute: node db/produccion.js --aplicar"
      : `[CARGOS] No se pudieron leer los roles (${e.message}); se reintenta.`);
    setTimeout(() => iniciarRolesCargo({ esperaMs }), esperaMs).unref();
  }
}
