// Inserta un registro de auditoría. Recibe el `client` de la transacción
// activa (no el pool) a propósito: la auditoría debe quedar en el MISMO
// commit que la acción que audita — si la transacción hace rollback, el
// registro de auditoría tampoco debe quedar (nunca "se aprobó pero no
// quedó auditado", ni al revés).
export async function registrarAuditoria(client, {
  accion,
  firmanteId = null,
  servidorActorId = null,
  servidorAfectadoId = null,
  recursoTipo = null,
  recursoId = null,
  detalle = null,
  descripcion,
}) {
  await client.query(
    `INSERT INTO core.auditoria
      (accion, firmante_id, servidor_actor_id, servidor_afectado_id, recurso_tipo, recurso_id, detalle, descripcion)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      accion,
      firmanteId,
      servidorActorId,
      servidorAfectadoId,
      recursoTipo,
      recursoId != null ? String(recursoId) : null,
      detalle != null ? JSON.stringify(detalle) : null,
      descripcion,
    ],
  );
}

/** Quién actúa, según la sesión: cuenta de firmante o servidor sin ella (N-12). */
export const actorDe = (req) =>
  req.user.tipo_usuario === "SERVIDOR"
    ? { servidorActorId: req.user.servidor_id }
    : { firmanteId: req.user.firmante_id };

const TABLAS_CON_COPIA = new Set(["permiso_solicitud", "vacacion_solicitud", "cronograma_vacaciones_bloque"]);

/** N-13: copia completa de una fila que se va a eliminar, para el detalle. */
export async function copiaDeRegistro(client, tabla, id) {
  if (!TABLAS_CON_COPIA.has(tabla)) throw new Error(`Tabla sin copia de auditoría: ${tabla}`);
  const { rows } = await client.query(`SELECT to_jsonb(t) AS fila FROM core.${tabla} t WHERE id = $1`, [id]);
  return rows[0]?.fila ?? null;
}

/** Copia de una Acción de Personal con su propuesta, firmas y anexos. */
export async function copiaDeAccion(client, accionId) {
  const { rows } = await client.query(
    `SELECT to_jsonb(ap) AS accion,
            (SELECT to_jsonb(p) FROM core.accion_situacion_propuesta p WHERE p.accion_id = ap.id) AS propuesta,
            (SELECT jsonb_agg(to_jsonb(af) ORDER BY af.orden) FROM core.accion_firma af WHERE af.accion_id = ap.id) AS firmas,
            (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at) FROM core.accion_personal_anexo x
              WHERE x.accion_personal_id = ap.id) AS anexos
       FROM core.accion_personal ap WHERE ap.id = $1`,
    [accionId],
  );
  return rows[0] ?? null;
}

const SIN_INTERES = new Set(["updated_at", "created_at"]);

/** Campos que cambiaron entre dos copias: { campo: [antes, después] }. */
export function cambiosEntre(antes, despues) {
  const cambios = {};
  for (const k of new Set([...Object.keys(antes ?? {}), ...Object.keys(despues ?? {})])) {
    const a = antes?.[k] ?? null;
    const d = despues?.[k] ?? null;
    if (!SIN_INTERES.has(k) && JSON.stringify(a) !== JSON.stringify(d)) cambios[k] = [a, d];
  }
  return cambios;
}
