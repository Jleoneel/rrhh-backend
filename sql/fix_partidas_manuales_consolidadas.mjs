// Fix: POST /permisos/unidades-organicas/:id/asignar-servidor creaba un
// puesto nuevo con partida_individual y codigo_modalidad_laboral
// inventados (MANUAL-<cedula>-<timestamp>) en vez de reutilizar la
// partida real de la persona. Esto dejaba el puesto desconectado del
// distributivo oficial.
//
// Este script recupera la partida y modalidad reales desde la
// asignación CERRADA que el propio traslado manual dejó justo antes
// (puede requerir retroceder más de un paso si la persona fue
// trasladada manualmente más de una vez), y mueve la asignación activa
// de vuelta a ese puesto real — conservando la unidad que ya tiene
// asignada hoy. No toca denominación/escala/grado/regimen (ya eran
// correctos). Idempotente: si no quedan asignaciones activas sobre
// puestos MANUAL-*, no hace nada.
//
// Uso: node sql/fix_partidas_manuales_consolidadas.mjs

import { pool } from "../src/db.js";

const client = await pool.connect();
try {
  await client.query("BEGIN");

  const activos = await client.query(`
    SELECT ap.id AS asignacion_id, ap.servidor_id, ap.puesto_id AS puesto_manual_id,
           p.unidad_organica_id
    FROM core.asignacion_puesto ap
    JOIN core.puesto p ON p.id = ap.puesto_id
    WHERE ap.estado = 'ACTIVA' AND p.partida_individual LIKE 'MANUAL-%'
  `);

  let consolidados = 0;
  for (const a of activos.rows) {
    const historial = await client.query(
      `SELECT p2.id, p2.partida_individual
       FROM core.asignacion_puesto ap2
       JOIN core.puesto p2 ON p2.id = ap2.puesto_id
       WHERE ap2.servidor_id = $1 AND ap2.estado = 'CERRADA'
       ORDER BY ap2.fecha_fin DESC`,
      [a.servidor_id],
    );
    const real = historial.rows.find((h) => !h.partida_individual.startsWith("MANUAL-"));
    if (!real) throw new Error(`Sin puesto real para servidor ${a.servidor_id}`);

    await client.query(`UPDATE core.puesto SET unidad_organica_id = $1 WHERE id = $2`, [
      a.unidad_organica_id,
      real.id,
    ]);
    await client.query(`UPDATE core.asignacion_puesto SET puesto_id = $1 WHERE id = $2`, [
      real.id,
      a.asignacion_id,
    ]);
    consolidados++;
  }

  console.log(`Consolidados: ${consolidados} de ${activos.rows.length}`);
  await client.query("COMMIT");
  console.log("COMMIT OK");
} catch (err) {
  await client.query("ROLLBACK");
  console.error("ROLLBACK - error:", err.message);
  throw err;
} finally {
  client.release();
  await pool.end();
}
