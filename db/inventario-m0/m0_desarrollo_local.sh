#!/usr/bin/env bash
# SITH 2.0 — 01B.5-M0: validación de COMPATIBILIDAD y resultados AGREGADOS sobre
# la base LOCAL de desarrollo `gestion_rrhh_dev` (autorización del PO, 2026-12-17).
#
# Qué hace (y nada más):
#   1. Comprueba que la conexión es LOCAL (socket Unix o loopback) y que la base
#      conectada es exactamente gestion_rrhh_dev. Si no, aborta sin consultar nada.
#   2. Ejecuta m0_compatibilidad.sql (solo catálogo).
#   3. Ejecuta m0_agregado.sql en modo PROTEGIDO (el modo verificación está
#      bloqueado fuera de la BD efímera) y verifica la salida con
#      verificar-salida.js antes de darla por buena.
#   Todo en transacciones READ ONLY (además, default_transaction_read_only=on).
#   NO ejecuta la plantilla de listas de resolución. NO exporta datos personales,
#   hashes, certificados ni credenciales: solo recuentos agregados publicados en bandas.
#
# Credenciales: NO se leen del .env ni de la configuración de la aplicación.
# Quien ejecuta aporta su propia conexión con las variables estándar de libpq
# (PGHOST, PGPORT, PGUSER y, si hace falta, ~/.pgpass o la solicitud interactiva).
# DATABASE_URL se ignora a propósito.
#
# Uso: db/inventario-m0/m0_desarrollo_local.sh <directorio de salida fuera del repo>

set -euo pipefail

BD="gestion_rrhh_dev"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SALIDA="${1:-}"

if [[ -z "$SALIDA" ]]; then
  echo "Uso: $0 <directorio de salida fuera del repositorio>" >&2
  exit 2
fi
SALIDA="$(realpath -m -- "$SALIDA")"
case "$SALIDA/" in
  "$(cd "$DIR/../.." && pwd)/"*) echo "ABORTADO: el directorio de salida no puede estar dentro del repositorio." >&2; exit 2 ;;
esac
mkdir -p "$SALIDA"

# Nunca se usa una cadena de conexión heredada ni un archivo de servicio.
unset DATABASE_URL PGSERVICE PGSERVICEFILE PGDATABASE
export PGDATABASE="$BD"
export PGAPPNAME="sith-m0-desarrollo-local"
export PGOPTIONS="-c default_transaction_read_only=on -c sith_m0.bd_esperada=$BD"

# 1a. El destino declarado debe ser local antes de conectar.
HOST="${PGHOST:-}"
case "$HOST" in
  ""|/*|localhost|127.0.0.1|::1) ;;
  *) echo "ABORTADO: PGHOST='$HOST' no es local (solo socket Unix, localhost, 127.0.0.1 o ::1)." >&2; exit 3 ;;
esac

PSQL=(psql -X -q -v ON_ERROR_STOP=1)

# 1b. Confirmación tras conectar: base, dirección del servidor y solo lectura.
IDENT="$("${PSQL[@]}" -At -F '|' -c "SELECT current_database(),
         coalesce(host(inet_server_addr()), 'socket'),
         coalesce(inet_server_addr() <<= '127.0.0.0/8'::inet OR inet_server_addr() = '::1'::inet, true),
         current_setting('default_transaction_read_only'),
         current_setting('server_version_num'),
         pg_is_in_recovery()")"
IFS='|' read -r BD_CONECTADA SERVIDOR ES_LOCAL SOLO_LECTURA VERSION RECUPERACION <<<"$IDENT"
if [[ "$BD_CONECTADA" != "$BD" || "$ES_LOCAL" != "t" || "$SOLO_LECTURA" != "on" ]]; then
  echo "ABORTADO: base=$BD_CONECTADA servidor=$SERVIDOR local=$ES_LOCAL solo_lectura=$SOLO_LECTURA" >&2
  exit 3
fi
{
  echo "base=$BD_CONECTADA"
  echo "servidor=$SERVIDOR (local)"
  echo "default_transaction_read_only=$SOLO_LECTURA"
  echo "server_version_num=$VERSION"
  echo "en_recuperacion=$RECUPERACION"
  echo "fecha_ejecucion=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
} > "$SALIDA/m0-dev-identificacion.txt"
echo "[m0] Conexión local confirmada: $BD_CONECTADA ($SERVIDOR), solo lectura."

# 2. Compatibilidad del esquema (solo catálogo).
"${PSQL[@]}" --csv -f "$DIR/m0_compatibilidad.sql" -o "$SALIDA/m0-dev-compatibilidad.csv"
RESUMEN="$(grep '^999,RESUMEN' "$SALIDA/m0-dev-compatibilidad.csv" | awk -F, '{print $NF}')"
echo "[m0] Compatibilidad del esquema: $RESUMEN"
if [[ "$RESUMEN" != "APTO" ]]; then
  echo "[m0] Esquema NO apto para la plantilla agregada: se detiene aquí (ver m0-dev-compatibilidad.csv)." >&2
  exit 4
fi

# 3. Inventario agregado y protegido + verificación automática de la salida.
"${PSQL[@]}" --csv -f "$DIR/m0_agregado.sql" -o "$SALIDA/m0-dev-agregado.csv.tmp"
if node "$DIR/verificar-salida.js" "$SALIDA/m0-dev-agregado.csv.tmp"; then
  mv "$SALIDA/m0-dev-agregado.csv.tmp" "$SALIDA/m0-dev-agregado.csv"
  (cd "$SALIDA" && sha256sum m0-dev-identificacion.txt m0-dev-compatibilidad.csv m0-dev-agregado.csv > m0-dev-hashes.txt)
  echo "[m0] Listo: $SALIDA (identificación, compatibilidad, agregado protegido y hashes)."
else
  rm -f "$SALIDA/m0-dev-agregado.csv.tmp"
  echo "[m0] La salida no superó la verificación y se descartó." >&2
  exit 5
fi
