import express from "express";
import { requireAuth } from "./auth.middleware.js";
import { requireAccesoUploads } from "./requireAccesoUploads.middleware.js";
import { denegarCertificadosHttp } from "./denegarCertificadosHttp.middleware.js";

// Cadena completa que sirve /uploads, en un solo lugar para que server.js y
// las pruebas de regresión (test/security) monten exactamente lo mismo.
//
// 1. denegarCertificadosHttp — SEC-01: nunca entrega material criptográfico
//    (.p12/.pfx, carpeta certificados/), sin importar quién lo pida.
// 2. requireAuth — token por header Authorization o por ?token= (los
//    <a>/window.open del frontend no pueden mandar headers).
// 3. requireAccesoUploads — solo a quien puede ver el registro al que
//    pertenece el archivo; carpetas sin regla, negadas (N-05).
// 4. express.static — sirve el archivo.
export function uploadsProtegidos(uploadsDir) {
  return [
    denegarCertificadosHttp,
    requireAuth,
    requireAccesoUploads,
    express.static(uploadsDir),
  ];
}
