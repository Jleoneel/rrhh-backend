// 02C.1 — Matriz de autorización versionada frente a la aplicación real.
//
// test/auth/matriz-autorizacion.json clasifica CADA endpoint (fuente de
// decisions/authorization-matrix.md) en tres ejes separados:
//   - comportamiento ACTUAL: acceso_actual, control_objeto_estado,
//     clasificacion (comprobado | actual | vulnerable), revalidacion_actual;
//   - POLÍTICA OBJETIVO aprobada por el PO (D-01…D-08): politica_objetivo,
//     decisiones, aclaracion (A-xx) e incompatibilidad funcional;
//   - ESTADO DE IMPLEMENTACIÓN: conformidad (conforme | parcial |
//     no-conforme), implementacion y prioridad.
// Esta prueba, sin BD:
// 1. Exige que la matriz cubra exactamente las rutas que monta src/app.js.
// 2. Fija la cadena de middlewares de cada endpoint CONFORME con la
//    política objetivo: cambiarla obliga a revisar la matriz. En los no
//    conformes no se fija, porque su implementación debe cambiarla.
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

test("toda ruta salvo el login exige requireAuth como primer control de acceso", () => {
  for (const r of inventario) {
    if (clave(r) === "POST /api/auth/login") {
      assert.deepEqual(r.cadena, ["rateLimit", "rateLimit"]);
      continue;
    }
    assert.equal(r.cadena[0], "requireAuth", clave(r));
  }
});

test("cadena de autorización fijada para los endpoints conformes con la política objetivo", () => {
  const actual = new Map(inventario.map((r) => [clave(r), r.cadena]));
  for (const m of matriz.filter((x) => x.conformidad === "conforme")) {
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
    assert.equal(m.implementacion, m.conformidad === "conforme" ? "no-requerida" : "pendiente", k);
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
  const vulns = fs.readdirSync(path.join(DIR, "vulnerabilidades")).filter((f) => f.endsWith(".test.js"));
  assert.ok(vulns.length >= 3);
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
