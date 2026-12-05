#!/bin/zsh
# Runs one T3 harness for filming, holding the T3 lock (/tmp/t3-harness.lock) and waiting for other loop,
# story and harness runs to end first.   test/video/run-locked.sh <log file> <harness.ts> [args…]
log=$1; shift
cd "$(dirname "$0")/../.."
waited=0
until mkdir /tmp/t3-harness.lock 2>/dev/null; do sleep 30; waited=$((waited + 30)); [ $waited -gt 3600 ] && { echo "lock never came free" > "$log"; exit 3; }; done
trap 'rmdir /tmp/t3-harness.lock 2>/dev/null' EXIT INT TERM
while pgrep -f "node.*test/(loops/|story/t3|harness/no-iac-t3|t3/)" >/dev/null; do sleep 20; waited=$((waited + 20)); [ $waited -gt 3600 ] && break; done
echo "started $(date -u +%H:%M:%S) after waiting ${waited}s" > "$log"
RLOCAL_RAILDEV_ROOT=${RLOCAL_RAILDEV_ROOT:-$HOME/Code/monorepo} node --experimental-strip-types --disable-warning=ExperimentalWarning "$@" >> "$log" 2>&1
code=$?
echo "exit $code at $(date -u +%H:%M:%S)" >> "$log"
exit $code
