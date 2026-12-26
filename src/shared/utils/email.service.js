import nodemailer from "nodemailer";

const LOGO_URL =
  process.env.LOGO_URL ||
  "https://static.wixstatic.com/media/1e340b_5d822741e4b34742956a8816352a1bdb~mv2.png/v1/fill/w_308,h_160,al_c,q_85,usm_0.66_1.00_0.01,enc_avif,quality_auto/Image-empty-state.png";
//  CONFIGURACIÓN
const smtpConfig = {
  host: process.env.SMTP_HOST,
  port: parseInt(process.env.SMTP_PORT) || 25,
  secure: process.env.SMTP_SECURE === "true" || false,
  auth: {
    user: process.env.SMTP_USER || "noreply@hpvc.gob.ec",
    pass: process.env.SMTP_PASS || "",
  },
  // N-19: con SMTP_VALIDAR_CERTIFICADO=true se exige un certificado válido al
  // servidor de correo. Apagado por defecto: un servidor institucional con
  // certificado propio dejaría de recibir los correos sin otro aviso que el log.
  tls: {
    rejectUnauthorized: process.env.SMTP_VALIDAR_CERTIFICADO === "true",
  },
};

// Log de arranque sin credenciales: confirma en los logs del servidor qué
// valores de host/puerto/secure quedaron realmente activos, ya que un
// puerto STARTTLS (587) con secure=true (o uno de TLS implícito, 465, con
// secure=false) produce el error OpenSSL "wrong version number".
// N-19: sin SMTP_HOST no se envía nada. Antes se usaba el servidor de correo del
// hospital, y un entorno de desarrollo sin configurar escribía a personas reales.
const correoConfigurado = Boolean(smtpConfig.host);
console.log(
  correoConfigurado
    ? `[EMAIL] Transporter SMTP: host=${smtpConfig.host} port=${smtpConfig.port} secure=${smtpConfig.secure} validar_certificado=${smtpConfig.tls.rejectUnauthorized} user=${smtpConfig.auth.user} from=${process.env.SMTP_FROM || "noreply@hpvc.gob.ec"}`
    : "[EMAIL] SMTP_HOST sin configurar: NO se enviarán correos.",
);

const transporter = correoConfigurado ? nodemailer.createTransport(smtpConfig) : null;

//  COLORES INSTITUCIONALES
const COLORS = {
  primary: "#1e40af",
  primaryLight: "#3b82f6",
  secondary: "#059669",
  secondaryLight: "#10b981",
  danger: "#dc2626",
  warning: "#f59e0b", 
  text: "#1f2937", 
  textLight: "#6b7280",
  background: "#f8fafc",
  white: "#ffffff",
  border: "#e5e7eb",
};

// Formatea una fecha para mostrarla en los correos — antes se interpolaba
// el valor tal cual llegara: si venía de una columna `date` de Postgres
// seleccionada sin TO_CHAR (ej. `solicitud.fecha_inicio` de un `SELECT
// vs.*`), pg la entrega como objeto Date, y el template literal llama a
// su toString() completo sin que nadie lo pida: "Wed Nov 04 2026
// 00:00:00 GMT+0000 (Coordinated Universal Time)". Se usan los getters
// LOCALES (no UTC) del Date: pg construye ese Date interpretando el
// string de Postgres como fecha LOCAL del proceso que corre Node, así
// que leerlo de vuelta con getFullYear/getMonth/getDate (locales) da
// siempre el mismo año/mes/día sin importar en qué huso horario esté
// configurado el servidor (confirmado en vivo: America/Guayaquil local
// y UTC dan el mismo resultado, porque construcción y lectura usan el
// mismo huso). Si en cambio llega un string "YYYY-MM-DD" (de un
// formulario), se parte directo el string — nunca se vuelve a pasar por
// `new Date(string)`, que sí interpreta como UTC y puede correrse un día
// (mismo bug ya corregido en cronogramaVacaciones.routes.js).
const MESES_ES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];
// Exportada: un par de call-sites arman el string "periodo" ellos mismos
// antes de llamar a enviarCorreo (ej. vac-bandeja.routes.js), así que
// necesitan formatear ahí mismo, no solo dentro de las plantillas.
export function formatearFecha(valor) {
  if (!valor) return "";
  let anio, mes, dia;
  if (valor instanceof Date) {
    anio = valor.getFullYear();
    mes = valor.getMonth() + 1;
    dia = valor.getDate();
  } else {
    [anio, mes, dia] = String(valor)
      .slice(0, 10)
      .split("-")
      .map(Number);
  }
  if (!anio || !mes || !dia || !MESES_ES[mes - 1]) return String(valor);
  return `${String(dia).padStart(2, "0")} de ${MESES_ES[mes - 1]} de ${anio}`;
}

