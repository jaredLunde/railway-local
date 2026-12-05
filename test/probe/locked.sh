#!/bin/sh
# Runs one command under the raildev coordination rules (docs/DIRECTIVES.md, "Running on raildev")
# and releases what it took when the command ends. Never removes a lock it does not hold.
#
#   locked.sh exclusive <why> <command…>   real T3 threads: /tmp/t3-harness.lock, with an owner
#                                          file whose first line is `thread` (functional runs may
#                                          then run beside it; commit 12fe275)
#   locked.sh slot <why> <command…>        functional runs: /tmp/raildev-slot-1 or -2, taken only
#                                          while the exclusive lock is free
mode="$1"; why="$2"; shift 2
EXCLUSIVE=/tmp/t3-harness.lock
held=""
waited=0
while [ -z "$held" ]; do
  if [ "$mode" = "exclusive" ]; then
    if mkdir "$EXCLUSIVE" 2>/dev/null; then held="$EXCLUSIVE"; fi
  elif [ ! -d "$EXCLUSIVE" ]; then
    for slot in /tmp/raildev-slot-1 /tmp/raildev-slot-2; do
      if mkdir "$slot" 2>/dev/null; then held="$slot"; break; fi
    done
  fi
  if [ -z "$held" ]; then
    sleep 5
    waited=$((waited + 5))
    if [ $((waited % 300)) -eq 0 ]; then echo "locked.sh: still waiting ($mode) after ${waited}s" >&2; fi
  fi
done
trap 'rm -f "$held/owner"; rmdir "$held" 2>/dev/null' EXIT
trap 'exit 130' INT TERM
if [ "$mode" = "exclusive" ]; then echo thread > "$held/owner"; else : > "$held/owner"; fi
printf 'probe agent (test/probe): %s\npid %s, since %s\n' "$why" "$$" "$(date -u +%H:%M:%SZ)" >> "$held/owner"
echo "locked.sh: holding $held after ${waited}s" >&2
"$@"
