// Reportero de node:test que registra la contabilidad de la suite (02AB-O-03).
//
// Se declara en el script `test` de package.json junto al reportero `spec`,
// con destino PROPIO (stderr): node:test espera un evento «unpipe» por destino
// y, si compartiera stdout con `spec`, el fin de uno bastaría para darlo por
// terminado (relevante si se reintrodujera --test-force-exit).
// Corre en el proceso padre de node:test: recibe todos los eventos de todos
// los archivos, los resume con contabilidad.js y, al terminar el flujo,
// escribe el JSON de forma atómica en la ruta de SITH_CONTABILIDAD (la fija el
// ejecutor aislado). No decide nada: la evaluación la hace el ejecutor.
// Sin SITH_CONTABILIDAD (p. ej. `npm test` fuera del ejecutor) solo informa
// de que la contabilidad no quedó registrada.
import fs from "node:fs";
import { nuevaContabilidad, registrarEvento, VARIABLE_CONTABILIDAD } from "./contabilidad.js";

export default async function* reporteroContable(fuente) {
  const raices = [process.cwd()];
  try {
    raices.push(fs.realpathSync(process.cwd()));
  } catch {
    /* sin ruta real: basta el cwd */
  }
  const destino = process.env[VARIABLE_CONTABILIDAD];
  const guardar = () => {
    if (!destino) return;
    const tmp = `${destino}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, destino);
  };
  const c = nuevaContabilidad();
  for await (const evento of fuente) {
    registrarEvento(c, evento, raices);
    // Instantánea parcial cada vez que un archivo termina: si la suite se
    // cuelga, el ejecutor puede decir qué archivos no terminaron.
    if (evento.type === "test:summary" && evento.data?.file) guardar();
  }
  c.completa = true;
  guardar();

  const n = Object.values(c.archivos).reduce((s, e) => s + e.resultados.total, 0);
  if (destino) {
    yield `[contabilidad] ${Object.keys(c.archivos).length} archivos, ${n} resultados registrados\n`;
  } else {
    yield `[contabilidad] ${Object.keys(c.archivos).length} archivos, ${n} resultados (no registrada: falta ${VARIABLE_CONTABILIDAD})\n`;
  }
}
