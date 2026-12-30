# SITH — Backend (rrhh-backend)

API REST del Sistema de Talento Humano del Hospital Provincial Verdi Cevallos Balda (HPVCB). Gestiona personal, acciones de personal con firma electrónica (certificado digital), permisos y vacaciones con flujo de aprobación por niveles, y asistencia biométrica.

## Stack

- Node.js (ESM) + Express 5
- PostgreSQL (`pg`), migraciones propias versionadas (sin ORM)
- JWT para autenticación, `bcrypt` para contraseñas
- Firma de PDF con certificado `.p12` (`@signpdf/*`, `node-forge`)
- Excel (`xlsx`, vendorizado — ver `vendor/README.md`), ZIP (`archiver`), correo (`nodemailer`), QR (`qrcode`)
- Integración ADMS para dispositivos biométricos de marcación

## Estructura

```
src/
  app.js              configuración de Express, montaje de middlewares y rutas
  server.js           punto de entrada (arranca el servidor HTTP)
  modules/            un módulo de negocio por carpeta (rutas + lógica), entre ellos:
    acciones/         acciones de personal (solicitud, firma electrónica, recepción)
    auth/             autenticación y sesiones
    biometricos/      marcaciones, asistencia, dispositivos (ADMS)
    permisos/         permisos y vacaciones (saldos, bandejas, flujo de aprobación)
    servidores/, firmantes/, catalogos/, distributivo/, onboarding/, auditoria/, dashboard/
  shared/             autorización, middlewares, utilidades y constantes comunes
db/                   baseline + migraciones versionadas de la base de datos (ver db/README.md)
test/                 pruebas (unitarias, de integración y matriz de autorización por ruta)
vendor/               dependencias de terceros vendorizadas (ver vendor/README.md)
sql/                  scripts puntuales aplicados antes de existir el sistema de migraciones (no tocar)
```

## Requisitos

- Node.js 18+
- PostgreSQL accesible (local o remoto)

## Configuración

Crear un archivo `.env` en la raíz con, al menos:

```
DATABASE_URL=postgres://usuario:clave@host:puerto/base
JWT_SECRET=
FRONTEND_URL=http://localhost:5173
UPLOADS_DIR=./uploads
SMTP_HOST=
SMTP_PORT=
SMTP_SECURE=
SMTP_USER=
SMTP_PASS=
```

## Uso

```bash
npm install
npm run dev              # servidor de desarrollo (nodemon), por defecto en :3001
```

### Base de datos

Las migraciones se aplican con el ejecutor propio en `db/migrar.js` (ver `db/README.md` para el detalle del flujo y las reglas). No se usa un ORM ni migraciones generadas automáticamente.

### Pruebas

```bash
npm run test:aislado      # suite completa, con una base de datos efímera (recomendado)
npm run test:aislado -- --sin-bd   # subconjunto rápido sin base de datos
```

`npm run test:aislado` es el comando oficial: levanta un PostgreSQL efímero, aplica baseline + migraciones, corre toda la suite y valida que ningún archivo de prueba se haya quedado sin ejecutar.

## Documentación adicional

- Decisiones de arquitectura (ADRs) y bitácora de fases: `../SITH-UX-2.0/`
- Guía técnica y manual de usuario del sistema completo: `../docs/`
