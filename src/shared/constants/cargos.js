export const CARGO_NOMBRES = {
  ASISTENTE_UATH: "ASISTENTE DE LA UATH",
  AUXILIAR_UATH: "TRABAJADORA SOCIAL INSTITUCIONAL",
  ANALISTA_TALENTO_HUMANO: "ANALISTA DE TALENTO HUMANO",
  RESPONSABLE_UATH: "RESPONSABLE DE LA UATH",
  ADMINISTRADOR_SISTEMA: "ADMINISTRADOR DEL SISTEMA",
  GERENTE: "GERENTE HOSPITALARIO ENCARGADO",
  JEFE_AREA: "JEFE DE AREA",
};

export const CARGO_IDS = {
  ASISTENTE_UATH: "78de3b9c-a2f4-41ed-9823-bb72ee56d1f4",
  AUXILIAR_UATH: "5a7d49dd-926e-4eaa-8127-b05e9dae7e53",
  ANALISTA_TALENTO_HUMANO: "ae067d84-f43e-4c73-bab4-985f963331fa",
  RESPONSABLE_UATH: "718d8402-0f5e-4b58-af36-08564d8e496a",
  ADMINISTRADOR_SISTEMA: "c0c2cc49-4e23-43e8-aef8-835ae52ae7dc",
};

// N-18 — Los cargos se reconocen por identificador, no por nombre: así se puede
// renombrar uno en la base (p. ej. Gerente «encargado» a titular) sin romper
// documentos ni flujos. Los del Gerente y el Administrador se configuran en
// GERENTE_CARGO_ID (nombre atestado: GERENTE_CARGO_NOMBRE) y ADMIN_CARGO_ID. Los textos de CARGO_NOMBRES son
// además la clave con que la pantalla de usuarios elige un cargo.
// Excepción: JEFE DE AREA no tiene identificador conocido; NO se debe renombrar.
export function idDeCargo(clave) {
  const configurado = (variable) => process.env[variable]?.trim().toLowerCase() || null;
  if (clave === "GERENTE") return configurado("GERENTE_CARGO_ID");
  if (clave === "ADMINISTRADOR_SISTEMA") return configurado("ADMIN_CARGO_ID") ?? CARGO_IDS[clave];
  return CARGO_IDS[clave] ?? null;
}

/** Condición SQL que identifica el cargo; agrega su parámetro a `params`. */
export function sqlEsCargo(alias, clave, params) {
  const id = idDeCargo(clave);
  params.push(id ?? CARGO_NOMBRES[clave]);
  return id ? `${alias}.id = $${params.length}::uuid` : `${alias}.nombre = $${params.length}`;
}

/** Clave estable (texto de CARGO_NOMBRES) de un cargo; su nombre actual si no es de los conocidos. */
export function claveDeCargo(cargoId, nombre) {
  const clave = Object.keys(CARGO_NOMBRES).find((k) => idDeCargo(k) === cargoId);
  return clave ? CARGO_NOMBRES[clave] : nombre;
}

const CARGOS_ASISTENTE_UATH_EQUIVALENTES = [
  CARGO_IDS.ASISTENTE_UATH,
  CARGO_IDS.AUXILIAR_UATH,
  CARGO_IDS.ANALISTA_TALENTO_HUMANO,
];

const CARGOS_EQUIVALENTES = {
  [CARGO_IDS.ASISTENTE_UATH]: CARGOS_ASISTENTE_UATH_EQUIVALENTES,
  [CARGO_IDS.AUXILIAR_UATH]: CARGOS_ASISTENTE_UATH_EQUIVALENTES,
  [CARGO_IDS.ANALISTA_TALENTO_HUMANO]: CARGOS_ASISTENTE_UATH_EQUIVALENTES,
};

export function cargoIdsEquivalentes(cargoId) {
  return CARGOS_EQUIVALENTES[cargoId] || [cargoId];
}

export function cargoPuedeActuarComo(cargoActualId, cargoRequeridoId) {
  return cargoIdsEquivalentes(cargoRequeridoId).includes(cargoActualId);
}
