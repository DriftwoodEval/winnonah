#!/usr/bin/env bash
# check-replication.sh - runs on STANDBY, called by standby-poll.sh every minute
# while the primary is serving.
#
# Alerts Slack when the standby's database stops receiving the primary's
# changes. It notes the primary's position (its executed GTID set) and waits for
# the standby to reach it. MySQL's own status isn't enough: with a full disk the
# replication threads still report "Yes" and zero lag while nothing is applied.
# Any failed or hung query counts as not caught up.

set -euo pipefail

DIR="$(dirname "$0")"
ROOT="$(realpath "$DIR/..")"

source "$ROOT/.env"
source "$DIR/slack.sh"

STATE_DIR="${REPLICATION_STATE_DIR:-/tmp/replication-check}"
ALERT_AFTER=600     # seconds without catching up before the first alert
REPEAT_AFTER=21600  # seconds between repeat alerts
QUERY_TIMEOUT=15

mkdir -p "$STATE_DIR"
TARGET_FILE="$STATE_DIR/target"       # primary position the standby must reach
LAST_OK_FILE="$STATE_DIR/last_ok"     # when the standby last reached a target
ALERTED_FILE="$STATE_DIR/alerted"     # when the last alert was sent

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] check-replication: $*"; }

# Runs a command in the standby's database container. The inner timeout ends the
# client itself: stopping only `docker exec` would leave a hung client, and its
# database connection, behind on every run. The outer one covers Docker hanging.
db_exec() {
  timeout $((QUERY_TIMEOUT + 5)) docker exec driftwood-db timeout "$QUERY_TIMEOUT" "$@"
}

standby_query() {
  db_exec \
    mysql -N -r -uroot -p"${MYSQL_ROOT_PASSWORD}" -e "$1" 2>/dev/null
}

primary_position() {
  db_exec \
    mysql -N -r --connect-timeout=10 -h "${PRIMARY_TAILSCALE_IP}" \
    -u"${MYSQL_REPLICATION_USER}" -p"${MYSQL_REPLICATION_PASSWORD}" \
    -e "SELECT @@global.gtid_executed" 2>/dev/null | tr -d '[:space:]'
}

now=$(date +%s)
[ -s "$LAST_OK_FILE" ] || echo "$now" > "$LAST_OK_FILE"

if [ -s "$TARGET_FILE" ]; then
  reached=$(standby_query "SELECT GTID_SUBSET('$(cat "$TARGET_FILE")', @@global.gtid_executed)") || reached=""
  if [ "$reached" = "1" ]; then
    echo "$now" > "$LAST_OK_FILE"
    rm -f "$TARGET_FILE"
    if [ -f "$ALERTED_FILE" ]; then
      rm -f "$ALERTED_FILE"
      log "Caught up again."
      slack_alert "✅ Database replication recovered. The standby is up to date with the primary again."
    fi
  fi
fi

if [ ! -s "$TARGET_FILE" ]; then
  target=$(primary_position) || target=""
  echo "$target" > "$TARGET_FILE"
  [ -n "$target" ] || rm -f "$TARGET_FILE"
fi

behind=$((now - $(cat "$LAST_OK_FILE")))
[ "$behind" -ge "$ALERT_AFTER" ] || exit 0

last_alert=0
[ ! -s "$ALERTED_FILE" ] || last_alert=$(cat "$ALERTED_FILE")
[ $((now - last_alert)) -ge "$REPEAT_AFTER" ] || exit 0

# Only thread states and error numbers: MySQL's error text can quote row values,
# which may be client data.
status=$(db_exec \
  mysql --vertical -uroot -p"${MYSQL_ROOT_PASSWORD}" -e "SHOW REPLICA STATUS" 2>/dev/null \
  | awk '$1 ~ /^(Replica_IO_Running|Replica_SQL_Running|Last_IO_Errno|Last_SQL_Errno):$/ {printf "%s%s ", $1, $2}') || true
disk=$(df --output=pcent "$ROOT" | tail -n 1 | tr -d ' ')

log "Not caught up for ${behind}s. Status: ${status:-no answer}. Disk ${disk} used."
slack_alert "🚨 The standby's database has not caught up with the primary for $((behind / 60)) minutes, so a failover now would serve outdated data. Standby disk: ${disk} used. Replication status: ${status:-no answer from the standby database}"
echo "$now" > "$ALERTED_FILE"
