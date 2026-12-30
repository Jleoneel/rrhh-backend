-- core.permiso_movimiento no tenía ningún índice: tanto el conteo de
-- movimientos por servidor en GET /permisos/saldos como el detalle completo
-- de GET /permisos/saldos/:servidorId/historial filtran por servidor_id y
-- hacían sequential scan sobre una tabla que solo crece (cada descuento,
-- ajuste e inicialización de saldo agrega una fila, para siempre).
CREATE INDEX IF NOT EXISTS idx_permiso_movimiento_servidor
  ON core.permiso_movimiento (servidor_id);
