// Conexiones SSE (notificaciones en tiempo real).
//
// 01B.3 (D-05, T6): cada conexión queda ligada a la sesión que la abrió.
// - Se cierra al expirar la sesión (evento `sesion-expirada`).
// - Cada SSE_REVALIDACION_MS (30 s) todas las sesiones con conexiones abiertas
//   se revalidan contra la BD en UNA consulta con límite de tiempo, sin
//   solapamiento; las revocadas o expiradas se cierran (`sesion-revocada`).
//   Un cambio de cargo revoca la sesión (trigger), así que una conexión nunca
//   sigue suscrita con una clave de cargo antigua.
// - Fallo seguro: si la revalidación no puede completarse, se cierran TODAS
//   las conexiones (`servicio-no-disponible`); el cliente reintenta más tarde
//   y su reconexión vuelve a pasar por requireAuth.
// - El cierre es idempotente; una conexión cerrada no recibe más eventos.
import { cargoIdsEquivalentes } from "../constants/cargos.js";
import { sesionesVigentes } from "../autorizacion/sesiones.js";

export const EVENTO_SSE = Object.freeze({
  REVOCADA: "sesion-revocada",
  EXPIRADA: "sesion-expirada",
  NO_DISPONIBLE: "servicio-no-disponible",
});

const PING_MS = 30000;
const connections = new Map(); // clave → Set<conexión>
const todas = new Set();
let revalidador = null;
let revalidando = false;

export function revalidacionMs() {
  const n = Number.parseInt(process.env.SSE_REVALIDACION_MS ?? "", 10);
  return Number.isInteger(n) && n >= 50 && n <= 300000 ? n : 30000;
}

function escribir(con, texto) {
  if (con.cerrada) return;
  try {
    con.res.write(texto);
  } catch {
    cerrar(con);
  }
}

/** Cierra una conexión una sola vez; con `evento`, lo envía antes de cerrar. */
function cerrar(con, evento) {
  if (con.cerrada) return;
  if (evento) {
    try {
      con.res.write(`event: ${evento}\ndata: ${JSON.stringify({ codigo: evento })}\n\n`);
    } catch {
      /* el cliente ya no está */
    }
  }
  con.cerrada = true;
  clearInterval(con.ping);
  clearTimeout(con.expira);
  const grupo = connections.get(con.key);
  if (grupo) {
    grupo.delete(con);
    if (!grupo.size) connections.delete(con.key);
  }
  todas.delete(con);
  if (!todas.size && revalidador) {
    clearInterval(revalidador);
    revalidador = null;
  }
  try {
    con.res.end();
  } catch {
    /* ya cerrada */
  }
}

async function revalidar() {
  if (revalidando || !todas.size) return;
  revalidando = true;
  const lote = [...todas];
  try {
    const vigentes = await sesionesVigentes([...new Set(lote.map((c) => c.sid))], Math.min(5000, revalidacionMs()));
    for (const con of lote) {
      if (con.cerrada) continue;
      if (!vigentes.has(con.sid)) cerrar(con, EVENTO_SSE.REVOCADA);
    }
  } catch {
    console.error("[SSE] Revalidación no concluyente: se cierran las conexiones abiertas.");
    for (const con of lote) cerrar(con, EVENTO_SSE.NO_DISPONIBLE);
  } finally {
    revalidando = false;
  }
}

/**
 * Abre un flujo SSE para la sesión autenticada de `req` (requireAuth) y lo
 * registra bajo `key`. Devuelve la conexión (para pruebas).
 */
export function abrirStream(req, res, key) {
  const s = req.sesion;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // nginx entrega cada aviso al momento
  res.flushHeaders();

  const con = {
    res,
    key,
    sid: s.sid,
    cerrada: false,
    ping: null,
    expira: null,
  };
  con.ping = setInterval(() => escribir(con, ": ping\n\n"), PING_MS);
  const restante = new Date(s.expiraEn).getTime() - Date.now();
  con.expira = setTimeout(() => cerrar(con, EVENTO_SSE.EXPIRADA), Math.max(0, Math.min(restante, 2 ** 31 - 1)));

  if (!connections.has(key)) connections.set(key, new Set());
  connections.get(key).add(con);
  todas.add(con);
  if (!revalidador) {
    revalidador = setInterval(revalidar, revalidacionMs());
    revalidador.unref?.();
  }

  req.on("close", () => cerrar(con));
  res.on?.("error", () => cerrar(con));
  return con;
}

/** Cierra todas (N-24: al detener el servidor); los clientes reconectan solos. */
export function cerrarTodasLasConexiones() {
  for (const con of [...todas]) cerrar(con, EVENTO_SSE.NO_DISPONIBLE);
}

/** Cierra de inmediato las conexiones de una sesión (logout en este proceso). */
export function cerrarConexionesDeSesion(sid, evento = EVENTO_SSE.REVOCADA) {
  for (const con of [...todas]) if (con.sid === sid) cerrar(con, evento);
}

/** Número de conexiones abiertas (diagnóstico y pruebas). */
export function conexionesAbiertas() {
  return todas.size;
}

function notificarClave(key, data) {
  const grupo = connections.get(key);
  if (!grupo) return;
  const texto = `data: ${JSON.stringify(data)}\n\n`;
  for (const con of [...grupo]) escribir(con, texto);
}

// Notifica a un servidor específico (clave "recepcion-<servidorId>"),
// sin la lógica de cargos equivalentes que no aplica aquí.
export function notifyServidorId(servidorId, data) {
  notificarClave(`recepcion-${servidorId}`, data);
}

export function notifyCargoId(cargoId, data) {
  const isFirmaKey = String(cargoId).startsWith("firma-");
  const cargoIdBase = isFirmaKey ? String(cargoId).replace("firma-", "") : cargoId;
  const cargoIds = new Set(
    cargoIdsEquivalentes(cargoIdBase).map((id) =>
      isFirmaKey ? `firma-${id}` : id,
    ),
  );
  cargoIds.forEach((id) => notificarClave(id, data));
}
