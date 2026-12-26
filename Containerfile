# Imagen del backend SITH (Node + Express).
# Construir:  podman build -t hpvcb-backend .
#
# Configuración: todo por variables de entorno (ver .env.example en el repo
# hpvcb-deploy). El .env NO se copia a la imagen (.containerignore).
# Datos persistentes: /app/uploads → montar un volumen ahí.

FROM docker.io/library/node:22-bookworm-slim

# tzdata: node-cron (acumular saldos 00:01, purga 02:00) usa la hora del
# sistema; sin TZ el contenedor corre en UTC y los jobs se adelantan 5 h.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tzdata \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    TZ=America/Guayaquil \
    PORT=3001 \
    UPLOADS_DIR=/app/uploads

WORKDIR /app

# Dependencias primero: se cachean mientras package*.json no cambie.
COPY package.json package-lock.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

# Carpeta de uploads con dueño "node" (el volumen se monta encima).
RUN mkdir -p /app/uploads && chown node:node /app/uploads

# Healthcheck en archivo: así el HealthCmd de Quadlet no necesita comillas.
RUN printf '%s\n' "fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" > /app/healthcheck.mjs

USER node
EXPOSE 3001

CMD ["node", "src/server.js"]
