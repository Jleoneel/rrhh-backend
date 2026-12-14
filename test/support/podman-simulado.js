// Podman simulado para probar fallos de limpieza (B-02 / O-07) sin tocar
// contenedores reales. Crea en un directorio temporal un ejecutable
// `podman.mjs` cuyo comportamiento se controla con `config.json` y que
// registra cada llamada en `llamadas.log`. Cada contenedor es un archivo en
// `contenedores/` (sin lectura-modificación-escritura compartida: las
// ejecuciones concurrentes no se pisan).
//
// config: {
//   run:    código de salida de `podman run` (0 = crea el contenedor),
//   crearAunqueFalle: true → `run` registra el contenedor aunque devuelva ≠ 0,
//   rm:     código de `podman rm` (0 = elimina),
//   exists: "real" (0/1 según estado) | número (código fijo),
//   ps:     código de `podman ps` (0 = lista los contenedores),
//   logs:   código de `podman logs`,
// }
import fs from "node:fs";
import path from "node:path";

const SCRIPT = (dir) => `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const dir = ${JSON.stringify(dir)};
const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
const dirC = path.join(dir, "contenedores");
const ruta = (n) => path.join(dirC, encodeURIComponent(n) + ".json");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "llamadas.log"), args.join(" ") + "\\n");
const valor = (i) => args[args.indexOf(i) + 1];
switch (args[0]) {
  case "run": {
    const etiquetas = {};
    args.forEach((a, i) => { if (a === "--label") { const [k, v] = args[i + 1].split("="); etiquetas[k] = v; } });
    if ((cfg.run ?? 0) === 0 || cfg.crearAunqueFalle) fs.writeFileSync(ruta(valor("--name")), JSON.stringify(etiquetas));
    process.exit(cfg.run ?? 0);
  }
  case "rm": {
    if ((cfg.rm ?? 0) === 0) fs.rmSync(ruta(args.at(-1)), { force: true });
    process.exit(cfg.rm ?? 0);
  }
  case "container": {
    if (cfg.exists === undefined || cfg.exists === "real") process.exit(fs.existsSync(ruta(args[2])) ? 0 : 1);
    process.exit(cfg.exists);
  }
  case "ps": {
    if ((cfg.ps ?? 0) !== 0) process.exit(cfg.ps);
    const lista = fs.readdirSync(dirC).map((f) => ({
      Names: [decodeURIComponent(f.slice(0, -5))],
      Labels: JSON.parse(fs.readFileSync(path.join(dirC, f), "utf8")),
    }));
    process.stdout.write(JSON.stringify(lista));
    process.exit(0);
  }
  case "logs":
    process.exit(cfg.logs ?? 125);
  default:
    process.exit(125);
}
`;

/** Crea un Podman simulado en `dir`. Devuelve utilidades de control. */
export function crearPodmanSimulado(dir, config = {}) {
  const dirC = path.join(dir, "contenedores");
  fs.mkdirSync(dirC, { recursive: true });
  const bin = path.join(dir, "podman.mjs");
  fs.writeFileSync(bin, SCRIPT(dir), { mode: 0o700 });
  const configurar = (c) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(c));
  configurar(config);
  return {
    bin,
    configurar,
    /** Siembra un contenedor (p. ej. huérfano o ajeno). */
    sembrar: (nombre, etiquetas) => fs.writeFileSync(path.join(dirC, `${encodeURIComponent(nombre)}.json`), JSON.stringify(etiquetas)),
    contenedores: () => fs.readdirSync(dirC).map((f) => decodeURIComponent(f.slice(0, -5))),
    llamadas: () => {
      const ruta = path.join(dir, "llamadas.log");
      return fs.existsSync(ruta) ? fs.readFileSync(ruta, "utf8").trim().split("\n").filter(Boolean) : [];
    },
  };
}
