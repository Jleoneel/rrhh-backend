// Inventario de rutas de la aplicación real (02C.1).
//
// Lee los montajes de src/app.js (`app.use("<prefijo>", <router>)`), importa
// cada router y recorre su pila, incluidos los subrouters (con o sin
// prefijo, p. ej. permisos → "/notificaciones"). Devuelve, por ruta, el
// método, la ruta completa y la cadena de middlewares de autorización con
// nombre normalizado. Los middlewares anónimos se identifican por su
// código: requireCargo (closure con `cargosPermitidos`), el envoltorio de
// multer (`uploadMiddleware`) y express-rate-limit.
//
// No abre conexiones: importar los routers solo crea el Pool (sin conectar).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = path.join(RAIZ, "src");

export function nombreMiddleware(fn) {
  if (fn.name === "multerMiddleware") return "multer";
  if (fn.name) return fn.name;
  const codigo = fn.toString();
  if (codigo.includes("cargosPermitidos")) return "requireCargo";
  if (codigo.includes("uploadMiddleware")) return "multer";
  if (codigo.includes("Promise.resolve(fn(request")) return "rateLimit";
  return "<anónimo>";
}

function importsDe(archivo) {
  const texto = fs.readFileSync(archivo, "utf8");
  const imports = new Map();
  for (const m of texto.matchAll(/^import\s+(\w+)\s+from\s+["'](\.[^"']+)["']/gm)) {
    imports.set(m[1], path.resolve(path.dirname(archivo), m[2]));
  }
  return { texto, imports };
}

async function recorrer(router, prefijo, archivo, salida) {
  // Subrouters con prefijo declarados en este archivo: router.use("/x", nombre)
  const { texto, imports } = importsDe(archivo);
  const conPrefijo = [];
  for (const m of texto.matchAll(/router\.use\(\s*["']([^"']+)["']\s*,\s*(\w+)\s*\)/g)) {
    const destino = imports.get(m[2]);
    if (!destino) throw new Error(`${archivo}: subrouter ${m[2]} sin import resoluble`);
    conPrefijo.push({ prefijo: m[1], archivo: destino, modulo: await import(pathToFileURL(destino).href) });
  }
  const sinPrefijo = [...imports.values()].filter((f) => f.endsWith(".routes.js"));

  for (const layer of router.stack) {
    if (layer.route) {
      const metodos = Object.keys(layer.route.methods).filter((k) => layer.route.methods[k]);
      for (const ruta of [].concat(layer.route.path)) {
        for (const metodo of metodos) {
          salida.push({
            metodo: metodo.toUpperCase(),
            ruta: `${prefijo}${ruta}`.replace(/\/+/g, "/"),
            cadena: layer.route.stack.slice(0, -1).map((l) => nombreMiddleware(l.handle)),
          });
        }
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      const conP = conPrefijo.find((c) => c.modulo.default === layer.handle);
      if (conP) {
        await recorrer(layer.handle, prefijo + conP.prefijo, conP.archivo, salida);
        continue;
      }
      if (!layer.slash) throw new Error(`${archivo}: subrouter con prefijo no reconocido`);
      let destino = null;
      for (const f of sinPrefijo) {
        if ((await import(pathToFileURL(f).href)).default === layer.handle) destino = f;
      }
      if (!destino) throw new Error(`${archivo}: subrouter sin import resoluble`);
      await recorrer(layer.handle, prefijo, destino, salida);
    } else {
      // Middleware a nivel de router: se registra para que no pase inadvertido.
      salida.push({ metodo: "USE", ruta: `${prefijo}/*`, cadena: [nombreMiddleware(layer.handle)] });
    }
  }
}

/** Montajes `app.use("<prefijo>", <router>)` declarados en src/app.js. */
export function montajesApp() {
  const archivo = path.join(SRC, "app.js");
  const { texto, imports } = importsDe(archivo);
  return [...texto.matchAll(/app\.use\(\s*["'](\/api[^"']*)["']\s*,\s*(\w+)\s*\)/g)].map((m) => {
    const destino = imports.get(m[2]);
    if (!destino) throw new Error(`app.js: ${m[2]} sin import resoluble`);
    return { prefijo: m[1], archivo: destino };
  });
}

export async function inventarioRutas() {
  const salida = [];
  for (const { prefijo, archivo } of montajesApp()) {
    const mod = await import(pathToFileURL(archivo).href);
    await recorrer(mod.default, prefijo, archivo, salida);
  }
  return salida;
}
