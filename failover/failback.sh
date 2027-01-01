#!/usr/bin/env bash
# failback.sh - run manually on PRIMARY after it has recovered
#
# Usage: failover/failback.sh [--discard-primary-data]
#
# Replaces the primary's database with the standby's. Refuses to run if the
# primary holds changes the standby never received, unless
# --discard-primary-data is given.

set -euo pipefail

DISCARD_PRIMARY_DATA=false
case "${1:-}" in
  "") ;;
  --discard-primary-data) DISCARD_PRIMARY_DATA=true ;;
  *)
    echo "Usage: $0 [--discard-primary-data]" >&2
    exit 1
    ;;
esac

DIR="$(dirname "$0")"
ROOT="$(realpath "$DIR/..")"

source "$ROOT/.env"

PRIMARY_COMPOSE="docker compose -f $ROOT/docker-compose.yaml -f $ROOT/docker-compose.primary.yaml --env-file $ROOT/.env"
STANDBY_COMPOSE="docker compose -f ~/winnonah/docker-compose.yaml -f ~/winnonah/docker-compose.standby.yaml --env-file ~/winnonah/.env"

log()   { echo "[$(date '+%H:%M:%S')] FAILBACK: $*"; }
source "$DIR/slack.sh"
source "$DIR/health.sh"

# Without this, a failure partway through exits with `set -e` and no other
# indication of what happened or where, as if the script had just stopped.
#
# The trap calls a function rather than inlining these steps, and passes
# $?/$LINENO/$BASH_COMMAND in as arguments, because referencing them from
# separate statements inside the trap body (rather than in one single
# expansion) makes bash report the wrong line for a command that spans
# multiple physical lines: $LINENO drifts to the end of that command, or
# further, instead of staying on the line where it started.
on_error() {
  local status="$1" line="$2" command="$3"
  log "FAILED (exit ${status}) at line ${line}: ${command}"
  local msg="🚨 Failback script failed at line ${line} (exit ${status}): \`${command:0:500}\`. Check the primary manually before retrying."
  slack "$msg"
  slack_alert "$msg"
}
trap 'on_error "$?" "${LINENO}" "${BASH_COMMAND}"' ERR

log "=== FAILBACK STARTING ==="
slack "Failback initiated. Syncing primary from standby before swapping traffic."

# Check standby's free space before changing anything. A full disk there makes
# MySQL pause its writes, so the dump in step 2 would hang with no output.
# The home directory holds the dump's backup copy, Docker's directory holds the
# database that step 6 reloads, and /tmp (which can be a separate in-memory
# filesystem) holds the dump that step 6 copies over.
log "Checking free space on standby..."
LOW_SPACE=$(ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  "bash -s" << 'REMOTE'
set -euo pipefail
check_space() {
  local path="$1" needed_mb="$2" free_mb
  free_mb=$(df --output=avail -BM "$path" | tail -n 1 | tr -dc '0-9')
  if [ "$free_mb" -lt "$needed_mb" ]; then
    echo "${path} has ${free_mb} MB free, needs ${needed_mb} MB."
  fi
}
docker_dir=$(docker info --format '{{.DockerRootDir}}')
check_space "$HOME" 10240
check_space "$docker_dir" 10240
check_space /tmp 2048
REMOTE
)
if [ -n "$LOW_SPACE" ]; then
  log "Not enough free space on standby:"
  echo "$LOW_SPACE"
  msg="Failback aborted before changing anything. Not enough free space on standby: ${LOW_SPACE//$'\n'/ } Run \`docker image prune\` on standby, then retry."
  slack "$msg"
  slack_alert "$msg"
  exit 1
fi

# 0. Kill standby's STONITH loop first. It retries stopping and removing
# primary's containers every 15s until it succeeds, with no awareness that
# failback is starting, so if primary becomes reachable while STONITH is still
# running it will tear down the services we're about to bring up.
log "Stopping standby's STONITH loop..."
ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  'if [ -f /tmp/stonith.pid ]; then kill "$(cat /tmp/stonith.pid)" 2>/dev/null; rm -f /tmp/stonith.pid; fi' \
  || log "Could not reach standby to stop STONITH, continuing."

