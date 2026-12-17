// 02C.1 — Matriz de autorización versionada frente a la aplicación real.
//
// test/auth/matriz-autorizacion.json clasifica CADA endpoint (fuente de
// decisions/authorization-matrix.md) en tres ejes separados:
//   - comportamiento ACTUAL: acceso_actual, control_objeto_estado,
//     clasificacion (comprobado | actual | vulnerable), revalidacion_actual;
//   - POLÍTICA OBJETIVO aprobada por el PO (D-01…D-08): politica_objetivo,
//     decisiones, aclaracion (A-xx) e incompatibilidad funcional;
//   - ESTADO DE IMPLEMENTACIÓN: conformidad (conforme | parcial |
//     no-conforme), implementacion (no-requerida | implementada | parcial |
//     pendiente), fase_implementacion, residual y prioridad.
// Esta prueba, sin BD:
// 1. Exige que la matriz cubra exactamente las rutas que monta src/app.js.
// 2. Fija la cadena de middlewares de cada endpoint CONFORME con la
//    política objetivo o con una corrección ya implementada (01B.1):
//    cambiarla obliga a revisar la matriz. En los pendientes no se fija,
//    porque su implementación debe cambiarla.
// 3. Verifica la coherencia entre los tres ejes y la separación entre
//    regresiones legítimas y caracterización de vulnerabilidades.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inventarioRutas } from "../support/rutas-app.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const matriz = JSON.parse(fs.readFileSync(path.join(DIR, "matriz-autorizacion.json"), "utf8"));
const clave = (r) => `${r.metodo} ${r.ruta}`;
const CLASIFICACIONES = new Set(["comprobado", "actual", "vulnerable"]);
const CONFORMIDAD = new Set(["conforme", "parcial", "no-conforme"]);
const PRIORIDAD = /^P[0-3]$/;
// Estado de implementación admitido para cada conformidad. `implementada` y
// `parcial` (01B.1 en adelante) exigen la fase y evidencia de regresión;
// `parcial` además exige el residual que depende de otra fase (D-05/D-08).
const IMPLEMENTACION = {
  conforme: new Set(["no-requerida", "implementada"]),
  parcial: new Set(["pendiente", "parcial"]),
  "no-conforme": new Set(["pendiente"]),
};
// Hallazgos corregidos: no pueden seguir abiertos en ninguna entrada ni
// conservar caracterizaciones en vulnerabilidades/. SEC-02 y SEC-12 en
// 01B.1; SEC-03 (y N-03) en 01B.2; SEC-08 en 01B.3; SEC-10 y N-02 en 01B.4B
// (SEC-10 con el residual D-06 de 01B.4A documentado en sus entradas);
// SEC-09 y N-05 en 01B.4C (D-08).
const CORREGIDOS = new Set(["SEC-02", "SEC-12", "SEC-03", "N-03", "SEC-08", "SEC-10", "N-02", "SEC-09", "N-05"]);
const inventario = await inventarioRutas();

test("inventario: rutas únicas, sin middlewares a nivel de router ni anónimos sin identificar", () => {
  assert.equal(new Set(inventario.map(clave)).size, inventario.length);
  assert.deepEqual(inventario.filter((r) => r.metodo === "USE"), []);
  assert.deepEqual(inventario.filter((r) => r.cadena.includes("<anónimo>")).map(clave), []);
});

test("la matriz cubre exactamente los endpoints de la aplicación", () => {
  const enApp = new Set(inventario.map(clave));
  const enMatriz = new Set(matriz.map(clave));
  assert.equal(enMatriz.size, matriz.length, "claves duplicadas en la matriz");
  assert.deepEqual([...enApp].filter((k) => !enMatriz.has(k)), [], "endpoints sin clasificar");
  assert.deepEqual([...enMatriz].filter((k) => !enApp.has(k)), [], "endpoints de la matriz que ya no existen");
});

// 01B.4C (D-08): requireAuth deniega por defecto las sesiones restringidas
// (cuenta con cambio de contraseña pendiente). La variante que las admite,
// requireAuthCambioPassword, queda limitada a esta lista CERRADA.
const RUTAS_SESION_RESTRINGIDA = new Set(["PUT /api/auth/cambiar-password", "POST /api/auth/logout"]);

test("toda ruta salvo el login exige requireAuth como primer control de acceso", () => {
  for (const r of inventario) {
    if (clave(r) === "POST /api/auth/login") {
      assert.deepEqual(r.cadena, ["rateLimit", "rateLimit"]);
      continue;
    }
    const esperado = RUTAS_SESION_RESTRINGIDA.has(clave(r)) ? "requireAuthCambioPassword" : "requireAuth";
    assert.equal(r.cadena[0], esperado, clave(r));
  }
});

test("01B.4C: solo cambiar-password y logout admiten la sesión restringida", () => {
  const admiten = inventario.filter((r) => r.cadena.includes("requireAuthCambioPassword")).map(clave).sort();
  assert.deepEqual(admiten, [...RUTAS_SESION_RESTRINGIDA].sort());
});

