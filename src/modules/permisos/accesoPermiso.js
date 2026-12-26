// Alcance de los permisos por horas: regla ÚNICA para el reporte y para la
// descarga de su evidencia (N-05), de modo que se abre exactamente lo que se
// lista. Global; propios; los que le corresponde responder; y, si es jefe, los
// de sus unidades (el Gerente no suma unidades, P4-03).
export function predicadoAlcancePermiso(alcance, p, a = "ps") {
  if (alcance.global) return "TRUE";
  if (alcance.tipo === "NINGUNO") return "FALSE";
  const partes = [`${a}.servidor_id = ANY(${p(alcance.servidoresPropios)}::uuid[])`];
  if (alcance.firmanteId) partes.push(`${a}.jefe_firmante_id = ${p(alcance.firmanteId)}::uuid`);
  if (!alcance.esGerente && alcance.unidades.length) {
    partes.push(`${a}.unidad_organica_id = ANY(${p(alcance.unidades)}::uuid[])`);
  }
  return `(${partes.join(" OR ")})`;
}