# 1. Start primary driftwood-db, redis, and the monitoring stack
# Like caddy, these have no profile and are normally always-on, but STONITH
# (failover.sh) stops and removes every primary container, so bring them back
# up here.
#
# This `up` may print Compose WARN lines about "winnonah_default" or
# "winnonah_winnonah_db-data" not matching the compose file. Those are
# leftover network/volume objects from before the default network was pinned
# to winnonah-net and the db volume was made external (see the `networks:`
# block in docker-compose.yaml and `volumes:` in docker-compose.primary.yaml).
# Compose leaves them untouched and uses the correctly named resources
# instead, so the warning itself is harmless noise, not a failure. Do NOT
# `docker network rm`/`docker volume rm` them though: a container can still
# be attached to one by its old ID even with the name unused, and removing it
# breaks that container ("network <id> not found" on its next start).
log "Starting primary driftwood-db, redis, loki, promtail, and grafana..."
if ! ${PRIMARY_COMPOSE} up -d --wait driftwood-db redis loki promtail grafana; then
  log "Primary MySQL did not become healthy. Fix it first."
  slack "Failback aborted. Primary MySQL not healthy."
  slack_alert "Failback aborted. Primary MySQL not healthy."
  exit 1
fi
log "Primary MySQL OK."

# 1b. Refuse to overwrite changes that exist only on the primary. Replication can
# stop long before a failover, which leaves the standby serving old data. Every
# transaction has a GTID, so the ones the standby lacks are exactly what the
# restore below would destroy.
primary_query() {
  docker exec -i driftwood-db mysql -N -r -uroot -p"${MYSQL_ROOT_PASSWORD}" 2>/dev/null <<< "$1"
}
standby_query() {
  ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
    "docker exec -i driftwood-db mysql -N -r -uroot -p'${MYSQL_ROOT_PASSWORD}' 2>/dev/null" <<< "$1"
}
log "Checking that standby has all of primary's changes..."
PRIMARY_GTIDS=$(primary_query "SELECT @@global.gtid_executed")
MISSING_GTIDS=$(standby_query "SELECT GTID_SUBTRACT('${PRIMARY_GTIDS}', @@global.gtid_executed)")
if [ -n "$MISSING_GTIDS" ]; then
  # A GTID set looks like "uuid:1-5:9,uuid:3": add up the sizes of its ranges.
  missing_count=$(tr -d '[:space:]' <<< "$MISSING_GTIDS" | tr ',:' '\n\n' \
    | awk -F- '/^[0-9]+(-[0-9]+)?$/ {n += (NF == 2 ? $2 - $1 : 0) + 1} END {printf "%d", n}')
  newest_sql="SELECT MAX(createdAt) FROM \`${MYSQL_DATABASE}\`.emr_audit_log"
  primary_newest=$(primary_query "$newest_sql") || primary_newest="unknown"
  standby_newest=$(standby_query "$newest_sql") || standby_newest="unknown"
  log "Primary has ${missing_count} transactions that standby never received."
  log "Newest audit entry (UTC): primary ${primary_newest}, standby ${standby_newest}."
  if [ "$DISCARD_PRIMARY_DATA" = true ]; then
    log "Continuing because of --discard-primary-data."
    slack "⚠️ Discarding ${missing_count} transactions that exist only on the primary (--discard-primary-data)."
  else
    log "Stopping: failback would erase them. Nothing was overwritten."
    log "If they are safe to lose, rerun with --discard-primary-data. Otherwise see 'If failback refuses to run' in the failover docs."
    msg="Failback aborted. Primary has ${missing_count} transactions that standby never received, and failback would erase them. Nothing was overwritten, and standby is still serving."
    slack "$msg"
    slack_alert "$msg"
    exit 1
  fi
fi

