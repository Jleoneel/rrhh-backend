// Acciones auditables (v1): saldos, vacaciones y permisos — ver sql/add_auditoria.sql
export const ACCION_AUDITORIA = {
  SALDO_ASIGNADO: "SALDO_ASIGNADO",
  SALDO_CORREGIDO: "SALDO_CORREGIDO",
  VACACION_APROBADA_JEFE: "VACACION_APROBADA_JEFE",
  VACACION_APROBADA_SUPERIOR: "VACACION_APROBADA_SUPERIOR",
  VACACION_APROBADA_UATH: "VACACION_APROBADA_UATH",
  VACACION_NEGADA: "VACACION_NEGADA",
  PERMISO_APROBADO: "PERMISO_APROBADO",
  PERMISO_RECHAZADO: "PERMISO_RECHAZADO",
  // 01B.4C (Q-C5): emisión de credenciales temporales (sin la credencial).
  CREDENCIAL_TEMPORAL_EMITIDA: "CREDENCIAL_TEMPORAL_EMITIDA",
};

// Agrupa las acciones por categoría — usado por el filtro de "grupo" de
// las tarjetas de resumen de Auditoría (clic en "Saldos"/"Vacaciones"/
// "Permisos" filtra por todas las acciones de ese grupo, no por una sola).
export const GRUPO_AUDITORIA = {
  SALDOS: ["SALDO_ASIGNADO", "SALDO_CORREGIDO"],
  VACACIONES: [
    "VACACION_APROBADA_JEFE",
    "VACACION_APROBADA_SUPERIOR",
    "VACACION_APROBADA_UATH",
    "VACACION_NEGADA",
  ],
  PERMISOS: ["PERMISO_APROBADO", "PERMISO_RECHAZADO"],
  CREDENCIALES: ["CREDENCIAL_TEMPORAL_EMITIDA"],
};

export const ACCION_AUDITORIA_LABEL = {
  SALDO_ASIGNADO: "Saldo asignado",
  SALDO_CORREGIDO: "Saldo corregido",
  VACACION_APROBADA_JEFE: "Vacación aprobada (jefe inmediato)",
  VACACION_APROBADA_SUPERIOR: "Vacación aprobada (jefe superior)",
  VACACION_APROBADA_UATH: "Vacación certificada (UATH)",
  VACACION_NEGADA: "Vacación negada",
  PERMISO_APROBADO: "Permiso aprobado",
  PERMISO_RECHAZADO: "Permiso rechazado",
  CREDENCIAL_TEMPORAL_EMITIDA: "Credencial temporal emitida",
};
