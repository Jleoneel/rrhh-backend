// Regenera db/baseline/inventario.json reconstruyendo el esquema desde cero
// en un PostgreSQL efímero (sin red, tmpfs), que se elimina al terminar.
// No se conecta a ninguna otra base ni lee configuración (.env).
//
// Uso: node db/herramientas/generar-inventario.js [--comprobar]
//   --comprobar: no escribe; termina con código 1 si difiere del versionado.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { aplicarMigraciones } from "../migrar.js";
import { obtenerInventario, resumirInventario } from "../inventario.js";
import {
  elegirBaseSocket,
  nuevaInstancia,
  iniciarPgEfimero,
  validarPgEfimero,
  detenerPgEfimero,
} from "../../test/support/pg-efimero.js";

const RUTA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../baseline/inventario.json");
const comprobar = process.argv.includes("--comprobar");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "sith-inventario-"));
let inst = null;
let codigo = 0;
try {
  // Identidad fijada antes de crear el contenedor: se limpia aunque `run` falle (B-02).
  inst = nuevaInstancia(elegirBaseSocket([base, "/tmp"]));
  await iniciarPgEfimero(inst, { vidaMaximaS: 600 });
  await validarPgEfimero(inst);
  const c = new pg.Client({ connectionString: inst.url });
  await c.connect();
  try {
    await aplicarMigraciones({ cliente: c, clusterEsperado: inst.cluster });
    const inventario = await obtenerInventario(c);
    const texto = JSON.stringify(inventario, null, 2) + "\n";
    if (comprobar) {
      const igual = fs.existsSync(RUTA) && fs.readFileSync(RUTA, "utf8") === texto;
      console.log(igual ? "Inventario idéntico al versionado." : "El inventario DIFIERE del versionado.");
      codigo = igual ? 0 : 1;
    } else {
      fs.writeFileSync(RUTA, texto);
      console.log(`Inventario escrito en ${RUTA}:`, resumirInventario(inventario));
    }
  } finally {
    await c.end();
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  codigo = 1;
} finally {
  if (inst) {
    const r = await detenerPgEfimero(inst);
    if (r.estado === "ausente") fs.rmSync(inst.dir, { recursive: true, force: true });
    else {
      console.error(`Limpieza no verificada del contenedor ${inst.nombre}: ${r.estado} (${r.error}).`);
      codigo = 75;
    }
  }
  if (!inst || !fs.existsSync(inst.dir)) fs.rmSync(base, { recursive: true, force: true });
}
process.exitCode = codigo;