# 2. Dump standby (the source of truth right now) and load it onto primary,
# replacing primary's data wholesale instead of catching primary up via live
# GTID replication. Seconds_Behind_Source is not a trustworthy "caught up"
# signal right after START REPLICA: it can read 0 before the IO thread has
# even connected to the source, and the old wait loop's first check ran with
# no prior sleep, so it could pass instantly, before anything had actually
# replicated, and traffic got cut back to a primary still holding its stale
# pre-failover data. A dump-and-restore has no such false-positive.
#
# The same dump is also kept as a timestamped backup on standby itself
# (~/winnonah/backups/failback), since it's about to be overwritten by
# mysql-replication-init.sh re-seeding standby as primary's replica in
# step 6, and standby is otherwise the only copy of its own pre-failback
# state.
log "Dumping standby database (${STANDBY_TAILSCALE_IP})..."
# MYSQL_ROOT_PASSWORD is passed explicitly since the remote shell won't have
# it, then read back inside the heredoc's own bash -s process (see the same
# pattern and reasoning in mysql-replication-init.sh).
ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  "MYSQL_ROOT_PASSWORD=${MYSQL_ROOT_PASSWORD} bash -s" > /tmp/standby_dump.sql << 'REMOTE'
set -euo pipefail
BACKUP_DIR="$HOME/winnonah/backups/failback"
mkdir -p "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/standby_$(date +%Y%m%d_%H%M%S).sql"

docker exec driftwood-db mysqldump \
  -uroot -p"${MYSQL_ROOT_PASSWORD}" \
  --all-databases \
  --single-transaction \
  --source-data=2 \
  --flush-logs \
  --routines \
  --triggers \
  --events \
  --hex-blob \
  --set-gtid-purged=ON \
  | tee "$BACKUP_FILE"

# Keep only the 5 most recent failback backups.
ls -1t "$BACKUP_DIR"/standby_*.sql | tail -n +6 | xargs -r rm -f
REMOTE
log "Dump complete: $(du -sh /tmp/standby_dump.sql | cut -f1)"
slack "Standby dumped and backed up on standby. Restoring onto primary..."

log "Restoring primary from standby's dump..."
docker exec driftwood-db mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" \
  -e "STOP REPLICA; RESET REPLICA ALL;
      SET GLOBAL read_only=OFF; SET GLOBAL super_read_only=OFF;"

# The GTID reset runs in the same stream as the load so nothing can add a
# transaction between them: the dump sets GTID_PURGED, which fails if the
# primary's executed GTID set is not empty. --binary-mode lets mysql accept
# NUL bytes, which the dump contains in some mysql system tables.
RESTORE_LOG=/tmp/standby_restore.log
if ! { echo "RESET BINARY LOGS AND GTIDS;"; cat /tmp/standby_dump.sql; } \
  | docker exec -i driftwood-db mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" --binary-mode \
    > "$RESTORE_LOG" 2>&1; then
  restore_error=$(grep -a "ERROR" "$RESTORE_LOG" | head -3 | cut -c1-300)
  log "Restore failed: ${restore_error}"
  msg="🚨 Failback restore onto primary failed: \`${restore_error}\`. Primary data is incomplete. Standby is untouched. Full output: ${RESTORE_LOG} on primary."
  slack "$msg"
  slack_alert "$msg"
  exit 1
fi
log "Primary restored from standby."
slack "Primary restored from standby's data."

