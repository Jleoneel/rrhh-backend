import path from "path";

// SEC-01 — Los certificados de firma electrónica (.p12) viven dentro del
// mismo árbol que se publica en /uploads (UPLOADS_DIR/certificados/<id>.p12).
// Ningún flujo del sistema los entrega por HTTP: la firma los lee directo
// del disco (p12_path → path.resolve(UPLOADS_DIR, ...) → fs.readFileSync).
// Esta capa niega cualquier petición HTTP hacia ese material, ANTES de la
// autenticación y sin importar identidad ni cargo (tampoco el Administrador):
// no es una regla de autorización, es material que nunca se publica.
//
// Se monta primero en la cadena de /uploads (ver uploadsProtegidos.js).
// Responde 404 uniforme exista o no el archivo, para no revelar existencia.

const SEGMENTOS_PRIVADOS = new Set(["certificados"]);
const EXTENSIONES_PRIVADAS = /\.(p12|pfx)$/i;

// Decodificación repetida (máx. 3 pasadas) para que una ruta doblemente
// codificada (%252e, %2563...) se evalúe igual que su forma final. Devuelve
// null si la codificación es inválida.
function decodificarRuta(ruta) {
  let actual = ruta;
  for (let i = 0; i < 3; i++) {
    let siguiente;
    try {
      siguiente = decodeURIComponent(actual);
    } catch {
      return null;
    }
    if (siguiente === actual) break;
    actual = siguiente;
  }
  return actual;
}

export function esRutaMaterialCriptografico(rutaCruda) {
  const decodificada = decodificarRuta(String(rutaCruda || ""));
  if (decodificada === null) return { invalida: true, privada: false };
  if (decodificada.includes("\0")) return { invalida: true, privada: false };

  // "\" se trata como separador y se normaliza (resuelve "." y ".."), en
  // minúsculas para que variantes de mayúsculas no esquiven la regla.
  const normalizada = path.posix
    .normalize("/" + decodificada.replaceAll("\\", "/"))
    .toLowerCase();
  const segmentos = normalizada.split("/").filter(Boolean);

  const privada =
    segmentos.some((s) => SEGMENTOS_PRIVADOS.has(s)) ||
    segmentos.some((s) => EXTENSIONES_PRIVADAS.test(s.trimEnd().replace(/\.+$/, "")));

  return { invalida: false, privada };
}

export function denegarCertificadosHttp(req, res, next) {
  // req.path no incluye la query string (donde puede venir ?token=), así
  // que no se evalúa ni se registra el token.
  const { invalida, privada } = esRutaMaterialCriptografico(req.path);

  if (invalida) {
    return res.status(400).json({ message: "Solicitud inválida" });
  }
  if (privada) {
    console.warn(
      `[UPLOADS] Acceso HTTP denegado a material criptográfico: ${req.method} (ip ${req.ip})`,
    );
    return res.status(404).json({ message: "No encontrado" });
  }
  next();
}
