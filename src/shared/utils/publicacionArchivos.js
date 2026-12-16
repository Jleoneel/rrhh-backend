// 01B.3 (F-01/F-02) — Criterio común de publicación de archivos junto con una
// transacción de PostgreSQL. Generaliza el criterio de 01B.2 (B2-01,
// publicacionFirma.js), sin cambiarlo:
//
//   - Un archivo nuevo se escribe con un nombre ÚNICO y, cuando la escritura
//     es propia, en modo EXCLUSIVO ("wx"): nunca sobrescribe otro documento.
//   - El archivo no está publicado hasta que la BD lo referencia (COMMIT).
//     Por eso nunca se escribe sobre un archivo que una fila confirmada
//     referencie: un archivo nuevo lleva siempre un nombre nuevo (en los
//     certificados, una versión `<id>.v-<uuid>.p12`; ver /subir-p12).
//   - Fallo ANTES del COMMIT (resultado seguro: ROLLBACK) → el archivo no
//     publicado se descarta.
//   - Fallo DURANTE el COMMIT (resultado INCIERTO: PostgreSQL pudo confirmar
//     y la respuesta perderse) → NO se borra nada: borrar podría dejar la BD
//     referenciando un archivo inexistente. La conexión no vuelve al pool.
//     El archivo que quede sin referencia es un HUÉRFANO: puede contener datos
//     sensibles y exige conciliación (ver límites L1–L7 del informe 01B.3).
//
// No hay atomicidad entre el sistema de archivos y PostgreSQL: este criterio
// solo garantiza que ningún fallo deja la BD referenciando un archivo borrado
// por la propia operación ni destruye un documento vigente.
import fs from "fs";
import crypto from "crypto";

export const RESULTADO_INCIERTO = "RESULTADO_INCIERTO";

/** Borra un archivo que la BD no referencia. Nunca falla por su ausencia. */
export function descartarNoPublicado(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") console.error("No se pudo descartar el archivo no publicado:", err?.code);
  }
}

/** Nombre de archivo único (marca de tiempo + UUID aleatorio). */
export const nombreUnico = (prefijo, extension) => `${prefijo}_${Date.now()}_${crypto.randomUUID()}${extension}`;

/**
 * COMMIT que distingue el resultado incierto: si falla, el error se marca con
 * `commitIncierto = true` (mismo marcador que publicarFirma de 01B.2).
 */
export async function confirmarTransaccion(client) {
  try {
    await client.query("COMMIT");
  } catch (err) {
    err.commitIncierto = true;
    throw err;
  }
}

/** Respuesta ante un COMMIT de resultado incierto (no se borró ni restauró nada). */
export function responderResultadoIncierto(res, message) {
  return res.status(500).json({ message, codigo: RESULTADO_INCIERTO });
}
