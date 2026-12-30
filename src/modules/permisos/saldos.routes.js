import { Router } from "express";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireFirmante,
  requireServidor,
} from "../../shared/middleware/auth.middleware.js";
import {
  obtenerTopeDiasVacaciones,
  calcularTopeDiasVacaciones,
} from "../../shared/utils/regimenLaboral.js";
import { registrarAuditoria } from "../../shared/utils/auditoria.service.js";
import { ACCION_AUDITORIA } from "../../shared/constants/auditoria.js";
import {
  RespuestaControlada,
  esUuid,
  exigirActorAdministrativo,
  requireAdministracionUath,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import { requireCargo } from "../../shared/middleware/requireCargo.middleware.js";
import { CARGO_IDS } from "../../shared/constants/cargos.js";

// 01B.1 (SEC-02, D-02): asignar y corregir saldos queda reservado al
// Administrador del Sistema y al Responsable UATH (cargo vigente en BD).
// 01B.4A (P4-01, ratificada): la CONSULTA de saldos ajenos (GET /saldos) es
// de ADM, RESP y ASIS y equivalentes (cargo vigente; admin por bypass
// explícito). Jefes, Gerente y demás firmantes, sin acceso (D-06); cada
// persona consulta el suyo con /mi-saldo o /mi-saldo-firmante. La consulta
// no concede administración: alta y corrección siguen en ADM y RESP.
const requireConsultaSaldos = requireCargo([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]);

const router = Router();

router.get("/saldos", requireAuth, requireConsultaSaldos, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT * FROM (
        SELECT DISTINCT ON (sp.id)
          sp.id, sp.servidor_id, sp.horas_totales, sp.horas_usadas,
          (sp.horas_totales - sp.horas_usadas) AS horas_disponibles,
          sp.fecha_ingreso, sp.updated_at,
          sv.nombres, sv.numero_identificacion AS cedula,
          COALESCE(sv.dias_vacacion_anual, 30) AS dias_vacacion_anual,
          rl.codigo AS codigo_regimen,
          u.nombre AS unidad_organica,
          COALESCE(mov.movimientos_count, 0) AS movimientos_count
        FROM core.saldo_permiso sp
        JOIN core.servidor sv ON sv.id = sp.servidor_id
        LEFT JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
        LEFT JOIN core.puesto p ON p.id = ap.puesto_id
        LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
        LEFT JOIN core.regimen_laboral rl ON rl.id = p.regimen_laboral_id
        LEFT JOIN LATERAL (
          SELECT COUNT(*)::int AS movimientos_count
          FROM core.permiso_movimiento pm
          WHERE pm.servidor_id = sp.servidor_id
        ) mov ON true
        ORDER BY sp.id, ap.id DESC
      ) saldos
      ORDER BY nombres ASC;
    `);
    const conTope = rows.map((r) => {
      const tope_dias = calcularTopeDiasVacaciones(
        r.dias_vacacion_anual,
        r.codigo_regimen,
      );
      return { ...r, tope_dias, tope_horas: tope_dias * 8 };
    });
    return res.json(conTope);
  } catch (err) {
    console.error("Error obteniendo saldos:", err);
    return res.status(500).json({ message: "Error obteniendo saldos" });
  }
});

// El detalle de movimientos (antes incluido en GET /saldos vía json_agg) se
// pide aparte, solo para el servidor puntual cuyo historial se abre en el
// modal — así el listado completo no carga todo el historial de todos los
// servidores en cada visita a la pantalla.
router.get("/saldos/:servidorId/historial", requireAuth, requireConsultaSaldos, async (req, res) => {
  const { servidorId } = req.params;
  if (!esUuid(servidorId)) {
    return res.status(404).json({ message: "Servidor no encontrado" });
  }
  try {
    const { rows } = await pool.query(
      `SELECT tipo, descripcion, horas, created_at
       FROM core.permiso_movimiento
       WHERE servidor_id = $1
       ORDER BY created_at DESC`,
      [servidorId],
    );
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo historial de movimientos:", err);
    return res.status(500).json({ message: "Error obteniendo el historial" });
  }
});

// 01B.1 (B-02): alta y corrección de saldos en una transacción
// administrativa: actor revalidado con su fila bloqueada; orden de
// bloqueo firmante → servidor → saldo_permiso.
router.post("/saldos", requireAuth, requireAdministracionUath, async (req, res) => {
  const { servidor_id, dias, descripcion } = req.body;

  if (!servidor_id || !dias) {
    return res.status(400).json({ message: "servidor_id" });
  }
  if (!esUuid(String(servidor_id))) {
    return res.status(404).json({ message: "Servidor no encontrado" });
  }

  const horas_totales = parseFloat(dias) * 8;
  try {
    const topeDias = await obtenerTopeDiasVacaciones(servidor_id);
    const topeHoras = topeDias * 8;

    const saldo = await ejecutarAdministrativa(req, { autorizarActor: exigirActorAdministrativo }, async ({ client, actor }) => {
      const sv = await client.query(`SELECT id FROM core.servidor WHERE id = $1 FOR SHARE`, [servidor_id]);
      if (!sv.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");

      // GREATEST($3, horas_totales) antes del LEAST: si el servidor YA tenía
      // más horas acumuladas que el tope (saldo de antes de que este límite
      // existiera), el "techo" efectivo pasa a ser su total actual, no el
      // tope — así simplemente no se le suma más, en vez de recortarle lo
      // que ya tenía (nunca debe bajar el total existente de nadie).
      const { rows } = await client.query(`
        INSERT INTO core.saldo_permiso (servidor_id, horas_totales, fecha_ingreso)
          VALUES ($1, $2, (SELECT fecha_ingreso FROM core.servidor WHERE id = $1))
        ON CONFLICT (servidor_id)
          DO UPDATE SET
        horas_totales = LEAST(saldo_permiso.horas_totales + $2, GREATEST($3, saldo_permiso.horas_totales)),
        updated_at = NOW()
        RETURNING *`,
        [servidor_id, horas_totales, topeHoras]);

      await client.query(`
        INSERT INTO core.permiso_movimiento
          (servidor_id, horas, tipo, descripcion, creado_por)
        VALUES ($1, $2, 'INICIALIZACION', $3, $4)
      `, [servidor_id, horas_totales, descripcion || `Inicialización: ${dias} días`, actor.id]);

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.SALDO_ASIGNADO,
        firmanteId: actor.id,
        servidorAfectadoId: servidor_id,
        recursoTipo: "saldo_permiso",
        recursoId: rows[0].id,
        detalle: {
          dias_asignados: dias,
          horas_asignadas: horas_totales,
          horas_totales_resultante: rows[0].horas_totales,
          tope_horas: topeHoras,
        },
        descripcion: descripcion || `Asignó ${dias} días de saldo`,
      });
      return rows[0];
    });
    return res.status(201).json(saldo);
  } catch (err) {
    return responderError(res, err, "la creación del saldo");
  }
});

// PUT /api/permisos/saldos/:id
router.put("/saldos/:id", requireAuth, requireAdministracionUath, async (req, res) => {
  const { id } = req.params;
  const { horas_totales, horas_usadas, descripcion } = req.body;

  const nuevoTotales = parseFloat(horas_totales);
  const nuevoUsadas = parseFloat(horas_usadas);

  if (Number.isNaN(nuevoTotales) || Number.isNaN(nuevoUsadas)) {
    return res
      .status(400)
      .json({ message: "horas_totales y horas_usadas son requeridos" });
  }
  if (nuevoTotales < 0 || nuevoUsadas < 0) {
    return res
      .status(400)
      .json({ message: "Las horas no pueden ser negativas" });
  }
  if (nuevoUsadas > nuevoTotales) {
    return res
      .status(400)
      .json({ message: "Las horas usadas no pueden superar el total" });
  }
  if (!/^\d+$/.test(String(id))) {
    return res.status(404).json({ message: "Saldo no encontrado" });
  }

  try {
    const saldo = await ejecutarAdministrativa(req, { autorizarActor: exigirActorAdministrativo }, async ({ client, actor }) => {
      const actualR = await client.query(
        `SELECT servidor_id, horas_totales, horas_usadas
         FROM core.saldo_permiso WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!actualR.rows.length) throw new RespuestaControlada(404, "Saldo no encontrado");
      const actual = actualR.rows[0];

      const topeDias = await obtenerTopeDiasVacaciones(actual.servidor_id);
      const topeHoras = topeDias * 8;
      // Solo bloquea si esta corrección SUBE el total por encima del tope.
      // Hay servidores con saldo acumulado de antes de que existiera este
      // límite (quedó por encima por años de acumulación sin tope) — no
      // tiene sentido impedirles corregir otro campo (ej. horas_usadas) solo
      // porque su total ya venía alto; lo que no se permite es subirlo más.
      if (nuevoTotales > topeHoras && nuevoTotales > parseFloat(actual.horas_totales)) {
        throw new RespuestaControlada(400, `El total no puede superar ${topeHoras} horas (${topeDias} días) para este servidor`);
      }

      const { rows } = await client.query(
        `UPDATE core.saldo_permiso
         SET horas_totales = $1, horas_usadas = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [nuevoTotales, nuevoUsadas, id],
      );

      const deltaTotales = nuevoTotales - parseFloat(actual.horas_totales);
      await client.query(
        `INSERT INTO core.permiso_movimiento
           (servidor_id, horas, tipo, descripcion, creado_por)
         VALUES ($1, $2, 'AJUSTE', $3, $4)`,
        [
          actual.servidor_id,
          deltaTotales,
          descripcion ||
            `Corrección manual de saldo: total ${actual.horas_totales}h -> ${nuevoTotales}h, usadas ${actual.horas_usadas}h -> ${nuevoUsadas}h`,
          actor.id,
        ],
      );

      await registrarAuditoria(client, {
        accion: ACCION_AUDITORIA.SALDO_CORREGIDO,
        firmanteId: actor.id,
        servidorAfectadoId: actual.servidor_id,
        recursoTipo: "saldo_permiso",
        recursoId: id,
        detalle: {
          horas_totales_antes: actual.horas_totales,
          horas_totales_despues: nuevoTotales,
          horas_usadas_antes: actual.horas_usadas,
          horas_usadas_despues: nuevoUsadas,
        },
        descripcion:
          descripcion ||
          `Corrigió saldo: total ${actual.horas_totales}h → ${nuevoTotales}h, usadas ${actual.horas_usadas}h → ${nuevoUsadas}h`,
      });
      return rows[0];
    });
    return res.json(saldo);
  } catch (err) {
    return responderError(res, err, "la corrección del saldo");
  }
});

// GET /api/permisos/mi-saldo (para servidor)
router.get("/mi-saldo", requireAuth, requireServidor, async (req, res) => {
  const { servidor_id } = req.user;
  try {
    const { rows } = await pool.query(`
      SELECT
        horas_totales, horas_usadas,
        (horas_totales - horas_usadas) AS horas_disponibles,
        fecha_ingreso
      FROM core.saldo_permiso
      WHERE servidor_id = $1
    `, [servidor_id]);

    if (!rows.length) {
      return res.json({ horas_totales: 0, horas_usadas: 0, horas_disponibles: 0 });
    }
    return res.json(rows[0]);
  } catch (err) {
    console.error("Error obteniendo saldo:", err);
    return res.status(500).json({ message: "Error obteniendo saldo" });
  }
});

// GET /api/permisos/mi-saldo-firmante
router.get("/mi-saldo-firmante", requireAuth, requireFirmante, async (req, res) => {
  const { firmante_id } = req.user;
  try {
    const { rows } = await pool.query(`
      SELECT
        sp.horas_totales, sp.horas_usadas,
        (sp.horas_totales - sp.horas_usadas) AS horas_disponibles,
        sp.fecha_ingreso
      FROM core.saldo_permiso sp
      JOIN core.servidor sv ON sv.id = sp.servidor_id
      JOIN core.firmante f ON f.numero_identificacion = sv.numero_identificacion
      WHERE f.id = $1
      LIMIT 1
    `, [firmante_id]);

    if (!rows.length) {
      return res.json({ horas_totales: 0, horas_usadas: 0, horas_disponibles: 0 });
    }
    return res.json(rows[0]);
  } catch (err) {
    console.error("Error obteniendo saldo:", err);
    return res.status(500).json({ message: "Error obteniendo saldo" });
  }
});

export default router;
