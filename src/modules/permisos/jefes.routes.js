import { Router } from "express";
import { perfilDeAlcance } from "../../shared/autorizacion/alcance.js";
import { pool } from "../../db.js";
import {
  requireAuth,
  requireFirmante,
} from "../../shared/middleware/auth.middleware.js";
import { requireCargo } from "../../shared/middleware/requireCargo.middleware.js";
import { CARGO_IDS } from "../../shared/constants/cargos.js";
import {
  RespuestaControlada,
  esUuid,
  exigirActorAdministrativo,
  exigirJerarquiaDeterminable,
  requireAdministracionUath,
} from "../../shared/autorizacion/jerarquiaCuentas.js";
import {
  ejecutarAdministrativa,
  responderError,
} from "../../shared/autorizacion/transaccionAdministrativa.js";
import { cargoIdsEquivalentes } from "../../shared/constants/cargos.js";
import {
  SQL_EXPIRA,
  auditarEmisionCredencial,
  credencialEmitida,
  prepararCredencial,
  rechazarPasswordAportada,
  responderConCredencial,
  traePassword,
} from "../../shared/autorizacion/credenciales.js";

// Alta de unidades (D-03, decisión del PO): el Asistente UATH (y
// equivalentes) conserva el alta SIN jefatura; con jefatura, solo
// Administrador del Sistema o Responsable UATH. Se revalida con la fila del
// actor bloqueada dentro de la transacción (B-02).
const IDS_ASISTENTE = cargoIdsEquivalentes(CARGO_IDS.ASISTENTE_UATH);
function exigirActorUnidades(actor, jer) {
  const c = actor?.cargo_id;
  if (!actor || !actor.activo || !(jer.esAdmin(c) || jer.esResponsable(c) || IDS_ASISTENTE.includes(c))) {
    throw new RespuestaControlada(403, "No autorizado para realizar esta operación");
  }
}
// 01B.4A — Traslados (A-05, ratificada por el PO el 2026-12-16): ADM, RESP,
// ASIS y equivalentes trasladan servidores entre unidades orgánicas. Es el
// MISMO conjunto de cargos que el alta de unidades (sin jefatura), así que la
// búsqueda y el traslado comparten estas dos constantes y no pueden divergir.
// No concede administración de cuentas (D-01/D-02) ni asignación de jefaturas
// (D-03): el traslado no toca ninguna jefatura.
const CARGOS_TRASLADO = [CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH];
const exigirActorTraslado = exigirActorUnidades;
// Búsqueda de traslado: datos mínimos (A-05; cédula completa ratificada solo
// para estos cargos). Máximo de resultados y longitud mínima del texto.
export const BUSQUEDA_TRASLADO = Object.freeze({ MIN: 5, MAX_TEXTO: 100, LIMITE: 20 });
// Q-D5-2 (ratificada por el PO, 2026-12-16) — Gestión de duplicados de
// unidades: ADM, RESP, ASIS y equivalentes, en la consulta y en el descarte
// (una sola constante para que no diverjan). Antes: consulta para cualquier
// FIRMANTE y descarte sin el RESP.
const CARGOS_DUPLICADOS = [CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH];
// Q-D1-1: códigos de la concurrencia optimista del traslado.
export const CODIGO_TRASLADO = Object.freeze({
  ORIGEN_REQUERIDO: "TRASLADO_ORIGEN_REQUERIDO",
  DESACTUALIZADO: "TRASLADO_DESACTUALIZADO",
});

const puedeAsignarJefaturas = (actor, jer) => jer.esAdmin(actor.cargo_id) || jer.esResponsable(actor.cargo_id);
const idsOpcionales = (...ids) => ids.filter((x) => x != null && x !== "");
import { ROLES_SISTEMA } from "../../shared/constants/cargos.js";

const router = Router();

