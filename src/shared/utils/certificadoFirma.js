// N-03: comprobaciones sobre el certificado .p12 en el momento de firmar.
// (Al subirlo no es posible: el contenido está cifrado y la contraseña solo se
// pide al firmar.)
import forge from "node-forge";
import { pool } from "../../db.js";

const ARCO_PRIVADO = "1.3.6.1.4.1.";

/** Cédula ecuatoriana: 10 dígitos, provincia, tercer dígito y verificador. */
export function esCedula(valor) {
  if (!/^\d{10}$/.test(valor)) return false;
  const provincia = Number(valor.slice(0, 2));
  if (!((provincia >= 1 && provincia <= 24) || provincia === 30) || Number(valor[2]) > 5) return false;
  const suma = [...valor.slice(0, 9)].reduce((s, d, i) => {
    const n = Number(d) * (i % 2 === 0 ? 2 : 1);
    return s + (n > 9 ? n - 9 : n);
  }, 0);
  return (10 - (suma % 10)) % 10 === Number(valor[9]);
}

const gruposDe10 = (texto) => String(texto ?? "").match(/(?<!\d)\d{10}(?!\d)/g) ?? [];

/** Certificado que corresponde a la clave privada del .p12 (el que firma). */
function certificadoFirmante(p12Buffer, password) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(
    forge.asn1.fromDer(p12Buffer.toString("binary"), { parseAllBytes: false }),
    false,
    password,
  );
  const bolsas = (tipo) => p12.getBags({ bagType: tipo })[tipo] ?? [];
  const claves = [
    ...bolsas(forge.pki.oids.pkcs8ShroudedKeyBag),
    ...bolsas(forge.pki.oids.keyBag),
  ].map((b) => b.key).filter(Boolean);
  const certs = bolsas(forge.pki.oids.certBag).map((b) => b.cert).filter(Boolean);
  return certs.find((c) => claves.some((k) => c.publicKey?.n && k.n && c.publicKey.n.equals(k.n))) ?? null;
}

/** Cédulas que el certificado declara, y todo número de 10 dígitos que contenga. */
export function identificacionesDe(cert) {
  const declaradas = [];
  const todas = [];
  for (const a of cert.subject.attributes) {
    const n = gruposDe10(a.value);
    todas.push(...n);
    if (a.name === "serialNumber" || a.type === "2.5.4.5") declaradas.push(...n);
  }
  // Las entidades ecuatorianas publican la cédula en una extensión propia
  // terminada en ".3.1" (p. ej. BCE, Security Data, Consejo de la Judicatura).
  for (const x of cert.extensions) {
    const n = gruposDe10(typeof x.value === "string" ? x.value : "");
    todas.push(...n);
    if (x.id?.startsWith(ARCO_PRIVADO) && x.id.endsWith(".3.1")) declaradas.push(...n);
  }
  return { declaradas: declaradas.filter(esCedula), todas };
}

/** Cédula de quien tiene la sesión: titular que debe constar en el certificado. */
export async function cedulaDeUsuario(user) {
  const [tabla, id] =
    user.tipo_usuario === "SERVIDOR" ? ["core.servidor", user.servidor_id] : ["core.firmante", user.firmante_id];
  const { rows } = await pool.query(`SELECT numero_identificacion FROM ${tabla} WHERE id = $1`, [id]);
  return rows[0]?.numero_identificacion?.trim() || null;
}

function rechazar(mensajeUsuario, motivo) {
  const err = new Error(motivo);
  err.certificadoRechazado = true;
  err.mensajeUsuario = mensajeUsuario;
  throw err;
}

const fecha = (d) => d.toLocaleDateString("es-EC", { timeZone: "America/Guayaquil", day: "2-digit", month: "2-digit", year: "numeric" });

/**
 * Lanza un error con `mensajeUsuario` si el certificado no está vigente o
 * declara la cédula de otra persona. Si no declara ninguna cédula reconocible
 * no se puede comprobar el titular: se admite y se deja constancia en el log.
 * Una contraseña incorrecta o un archivo dañado producen el error de node-forge.
 */
export function comprobarCertificado({ p12Buffer, password, cedulaTitular, ahora = new Date() }) {
  const cert = certificadoFirmante(p12Buffer, password);
  if (!cert) {
    rechazar(
      "Tu archivo .p12 no contiene un certificado con su clave de firma. Vuelve a exportarlo y súbelo en Mi Certificado.",
      "el .p12 no trae el certificado de su clave privada",
    );
  }
  if (ahora > cert.validity.notAfter) {
    rechazar(
      `Tu certificado digital venció el ${fecha(cert.validity.notAfter)}. Renuévalo y sube el nuevo en Mi Certificado.`,
      "certificado vencido",
    );
  }
  if (ahora < cert.validity.notBefore) {
    rechazar(
      `Tu certificado digital es válido recién desde el ${fecha(cert.validity.notBefore)}.`,
      "certificado aún no vigente",
    );
  }
  const { declaradas, todas } = identificacionesDe(cert);
  if (cedulaTitular && todas.includes(cedulaTitular)) return;
  if (cedulaTitular && declaradas.length) {
    rechazar(
      "El certificado digital registrado pertenece a otra persona. Sube tu propio certificado en Mi Certificado.",
      "la cédula del certificado no es la del usuario",
    );
  }
  console.warn("[SIGN] El certificado no declara una cédula reconocible: no se pudo comprobar su titular");
}
