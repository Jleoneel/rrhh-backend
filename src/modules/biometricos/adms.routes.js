import express, { Router } from "express";
import { pool, withTransaction } from "../../db.js";
import { upsertUsuarioDispositivo } from "./biometricos.service.js";
import { BlockList, isIP } from "node:net";

// Receptor del protocolo ADMS/push de ZKTeco. El equipo (configurado en
// Comunicación → Servidor en la nube con la IP/puerto de este backend)
// llama a estas rutas por HTTP — el path /iclock/* lo impone el firmware,
// no se puede cambiar. No lleva JWT (el equipo no sabe de eso): el control
// es por número de serie — solo equipos marcados autorizado = true por
// UATH pueden registrar datos.
//
// Flujo observado con el SenseFace 2A (firmware ZAM70-NF24HA-Ver3.0.15):
//   GET  /iclock/cdata?SN=..&options=all   → handshake, pide su config
//   POST /iclock/cdata?SN=..&table=options → info del equipo (modelo, FW)
//   POST /iclock/cdata?SN=..&table=ATTLOG  → marcaciones
//   POST /iclock/cdata?SN=..&table=OPERLOG → líneas USER (usuarios) + OPLOG
//   GET  /iclock/getrequest?SN=..          → polling (~10 s) de comandos

/**
 * Redes de los relojes: BIOMETRICO_REDES, lista de IP o CIDR separadas por
 * comas. Sin ella el receptor está apagado (404). Un valor mal escrito impide
 * arrancar: es preferible a quedar abierto o a perder marcaciones en silencio.
 */
