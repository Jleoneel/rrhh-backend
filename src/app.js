// Construcción de la aplicación Express de SITH, sin efectos de arranque.
//
// Importar este módulo NO escucha HTTP, NO programa cron y NO abre
// conexiones: eso lo hace solo src/server.js (el entrypoint productivo).
// crearApp() lee la configuración de process.env en el momento de la
// llamada; server.js la invoca después de cargar .env, igual que antes de
// separar los archivos. Las pruebas de integración usan esta misma función:
// no existe una segunda aplicación exclusiva para pruebas.
import express from "express";
import cors from "cors";
import helmet from "helmet";
import fs from "fs";
import path from "path";

import { consultaConLimite } from "./shared/autorizacion/sesiones.js";
import { uploadsProtegidos } from "./shared/middleware/uploadsProtegidos.js";
import accionesRoutes from "./modules/acciones/acciones.routes.js";
import servidoresRoutes from "./modules/servidores/servidores.routes.js";
import authRoutes from "./modules/auth/auth.routes.js";
import firmasRoutes from "./modules/acciones/firmas/firmas.routes.js";
import dashboardRoutes from "./modules/dashboard/dashboard.routes.js";
import tiposAcccionRoutes from "./modules/acciones/tiposAcccion.routes.js";
import catalogosRoutes from "./modules/catalogos/catalogos.routes.js";
import accionesPdfRoutes from "./modules/acciones/accionesPdf.routes.js";
import firmantesRoutes from "./modules/firmantes/firmantes.routes.js";
import distributivoRoutes from "./modules/distributivo/distributivo.routes.js";
import firmaNotificacionRoutes from "./modules/acciones/firmas/firmaNotificacion.routes.js";
import recepcionNotificacionRoutes from "./modules/acciones/firmas/recepcionNotificacion.routes.js";
import notificacionesRoutes from "./modules/notificaciones/notificaciones.routes.js";
import permisosRoutes from "./modules/permisos/permisos.routes.js"
import distributivoposicionalRoutes from "./modules/distributivo/distributivo-posicional.routes.js";
import cronogramaVacacionesRoutes from "./modules/cronogramaVacaciones/cronogramaVacaciones.routes.js";
import onboardingRoutes from "./modules/onboarding/onboarding.routes.js";
import auditoriaRoutes from "./modules/auditoria/auditoria.routes.js";
import biometricosRoutes from "./modules/biometricos/biometricos.routes.js";
import { crearRutasAdms } from "./modules/biometricos/adms.routes.js";

