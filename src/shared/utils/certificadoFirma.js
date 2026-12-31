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

const coincide = (cert, key) =>
  Boolean(cert?.publicKey?.n && key?.n && cert.publicKey.n.equals(key.n));

/**
 * Si el .p12 trae más de un par clave+certificado (certificados viejos que
 * quedaron en el mismo archivo junto con el vigente, típico de gente que
 * renovó varias veces sin limpiar su .p12), tanto esta validación como
 * @signpdf/signer-p12 eligen el par según el ORDEN en que aparece en el
 * archivo (el primero que calce una, el último la otra) — no el que esté
 * vigente. Confirmado con un .p12 real que traía 3 pares (dos vencidos +
 * uno vigente) con el vencido primero en el archivo.
 *
 * Esta función arma, cuando hace falta, un .p12 nuevo en memoria con SOLO
 * el par vigente (o el de vencimiento más reciente si ninguno lo está, para
 * poder reportar una fecha de vencimiento con sentido) + la cadena de CA,
 * re-encriptado con la misma contraseña — así cualquier código que lo
 * parsee después (esta misma validación, @signpdf/signer-p12) no tiene
 * forma de equivocarse de certificado, porque ya no hay ambigüedad.
 */
function normalizarP12(p12Buffer, password) {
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

  if (claves.length <= 1) return { p12Buffer, cert: certs.find((c) => coincide(c, claves[0])) ?? null };

  const pares = claves
    .map((k) => ({ key: k, cert: certs.find((c) => coincide(c, k)) }))
    .filter((p) => p.cert);
  if (!pares.length) return { p12Buffer, cert: null };
  if (pares.length === 1) return { p12Buffer, cert: pares[0].cert };

  const ahora = new Date();
  const vigentes = pares.filter((p) => ahora >= p.cert.validity.notBefore && ahora <= p.cert.validity.notAfter);
  const elegido = (vigentes.length ? vigentes : pares)
    .slice()
    .sort((a, b) => b.cert.validity.notAfter - a.cert.validity.notAfter)[0];

  const cadena = certs.filter((c) => !pares.some((p) => p.cert === c));
  const nuevoAsn1 = forge.pkcs12.toPkcs12Asn1(elegido.key, [elegido.cert, ...cadena], password, {
    algorithm: "3des",
  });
  const nuevoBuffer = Buffer.from(forge.asn1.toDer(nuevoAsn1).getBytes(), "binary");
  console.warn(
    `[SIGN] .p12 con ${pares.length} pares clave+certificado — usando el de CN="${elegido.cert.subject.getField("CN")?.value}" vence=${elegido.cert.validity.notAfter.toISOString().slice(0, 10)}`,
  );
  return { p12Buffer: nuevoBuffer, cert: elegido.cert };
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
 *
 * Devuelve el p12Buffer a usar para firmar de verdad (ver normalizarP12):
 * cuando el .p12 original trae un solo par clave+certificado es el mismo
 * buffer de entrada; si trae varios, es uno nuevo con solo el vigente, para
 * que @signpdf/signer-p12 no pueda firmar con uno distinto al validado acá.
 */
export function comprobarCertificado({ p12Buffer, password, cedulaTitular, ahora = new Date() }) {
  const { p12Buffer: p12BufferNormalizado, cert } = normalizarP12(p12Buffer, password);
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
  if (cedulaTitular && todas.includes(cedulaTitular)) return p12BufferNormalizado;
  if (cedulaTitular && declaradas.length) {
    rechazar(
      "El certificado digital registrado pertenece a otra persona. Sube tu propio certificado en Mi Certificado.",
      "la cédula del certificado no es la del usuario",
    );
  }
  console.warn("[SIGN] El certificado no declara una cédula reconocible: no se pudo comprobar su titular");
  return p12BufferNormalizado;
}