// GET /api/permisos/jefes
// Por defecto solo unidades activas — ?todas=true trae también las
// desactivadas (para el toggle "Activas / Todas" de la pantalla).
// 01B.4A (D-06; P4-02 y P4-03, ratificadas): consulta global del distributivo
// para ADM, RESP, ASIS y el Gerente; un jefe ve SOLO sus unidades (jefe_id o
// jefe_superior_id, sin subunidades); otros firmantes, ninguna.
router.get("/jefes", requireAuth, requireFirmante, async (req, res) => {
  const incluirInactivas = req.query.todas === "true";
  try {
    const alcance = await perfilDeAlcance(pool, req.user);
    const restringido = !(alcance.global || alcance.esGerente);
    const condiciones = [];
    if (!incluirInactivas) condiciones.push("u.activo = true");
    if (restringido) condiciones.push("u.id = ANY($1::uuid[])");
    const { rows } = await pool.query(`
      SELECT
        u.id, u.nombre AS unidad_organica, u.origen, u.activo,
        u.unidad_padre_id, up.nombre AS unidad_padre_nombre,
        u.omitir_jefe_superior, u.notificar_aprobaciones,
        f1.id AS jefe_id, f1.nombre AS jefe_nombre,
        f2.id AS jefe_superior_id, f2.nombre AS jefe_superior_nombre
      FROM core.unidad_organica u
      LEFT JOIN core.unidad_organica up ON up.id = u.unidad_padre_id
      LEFT JOIN core.firmante f1 ON f1.id = u.jefe_id
      LEFT JOIN core.firmante f2 ON f2.id = u.jefe_superior_id
      ${condiciones.length ? `WHERE ${condiciones.join(" AND ")}` : ""}
      ORDER BY u.nombre ASC;
    `, restringido ? [alcance.unidades] : []);
    return res.json(rows);
  } catch (err) {
    console.error("Error obteniendo jefes:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo jefes" });
  }
});

