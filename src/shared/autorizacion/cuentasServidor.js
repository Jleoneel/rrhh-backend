// Cuentas de servidor vinculadas a cuentas de FIRMANTE (misma cédula).
// 01B.1 (SEC-12 y complemento del PO): toda operación administrativa sobre
// una cuenta de servidor —restablecer la contraseña, crearla o cambiar su
// estado— y la actualización de datos por importación somete a la MISMA
// jerarquía a la cuenta de firmante vinculada. Si esta es la del propio
// actor o de rango igual o superior, la operación se deniega sin efectos.
// La estabilidad del vínculo hasta el COMMIT la garantiza el bloqueo de
// identificaciones (identificaciones.js), que toma ejecutarAdministrativa.
import { exigirAdministrable, exigirJerarquiaDeterminable } from "./jerarquiaCuentas.js";

export const MENSAJES_VINCULADA = {
  propia: "La cuenta de firmante vinculada a esta cédula es la suya; no puede administrarse por esta vía",
  superior: "La cuenta de firmante vinculada a esta cédula es de rango igual o superior; no puede administrarse por esta vía",
};

/**
 * Firmantes vinculados (ya bloqueados) a la cédula, sometidos a la jerarquía.
 * Con la jerarquía indeterminable, el Responsable no administra ninguna
 * cuenta (tampoco las que no tienen firmante vinculado).
 */
export function exigirVinculadasAdministrables(actor, jer, firmantes, cedula) {
  exigirJerarquiaDeterminable(actor, jer);
  const vinculadas = firmantes.porCedula.get(String(cedula)) ?? [];
  for (const f of vinculadas) exigirAdministrable(actor, f, jer, MENSAJES_VINCULADA);
  return vinculadas;
}
