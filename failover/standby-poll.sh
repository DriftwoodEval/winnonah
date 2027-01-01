#!/usr/bin/env bash
# standby-poll.sh - runs on STANDBY via cron every minute
#
# Reads state from Cloudflare Worker. Triggers failover.sh if state="failover",
# and checks that replication is keeping up if state="normal".
#
# Crontab:
#   * * * * * /bin/bash ~/winnonah/failover/standby-poll.sh >> ~/standby-poll.log 2>&1

set -euo pipefail

DIR="$(dirname "$0")"
ROOT="$(realpath "$DIR/..")"

source "$ROOT/.env"

FAILOVER_FLAG="/tmp/failover_active"
WORKER_URL="https://failover-monitor.${CF_WORKER_SUBDOMAIN}.workers.dev/state"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] standby-poll: $*"; }

response=$(curl -sf --max-time 10 \
    -H "X-Monitor-Secret: ${MONITOR_SECRET}" \
    "${WORKER_URL}" 2>/dev/null) || {
  log "Could not reach worker - skipping."
  exit 0
}

state=$(echo "${response}" | python3 -c \
  "import sys,json; print(json.load(sys.stdin)['state'])" 2>/dev/null || echo "unknown")
# The Slack message the worker already started for this incident, so
# failover.sh keeps editing it instead of posting a new one.
SLACK_TS=$(echo "${response}" | python3 -c \
  "import sys,json; print(json.load(sys.stdin).get('slackTs', ''))" 2>/dev/null || echo "")
SLACK_TEXT=$(echo "${response}" | python3 -c \
  "import sys,json; print(json.load(sys.stdin).get('slackText', ''))" 2>/dev/null || echo "")
# Why the worker declared the primary down (e.g. "no answer within 6s").
FAILOVER_REASON=$(echo "${response}" | python3 -c \
  "import sys,json; print(json.load(sys.stdin).get('reason', ''))" 2>/dev/null || echo "")
export SLACK_TS SLACK_TEXT FAILOVER_REASON
log "Worker state: ${state}"

case "${state}" in
  "failover")
    if [ -f "${FAILOVER_FLAG}" ]; then
      log "Flag exists - already ran failover."
      exit 0
    fi
    log "Triggering failover..."
    bash "$DIR/failover.sh"
    ;;
  "normal")
    bash "$DIR/check-replication.sh" || log "Replication check failed to run."
    ;;
  "failover_active")
    # The standby is live and not replicating. Forget the last check so the
    # next one starts fresh once failback is done.
    rm -rf /tmp/replication-check
    ;;
  *)
    log "Unknown state '${state}' - no action."
    ;;
esac
