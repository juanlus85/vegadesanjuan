#!/usr/bin/env bash
set -Eeuo pipefail
# Uso: bash tests/stripe-collation-mysql.sh /ruta/al/basedir-de-mysql
# Ejemplo de la instalación aislada local: /tmp/vegavecina-db-check.onzVeqEI/runtime/usr
# El argumento es SOLO la instalación del binario, nunca un datadir o una URL.
if [ "$#" != 1 ]; then echo "Uso: $0 /ruta/al/basedir-de-mysql" >&2; exit 2; fi
BASE=$(realpath -- "$1")
PROJECT=$(realpath -- "$(dirname -- "$0")/..")
NODE=$(realpath -- "$(command -v node)")
[ -x "$BASE/sbin/mysqld" ] && [ -x /usr/bin/mysql ] || { echo 'Faltan mysqld o el cliente mysql' >&2; exit 2; }
HOST_NET=$(readlink /proc/self/ns/net)
# Limpiar TODAS las variables antes de entrar al namespace y arrancar MySQL.
exec env -i PATH=/usr/bin:/bin HOME=/tmp unshare -Urn /bin/bash -s -- "$PROJECT" "$BASE" "$NODE" "$HOST_NET" <<'ISOLATED'
set -Eeuo pipefail
umask 077
PROJECT=$1; BASE=$2; NODE=$3; HOST_NET=$4
[ "$(readlink /proc/self/ns/net)" != "$HOST_NET" ] || { echo 'Falta namespace de red privado' >&2; exit 1; }
RUN=$(mktemp -d /tmp/vegavecina-collation.XXXXXXXX)
[ "$(stat -c %a "$RUN")" = 700 ] || { echo 'Directorio temporal no privado' >&2; exit 1; }
mkdir -m 700 "$RUN/data" "$RUN/tmp" "$RUN/home" "$RUN/secure"
export HOME="$RUN/home" TMPDIR="$RUN/tmp" VV_TEST_ROOT="$RUN" VV_HOST_NET="$HOST_NET"
for dir in "$BASE"/lib/*linux-gnu; do [ ! -d "$dir" ] || export LD_LIBRARY_PATH="${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}$dir"; done
S="$RUN/mysql.sock"; pid=''
cleanup() {
  rc=$?; trap - EXIT INT TERM
  if [ -n "$pid" ]; then
    if [ -r "/proc/$pid/status" ] && [ "$(awk '/^PPid:/ {print $2}' "/proc/$pid/status")" = "$$" ]; then
      kill -TERM "$pid" 2>/dev/null || true
      for _ in $(seq 1 80); do [ ! -e "/proc/$pid" ] && break; [ "$(awk '/^State:/ {print $2}' "/proc/$pid/status" 2>/dev/null || true)" = Z ] && break; sleep .25; done
      if [ -r "/proc/$pid/status" ] && [ "$(awk '/^PPid:/ {print $2}' "/proc/$pid/status" 2>/dev/null || true)" = "$$" ]; then kill -KILL "$pid" 2>/dev/null || true; fi
    fi
    wait "$pid" 2>/dev/null || true
  fi
  if [ "$rc" != 0 ]; then
    for log in "$RUN/init.log" "$RUN/server.log"; do [ ! -f "$log" ] || { echo "--- $log ---" >&2; tail -35 "$log" >&2; }; done
  fi
  rm -rf -- "$RUN"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
common=(--no-defaults --user=root --basedir="$BASE" --datadir="$RUN/data" --tmpdir="$RUN/tmp" --lc-messages-dir="$BASE/share/mysql" --plugin-dir="$BASE/lib/mysql/plugin" --skip-networking)
timeout 60 "$BASE/sbin/mysqld" "${common[@]}" --initialize-insecure --log-error="$RUN/init.log" --innodb-buffer-pool-size=32M >"$RUN/init-stdout.log" 2>&1
# El proceso hijo recibe SIGTERM si muere su supervisor; nunca escucha en TCP.
PARENT_PID="$$" python3 - "$BASE/sbin/mysqld" "${common[@]}" --mysqlx=0 --socket="$S" --pid-file="$RUN/server.pid" --log-error="$RUN/server.log" --skip-log-bin --local-infile=0 --secure-file-priv="$RUN/secure" --innodb-buffer-pool-size=32M --performance-schema=0 <<'PY' &
import ctypes, os, signal, sys
parent = int(os.environ.pop('PARENT_PID'))
if os.getppid() != parent: raise SystemExit('Padre terminado')
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(1, signal.SIGTERM, 0, 0, 0): raise OSError(ctypes.get_errno(), 'prctl')
if os.getppid() != parent: raise SystemExit('Padre terminado')
os.execve(sys.argv[1], sys.argv[1:], dict(os.environ))
PY
pid=$!
mysql=(/usr/bin/mysql --no-defaults --protocol=SOCKET --socket="$S" --user=root --connect-timeout=2 --batch --raw --skip-column-names)
ready=0
for _ in $(seq 1 120); do
  if [ -S "$S" ] && timeout 3 "${mysql[@]}" -e 'SELECT 1' >/dev/null 2>&1; then ready=1; break; fi
  if ! kill -0 "$pid" 2>/dev/null; then break; fi
  sleep .25
done
[ "$ready" = 1 ] || { echo 'MySQL temporal no arrancó' >&2; exit 1; }
[ "$(cat "$RUN/server.pid")" = "$pid" ] || { echo 'PID inesperado' >&2; exit 1; }
actual=$("${mysql[@]}" -e "SELECT CONCAT(@@GLOBAL.skip_networking,'|',@@GLOBAL.socket,'|',@@GLOBAL.datadir,'|',@@GLOBAL.log_bin,'|',(SELECT COUNT(*) FROM information_schema.plugins WHERE LOWER(plugin_name)='mysqlx' AND plugin_status='ACTIVE'))")
[ "$actual" = "1|$S|$RUN/data/|0|0" ] || { echo "Aislamiento incorrecto: $actual" >&2; exit 1; }
printf 'MySQL temporal aislado: namespace=%s; skip_networking=1; socket y datadir en %s\n' "$(readlink /proc/self/ns/net)" "$RUN"
"${mysql[@]}" -e 'CREATE DATABASE vv_synthetic CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE DATABASE vv_existing CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;'
# El esquema antiguo es exclusivamente sintético: se generan CREATE sin COLLATE
# por columna. Se demuestra que volver a aplicar los CREATE nuevos no lo convierte.
for f in schema.sql subscriptions.sql stripe_manual_intents.sql; do
  sed 's/ COLLATE utf8mb4_bin//g' "$PROJECT/database/$f" | "${mysql[@]}" vv_existing
  "${mysql[@]}" vv_synthetic < "$PROJECT/database/$f"
done
for f in schema.sql subscriptions.sql stripe_manual_intents.sql; do
  "${mysql[@]}" vv_existing < "$PROJECT/database/$f"
  "${mysql[@]}" vv_synthetic < "$PROJECT/database/$f"
done
"$NODE" "$PROJECT/tests/stripe-collation-mysql.mjs" "$S"
ISOLATED