export function redesPermitidas(texto = process.env.BIOMETRICO_REDES) {
  const redes = String(texto ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  if (!redes.length) return null;
  const lista = new BlockList();
  for (const red of redes) {
    const [ip, bits, sobra] = red.split("/");
    const v = isIP(ip);
    const max = v === 4 ? 32 : 128;
    const n = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : -1;
    if (!v || sobra !== undefined || n < 1 || n > max) throw new Error(`BIOMETRICO_REDES: «${red}» no es una IP o red válida`);
    lista.addSubnet(ip, n, `ipv${v}`);
  }
  return (direccion) => {
    const ip = String(direccion).replace(/^::ffff:/i, "");
    return isIP(ip) > 0 && lista.check(ip, `ipv${isIP(ip)}`);
  };
}

/** Rutas /iclock, precedidas del control por red. */
export function crearRutasAdms() {
  const permitida = redesPermitidas();
  const conControl = Router();
  conControl.use((req, res, next) => {
    if (!permitida) return res.status(404).json({ message: "No encontrado" });
    if (permitida(ipCliente(req))) return next();
    console.warn(`[ADMS] rechazado: ${ipCliente(req)} no está en BIOMETRICO_REDES`);
    return responderTexto(res, "ERROR", 403);
  }, router);
  return conControl;
}

const router = Router();

// El cuerpo llega como text/plain (líneas separadas por \n, campos por
// \t). Se acepta cualquier content-type porque no todos los firmwares
// mandan el mismo.
router.use(express.text({ type: () => true, limit: "10mb" }));

// Zona horaria que se le informa al equipo en el handshake. Configurable
// por .env para no fijar Ecuador en el código.
const ZONA_HORARIA_EQUIPO = process.env.BIOMETRICO_TIMEZONE_OFFSET || "-5";

function responderTexto(res, texto, status = 200) {
  res.status(status).type("text/plain").send(texto);
}

function ipCliente(req) {
  // La IP directa o la que nginx pone en X-Real-IP; nunca la que diga el cliente.
  return (req.app.get("trust proxy fn")(req.socket.remoteAddress, 0) && isIP(req.get("x-real-ip") ?? "")
    ? req.get("x-real-ip")
    : req.socket.remoteAddress ?? ""
  ).replace(/^::ffff:/i, "");
}

// Registra el equipo en su primer contacto (sin autorizar) y actualiza
// IP / última conexión en cada uno. Devuelve la fila del dispositivo.
async function tocarDispositivo(sn, ip) {
  const { rows } = await pool.query(
    `INSERT INTO core.biometrico_dispositivo (numero_serie, ip_ultima, ultima_conexion)
     VALUES ($1, $2, now())
     ON CONFLICT (numero_serie)
       DO UPDATE SET ip_ultima = EXCLUDED.ip_ultima, ultima_conexion = now()
     RETURNING id, autorizado, activo`,
    [sn, ip],
  );
  return rows[0];
}

function lineas(body) {
  return String(body || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

// "~DeviceName=SenseFace 2A,MAC=...,FWVersion=..." → objeto
function parsearOpciones(body) {
  const out = {};
  for (const par of String(body || "").split(/[,\n]/)) {
    const i = par.indexOf("=");
    if (i > 0) out[par.slice(0, i).replace(/^~/, "").trim()] = par.slice(i + 1).trim();
  }
  return out;
}

// "USER PIN=123\tName=Juan\tPri=0..." → { PIN: "123", Name: "Juan", ... }
function parsearClaveValor(linea) {
  const out = {};
  for (const campo of linea.replace(/^\S+\s+/, "").split("\t")) {
    const i = campo.indexOf("=");
    if (i > 0) out[campo.slice(0, i).trim()] = campo.slice(i + 1).trim();
  }
  return out;
}

// El PIN vuelve al equipo dentro de un comando: sin espacios ni separadores.
const RE_PIN = /^[\w-]{1,24}$/;
const RE_SERIE = /^[\w-]{1,40}$/;
const RE_FECHA_HORA = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

// ATTLOG: PIN \t fecha hora \t estado \t verificación \t workcode \t ...
function parsearMarcacion(linea) {
  const c = linea.split("\t");
  const pin = (c[0] || "").trim();
  const fechaHora = (c[1] || "").trim();
  if (!RE_PIN.test(pin) || !RE_FECHA_HORA.test(fechaHora)) return null;
  const entero = (v) => (v !== undefined && /^\d+$/.test(v.trim()) ? parseInt(v, 10) : null);
  return {
    pin,
    fechaHora,
    estado: entero(c[2]),
    verificacion: entero(c[3]),
    codigoTrabajo: (c[4] || "").trim() || null,
  };
}

async function guardarMarcaciones(dispositivoId, body) {
  const marcaciones = lineas(body).map((l) => ({ l, m: parsearMarcacion(l) }));
  let insertadas = 0;
  await withTransaction(async (client) => {
    for (const { l, m } of marcaciones) {
      if (!m) {
        console.warn(`[ADMS] línea ATTLOG no reconocida (${l.length} caracteres)`);
        continue;
      }
      await upsertUsuarioDispositivo(client, dispositivoId, m.pin, null);
      const r = await client.query(
        `INSERT INTO core.biometrico_marcacion
           (dispositivo_id, pin, fecha_hora, estado_crudo, verificacion, codigo_trabajo, linea_cruda)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (dispositivo_id, pin, fecha_hora) DO NOTHING`,
        [dispositivoId, m.pin, m.fechaHora, m.estado, m.verificacion, m.codigoTrabajo, l],
      );
      insertadas += r.rowCount;
    }
  });
  return insertadas;
}

// OPERLOG trae mezclado: líneas USER (alta/edición de usuario en el
// equipo) y OPLOG (bitácora del equipo). Solo interesan los USER para el
// mapeo. Plantillas biométricas (FP/FACE/BIODATA/USERPIC) se ignoran a
// propósito: HPVCB no guarda huellas ni rostros.
async function guardarUsuarios(dispositivoId, body) {
  const usuarios = lineas(body)
    .filter((l) => l.startsWith("USER "))
    .map(parsearClaveValor)
    .filter((u) => RE_PIN.test(u.PIN ?? ""));
  if (!usuarios.length) return;
  await withTransaction(async (client) => {
    for (const u of usuarios) {
      await upsertUsuarioDispositivo(client, dispositivoId, u.PIN, u.Name || null);
    }
  });
}

router.get("/cdata", async (req, res) => {
  const sn = String(req.query.SN || "").trim();
  if (!RE_SERIE.test(sn)) return responderTexto(res, "ERROR: SN requerido", 400);
  try {
    await tocarDispositivo(sn, ipCliente(req));
    // Configuración que se le devuelve al equipo. ATTLOGStamp=None: que
    // mande las marcaciones nuevas en tiempo real (Realtime=1).
    // TransFlag incluye EnrollUser para recibir los USER (necesario para
    // el mapeo PIN → servidor).
    return responderTexto(
      res,
      [
        `GET OPTION FROM: ${sn}`,
        "ATTLOGStamp=None",
        "OPERLOGStamp=None",
        "ATTPHOTOStamp=None",
        "ErrorDelay=30",
        "Delay=10",
        "TransTimes=00:00;14:05",
        "TransInterval=1",
        "TransFlag=TransData AttLog\tOpLog\tEnrollUser",
        `TimeZone=${ZONA_HORARIA_EQUIPO}`,
        "Realtime=1",
        "Encrypt=None",
        "",
      ].join("\r\n"),
    );
  } catch (err) {
    console.error("[ADMS] error en handshake:", err);
    return responderTexto(res, "ERROR", 500);
  }
});

router.post("/cdata", async (req, res) => {
  const sn = String(req.query.SN || "").trim();
  const tabla = String(req.query.table || "").toUpperCase();
  if (!RE_SERIE.test(sn)) return responderTexto(res, "ERROR: SN requerido", 400);
  try {
    const disp = await tocarDispositivo(sn, ipCliente(req));

    if (tabla === "OPTIONS") {
      const o = parsearOpciones(req.body);
      await pool.query(
        `UPDATE core.biometrico_dispositivo
         SET modelo = COALESCE($2, modelo), firmware = COALESCE($3, firmware)
         WHERE id = $1`,
        [disp.id, o.DeviceName || null, o.FWVersion || null],
      );
      return responderTexto(res, "OK");
    }

    // Datos de un equipo no autorizado (o desactivado): se rechazan con
    // error para que el equipo los conserve y los reintente — al
    // autorizarlo llegan solos, sin pérdida.
    if (!disp.autorizado || !disp.activo) {
      return responderTexto(res, "ERROR: dispositivo no autorizado", 403);
    }

    if (tabla === "ATTLOG") {
      const n = await guardarMarcaciones(disp.id, req.body);
      if (n) console.log(`[ADMS] ${sn}: ${n} marcación(es) nueva(s)`);
    } else if (tabla === "OPERLOG") {
      await guardarUsuarios(disp.id, req.body);
    }
    // Otras tablas (ATTPHOTO, BIODATA, ...) se reconocen pero no se guardan.
    return responderTexto(res, "OK");
  } catch (err) {
    console.error("[ADMS] error procesando datos:", err);
    return responderTexto(res, "ERROR", 500);
  }
});

// Entrega los comandos PENDIENTES de este equipo (ver
// core.biometrico_comando / encolarBorradoServidor en biometricos.service.js)
// con el formato "C:<id>:<comando>" que espera el protocolo ADMS/PUSH, uno
// por línea. Se marcan ENVIADO aquí mismo (no esperan la confirmación de
// /devicecmd para no reenviarlos en cada polling si el equipo tarda en
// responder) — si el equipo nunca confirma, queda en ENVIADO para
// revisar manualmente, no se reintenta solo.
router.get("/getrequest", async (req, res) => {
  const sn = String(req.query.SN || "").trim();
  if (!RE_SERIE.test(sn)) return responderTexto(res, "OK");
  try {
    const disp = await tocarDispositivo(sn, ipCliente(req));

    // Un equipo sin autorizar no recibe comandos: llevan el PIN (la cédula).
    if (!disp.autorizado || !disp.activo) return responderTexto(res, "OK");

    // Tomar y marcar en una sola sentencia: dos consultas a la vez no repiten.
    const { rows: pendientes } = await pool.query(
      `UPDATE core.biometrico_comando SET estado = 'ENVIADO', enviado_en = now()
       WHERE dispositivo_id = $1 AND estado = 'PENDIENTE'
       RETURNING id, comando`,
      [disp.id],
    );
    if (!pendientes.length) return responderTexto(res, "OK");

    const cuerpo = pendientes.map((p) => `C:${p.id}:${p.comando}`).join("\r\n");
    console.log(`[ADMS] ${sn}: entregando ${pendientes.length} comando(s) pendiente(s)`);
    return responderTexto(res, cuerpo);
  } catch (err) {
    console.error("[ADMS] error en getrequest:", err);
    return responderTexto(res, "OK");
  }
});

// Confirmación del equipo tras ejecutar un comando. El formato exacto
// varía por firmware (no verificado todavía con el SenseFace 2A real) —
// se intenta extraer ID y Return de cualquiera de las dos formas
// documentadas (query-string "ID=1&Return=0" o línea con tabs), y si no
// se reconoce ninguna, igual se guarda el cuerpo crudo para poder
// revisarlo a mano.
router.post("/devicecmd", async (req, res) => {
  const sn = String(req.query.SN || "").trim();
  const cuerpo = String(req.body || "");
  try {
    if (!RE_SERIE.test(sn)) return responderTexto(res, "OK");
    const disp = await tocarDispositivo(sn, ipCliente(req));
    if (!disp.autorizado || !disp.activo) return responderTexto(res, "OK");

    const matchId = cuerpo.match(/(?:^|[&\t])ID=(\d+)/);
    const matchReturn = cuerpo.match(/(?:^|[&\t])Return=(-?\d+)/);
    if (matchId) {
      const comandoId = parseInt(matchId[1], 10);
      const ok = matchReturn ? matchReturn[1] === "0" : null;
      await pool.query(
        `UPDATE core.biometrico_comando
         SET estado = $2, confirmado_en = now(), respuesta_cruda = $3
         WHERE id = $1 AND dispositivo_id = $4 AND estado = 'ENVIADO'`,
        [comandoId, ok === false ? "ERROR" : "CONFIRMADO", cuerpo.slice(0, 2000), disp.id],
      );
      console.log(`[ADMS] ${sn}: comando ${comandoId} confirmado (Return=${matchReturn?.[1] ?? "?"})`);
    } else if (cuerpo.trim()) {
      console.log(`[ADMS] ${sn}: devicecmd sin ID reconocible (${cuerpo.length} caracteres)`);
    }
  } catch (err) {
    console.error("[ADMS] error procesando devicecmd:", err);
  }
  return responderTexto(res, "OK");
});

export default router;