// POST /api/permisos/unidades-organicas
// Crea una unidad orgánica que no consta en el distributivo (origen=
// 'MANUAL'), con su jefe inmediato/superior y, opcionalmente, su unidad
// padre — para reflejar la estructura orgánica real del hospital cuando
// el Excel institucional todavía no la trae.
// 01B.1 (D-03): crear la unidad sigue abierto al Asistente UATH (y
// equivalentes); se admite también al Responsable UATH, que según D-03
// crea y asigna jefaturas. Si la unidad nace CON jefatura (jefe_id o
// jefe_superior_id), solo Administrador del Sistema o Responsable UATH,
// según el cargo vigente en la BD que requireCargo deja en req.user.
router.post(
  "/unidades-organicas",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]),
  async (req, res) => {
    const nombre = String(req.body?.nombre ?? "").trim();
    const jefeId = req.body?.jefe_id || null;
    const jefeSuperiorId = req.body?.jefe_superior_id || null;
    const unidadPadreId = req.body?.unidad_padre_id || null;

    if (!nombre) {
      return res
        .status(400)
        .json({ message: "El nombre de la unidad es requerido" });
    }
    for (const [campo, v] of [["jefe_id", jefeId], ["jefe_superior_id", jefeSuperiorId], ["unidad_padre_id", unidadPadreId]]) {
      if (v && !esUuid(String(v))) return res.status(400).json({ message: `${campo} no es válido` });
    }

    try {
      const unidad = await ejecutarAdministrativa(
        req,
        { autorizarActor: exigirActorUnidades, firmantes: idsOpcionales(jefeId, jefeSuperiorId) },
        async ({ client, jer, actor, firmantes }) => {
          if ((jefeId || jefeSuperiorId) && !puedeAsignarJefaturas(actor, jer)) {
            throw new RespuestaControlada(403, "Solo el Administrador del Sistema o el Responsable UATH asignan jefaturas");
          }
          const dup = await client.query(
            `SELECT id FROM core.unidad_organica WHERE UPPER(BTRIM(nombre)) = UPPER(BTRIM($1)) LIMIT 1`,
            [nombre],
          );
          if (dup.rows.length) throw new RespuestaControlada(409, "Ya existe una unidad orgánica con ese nombre");
          if (unidadPadreId) {
            const padre = await client.query(
              `SELECT id FROM core.unidad_organica WHERE id = $1 FOR SHARE`,
              [unidadPadreId],
            );
            if (!padre.rows.length) throw new RespuestaControlada(400, "La unidad padre seleccionada no existe");
          }
          if (jefeId && !firmantes.porId.has(jefeId)) {
            throw new RespuestaControlada(400, "El jefe inmediato seleccionado no existe");
          }
          if (jefeSuperiorId && !firmantes.porId.has(jefeSuperiorId)) {
            throw new RespuestaControlada(400, "El jefe superior seleccionado no existe");
          }

          // codigo_legacy es NOT NULL + UNIQUE en la tabla real (no lo es solo
          // para unidades del distributivo): se genera uno sintético para que
          // una unidad manual no choque nunca con un código oficial real.
          const codigoLegacySintetico = `MANUAL-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const { rows } = await client.query(
            `
            INSERT INTO core.unidad_organica
              (codigo_legacy, nombre, origen, jefe_id, jefe_superior_id, unidad_padre_id)
            VALUES ($1, $2, 'MANUAL', $3, $4, $5)
            RETURNING id, nombre, origen, jefe_id, jefe_superior_id, unidad_padre_id;
            `,
            [codigoLegacySintetico, nombre, jefeId, jefeSuperiorId, unidadPadreId],
          );
          return rows[0];
        },
      );
      return res.status(201).json(unidad);
    } catch (err) {
      return responderError(res, err, "la creación de la unidad orgánica");
    }
  },
);

// POST /api/permisos/servidores/busqueda-traslado
// 01B.4A (A-05) — Buscador del traslado en Gestión de Jefes. Sustituye, para
// este fin, a la lista de CUENTAS de servidor (usuarios-servidor, D-02).
// - Mismos cargos que el traslado (CARGOS_TRASLADO); el resto → 403.
// - Texto (nombre o cédula) en el CUERPO, no en la URL: la cédula no queda en
//   los registros de acceso de un proxy. No se registra en los logs propios.
// - Solo servidores en servicio (no dados de baja) con asignación ACTIVA (sin
//   ella el traslado no procede); con `unidad_destino`, se excluyen los que ya
//   pertenecen a esa unidad. Máximo BUSQUEDA_TRASLADO.LIMITE resultados.
// - Devuelve SOLO servidor_id, nombres, cédula (completa, ratificado por el
//   PO para estos cargos) y la unidad actual. Nunca datos de la cuenta, correo,
//   saldos, puesto, grado, RMU ni régimen.
router.post(
  "/servidores/busqueda-traslado",
  requireAuth,
  requireCargo(CARGOS_TRASLADO),
  async (req, res) => {
    const q = typeof req.body?.q === "string" ? req.body.q.trim() : "";
    const destino = req.body?.unidad_destino ?? null;
    if (q.length < BUSQUEDA_TRASLADO.MIN || q.length > BUSQUEDA_TRASLADO.MAX_TEXTO) {
      return res.status(400).json({
        message: `Escriba entre ${BUSQUEDA_TRASLADO.MIN} y ${BUSQUEDA_TRASLADO.MAX_TEXTO} caracteres del nombre o la cédula`,
      });
    }
    if (destino !== null && !esUuid(String(destino))) {
      return res.status(400).json({ message: "unidad_destino no es válida" });
    }
    // Comodines de LIKE escapados: el texto se busca literalmente.
    const patron = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    try {
      const { rows } = await pool.query(
        `
        SELECT sv.id AS servidor_id, sv.nombres, sv.numero_identificacion AS cedula,
               u.id AS unidad_actual_id, u.nombre AS unidad_actual_nombre
          FROM core.servidor sv
          JOIN core.asignacion_puesto ap ON ap.servidor_id = sv.id AND ap.estado = 'ACTIVA'
          JOIN core.puesto p ON p.id = ap.puesto_id
          LEFT JOIN core.unidad_organica u ON u.id = p.unidad_organica_id
         WHERE sv.activo = true
           AND (sv.nombres ILIKE $1 ESCAPE '\\' OR sv.numero_identificacion LIKE $1 ESCAPE '\\')
           AND ($2::uuid IS NULL OR p.unidad_organica_id IS DISTINCT FROM $2::uuid)
         ORDER BY sv.nombres ASC, sv.id ASC
         LIMIT $3;
        `,
        [patron, destino, BUSQUEDA_TRASLADO.LIMITE],
      );
      return res.json(rows);
    } catch (err) {
      // Sin el texto buscado ni la fila: solo el código del error.
      console.error("Error en la búsqueda de traslado:", err?.code ?? "desconocido");
      return res.status(500).json({ message: "Error en la búsqueda de traslado" });
    }
  },
);

// POST /api/permisos/unidades-organicas/:id/asignar-servidor
// Traslada a un servidor YA EXISTENTE (de distributivo o manual) a otra
// unidad. Actualiza la unidad_organica_id sobre su MISMO puesto (misma
// partida_individual, denominación, escala, grado, etc.): el cargo real de la
// persona no cambia, solo la unidad a la que queda vinculada. No crea un
// puesto nuevo ni inventa partida, para que un futuro import del distributivo
// siga reconociendo esta partida como la misma persona (fix 9ad4f84 de master,
// INT-MASTER-1217; ux_asig_activa_por_puesto garantiza que el puesto solo
// tiene esta asignación activa).
// 01B.4A (A-05): ADM, RESP, ASIS y equivalentes. Transacción administrativa
// (actor bloqueado y revalidado, sesión verificada bajo bloqueo — 01B.3) y
// orden de bloqueos firmante → sesión → servidor → unidad → asignación → puesto.
// Sin cambios en las reglas de negocio; se añaden: unidad destino inactiva o
// servidor dado de baja → 409 sin efectos; traslado concurrente del mismo
// servidor → uno se aplica y el otro recibe 409 (nunca 500).
// Q-D1-1 (ratificada por el PO, 2026-12-16) — Concurrencia OPTIMISTA: el
// cliente envía `unidad_origen_id`, la unidad actual del servidor que vio al
// elegirlo (la devuelve la búsqueda de traslado como `unidad_actual_id`). Es
// obligatoria. Con el servidor y su asignación bloqueados, si la unidad de la
// asignación ACTIVA ya no es esa, el traslado se rechaza con 409
// TRASLADO_DESACTUALIZADO y sin efectos: nadie traslada sobre una situación
// que no ha visto (dos traslados simultáneos con el mismo origen → se aplica
// uno; el otro, 409, cualquiera que sea su destino).
router.post(
  "/unidades-organicas/:id/asignar-servidor",
  requireAuth,
  requireCargo(CARGOS_TRASLADO),
  async (req, res) => {
    const { id: unidadOrganicaId } = req.params;
    const servidorId = req.body?.servidor_id || null;

    if (!servidorId) {
      return res.status(400).json({ message: "El servidor es requerido" });
    }
    // Antes, un identificador mal formado llegaba a PostgreSQL (error 500).
    if (!esUuid(String(unidadOrganicaId))) {
      return res.status(404).json({ message: "Unidad no encontrada" });
    }
    if (!esUuid(String(servidorId))) {
      return res.status(404).json({ message: "Servidor no encontrado" });
    }
    const unidadOrigenId = req.body?.unidad_origen_id ?? null;
    if (unidadOrigenId === null || !esUuid(String(unidadOrigenId))) {
      return res.status(400).json({
        message: "Falta la unidad de origen del servidor (unidad_origen_id); vuelva a buscarlo",
        codigo: CODIGO_TRASLADO.ORIGEN_REQUERIDO,
      });
    }

    try {
      const resultado = await ejecutarAdministrativa(
        req,
        { autorizarActor: exigirActorTraslado },
        async ({ client }) => {
          const servidorR = await client.query(
            `SELECT id, numero_identificacion, activo FROM core.servidor WHERE id = $1 FOR UPDATE`,
            [servidorId],
          );
          if (!servidorR.rows.length) throw new RespuestaControlada(404, "Servidor no encontrado");
          if (!servidorR.rows[0].activo) {
            throw new RespuestaControlada(409, "El servidor está dado de baja; no se puede trasladar");
          }

          const unidadR = await client.query(
            `SELECT id, activo FROM core.unidad_organica WHERE id = $1 FOR SHARE`,
            [unidadOrganicaId],
          );
          if (!unidadR.rows.length) throw new RespuestaControlada(404, "Unidad no encontrada");
          if (!unidadR.rows[0].activo) {
            throw new RespuestaControlada(409, "La unidad de destino está desactivada; actívela antes de trasladar");
          }

          // Con el servidor bloqueado, ningún otro traslado suyo puede cambiar
          // su asignación ni su puesto hasta el COMMIT: la asignación y el
          // puesto leídos son los vigentes.
          const puestoActualR = await client.query(
            `
            SELECT ap.id AS asignacion_id, p.id AS puesto_id,
                   p.unidad_organica_id, p.partida_individual
            FROM core.asignacion_puesto ap
            JOIN core.puesto p ON p.id = ap.puesto_id
            WHERE ap.servidor_id = $1 AND ap.estado = 'ACTIVA'
            LIMIT 1
            FOR UPDATE OF ap, p;
            `,
            [servidorId],
          );
          if (!puestoActualR.rows.length) {
            throw new RespuestaControlada(
              400,
              "Este servidor no tiene una asignación activa de la cual copiar su cargo. Use 'Registrar servidor manualmente' en su lugar.",
            );
          }
          const puestoActual = puestoActualR.rows[0];

          // Q-D1-1: la situación que vio quien traslada debe seguir vigente.
          if (puestoActual.unidad_organica_id !== unidadOrigenId) {
            throw new RespuestaControlada(
              409,
              "El servidor cambió de unidad desde que lo consultó; vuelva a buscarlo antes de trasladarlo",
              { codigo: CODIGO_TRASLADO.DESACTUALIZADO },
            );
          }

          if (puestoActual.unidad_organica_id === unidadOrganicaId) {
            throw new RespuestaControlada(400, "El servidor ya pertenece a esta unidad");
          }

          // La partida individual del servidor NO cambia al trasladarlo de
          // unidad (confirmado con UATH: «lo agrupo por unidad, nada más»): se
          // actualiza la unidad sobre el MISMO puesto en vez de crear uno nuevo
          // con una partida inventada, igual que la sincronización del
          // distributivo al reagrupar a alguien bajo otra unidad.
          await client.query(
            `UPDATE core.puesto SET unidad_organica_id = $1 WHERE id = $2`,
            [unidadOrganicaId, puestoActual.puesto_id],
          );
          return { puesto_id: puestoActual.puesto_id };
        },
      );
      return res.status(201).json({
        message: "Servidor trasladado correctamente a la nueva unidad",
        servidor_id: servidorId,
        puesto_id: resultado.puesto_id,
      });
    } catch (err) {
      return responderError(res, err, "el traslado del servidor");
    }
  },
);

// GET /api/permisos/unidades-organicas/:id/servidores
// Servidores con asignación ACTIVA en esta unidad — alimenta la pestaña
// "Servidores actuales" del modal de asignación, para que UATH vea quién ya
// pertenece antes de trasladar a alguien más (de solo lectura, por eso
// requireFirmante en vez del requireCargo más estricto de las rutas que
// modifican datos).
router.get(
  "/unidades-organicas/:id/servidores",
  requireAuth,
  requireFirmante,
  async (req, res) => {
    const { id } = req.params;
    // 01B.4A (D-06; P4-02, P4-03, P4-05): ADM, RESP, ASIS y Gerente, cualquier
    // unidad; un jefe, solo las suyas; unidad ajena, inexistente o id
    // inválido → la misma respuesta 404 (sin revelar si existe).
    const noEncontrada = () => res.status(404).json({ message: "Unidad no encontrada" });
    if (!esUuid(String(id))) return noEncontrada();
    try {
      const alcance = await perfilDeAlcance(pool, req.user);
      const visible = await pool.query(
        `SELECT 1 FROM core.unidad_organica WHERE id = $1 AND ($2::boolean OR id = ANY($3::uuid[]))`,
        [id, alcance.global || alcance.esGerente, alcance.unidades],
      );
      if (!visible.rows.length) return noEncontrada();
      const { rows } = await pool.query(
        `
        SELECT
          sv.id AS servidor_id, sv.nombres,
          sv.numero_identificacion AS cedula,
          sv.dias_vacacion_anual,
          d.nombre AS denominacion_puesto,
          p.origen AS puesto_origen
        FROM core.asignacion_puesto ap
        JOIN core.puesto p ON p.id = ap.puesto_id
        JOIN core.servidor sv ON sv.id = ap.servidor_id
        LEFT JOIN core.denominacion_puesto d ON d.id = p.denominacion_puesto_id
        WHERE p.unidad_organica_id = $1 AND ap.estado = 'ACTIVA'
        ORDER BY sv.nombres ASC;
        `,
        [id],
      );
      return res.json(rows);
    } catch (err) {
      console.error("Error obteniendo servidores de la unidad:", err);
      return res.status(500).json({
        message: "Error obteniendo servidores de la unidad",
      });
    }
  },
);

// PATCH /api/permisos/unidades-organicas/:id/activo
// Activa/desactiva una unidad orgánica — es solo un toggle de visibilidad
// (deja de listarse por defecto en "Gestión de Jefes"), no cierra
// asignaciones de servidores ni afecta jefes ya asignados.
router.patch(
  "/unidades-organicas/:id/activo",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const { id } = req.params;
    const { activo } = req.body;
    if (typeof activo !== "boolean") {
      return res
        .status(400)
        .json({ message: "El campo 'activo' debe ser booleano" });
    }
    try {
      const { rows } = await pool.query(
        `UPDATE core.unidad_organica SET activo = $1 WHERE id = $2 RETURNING id, activo`,
        [activo, id],
      );
      if (!rows.length) {
        return res.status(404).json({ message: "Unidad no encontrada" });
      }
      return res.json({
        message: activo ? "Unidad activada" : "Unidad desactivada",
        ...rows[0],
      });
    } catch (err) {
      console.error("Error actualizando la unidad:", err);
      return res
        .status(500)
        .json({ message: "Error actualizando la unidad" });
    }
  },
);

// PATCH /api/permisos/unidades-organicas/:id/omitir-jefe-superior
//
// Salta TEMPORALMENTE el paso del jefe superior en el flujo de
// aprobación de VACACIONES de esta unidad (jefe inmediato -> UATH
// directo), sin tocar jefe_superior_id — que sigue siendo el jefe
// superior reglamentario, listo para retomar en cuanto se desmarque.
// Solo afecta a las solicitudes que se creen de aquí en adelante; las
// que ya están en PENDIENTE_GERENTE siguen su curso normal por el jefe
// superior (ver gerente_id en vac-solicitudes-servidor.routes.js /
// vac-solicitudes-firmante.routes.js).
//
// Permiso: cualquiera que pueda ver "Jefes por Unidad" puede usar este
// botón — mismo criterio que el link en Sidebar.jsx (esAsistenteUATH ||
// esResponsableUATH || esAdmin), no el más angosto que ya tenían
// activar/desactivar y editar jefes en este archivo (solo ASISTENTE_UATH
// y equivalentes), que deja afuera a RESPONSABLE_UATH.
router.patch(
  "/unidades-organicas/:id/omitir-jefe-superior",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]),
  async (req, res) => {
    const { id } = req.params;
    const { omitir } = req.body;
    if (typeof omitir !== "boolean") {
      return res
        .status(400)
        .json({ message: "El campo 'omitir' debe ser booleano" });
    }
    try {
      const { rows } = await pool.query(
        `UPDATE core.unidad_organica SET omitir_jefe_superior = $1 WHERE id = $2 RETURNING id, omitir_jefe_superior`,
        [omitir, id],
      );
      if (!rows.length) {
        return res.status(404).json({ message: "Unidad no encontrada" });
      }
      return res.json({
        message: omitir
          ? "El jefe superior se omitirá temporalmente en vacaciones de esta unidad"
          : "El jefe superior vuelve a formar parte del flujo de vacaciones de esta unidad",
        ...rows[0],
      });
    } catch (err) {
      console.error("Error actualizando omitir_jefe_superior:", err);
      return res
        .status(500)
        .json({ message: "Error actualizando la unidad" });
    }
  },
);

// PATCH /api/permisos/unidades-organicas/:id/notificar-aprobaciones
//
// Define si los permisos/vacaciones aprobados de servidores de esta
// unidad notifican al correo fijo configurado en
// core.configuracion_notificaciones (ver configuracionNotificaciones.
// routes.js). Antes se notificaba siempre, para todas las unidades, sin
// poder excluir ninguna.
router.patch(
  "/unidades-organicas/:id/notificar-aprobaciones",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH, CARGO_IDS.RESPONSABLE_UATH]),
  async (req, res) => {
    const { id } = req.params;
    const { notificar } = req.body;
    if (typeof notificar !== "boolean") {
      return res
        .status(400)
        .json({ message: "El campo 'notificar' debe ser booleano" });
    }
    try {
      const { rows } = await pool.query(
        `UPDATE core.unidad_organica SET notificar_aprobaciones = $1 WHERE id = $2 RETURNING id, notificar_aprobaciones`,
        [notificar, id],
      );
      if (!rows.length) {
        return res.status(404).json({ message: "Unidad no encontrada" });
      }
      return res.json({
        message: notificar
          ? "Esta unidad volverá a notificar sus aprobaciones"
          : "Esta unidad ya no notificará sus aprobaciones",
        ...rows[0],
      });
    } catch (err) {
      console.error("Error actualizando notificar_aprobaciones:", err);
      return res
        .status(500)
        .json({ message: "Error actualizando la unidad" });
    }
  },
);

// PATCH /api/permisos/servidores/:servidorId/dias-vacacion
// Días de vacación anuales que acumula este servidor en particular (ej.
// un auxiliar de enfermería que acumula más que el resto del personal) —
// lo usa acumularSaldos.job.js para calcular el incremento mensual.
// dias_vacacion_anual=null revierte al default del sistema (30). El
// cambio solo aplica hacia adelante: no recalcula lo ya acumulado este año.
router.patch(
  "/servidores/:servidorId/dias-vacacion",
  requireAuth,
  requireCargo([CARGO_IDS.ASISTENTE_UATH]),
  async (req, res) => {
    const { servidorId } = req.params;
    const diasRaw = req.body?.dias_vacacion_anual;

    let dias = null;
    if (diasRaw !== null && diasRaw !== undefined && diasRaw !== "") {
      dias = Number(diasRaw);
      if (!Number.isInteger(dias) || dias <= 0 || dias > 365) {
        return res.status(400).json({
          message:
            "Los días de vacación anuales deben ser un entero entre 1 y 365",
        });
      }
    }

    try {
      const { rows } = await pool.query(
        `UPDATE core.servidor SET dias_vacacion_anual = $1 WHERE id = $2 RETURNING id, dias_vacacion_anual`,
        [dias, servidorId],
      );
      if (!rows.length) {
        return res.status(404).json({ message: "Servidor no encontrado" });
      }
      return res.json({
        message:
          dias === null
            ? "Se quitó la personalización — ahora usa el valor por defecto (30)"
            : "Días de vacación actualizados",
        ...rows[0],
      });
    } catch (err) {
      console.error("Error actualizando los días de vacación del servidor:", err);
      return res.status(500).json({
        message: "Error actualizando los días de vacación del servidor",
      });
    }
  },
);

// PUT /api/permisos/jefes/:unidadId
// 01B.1 (SEC-02, D-03): asignar jefaturas queda reservado al
// Administrador del Sistema y al Responsable UATH. Transacción
// administrativa: actor y jefes asignados (firmantes, por id) → unidad.
router.put(
  "/jefes/:unidadId",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    const { unidadId } = req.params;
    const { jefe_id, jefe_superior_id } = req.body;
    if (!esUuid(String(unidadId))) return res.status(404).json({ message: "Unidad no encontrada" });
    for (const [campo, v] of [["jefe_id", jefe_id], ["jefe_superior_id", jefe_superior_id]]) {
      if (v && !esUuid(String(v))) return res.status(400).json({ message: `${campo} no es válido` });
    }

    try {
      const unidad = await ejecutarAdministrativa(
        req,
        { autorizarActor: exigirActorAdministrativo, firmantes: idsOpcionales(jefe_id, jefe_superior_id) },
        async ({ client, firmantes }) => {
          for (const v of idsOpcionales(jefe_id, jefe_superior_id)) {
            if (!firmantes.porId.has(v)) throw new RespuestaControlada(400, "El jefe seleccionado no existe");
          }
          const u = await client.query(`SELECT id FROM core.unidad_organica WHERE id = $1 FOR UPDATE`, [unidadId]);
          if (!u.rows.length) throw new RespuestaControlada(404, "Unidad no encontrada");
          const { rows } = await client.query(
            `
            UPDATE core.unidad_organica
            SET jefe_id = $1, jefe_superior_id = $2
            WHERE id = $3
            RETURNING id, nombre, jefe_id, jefe_superior_id
          `,
            [jefe_id || null, jefe_superior_id || null, unidadId],
          );
          return rows[0];
        },
      );
      return res.json(unidad);
    } catch (err) {
      return responderError(res, err, "la asignación de jefe");
    }
  },
);

// POST /api/permisos/jefes-firmante
// 01B.1 (SEC-02, D-03): crear y asignar jefaturas, solo Administrador del
// Sistema y Responsable UATH. Hash fuera de la transacción; dentro: actor
// revalidado → unidad bloqueada → alta del firmante → asignación (atómico).
// 01B.4C (D-08, P4-08): el operador ya no elige la contraseña; se emite una
// credencial temporal (72 h) devuelta una sola vez y auditada sin su valor.
router.post(
  "/jefes-firmante",
  requireAuth,
  requireAdministracionUath,
  async (req, res) => {
    if (traePassword(req.body)) return rechazarPasswordAportada(res);
    const { cedula, nombre, unidad_organica_id } = req.body ?? {};

    if (!cedula || !nombre || !unidad_organica_id) {
      return res
        .status(400)
        .json({ message: "Todos los campos son requeridos" });
    }

    if (!/^\d{10}$/.test(cedula.trim())) {
      return res
        .status(400)
        .json({ message: "La cédula debe tener 10 dígitos" });
    }

    if (!esUuid(String(unidad_organica_id))) {
      return res.status(404).json({ message: "Unidad no encontrada" });
    }

    try {
      const credencial = await prepararCredencial();
      const emitida = await ejecutarAdministrativa(req, { autorizarActor: exigirActorAdministrativo, cedulas: [cedula.trim()] }, async ({ client, jer, actor }) => {
        // Alta de una cuenta: con la jerarquía no verificable, el RESP no da altas.
        exigirJerarquiaDeterminable(actor, jer);
        const u = await client.query(
          `SELECT id FROM core.unidad_organica WHERE id = $1 FOR UPDATE`,
          [unidad_organica_id],
        );
        if (!u.rows.length) throw new RespuestaControlada(404, "Unidad no encontrada");

        const existe = await client.query(
          `SELECT id FROM core.firmante WHERE numero_identificacion = $1 LIMIT 1`,
          [cedula.trim()],
        );
        if (existe.rowCount > 0) throw new RespuestaControlada(409, "Ya existe un usuario con esa cédula");

        const cargoR = await client.query(
          `SELECT id FROM core.cargo WHERE rol_sistema = $1 AND activo = true LIMIT 1`,
          [ROLES_SISTEMA.JEFE_AREA],
        );
        if (!cargoR.rows.length) throw new RespuestaControlada(400, "No hay un cargo activo de Jefe de Área");

        const firmanteR = await client.query(
          `
          INSERT INTO core.firmante (numero_identificacion, nombre, activo, cargo_id, password_hash,
                                     debe_cambiar_password, credencial_expira_en)
          VALUES ($1, $2, true, $3, $4, true, ${SQL_EXPIRA})
          RETURNING id, credencial_expira_en
        `,
          [cedula.trim(), nombre.trim().toUpperCase(), cargoR.rows[0].id, credencial.hash],
        );
        await client.query(
          `UPDATE core.unidad_organica SET jefe_id = $1 WHERE id = $2`,
          [firmanteR.rows[0].id, unidad_organica_id],
        );
        const { id: firmanteId, credencial_expira_en: expiraEn } = firmanteR.rows[0];
        await auditarEmisionCredencial(client, {
          actorId: actor.id, cuenta: { tipo: "FIRMANTE", id: firmanteId }, operacion: "ALTA", expiraEn,
        });
        return { firmanteId, expiraEn };
      });
      return responderConCredencial(res, 201, {
        message: "Jefe de área creado y asignado correctamente. Entregue la credencial temporal por el canal institucional.",
        firmante_id: emitida.firmanteId,
        credencial_temporal: credencialEmitida(credencial.valor, emitida.expiraEn),
      });
    } catch (err) {
      return responderError(res, err, "la creación del jefe");
    }
  },
);

// GET /api/permisos/unidades-posibles-duplicados
// Compara unidades creadas a mano (origen='MANUAL') contra unidades del
// distributivo oficial (origen='EXCEL') por similitud de nombre (pg_trgm),
// para detectar cuando una unidad manual probablemente "llegó" al fin al
// Excel institucional con otro id. Es solo un aviso — no fusiona nada.
router.get(
  "/unidades-posibles-duplicados",
  requireAuth,
  requireCargo(CARGOS_DUPLICADOS),
  async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          m.id AS unidad_manual_id, m.nombre AS unidad_manual_nombre,
          e.id AS unidad_excel_id, e.nombre AS unidad_excel_nombre,
          core.similarity(m.nombre, e.nombre) AS similitud
        FROM core.unidad_organica m
        CROSS JOIN core.unidad_organica e
        WHERE UPPER(m.origen) = 'MANUAL' AND UPPER(e.origen) = 'EXCEL'
          AND core.similarity(m.nombre, e.nombre) >= 0.4
          AND NOT EXISTS (
            SELECT 1 FROM core.unidad_duplicado_descartado d
            WHERE d.unidad_manual_id = m.id AND d.unidad_excel_id = e.id
          )
        ORDER BY similitud DESC;
      `);
      return res.json(rows);
    } catch (err) {
      console.error("Error buscando posibles duplicados:", err);
      return res.status(500).json({
        message: "Error buscando posibles duplicados",
      });
    }
  },
);

