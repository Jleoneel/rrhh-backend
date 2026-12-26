-- SOLO LECTURA. Meses que el job anterior a N-14 no acumuló, por servidor.
-- Ejecutar antes o después de desplegar la corrección; no modifica nada.
--
-- Compara los meses que correspondían con los movimientos "Acumulación mensual".
-- Empieza en el primer movimiento de acumulación que exista en la base (antes
-- no se puede saber si el job ya funcionaba) o en la creación del saldo.
-- Un mes de la lista NO siempre es una pérdida: el job tampoco dejaba rastro si
-- el servidor estaba en su tope o inactivo, y la UATH pudo compensarlo a mano.
-- Por eso el resultado se revisa antes de corregir cualquier saldo.
WITH inicio AS (
  SELECT min(created_at AT TIME ZONE 'America/Guayaquil')::date AS desde
  FROM core.permiso_movimiento WHERE descripcion LIKE 'Acumulación mensual - %'
), hoy AS (SELECT (now() AT TIME ZONE 'America/Guayaquil')::date AS f),
debidos AS (
  SELECT sv.id, sv.numero_identificacion AS cedula, sv.nombres, sv.fecha_ingreso, m.mes, v.vence,
         round(COALESCE(sv.dias_vacacion_anual, 30) * 8 / 12.0, 2) AS horas
  FROM core.saldo_permiso sp
  JOIN core.servidor sv ON sv.id = sp.servidor_id
  CROSS JOIN inicio i CROSS JOIN hoy
  CROSS JOIN LATERAL generate_series(
    date_trunc('month', GREATEST(i.desde, (sp.created_at AT TIME ZONE 'America/Guayaquil')::date)::timestamp),
    date_trunc('month', hoy.f::timestamp), interval '1 month') AS m(mes)
  CROSS JOIN LATERAL (SELECT LEAST(m.mes::date + EXTRACT(DAY FROM sv.fecha_ingreso)::int - 1,
                                   (m.mes + interval '1 month - 1 day')::date) AS vence) v
  WHERE sv.fecha_ingreso IS NOT NULL AND sv.activo
    AND sv.estado_servidor IN ('ACTIVO', 'NOMBRAMIENTO PROVISIONAL')
    AND v.vence BETWEEN i.desde AND hoy.f AND v.vence > sv.fecha_ingreso
    AND v.vence > (sp.created_at AT TIME ZONE 'America/Guayaquil')::date
)
SELECT d.cedula, d.nombres, d.fecha_ingreso,
       count(*) AS meses_sin_acumular,
       sum(d.horas) AS horas_posibles,
       round(sum(d.horas) / 8, 2) AS dias_posibles,
       string_agg(to_char(d.vence, 'DD/MM/YYYY') ||
         CASE WHEN EXTRACT(DAY FROM d.fecha_ingreso) <> EXTRACT(DAY FROM d.vence) THEN ' (mes corto)' ELSE '' END,
         ', ' ORDER BY d.mes) AS fechas
FROM debidos d
WHERE NOT EXISTS (
  SELECT 1 FROM core.permiso_movimiento pm
  WHERE pm.servidor_id = d.id
    AND pm.descripcion LIKE 'Acumulación mensual - %/' || EXTRACT(MONTH FROM d.mes)::int || '/' || EXTRACT(YEAR FROM d.mes)::int)
GROUP BY d.id, d.cedula, d.nombres, d.fecha_ingreso
ORDER BY meses_sin_acumular DESC, d.nombres;
