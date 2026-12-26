// Alta/actualización de un PIN de un equipo en core.biometrico_usuario.
// Si el PIN es nuevo, o todavía no tiene servidor asignado, intenta el
// mapeo automático: PIN == cédula (numero_identificacion) de un servidor
// activo. Un mapeo existente (automático o manual) NUNCA se pisa desde
// aquí — solo UATH lo cambia, desde la pantalla de mapeo.
// nombre: el nombre que trae el equipo (línea USER); null si no viene
// (ej. el PIN apareció primero en una marcación) — no borra uno previo.
export async function upsertUsuarioDispositivo(client, dispositivoId, pin, nombre) {
  await client.query(
    `INSERT INTO core.biometrico_usuario
       (dispositivo_id, pin, nombre_en_dispositivo, servidor_id, mapeo_origen)
     SELECT $1, $2, $3, s.id, CASE WHEN s.id IS NULL THEN NULL ELSE 'AUTO_CEDULA' END
     FROM (SELECT 1) x
     LEFT JOIN core.servidor s
       ON s.numero_identificacion = $2 AND s.activo = true
     ON CONFLICT (dispositivo_id, pin) DO UPDATE SET
       nombre_en_dispositivo = COALESCE(EXCLUDED.nombre_en_dispositivo,
                                        core.biometrico_usuario.nombre_en_dispositivo),
       servidor_id = COALESCE(core.biometrico_usuario.servidor_id, EXCLUDED.servidor_id),
       mapeo_origen = CASE WHEN core.biometrico_usuario.servidor_id IS NULL
                           THEN EXCLUDED.mapeo_origen
                           ELSE core.biometrico_usuario.mapeo_origen END,
       updated_at = now()`,
    [dispositivoId, pin, nombre],
  );
}

// Encola, para CADA dispositivo donde el servidor tenga un PIN mapeado,
// un comando de borrado de usuario (huella/rostro incluidos). El equipo
// lo recibe en su próximo polling a /iclock/getrequest — no es
// inmediato, puede tardar hasta ~10-15s (el intervalo normal del
// equipo). DATA DELETE USERINFO PIN=<pin> sigue la documentación
// pública del protocolo PUSH/ADMS de ZKTeco; no se ha confirmado contra
// el firmware real (pendiente: probar con el equipo físico de pruebas).
export async function encolarBorradoServidor(client, servidorId, motivo) {
  const { rows } = await client.query(
    `SELECT dispositivo_id, pin FROM core.biometrico_usuario WHERE servidor_id = $1`,
    [servidorId],
  );
  for (const { dispositivo_id, pin } of rows) {
    await client.query(
      `INSERT INTO core.biometrico_comando (dispositivo_id, pin, comando, motivo)
       VALUES ($1, $2, $3, $4)`,
      [dispositivo_id, pin, `DATA DELETE USERINFO PIN=${pin}`, motivo],
    );
  }
  return rows.length;
}

// Reactivación: anula los borrados que el equipo todavía no recogió. Lo ya
// entregado no se puede deshacer: hay que volver a registrar a la persona.
export async function cancelarBorradoServidor(client, servidorId) {
  const { rowCount } = await client.query(
    `DELETE FROM core.biometrico_comando c
      USING core.biometrico_usuario u
      WHERE u.servidor_id = $1 AND c.dispositivo_id = u.dispositivo_id AND c.pin = u.pin AND c.estado = 'PENDIENTE'`,
    [servidorId],
  );
  return rowCount;
}