// POST /api/permisos/unidades-posibles-duplicados/descartar
// Marca un par (unidad manual, unidad excel) como "no es la misma unidad"
// para que no se vuelva a mostrar — pero sigue detectando cualquier otra
// coincidencia nueva que aparezca.
router.post(
  "/unidades-posibles-duplicados/descartar",
  requireAuth,
  requireCargo(CARGOS_DUPLICADOS),
  async (req, res) => {
    const unidadManualId = req.body?.unidad_manual_id || null;
    const unidadExcelId = req.body?.unidad_excel_id || null;

    if (!unidadManualId || !unidadExcelId) {
      return res.status(400).json({
        message: "unidad_manual_id y unidad_excel_id son requeridos",
      });
    }

    try {
      await pool.query(
        `
        INSERT INTO core.unidad_duplicado_descartado
          (unidad_manual_id, unidad_excel_id, descartado_por)
        VALUES ($1, $2, $3)
        ON CONFLICT (unidad_manual_id, unidad_excel_id) DO NOTHING;
        `,
        [unidadManualId, unidadExcelId, req.user.firmante_id],
      );
      return res.json({ message: "Descartado correctamente" });
    } catch (err) {
      console.error("Error descartando el posible duplicado:", err);
      return res.status(500).json({
        message: "Error descartando el posible duplicado",
      });
    }
  },
);

export default router;
