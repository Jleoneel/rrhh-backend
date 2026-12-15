// Serialización de IDENTIFICACIONES (cédulas) — 01B.1, cierre de B-02 /
// O-02 / O-03 (revisión final de Codex).
//
// Problema: las cuentas de servidor y de firmante se vinculan por cédula.
// Bloquear las filas de firmante EXISTENTES no impide que, antes del COMMIT,
// aparezca una fila nueva (alta concurrente de un firmante) o que cambie la
// cédula de un servidor: bajo READ COMMITTED no hay bloqueo sobre la
// AUSENCIA de filas.
//
// Solución: bloqueos consultivos de transacción (pg_advisory_xact_lock) con
// un protocolo único que siguen TODAS las rutas que crean o cambian
// identificaciones y TODAS las que deciden sobre cuentas vinculadas:
//
//   - Operación sobre cédulas concretas: bloqueo COMPARTIDO del espacio
//     global + bloqueo EXCLUSIVO de cada cédula (en orden de clave).
//   - Operación masiva (creación masiva de cuentas, importaciones): bloqueo
//     EXCLUSIVO del espacio global (cubre todas las cédulas con un solo
//     bloqueo; no agota la tabla de bloqueos con miles de entradas).
//
// Mientras una transacción tiene la cédula (o el global), nadie puede dar de
// alta un firmante con ella ni cambiar la cédula de un servidor hacia o
// desde ella hasta el COMMIT. El global se toma SIEMPRE primero y las
// cédulas en orden de clave: no hay ciclos entre participantes. Se liberan
// solos al terminar la transacción. Escrituras hechas fuera de la aplicación
// (consola SQL) no siguen el protocolo.
//
// Participantes: alta de firmantes (`/firmantes/uath`, `/jefes-firmante`),
// alta y edición manual de servidores (`/servidores/manual`), importación
// del distributivo (inserta servidores), y las operaciones sobre cuentas
// vinculadas (reset y estado/alta de cuentas de servidor, creación masiva,
// importación posicional).
export const ESPACIO_GLOBAL = 815001;
export const ESPACIO_CEDULA = 815002;
export const TODAS = Symbol("todas-las-identificaciones");

/**
 * Bloquea identificaciones dentro de la transacción en curso.
 * @param client conexión con transacción abierta
 * @param cedulas lista de cédulas, o TODAS para el bloqueo global exclusivo
 */
export async function bloquearIdentificaciones(client, cedulas) {
  if (cedulas === TODAS) {
    await client.query("SELECT pg_advisory_xact_lock($1, 0)", [ESPACIO_GLOBAL]);
    return;
  }
  const lista = [...new Set((cedulas ?? []).filter(Boolean).map((c) => String(c).trim()))];
  if (!lista.length) return;
  await client.query("SELECT pg_advisory_xact_lock_shared($1, 0)", [ESPACIO_GLOBAL]);
  // Orden determinista por clave; claves repetidas (colisión de hash) se
  // bloquean una sola vez: solo añaden serialización, nunca la quitan.
  await client.query(
    `SELECT count(pg_advisory_xact_lock($1, k))
       FROM (SELECT DISTINCT hashtext(c) AS k FROM unnest($2::text[]) AS c ORDER BY 1) AS claves`,
    [ESPACIO_CEDULA, lista],
  );
}