//  PLANTILLAS MEJORADAS
const plantillas = {
  nuevaSolicitudPermiso: ({
    jefe_nombre,
    servidor_nombre,
    cedula,
    unidad,
    fecha,
    tipo,
    horario,
    horas,
    motivo,
  }) => ({
    subject: `[SITH] Nueva solicitud de permiso - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <!-- Header -->
        <div style="background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>
        
        <!-- Content -->
        <div style="padding: 28px; background: ${COLORS.white};">
          <div style="margin-bottom: 24px;">
            <span style="background: ${COLORS.primary}10; color: ${COLORS.primary}; padding: 4px 12px; border-radius: 20px; font-size: 12px; font-weight: 600;">NUEVA SOLICITUD</span>
          </div>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.primary};">${jefe_nombre}</strong>,
          </p>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Tiene una nueva solicitud de permiso pendiente de aprobación:
          </p>
          
          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.primary};">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Servidor:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${servidor_nombre}</td>
              </tr>
              ${
                cedula
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Cédula:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${cedula}</td>
              </tr>`
                  : ""
              }
              ${
                unidad
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Unidad:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${unidad}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Fecha:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha)}</td>
              </tr>
              ${
                horario
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horario:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${horario}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horas:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${horas}</td>
              </tr>
              ${
                motivo
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; vertical-align: top;">Motivo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-size: 13px;">${motivo}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>

          <p style="color: ${COLORS.text}; margin: 0 0 24px; line-height: 1.5;">
            Por favor, ingrese al sistema SITH para revisar y responder esta solicitud.
          </p>

          <div style="text-align: center; margin: 28px 0 16px;">
            <a href="${process.env.FRONTEND_URL}/permisos/bandeja"
               style="display: inline-block; background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); color: ${COLORS.white}; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
              Ver Solicitud
            </a>
          </div>
        </div>
        
        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  nuevaSolicitudVacacion: ({
    jefe_nombre,
    servidor_nombre,
    cedula,
    unidad,
    fecha_inicio,
    fecha_fin,
    dias,
    tipo,
    motivo,
  }) => ({
    subject: `[SITH] Nueva solicitud de vacaciones - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.secondary} 0%, ${COLORS.secondaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>
        
        <div style="padding: 28px; background: ${COLORS.white};">
          <div style="margin-bottom: 24px;">
            <span style="background: ${COLORS.secondary}10; color: ${COLORS.secondary}; padding: 4px 12px; border-radius: 20px; font-size: 12px; font-weight: 600;">NUEVA SOLICITUD DE VACACIONES</span>
          </div>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.secondary};">${jefe_nombre}</strong>,
          </p>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Tiene una nueva solicitud de vacaciones pendiente de aprobación:
          </p>
          
          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.secondary};">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Servidor:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${servidor_nombre}</td>
              </tr>
              ${
                cedula
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Cédula:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${cedula}</td>
              </tr>`
                  : ""
              }
              ${
                unidad
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Unidad:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${unidad}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo === "VACACION_PROGRAMADA" ? "Vacación Programada" : "Permiso con Cargo"}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Período:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha_inicio)} → ${formatearFecha(fecha_fin)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Días:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${dias} días</td>
              </tr>
              ${
                motivo
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; vertical-align: top;">Observación:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-size: 13px;">${motivo}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>
          
          <p style="color: ${COLORS.text}; margin: 0 0 24px; line-height: 1.5;">
            Por favor, ingrese al sistema SITH para revisar y firmar esta solicitud.
          </p>
          
          <div style="text-align: center; margin: 28px 0 16px;">
            <a href="${process.env.FRONTEND_URL}/permisos/bandeja-vacaciones" 
               style="display: inline-block; background: linear-gradient(135deg, ${COLORS.secondary} 0%, ${COLORS.secondaryLight} 100%); color: ${COLORS.white}; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
              Ver Solicitud
            </a>
          </div>
        </div>
        
        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  solicitudAprobada: ({
    servidor_nombre,
    tipo,
    fecha_inicio,
    fecha_fin,
    dias,
    aprobado_por,
  }) => ({
    subject: `[SITH] Su solicitud de vacaciones ha sido aprobada - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.secondary} 0%, ${COLORS.secondaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>
        
        <div style="padding: 28px; background: ${COLORS.white};">
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.secondary};">${servidor_nombre}</strong>,
          </p>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Nos complace informarle que su solicitud de <strong>${tipo === "VACACION_PROGRAMADA" ? "vacaciones" : "permiso con cargo"}</strong> ha sido <strong style="color: ${COLORS.secondary};">APROBADA</strong>.
          </p>
          
          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border: 1px solid ${COLORS.secondary}20;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 40%;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo === "VACACION_PROGRAMADA" ? "Vacación Programada" : "Permiso con Cargo"}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Período:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha_inicio)} → ${formatearFecha(fecha_fin)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Días aprobados:</td>
                <td style="padding: 8px 0; color: ${COLORS.secondary}; font-weight: 700; font-size: 16px;">${dias} días</td>
              </tr>
              ${
                aprobado_por
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Aprobado por:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${aprobado_por}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>
          
          <div style="background: ${COLORS.secondary}10; border-radius: 8px; padding: 12px; margin-top: 20px; text-align: center;">
            <p style="color: ${COLORS.secondary}; font-size: 13px; margin: 0;">
              Disfrute de sus merecidas vacaciones
            </p>
          </div>
        </div>
        
        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  solicitudNegada: ({
    servidor_nombre,
    tipo,
    unidad,
    periodo,
    observacion,
    negado_por,
  }) => ({
    subject: `[SITH] Actualización sobre su solicitud - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.danger} 0%, #ef4444 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>
        
        <div style="padding: 28px; background: ${COLORS.white};">
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.danger};">${servidor_nombre}</strong>,
          </p>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Le informamos que su solicitud de <strong>${tipo}</strong> ha sido <strong style="color: ${COLORS.danger};">negada</strong>.
          </p>

          ${
            unidad || periodo
              ? `
          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.danger};">
            <table style="width: 100%; border-collapse: collapse;">
              ${
                unidad
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Unidad:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${unidad}</td>
              </tr>`
                  : ""
              }
              ${
                periodo
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Período:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${periodo}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>`
              : ""
          }

          <div style="background: ${COLORS.danger}10; border-radius: 12px; padding: 20px; margin: 24px 0; border: 1px solid ${COLORS.danger}30;">
            <p style="margin: 0 0 8px; color: ${COLORS.danger}; font-weight: 600;">Motivo:</p>
            <p style="margin: 0; color: ${COLORS.text}; line-height: 1.5;">${observacion || "No se especificó un motivo."}</p>
          </div>
          
          ${
            negado_por
              ? `
          <div style="background: ${COLORS.background}; border-radius: 8px; padding: 12px; margin: 16px 0;">
            <p style="color: ${COLORS.textLight}; font-size: 12px; margin: 0;">
              Negado por: <strong>${negado_por}</strong>
            </p>
          </div>`
              : ""
          }
          
          <div style="background: ${COLORS.danger}10; border-radius: 8px; padding: 12px; margin-top: 20px; text-align: center;">
            <p style="color: ${COLORS.danger}; font-size: 12px; margin: 0;">
              Para más información, comuníquese con la Unidad de Talento Humano
            </p>
          </div>
        </div>
        
        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  permisoAprobado: ({
    servidor_nombre,
    cedula,
    tipo,
    fecha,
    horario,
    horas,
    aprobado_por,
  }) => ({
    subject: `[SITH] Su permiso ha sido aprobado - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>
        
        <div style="padding: 28px; background: ${COLORS.white};">
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.primary};">${servidor_nombre}</strong>,
          </p>
          
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Le informamos que su permiso ha sido <strong style="color: ${COLORS.secondary};">APROBADO</strong>.
          </p>
          
          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.primary};">
            <table style="width: 100%; border-collapse: collapse;">
              ${
                cedula
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Cédula:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${cedula}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Fecha:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha)}</td>
              </tr>
              ${
                horario
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horario:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${horario}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horas aprobadas:</td>
                <td style="padding: 8px 0; color: ${COLORS.secondary}; font-weight: 700; font-size: 14px;">${horas}</td>
              </tr>
              ${
                aprobado_por
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Aprobado por:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${aprobado_por}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>
        </div>
        
        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  // Copia informativa a un destinatario fijo configurado por UATH (no el
  // servidor solicitante) — norma institucional: todo permiso por horas
  // aprobado debe notificarse a una persona puntual. Ver
  // core.configuracion_notificaciones y bandeja.routes.js.
  permisoAprobadoTerceros: ({
    servidor_nombre,
    cedula,
    tipo,
    unidad,
    fecha,
    horario,
    horas,
    aprobado_por,
  }) => ({
    subject: `[SITH] Permiso aprobado - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>

        <div style="padding: 28px; background: ${COLORS.white};">
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Se le informa que se aprobó el siguiente permiso por horas:
          </p>

          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.primary};">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Servidor:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${servidor_nombre}</td>
              </tr>
              ${
                cedula
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Cédula:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${cedula}</td>
              </tr>`
                  : ""
              }
              ${
                unidad
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Unidad:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${unidad}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Fecha:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha)}</td>
              </tr>
              ${
                horario
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horario:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${horario}</td>
              </tr>`
                  : ""
              }
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Horas aprobadas:</td>
                <td style="padding: 8px 0; color: ${COLORS.secondary}; font-weight: 700; font-size: 14px;">${horas}</td>
              </tr>
              ${
                aprobado_por
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Aprobado por:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${aprobado_por}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>
        </div>

        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  // Copia informativa al departamento configurado por UATH — norma
  // institucional: toda vacación aprobada debe notificarse a un
  // departamento puntual. Ver core.configuracion_notificaciones y
  // vac-firmas.routes.js.
  vacacionAprobadaTerceros: ({
    servidor_nombre,
    tipo,
    fecha_inicio,
    fecha_fin,
    dias,
    aprobado_por,
  }) => ({
    subject: `[SITH] Vacación aprobada - ${servidor_nombre}`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.secondary} 0%, ${COLORS.secondaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>

        <div style="padding: 28px; background: ${COLORS.white};">
          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Se le informa que se aprobó la siguiente solicitud de <strong>${tipo === "VACACION_PROGRAMADA" ? "vacaciones" : "permiso con cargo"}</strong>:
          </p>

          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border: 1px solid ${COLORS.secondary}20;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 40%;">Servidor:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${servidor_nombre}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Tipo:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo === "VACACION_PROGRAMADA" ? "Vacación Programada" : "Permiso con Cargo"}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Período:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${formatearFecha(fecha_inicio)} → ${formatearFecha(fecha_fin)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Días aprobados:</td>
                <td style="padding: 8px 0; color: ${COLORS.secondary}; font-weight: 700; font-size: 16px;">${dias} días</td>
              </tr>
              ${
                aprobado_por
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Aprobado por:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${aprobado_por}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>
        </div>

        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),

  accionRecepcionPendiente: ({
    servidor_nombre,
    tipo_accion,
    codigo_elaboracion,
  }) => ({
    subject: `[SITH] Tienes una Acción de Personal para firmar como recibida`,
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid ${COLORS.border}; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);">
        <div style="background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); padding: 28px 24px; text-align: center;">
          <div style="margin-bottom: 16px;">
            <img src="${LOGO_URL}" alt="Hospital Logo" style="height: 60px; width: auto;" />
          </div>
          <h2 style="color: ${COLORS.white}; margin: 0; font-size: 18px; font-weight: 600;">Hospital Provincial de Portoviejo</h2>
          <p style="color: ${COLORS.white}; margin: 4px 0 0; font-size: 14px; font-weight: 500;">Dr. Verdi Cevallos Balda</p>
          <p style="color: rgba(255,255,255,0.8); margin: 8px 0 0; font-size: 12px;">Sistema de Talento Humano - SITH</p>
        </div>

        <div style="padding: 28px; background: ${COLORS.white};">
          <div style="margin-bottom: 24px;">
            <span style="background: ${COLORS.primary}10; color: ${COLORS.primary}; padding: 4px 12px; border-radius: 20px; font-size: 12px; font-weight: 600;">ACCIÓN DE PERSONAL APROBADA</span>
          </div>

          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Estimado/a <strong style="color: ${COLORS.primary};">${servidor_nombre}</strong>,
          </p>

          <p style="color: ${COLORS.text}; margin: 0 0 20px; line-height: 1.5;">
            Su Acción de Personal ya fue aprobada por Talento Humano y la Gerencia. Falta un último paso: firmar digitalmente su <strong>aceptación y/o recepción</strong> con su propio certificado electrónico.
          </p>

          <div style="background: ${COLORS.background}; border-radius: 12px; padding: 20px; margin: 24px 0; border-left: 4px solid ${COLORS.primary};">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px; width: 35%;">Tipo de acción:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${tipo_accion}</td>
              </tr>
              ${
                codigo_elaboracion
                  ? `
              <tr>
                <td style="padding: 8px 0; color: ${COLORS.textLight}; font-size: 13px;">Código:</td>
                <td style="padding: 8px 0; color: ${COLORS.text}; font-weight: 500; font-size: 14px;">${codigo_elaboracion}</td>
              </tr>`
                  : ""
              }
            </table>
          </div>

          <p style="color: ${COLORS.text}; margin: 0 0 24px; line-height: 1.5;">
            Ingrese a "Mis Acciones de Personal" en el sistema SITH para revisar el documento y firmarlo.
          </p>

          <div style="text-align: center; margin: 28px 0 16px;">
            <a href="${process.env.FRONTEND_URL}/servidor/acciones"
               style="display: inline-block; background: linear-gradient(135deg, ${COLORS.primary} 0%, ${COLORS.primaryLight} 100%); color: ${COLORS.white}; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
              Ir a Mis Acciones de Personal
            </a>
          </div>
        </div>

        <div style="background: ${COLORS.background}; padding: 16px 24px; text-align: center; border-top: 1px solid ${COLORS.border};">
          <p style="color: ${COLORS.textLight}; font-size: 11px; margin: 0;">
            Este es un correo automático del sistema SITH — No responder
          </p>
        </div>
      </div>
    `,
  }),
};

// FUNCIÓN PRINCIPAL
export const enviarCorreo = async (destinatario, plantilla, datos) => {
  try {
    if (!destinatario || !destinatario.includes("@")) {
      console.log(`[EMAIL] Sin correo para: ${destinatario}`);
      return false;
    }

    if (!transporter) return false; // avisado al arrancar

    const { subject, html } = plantillas[plantilla](datos);

    // El remitente debe ser un correo verificado como "Sender" en Brevo,
    // NO el usuario del login SMTP (abfac6001@smtp-brevo.com es solo la
    // credencial de autenticación, no una dirección real) — usarlo como
    // "from" hace que Brevo acepte el mensaje por SMTP pero lo bloquee
    // después por remitente no verificado, sin que el backend vea error.
    await transporter.sendMail({
      from: `"SITH - Talento Humano HPVCB" <${process.env.SMTP_FROM || "noreply@hpvc.gob.ec"}>`,
      to: destinatario,
      subject,
      html,
    });

    console.log(`[EMAIL] Enviado a ${destinatario} - ${subject}`);
    return true;
  } catch (err) {
    console.error(`[EMAIL] Error enviando a ${destinatario}:`, err.message);
    return false;
  }
};