# 3. Stop standby cloudflared and its active web slot
# Deploy.sh can leave either winnonah-a or winnonah-b running on standby
# (a rolling deploy may have happened while standby was serving), so find
# whichever one is actually up rather than assuming winnonah-a.
#
# The remote loop's own exit status is discarded with `; exit 0`: when
# neither slot is running, the last command inside the loop is a failed `[`
# test, which would otherwise make the ssh call itself fail and, under this
# script's `set -e`, kill failback silently right here with no Slack alert
# and no indication of why.
STANDBY_SLOT=$(ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  'for s in winnonah-a winnonah-b; do
     [ "$(docker inspect -f "{{.State.Running}}" "$s" 2>/dev/null)" = "true" ] && echo "$s" && break
   done; exit 0')
STANDBY_SLOT="${STANDBY_SLOT:-winnonah-a}"

log "Stopping standby services (web slot: ${STANDBY_SLOT})..."
ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  "${STANDBY_COMPOSE} --profile active_only stop cloudflared ${STANDBY_SLOT} winnonah-python kimai"
slack "Standby web app, tunnel, python jobs and kimai stopped. The site is down until the primary is up."

# 3b. Pull kimai's data dir back from standby. It's the source of truth for
# anything uploaded while standby was live, the same way the DB dump above is.
# The regular cron sync (sync-kimai-data.sh) only runs primary -> standby, so
# without this pull primary would come back up serving stale attachments.
log "Pulling kimai data/plugins from standby..."
# -rlt, not -a: a non-root receiver can't set owner/group/perms on these dirs
# (see sync-kimai-data.sh for the required ownership). -u keeps any file that
# is newer on primary, so a standby that never received primary's files can't
# overwrite them with older copies.
rsync -rltuz --omit-dir-times -e "ssh -i ${STANDBY_SSH_KEY_PATH} -o LogLevel=quiet" \
  "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}:~/winnonah/kimai/data/" "$ROOT/kimai/data/"
rsync -rltuz --omit-dir-times -e "ssh -i ${STANDBY_SSH_KEY_PATH} -o LogLevel=quiet" \
  "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}:~/winnonah/kimai/plugins/" "$ROOT/kimai/plugins/"
slack "Kimai files copied from standby. Starting primary web app and tunnel..."

# 4. Start primary caddy, cloudflared, and winnonah-a
# caddy has no profile so it's normally always-on, but STONITH (failover.sh)
# stops and removes it along with everything else, so start it back up
# explicitly here. Primary was fully torn down, so there's no existing web slot
# to preserve - winnonah-a is always the right one to start.
log "Starting primary caddy, cloudflared, winnonah-a, and kimai..."
${PRIMARY_COMPOSE} up -d caddy cloudflared winnonah-a kimai

# `up -d` only means the containers started. Confirm the apps answer before
# claiming the primary is live. A failed probe alerts but does not abort: the
# standby is already stopped, so finishing the remaining steps is still right.
degraded=()
log "Waiting for primary winnonah-a to pass /api/health (timeout 60s)..."
if wait_for_health "http://winnonah-a:3000/api/health"; then
  slack "Primary winnonah-a is serving."
else
  degraded+=("winnonah-a")
  slack "⚠️ Primary winnonah-a did not pass /api/health within 60s."
fi

# Kimai answers with a redirect to its login page, which curl -f accepts.
log "Waiting for primary kimai to answer (timeout 60s)..."
if wait_for_health "http://kimai:8001/" 30 "clock.driftwoodeval.com"; then
  slack "Primary kimai is serving."
else
  degraded+=("kimai")
  slack "⚠️ Primary kimai did not answer within 60s."
fi

if [ "${#degraded[@]}" -gt 0 ]; then
  slack_alert "⚠️ Failback: ${degraded[*]} on primary not responding. The site may be down or partly down - check primary now."
fi

# 5. Start primary python jobs
log "Starting primary python jobs..."
${PRIMARY_COMPOSE} up -d winnonah-python

# 6. Re-establish primary -> standby replication
log "Disconnecting primary replica channel..."
docker exec driftwood-db mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" \
  -e "STOP REPLICA; RESET REPLICA ALL;"

log "Re-seeding standby as replica..."
bash "$DIR/mysql-replication-init.sh"
slack "Python jobs and replication (primary -> standby) restored."

# 7. Clear flags and ack to Worker
log "Clearing failover flags..."
ssh -o LogLevel=quiet -i "${STANDBY_SSH_KEY_PATH}" "${STANDBY_SSH_USER}@${STANDBY_TAILSCALE_IP}" \
  "rm -f /tmp/failover_active"

curl -sf -X POST \
  -H "X-Monitor-Secret: ${MONITOR_SECRET}" \
  -H "Content-Type: application/json" \
  -d '{"event":"failback_complete"}' \
  "https://failover-monitor.${CF_WORKER_SUBDOMAIN}.workers.dev/ack" \
  || log "Could not ack to worker."

# 8. Re-enable watchtower
log "Re-enabling watchtower..."
${PRIMARY_COMPOSE} up -d watchtower

# 9. Email notification (Slack already covered each step above)
docker exec winnonah-python uv run failover_notify.py failback \
  || log "Could not send failback email, non-fatal."

log "=== FAILBACK COMPLETE ==="
if [ "${#degraded[@]}" -eq 0 ]; then
  slack "Failback complete. Primary is serving emr.driftwoodeval.com. System normal."
else
  slack "Failback finished with problems: ${degraded[*]} not responding. Check the primary before relying on it."
fi
