// N-03: vigencia y titular del certificado con el que se firma. Material 100 %
// ficticio; las cédulas solo cumplen el dígito verificador.
import "../support/aislamiento.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import forge from "node-forge";

const { comprobarCertificado, esCedula } = await import("../../src/shared/utils/certificadoFirma.js");
const { clasificarErrorFirmaP12 } = await import("../../src/shared/utils/firmarPdf.service.js");

const PROPIA = "1710034065";
const AJENA = "0926687856";
const DIA = 86_400_000;
const claves = forge.pki.rsa.generateKeyPair(2048);
const otras = forge.pki.rsa.generateKeyPair(2048);

function certificado({ sujeto = [], extensiones = [], desde = -DIA, hasta = DIA, k = claves } = {}) {
  const c = forge.pki.createCertificate();
  c.publicKey = k.publicKey;
  c.validity.notBefore = new Date(Date.now() + desde);
  c.validity.notAfter = new Date(Date.now() + hasta);
  c.setSubject([{ name: "commonName", value: "FICTICIO" }, ...sujeto]);
  c.setIssuer([{ name: "commonName", value: "AC FICTICIA" }]);
  c.setExtensions(extensiones);
  c.sign(k.privateKey, forge.md.sha256.create());
  return c;
}
const p12 = (certs, clave = "clave") =>
  Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(claves.privateKey, certs, clave, { algorithm: "3des" })).getBytes(), "binary");
const extension = (id, texto) => ({
  id,
  value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTF8, false, texto)).getBytes(),
});
const comprobar = (opciones, extra = {}) =>
  comprobarCertificado({ p12Buffer: p12([certificado(opciones)]), password: "clave", cedulaTitular: PROPIA, ...extra });
const mensaje = (patron) => (e) => {
  assert.equal(e.certificadoRechazado, true, e.message);
  assert.match(e.mensajeUsuario, patron);
  assert.equal(clasificarErrorFirmaP12(e).tipo, "certificado_invalido");
  return true;
};

test("cédula: dígito verificador, provincia y longitud", () => {
  assert.ok(esCedula(PROPIA) && esCedula(AJENA));
  for (const v of ["1710034066", "9999999911", "0999999999", "171003406", "17100340655"]) assert.equal(esCedula(v), false, v);
});

test("vencido o aún no vigente → rechazado con la fecha", () => {
  assert.throws(() => comprobar({ desde: -9 * DIA, hasta: -DIA }), mensaje(/venció el/));
  assert.throws(() => comprobar({ desde: DIA, hasta: 9 * DIA }), mensaje(/válido recién desde/));
});

for (const [donde, dato] of [
  ["serialNumber del sujeto", (c) => ({ sujeto: [{ name: "serialNumber", value: c }] })],
  ["serialNumber con prefijo", (c) => ({ sujeto: [{ name: "serialNumber", value: `IDCEC-${c}` }] })],
  ["extensión de una entidad ecuatoriana", (c) => ({ extensiones: [extension("1.3.6.1.4.1.37947.3.1", c)] })],
]) {
  test(`titular en ${donde}: propio → admitido; ajeno → rechazado`, () => {
    assert.doesNotThrow(() => comprobar(dato(PROPIA)));
    assert.throws(() => comprobar(dato(AJENA)), mensaje(/pertenece a otra persona/));
  });
}

test("un número de serie, RUC o teléfono que no es cédula no provoca un rechazo", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const v of ["110119152341", `${AJENA}001`, "0987654321"]) {
    assert.doesNotThrow(() => comprobar({ sujeto: [{ name: "serialNumber", value: v }] }), v);
  }
});

test("sin cédula reconocible → se admite y queda constancia", (t) => {
  const aviso = t.mock.method(console, "warn", () => {});
  assert.doesNotThrow(() => comprobar());
  assert.equal(aviso.mock.callCount(), 1);
});

test("cadena con la autoridad: se evalúa el certificado del titular, no el primero", () => {
  const ca = certificado({ k: otras, desde: -9 * DIA, hasta: -DIA });
  const propio = certificado({ sujeto: [{ name: "serialNumber", value: PROPIA }] });
  assert.doesNotThrow(() => comprobarCertificado({ p12Buffer: p12([ca, propio]), password: "clave", cedulaTitular: PROPIA }));
});

test("contraseña incorrecta y archivo dañado conservan su clasificación", () => {
  const tipo = (o) => {
    try { comprobarCertificado({ cedulaTitular: PROPIA, ...o }); } catch (e) { return clasificarErrorFirmaP12(e).tipo; }
    return "sin error";
  };
  assert.equal(tipo({ p12Buffer: p12([certificado()]), password: "otra" }), "contrasena_incorrecta");
  assert.equal(tipo({ p12Buffer: Buffer.from("no es un p12"), password: "x" }), "certificado_invalido");
});
