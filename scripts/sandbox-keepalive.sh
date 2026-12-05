#!/bin/sh
# Keeps the demo's Railway sandbox alive past its idle timeout.
#
# A sandbox is destroyed after at most 120 idle minutes, and HTTP traffic to
# its domains does not obviously count as activity. This sends the API's
# sandbox heartbeat, which resets the idle countdown, every 20 minutes, through
# the `railway` CLI you are logged in with. It runs until you stop it (Ctrl-C)
# or the sandbox is gone. Closing the laptop pauses it.
#
#   scripts/sandbox-keepalive.sh            # from the repo root
set -eu
cd "$(dirname "$0")/../demo"
state=.railway/local/sandbox.json
[ -f "$state" ] || { echo "No sandbox recorded. Run: ../bin/rlocal sandbox up" >&2; exit 1; }
id=$(sed -n 's/.*"id": *"\([^"]*\)".*/\1/p' "$state" | head -1)
environment=$(railway status --json | sed -n 's/.*"environmentId": *"\([^"]*\)".*/\1/p' | head -1)
[ -n "$environment" ] || environment=$(railway sandbox list --json | sed -n 's/.*"environmentId": *"\([^"]*\)".*/\1/p' | head -1)
echo "Keeping sandbox $id alive (heartbeat every 20 minutes). Ctrl-C to stop."
while :; do
  status=$(railway api 'mutation($id: String!, $environmentId: String!) { sandboxHeartbeat(id: $id, environmentId: $environmentId) { status } }' \
    --raw-var "id=$id" --raw-var "environmentId=$environment" 2>&1 | sed -n 's/.*"status": *"\([^"]*\)".*/\1/p' | head -1)
  echo "$(date '+%H:%M:%S')  ${status:-heartbeat failed}"
  [ "$status" = "RUNNING" ] || { echo "Sandbox is not running; stopping." >&2; exit 1; }
  sleep 1200
done
