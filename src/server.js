// Entrypoint productivo (Containerfile: CMD ["node", "src/server.js"]).
// Único módulo con efectos de arranque: carga .env, escucha HTTP y programa
// los jobs cron. La configuración de Express vive en app.js (crearApp).
import dotenv from "dotenv";

import { crearApp } from "./app.js";
import { iniciarRolesCargo } from "./shared/autorizacion/rolesCargo.js";
import { instalarCierreOrdenado } from "./shared/utils/cierreOrdenado.js";
import { iniciarCronAcumularSaldos } from "./shared/jobs/acumularSaldos.job.js";
// Import con efecto: programa la purga diaria de firmas intermedias (02:00).
import "./shared/jobs/purgarFirmasIntermedias.job.js";

// override: true — en producción, pm2 puede mantener variables de entorno
// cacheadas de un arranque/ecosystem anterior; sin esto, dotenv detecta que
// ya existen y NO las actualiza con lo que hay en .env (se ve en los logs
// como "injecting env (0) from .env"), dejando vivo un SMTP_SECURE/SMTP_PORT
// desactualizado aunque .env esté correcto.
// Se ejecuta tras evaluar todos los imports y antes de crearApp(), el mismo
// orden que tenía cuando la aplicación se construía en este archivo.
dotenv.config({ override: true });

await iniciarRolesCargo();
const app = crearApp();

const port = process.env.PORT || 3001;
const servidor = app.listen(port, () => console.log(`API running on http://localhost:${port}`));
instalarCierreOrdenado(servidor);
iniciarCronAcumularSaldos();
