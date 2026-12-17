// Cuentas de servidor vinculadas a cuentas de FIRMANTE (misma cédula).
// 01B.1 (SEC-12 y complemento del PO): toda operación administrativa sobre
// una cuenta de servidor —restablecer la contraseña, crearla o cambiar su
// estado— y la actualización de datos por importación somete a la MISMA
// jerarquía a la cuenta de firmante vinculada. Si esta es la del propio
// actor o de rango igual o superior, la operación se deniega sin efectos.
// La estabilidad del vínculo hasta el COMMIT la garantiza el bloqueo de
// identificaciones (identificaciones.js), que toma ejecutarAdministrativa.
import { exigirAdministrable, exigirJerarquiaDeterminable, RespuestaControlada } from "./jerarquiaCuentas.js";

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

// 01B.4C — corrección B-01 (revisión de Codex; I1 aceptada por el PO como
// solución transitoria hasta la identidad única de 01B.5). El login revisa
// PRIMERO la cuenta de firmante de la cédula y no continúa con la de servidor
// (auth.controller.js). Por eso, para una persona con cuenta de firmante:
//   - una cuenta de servidor nueva sería redundante y su credencial no
//     serviría para iniciar sesión → el alta se rechaza sin efectos;
//   - si la cuenta de firmante está INACTIVA, ninguna credencial le permite
//     iniciar sesión → no se emite (409 sin efectos) y se indica el
//     procedimiento.
// Nunca se alteran cuentas, credenciales ni sesiones existentes sin un
// restablecimiento expresamente solicitado por el operador.
export const CODIGO_VINCULADA = Object.freeze({
  ACTIVA: "CUENTA_FIRMANTE_VINCULADA",
  INACTIVA: "CUENTA_FIRMANTE_INACTIVA_VINCULADA",
});

export const MENSAJE_VINCULADA = Object.freeze({
  [CODIGO_VINCULADA.ACTIVA]:
    "Esta persona ya tiene una cuenta de firmante activa con la misma cédula e inicia sesión con ella: " +
    "no se crea una cuenta de servidor adicional ni se emite una credencial. " +
    "Si necesita recuperar su acceso, use «Generar credencial temporal»: la credencial se emitirá para su cuenta de firmante.",
  [CODIGO_VINCULADA.INACTIVA]:
    "Esta persona tiene una cuenta de firmante INACTIVA con la misma cédula, que impide su inicio de sesión: " +
    "no se emite ninguna credencial ni se modifica ninguna cuenta. Para restablecer su acceso, el Administrador del Sistema " +
    "o el Responsable UATH debe reactivar primero su cuenta de firmante, si corresponde institucionalmente, y generar después " +
    "la credencial temporal. El acceso solo como servidor llegará con la unificación de identidad (01B.5).",
});

const conflictoVinculada = (codigo) => new RespuestaControlada(409, MENSAJE_VINCULADA[codigo], { codigo });

/** Ninguna credencial es utilizable si alguna cuenta de firmante de la cédula está inactiva. */
export function exigirVinculadasActivas(vinculadas) {
  if (vinculadas.some((f) => f.activo !== true)) throw conflictoVinculada(CODIGO_VINCULADA.INACTIVA);
}

/** Alta de cuenta de servidor: no se crea si la persona ya tiene cuenta de firmante. */
export function rechazarAltaVinculada(vinculadas) {
  if (!vinculadas.length) return;
  exigirVinculadasActivas(vinculadas);
  throw conflictoVinculada(CODIGO_VINCULADA.ACTIVA);
}

/** ¿La persona tiene alguna cuenta de firmante (activa o no)? Para la creación masiva. */
export const tieneCuentaFirmante = (firmantes, cedula) => (firmantes.porCedula.get(String(cedula)) ?? []).length > 0;
