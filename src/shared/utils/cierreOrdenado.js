// N-24 — Al detener el backend (systemd, podman o pm2) se dejan de aceptar
// peticiones, se terminan las que están en curso y se cierra la base. Antes el
// proceso moría a mitad de una firma o de una carga.
import cron from "node-cron";
import { pool } from "../../db.js";
import { cerrarTodasLasConexiones } from "./sseManager.js";

// Menor que los 10 s que espera podman antes de matar el proceso.
const PLAZO_MS = 8000;

export function instalarCierreOrdenado(servidor, { plazoMs = PLAZO_MS } = {}) {
  let cerrando = false;
  const cerrar = async (senal) => {
    if (cerrando) return;
    cerrando = true;
    console.log(`[CIERRE] ${senal}: terminando las peticiones en curso…`);
    setTimeout(() => {
      console.error("[CIERRE] Plazo agotado; se termina con peticiones sin acabar.");
      process.exit(1);
    }, plazoMs).unref();
    try {
      for (const tarea of cron.getTasks().values()) tarea.stop();
      const terminadas = new Promise((resolver) => servidor.close(resolver));
      cerrarTodasLasConexiones(); // los avisos en vivo no terminan solos
      servidor.closeIdleConnections();
      await terminadas;
      await pool.end();
      console.log("[CIERRE] Backend detenido.");
      process.exit(0);
    } catch (err) {
      console.error("[CIERRE] Error al detener:", err.message);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => cerrar("SIGTERM"));
  process.on("SIGINT", () => cerrar("SIGINT"));
}
