// Inventario de catálogo de una base SITH (ADR-003): esquemas, extensiones,
// tablas y columnas, restricciones, índices, secuencias, funciones (huella
// MD5 del cuerpo), triggers y vistas. Solo lee el catálogo del sistema; nunca
// lee filas de tablas de usuario.
//
// Regenerar db/baseline/inventario.json (solo sobre instancia efímera):
//   ver db/README.md.

const ESQUEMAS_USUARIO = `
  n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

const NO_EXTENSION = (columnaOid, catalogo) => `
  NOT EXISTS (SELECT 1 FROM pg_depend d
              WHERE d.classid = '${catalogo}'::regclass AND d.objid = ${columnaOid} AND d.deptype = 'e')`;

const CONSULTAS = {
  esquemas: `
    SELECT n.nspname AS nombre FROM pg_namespace n WHERE ${ESQUEMAS_USUARIO} ORDER BY 1`,
  extensiones: `
    SELECT e.extname AS nombre, n.nspname AS esquema, e.extversion AS version
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname <> 'plpgsql' ORDER BY 1`,
  columnas: `
    SELECT n.nspname || '.' || c.relname AS tabla, a.attnum AS posicion, a.attname AS columna,
           format_type(a.atttypid, a.atttypmod) AS tipo, a.attnotnull AS no_nulo,
           pg_get_expr(ad.adbin, ad.adrelid) AS por_defecto
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef ad ON ad.adrelid = c.oid AND ad.adnum = a.attnum
    WHERE c.relkind IN ('r', 'p') AND ${ESQUEMAS_USUARIO} AND ${NO_EXTENSION("c.oid", "pg_class")}
    ORDER BY 1, 2`,
  restricciones: `
    SELECT con.conrelid::regclass::text AS tabla, con.conname AS nombre, con.contype AS tipo,
           pg_get_constraintdef(con.oid) AS definicion
    FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
    WHERE con.conrelid <> 0 AND ${ESQUEMAS_USUARIO}
    ORDER BY 1, 2`,
  indices: `
    SELECT schemaname || '.' || indexname AS nombre, indexdef AS definicion
    FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
    ORDER BY 1`,
  secuencias: `
    SELECT schemaname || '.' || sequencename AS nombre, data_type::text AS tipo,
           start_value::text AS inicio, increment_by::text AS incremento,
           min_value::text AS minimo, max_value::text AS maximo, cycle AS ciclica
    FROM pg_sequences ORDER BY 1`,
  funciones: `
    SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS firma,
           pg_get_function_result(p.oid) AS resultado, l.lanname AS lenguaje, md5(p.prosrc) AS huella_cuerpo
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_language l ON l.oid = p.prolang
    WHERE ${ESQUEMAS_USUARIO} AND ${NO_EXTENSION("p.oid", "pg_proc")}
    ORDER BY 1`,
  triggers: `
    SELECT t.tgrelid::regclass::text AS tabla, t.tgname AS nombre, pg_get_triggerdef(t.oid) AS definicion
    FROM pg_trigger t WHERE NOT t.tgisinternal ORDER BY 1, 2`,
  vistas: `
    SELECT n.nspname || '.' || c.relname AS nombre, c.relkind AS tipo, pg_get_viewdef(c.oid) AS definicion
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('v', 'm') AND ${ESQUEMAS_USUARIO} ORDER BY 1`,
};

export async function obtenerInventario(cliente) {
  const inventario = {};
  // search_path vacío: regclass y pg_get_*def califican siempre con esquema,
  // así el resultado no depende de la configuración de la sesión.
  await cliente.query("BEGIN READ ONLY");
  try {
    await cliente.query("SET LOCAL search_path = ''");
    for (const [clave, sql] of Object.entries(CONSULTAS)) {
      const { rows } = await cliente.query(sql);
      inventario[clave] = rows;
    }
  } finally {
    await cliente.query("ROLLBACK");
  }
  // Tablas agrupadas con sus columnas (más legible y comparable).
  const tablas = {};
  for (const c of inventario.columnas) {
    (tablas[c.tabla] ??= []).push({ columna: c.columna, tipo: c.tipo, no_nulo: c.no_nulo, por_defecto: c.por_defecto });
  }
  delete inventario.columnas;
  return { ...inventario, tablas };
}

/** Resumen numérico del inventario (para informes y aserciones). */
export function resumirInventario(inv) {
  return {
    esquemas: inv.esquemas.length,
    extensiones: inv.extensiones.length,
    tablas: Object.keys(inv.tablas).length,
    columnas: Object.values(inv.tablas).reduce((s, cols) => s + cols.length, 0),
    restricciones: inv.restricciones.length,
    indices: inv.indices.length,
    secuencias: inv.secuencias.length,
    funciones: inv.funciones.length,
    triggers: inv.triggers.length,
    vistas: inv.vistas.length,
  };
}