test("cadena de autorización fijada para los endpoints conformes o con corrección implementada", () => {
  const actual = new Map(inventario.map((r) => [clave(r), r.cadena]));
  const fijada = (x) => x.conformidad === "conforme" || ["implementada", "parcial"].includes(x.implementacion);
  for (const m of matriz.filter(fijada)) {
    assert.deepEqual(actual.get(clave(m)), m.cadena, `${clave(m)}: la cadena cambió; actualizar la matriz`);
  }
});

test("cada entrada distingue comportamiento actual, política objetivo e implementación de forma coherente", () => {
  for (const m of matriz) {
    const k = clave(m);
    // Comportamiento actual
    assert.ok(CLASIFICACIONES.has(m.clasificacion), k);
    assert.ok(m.acceso_actual && m.control_objeto_estado && m.revalidacion_actual, k);
    if (m.clasificacion === "comprobado") assert.ok(m.pruebas.some((p) => p.startsWith("regresion/")), k);
    if (m.clasificacion === "vulnerable") {
      assert.ok(m.hallazgos.some((h) => /^SEC-(02|03|12)$/.test(h)), `${k}: vulnerable sin hallazgo`);
      assert.equal(m.conformidad, "no-conforme", `${k}: una vulnerabilidad no puede ser conforme`);
    }
    // Política objetivo
    assert.ok(m.politica_objetivo, k);
    assert.ok(Array.isArray(m.decisiones) && m.decisiones.every((d) => /^D-0[1-8]$/.test(d)), k);
    if (k !== "POST /api/auth/login") assert.ok(m.decisiones.includes("D-05"), `${k}: D-05 es transversal`);
    assert.ok(m.aclaracion === null || /^A-\d{2}$/.test(m.aclaracion), k);
    // Estado de implementación
    assert.ok(CONFORMIDAD.has(m.conformidad), k);
    assert.ok(IMPLEMENTACION[m.conformidad].has(m.implementacion), `${k}: ${m.conformidad}/${m.implementacion}`);
    if (["implementada", "parcial"].includes(m.implementacion)) {
      assert.match(m.fase_implementacion ?? "", /^\d{2}[A-Z]\.\d+$/, `${k}: fase de implementación`);
      assert.equal(m.clasificacion, "comprobado", `${k}: implementado sin regresión`);
    }
    if (m.implementacion === "parcial") assert.ok(m.residual, `${k}: parcial sin residual documentado`);
    assert.ok(Array.isArray(m.hallazgos_corregidos), k);
    for (const h of m.hallazgos_corregidos) assert.ok(!m.hallazgos.includes(h), `${k}: ${h} abierto y corregido a la vez`);
    for (const h of m.hallazgos) assert.ok(!CORREGIDOS.has(h), `${k}: ${h} figura abierto pero está corregido`);
    if (m.conformidad === "conforme") assert.equal(m.prioridad, null, k);
    else assert.match(m.prioridad ?? "", PRIORIDAD, `${k}: brecha sin prioridad`);
    for (const p of m.pruebas) {
      const dir = path.join(DIR, path.dirname(p));
      assert.ok(fs.readdirSync(dir).some((f) => f.startsWith(path.basename(p))), `${k}: prueba ${p} inexistente`);
    }
  }
});

test("separación: caracterización de vulnerabilidades y regresión legítima no se mezclan", () => {
  const titulos = (archivo) =>
    [...fs.readFileSync(archivo, "utf8").matchAll(/\btest\(\s*"([^"]+)"/g)].map((m) => m[1]);
  // 01B.1: SEC-02 y SEC-12 corregidas; 01B.2: SEC-03; 01B.3: SEC-08 (sus
  // caracterizaciones se sustituyeron por regresiones). El directorio puede
  // no existir (git no conserva directorios vacíos) o quedar vacío.
  const dirVulns = path.join(DIR, "vulnerabilidades");
  const vulns = fs.existsSync(dirVulns) ? fs.readdirSync(dirVulns).filter((f) => f.endsWith(".test.js")) : [];
  for (const f of vulns) {
    for (const h of CORREGIDOS) assert.ok(!f.startsWith(h.toLowerCase()), `${f}: caracterización de un hallazgo corregido`);
  }
  for (const f of vulns) {
    const texto = fs.readFileSync(path.join(DIR, "vulnerabilidades", f), "utf8");
    assert.match(texto, /CARACTERIZACIÓN DE VULNERABILIDAD/, f);
    const ts = titulos(path.join(DIR, "vulnerabilidades", f));
    assert.ok(ts.length > 0, f);
    for (const t of ts) assert.match(t, /^\[VULN SEC-\d{2}\.\d+\] /, `${f}: «${t}»`);
    assert.doesNotMatch(texto, /\{\s*(skip|todo)\s*:\s*true/, `${f}: no se omiten caracterizaciones`);
  }
  for (const f of fs.readdirSync(path.join(DIR, "regresion")).filter((x) => x.endsWith(".test.js"))) {
    const texto = fs.readFileSync(path.join(DIR, "regresion", f), "utf8");
    assert.doesNotMatch(texto, /\[VULN|VULN-REPRODUCIDA/, `${f}: una regresión no puede caracterizar vulnerabilidades`);
  }
});