export function crearApp() {
  const app = express();

  // Proxy cuya cabecera X-Real-IP se acepta (N-11). En el servidor y en el pod,
  // nginx llega por localhost; con otra red, TRUST_PROXY (IP, CIDR o lista).
  app.set("trust proxy", process.env.TRUST_PROXY || "loopback");

  // Cabeceras de seguridad HTTP (X-Content-Type-Options, HSTS, X-Frame-Options,
  // etc). Este backend es solo API JSON + archivos estáticos protegidos
  // (/uploads), sin páginas HTML propias, así que el CSP por defecto de
  // helmet no tiene nada que romper acá — el frontend vive en otro origen
  // (Vite) y ya se protege con su propio build.
  app.use(helmet());
  // Este backend es de uso exclusivamente interno (red del hospital, sin
  // exposición a internet), así que en vez de mantener una lista de IPs
  // exactas que hay que tocar cada vez que se conecta una máquina nueva,
  // se permite cualquier origen dentro del rango privado 192.168.0.0/16
  // (el mismo rango de todas las IPs que se han agregado hasta ahora).
  // CORS_EXTRA_ORIGINS sigue disponible, vía .env, para orígenes fuera de
  // ese rango (otra subred, un dominio, etc.) sin tocar código.
  const RED_INTERNA_ORIGEN = /^https?:\/\/192\.168\.\d{1,3}\.\d{1,3}(:\d+)?$/;

  const extraOrigins = (process.env.CORS_EXTRA_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  const allowedOrigins = [
    process.env.FRONTEND_URL,
    "http://localhost:5173",
    ...extraOrigins,
  ].filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (
          !origin ||
          allowedOrigins.includes(origin) ||
          RED_INTERNA_ORIGEN.test(origin)
        ) {
          callback(null, true);
        } else {
          callback(Object.assign(new Error("No permitido por CORS"), { status: 403 }));
        }
      },
      credentials: true,
    }),
  );
  // Los relojes envían texto; su cuerpo lo lee adms.routes.js.
  const json = express.json();
  app.use((req, res, next) => (/^\/iclock(\/|$)/i.test(req.path) ? next() : json(req, res, next)));

  // Crear carpeta uploads si no existe
  const uploadsDir = path.resolve(process.env.UPLOADS_DIR || "uploads");
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

  // Exponer archivos estáticos — PROTEGIDO en dos capas: antes era público
  // (cualquiera podía descargar PDFs de Acciones de Personal, anexos y
  // certificados P12 sin login, solo adivinando la ruta — codigo_elaboracion
  // es secuencial). requireAuth exige el token en la cabecera Authorization
  // (N-07); el frontend descarga con ella y abre el archivo ya recibido.
  // requireAccesoUploads además
  // entrega cada archivo solo a quien puede ver su acción, vacación o
  // permiso. Antes de ambas, denegarCertificadosHttp impide entregar
  // certificados .p12 a nadie (SEC-01). Cadena completa en uploadsProtegidos.js.
  app.use("/uploads", ...uploadsProtegidos(uploadsDir));

  // /health: el proceso responde. No mira la base a propósito: el contenedor se
  // reinicia si falla, y reiniciar el backend no arregla una base caída.
  app.get("/health", (req, res) => res.json({ ok: true }));
  // /health/bd (N-23): además, la base responde. Para vigilancia y despliegues.
  app.get("/health/bd", async (req, res) => {
    try {
      await consultaConLimite("SELECT 1", []);
      return res.json({ ok: true });
    } catch {
      return res.status(503).json({ ok: false });
    }
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/acciones", accionesRoutes);
  app.use("/api/servidores", servidoresRoutes);
  app.use("/api/firmas", firmasRoutes);
  app.use("/api/dashboard", dashboardRoutes);
  app.use("/api/tipos-accion", tiposAcccionRoutes);
  app.use("/api/catalogos", catalogosRoutes);
  app.use("/api", accionesPdfRoutes);
  app.use("/api/firmantes", firmantesRoutes);
  app.use("/api/distributivo", distributivoRoutes);
  app.use("/api/firma-notificaciones", firmaNotificacionRoutes);
  app.use("/api/recepcion-notificaciones", recepcionNotificacionRoutes);
  app.use("/api/notificaciones", notificacionesRoutes);
  app.use("/api/permisos", permisosRoutes);
  app.use("/api/distributivo", distributivoposicionalRoutes);
  app.use("/api/cronograma-vacaciones", cronogramaVacacionesRoutes);
  app.use("/api/onboarding", onboardingRoutes);
  app.use("/api/auditoria", auditoriaRoutes);
  app.use("/api/biometricos", biometricosRoutes);
  // Relojes ZKTeco: el equipo exige la ruta /iclock y no envía credenciales.
  // Solo se atiende a las direcciones de BIOMETRICO_REDES (ver adms.routes.js).
  app.use("/iclock", crearRutasAdms());

  // Errores que ninguna ruta atendió (JSON mal formado, origen no permitido, un
  // fallo inesperado): respuesta JSON sin detalle interno; el detalle, al registro.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(`[ERROR] ${req.method} ${req.path}:`, err);
    const mensajes = { 403: "Origen no permitido", 413: "La solicitud es demasiado grande", 500: "Error interno del servidor" };
    return res.status(status).json({ message: mensajes[status] ?? "Solicitud no válida" });
  });

  return app;
}
