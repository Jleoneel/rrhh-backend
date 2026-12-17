-- Permite elegir, por unidad orgánica, si sus permisos/vacaciones
-- aprobados notifican al correo fijo configurado en
-- core.configuracion_notificaciones (antes se notificaba siempre, sin
-- poder excluir unidades). DEFAULT true para no cambiar el
-- comportamiento actual de ninguna unidad existente.
ALTER TABLE core.unidad_organica
  ADD COLUMN IF NOT EXISTS notificar_aprobaciones boolean NOT NULL DEFAULT true;
