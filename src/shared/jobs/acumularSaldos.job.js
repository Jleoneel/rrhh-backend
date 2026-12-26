import cron from "node-cron";
import { pool } from "../../db.js";
import { calcularTopeDiasVacaciones } from "../utils/regimenLaboral.js";

const ZONA = "America/Guayaquil";
const ESTADOS_QUE_ACUMULAN = ["ACTIVO", "NOMBRAMIENTO PROVISIONAL"];

// Meses vencidos y sin resolver. El día que corresponde es el de ingreso o,
// si el mes es más corto, su último día (ingreso el 31 → 30 de abril, 28 o 29
// de febrero). Sin fecha de ingreso el mes se cierra el último día, sin horas:
// así no se acreditan de golpe meses antiguos cuando la UATH la registre.
// $1 = hoy, $2 = servidor concreto o NULL para todos.
const SQL_PENDIENTES = `
  SELECT sp.servidor_id,
         to_char(m.mes, 'YYYY-MM-DD') AS periodo,
         to_char(v.vence, 'YYYY-MM-DD') AS vence
  FROM core.saldo_permiso sp
  JOIN core.servidor sv ON sv.id = sp.servidor_id
  CROSS JOIN core.saldo_acumulacion_inicio i
  CROSS JOIN LATERAL (SELECT (sp.created_at AT TIME ZONE '${ZONA}')::date AS creado) c
  CROSS JOIN LATERAL generate_series(
    date_trunc('month', GREATEST(i.desde, c.creado)::timestamp),
    date_trunc('month', $1::date::timestamp),
    interval '1 month') AS m(mes)
  CROSS JOIN LATERAL (SELECT LEAST(
    m.mes::date + COALESCE(EXTRACT(DAY FROM sv.fecha_ingreso)::int, 31) - 1,
    (m.mes + interval '1 month - 1 day')::date) AS vence) v
  WHERE ($2::uuid IS NULL OR sp.servidor_id = $2::uuid)
    AND v.vence <= $1::date
    AND v.vence >= i.desde
    AND v.vence > c.creado
    AND (sv.fecha_ingreso IS NULL OR v.vence > sv.fecha_ingreso)
    AND NOT EXISTS (
      SELECT 1 FROM core.saldo_acumulacion a
      WHERE a.servidor_id = sp.servidor_id AND a.periodo = m.mes::date)
  ORDER BY sp.servidor_id, m.mes`;

const redondear = (n) => Math.round(n * 100) / 100;

