import forge from "node-forge";

const { Type } = forge.asn1;

/**
 * N-15: ¿tiene el contenido la estructura de un PKCS#12 (PFX: SEQUENCE con
 * versión 3 y contenido)? No necesita la contraseña, que solo se pide al
 * firmar; ahí se comprueban la vigencia y el titular (certificadoFirma.js).
 */
export function esPkcs12(contenido) {
  try {
    const pfx = forge.asn1.fromDer(contenido.toString("binary"), { parseAllBytes: false });
    if (pfx.type !== Type.SEQUENCE || !Array.isArray(pfx.value)) return false;
    const [version, authSafe] = pfx.value;
    return (
      version?.type === Type.INTEGER &&
      forge.asn1.derToInteger(version.value) === 3 &&
      authSafe?.type === Type.SEQUENCE &&
      authSafe.value?.[0]?.type === Type.OID
    );
  } catch {
    return false;
  }
}
