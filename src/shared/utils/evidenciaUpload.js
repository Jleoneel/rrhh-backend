// Reglas compartidas para los adjuntos de evidencia de permisos (Calamidad
// Doméstica / Enfermedad), usadas por solicitudes-servidor.routes.js y
// solicitudes-firmante.routes.js — un solo lugar para no repetir el mismo
// límite/lista de formatos con valores que se puedan desincronizar.

import { nombreUnico } from "./publicacionArchivos.js";

export const MIMETYPES_EVIDENCIA_PERMITIDOS = {
  "application/pdf": ".pdf",
  "image/jpeg": ".jpg",
  "image/png": ".png",
};

export const TAMANO_MAXIMO_EVIDENCIA = 8 * 1024 * 1024; // 8 MB

export const filtroArchivoEvidencia = (req, file, cb) => {
  if (!MIMETYPES_EVIDENCIA_PERMITIDOS[file.mimetype]) {
    return cb(new Error("Solo se permiten archivos PDF, JPG o PNG"));
  }
  cb(null, true);
};

export const nombreArchivoEvidencia = (file) => {
  const extension = MIMETYPES_EVIDENCIA_PERMITIDOS[file.mimetype] || "";
  return nombreUnico("evidencia", extension); // N-25: la hora sola se repetía
};

// Permisos que se justifican con un documento: sin él no se registran.
export const TIPOS_PERMISO_CON_EVIDENCIA = ["Enfermedad", "Calamidad Doméstica"];

/** Motivo por el que falta el documento obligatorio de este permiso, o null si se puede solicitar. */
export async function faltaEvidenciaParaPermiso(client, { permisoTipoId, archivo }) {
  if (archivo) return null;
  const { rows } = await client.query(`SELECT nombre FROM core.permiso_tipo WHERE id = $1`, [permisoTipoId]);
  const nombre = rows[0]?.nombre;
  return TIPOS_PERMISO_CON_EVIDENCIA.includes(nombre)
    ? `Adjunte el documento de evidencia: es obligatorio para el permiso por ${nombre}.`
    : null;
}