async function acumularServidor(servidorId, hoy) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // La fila del saldo queda bloqueada: otra instancia, o una corrección de
    // la UATH en curso, espera; los pendientes se leen ya con el bloqueo.
    const { rows: saldos } = await client.query(
      `SELECT id, horas_totales, horas_usadas FROM core.saldo_permiso
       WHERE servidor_id = $1 FOR UPDATE`,
      [servidorId],
    );
    const { rows: pendientes } = await client.query(SQL_PENDIENTES, [hoy, servidorId]);
    if (!saldos.length || !pendientes.length) {
      await client.query("COMMIT");
      return 0;
    }

    // Si hubiera más de una asignación ACTIVA se toma la más reciente (mismo
    // criterio que obtenerCodigoRegimen).
    const { rows: [sv] } = await client.query(
      `SELECT sv.activo, sv.estado_servidor, sv.fecha_ingreso IS NOT NULL AS con_ingreso,
              COALESCE(sv.dias_vacacion_anual, 30) AS dias_vacacion_anual,
              (SELECT rl.codigo
               FROM core.asignacion_puesto ap
               JOIN core.puesto p ON p.id = ap.puesto_id
               LEFT JOIN core.regimen_laboral rl ON rl.id = p.regimen_laboral_id
               WHERE ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
               ORDER BY ap.id DESC LIMIT 1) AS codigo_regimen
       FROM core.servidor sv WHERE sv.id = $1`,
      [servidorId],
    );
    const usadas = parseFloat(saldos[0].horas_usadas);
    const topeHoras = calcularTopeDiasVacaciones(sv.dias_vacacion_anual, sv.codigo_regimen) * 8;
    const incrementoMensual = redondear((sv.dias_vacacion_anual * 8) / 12);
    let totales = parseFloat(saldos[0].horas_totales);
    let sumadas = 0;

    for (const { periodo, vence } of pendientes) {
      const [anio, mes, dia] = vence.split("-").map(Number);
      let horas = 0;
      let resultado;
      // Solo afecta al mes del cambio de versión: el job anterior dejaba
      // constancia únicamente en la descripción del movimiento.
      const { rows: previos } = await client.query(
        `SELECT 1 FROM core.permiso_movimiento
         WHERE servidor_id = $1 AND descripcion LIKE $2 LIMIT 1`,
        [servidorId, `Acumulación mensual - %/${mes}/${anio}`],
      );
      if (previos.length) resultado = "YA_ACUMULADO";
      else if (!sv.con_ingreso) resultado = "SIN_FECHA_INGRESO";
      else if (!sv.activo || !ESTADOS_QUE_ACUMULAN.includes(sv.estado_servidor)) resultado = "NO_ACTIVO";
      else {
        horas = redondear(Math.max(0, Math.min(incrementoMensual, topeHoras - (totales - usadas))));
        resultado = horas > 0 ? "ACUMULADO" : "TOPE";
      }

      await client.query(
        `INSERT INTO core.saldo_acumulacion (servidor_id, periodo, fecha_corresponde, horas, resultado)
         VALUES ($1, $2, $3, $4, $5)`,
        [servidorId, periodo, vence, horas, resultado],
      );
      if (horas === 0) continue;

      await client.query(
        `INSERT INTO core.permiso_movimiento (servidor_id, horas, tipo, descripcion)
         VALUES ($1, $2, 'AJUSTE', $3)`,
        [servidorId, horas, `Acumulación mensual - ${dia}/${mes}/${anio}`],
      );
      totales = redondear(totales + horas);
      sumadas++;
    }

    if (sumadas) {
      await client.query(`UPDATE core.saldo_permiso SET horas_totales = $1 WHERE id = $2`, [totales, saldos[0].id]);
    }
    await client.query("COMMIT");
    return sumadas;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Acumula todos los meses vencidos que falten. Puede ejecutarse cuantas veces
 * haga falta y desde varias instancias: cada mes se resuelve una sola vez.
 * Cada servidor va en su propia transacción; el fallo de uno no afecta al resto.
 */
export async function acumularSaldosPendientes({ hoy } = {}) {
  const fecha =
    hoy ?? (await pool.query(`SELECT to_char(now() AT TIME ZONE '${ZONA}', 'YYYY-MM-DD') AS f`)).rows[0].f;
  await pool.query(
    `INSERT INTO core.saldo_acumulacion_inicio (desde) VALUES ($1) ON CONFLICT DO NOTHING`,
    [fecha],
  );
  const { rows } = await pool.query(SQL_PENDIENTES, [fecha, null]);
  const resumen = { meses: 0, servidores: 0, errores: 0 };
  for (const servidorId of new Set(rows.map((r) => r.servidor_id))) {
    try {
      const meses = await acumularServidor(servidorId, fecha);
      resumen.meses += meses;
      if (meses) resumen.servidores++;
    } catch (err) {
      resumen.errores++;
      console.error(`[CRON] Error acumulando el saldo del servidor ${servidorId}:`, err.message);
    }
  }
  return resumen;
}

async function ejecutar(origen) {
  try {
    const r = await acumularSaldosPendientes();
    console.log(
      `[CRON] Saldos acumulados (${origen}): ${r.meses} meses de ${r.servidores} servidores; ${r.errores} errores`,
    );
  } catch (err) {
    console.error(`[CRON] Error acumulando saldos (${origen}):`, err.message);
  }
}

export function iniciarCronAcumularSaldos() {
  // Cada hora y no solo a las 00:01: si la base falla en ese momento, el mes
  // se recupera el mismo día. Repetirlo no suma dos veces.
  cron.schedule("1 * * * *", () => ejecutar("programado"), { timezone: ZONA });
  console.log("[CRON] Job de acumulación de saldos iniciado");
  // Al arrancar se recuperan los días en que el backend estuvo apagado.
  return ejecutar("arranque");
}
