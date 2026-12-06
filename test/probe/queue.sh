#!/bin/sh
# Runs the first of the given stories that can start now, and waits (holding nothing) while none can.
#   test/probe/queue.sh <log dir> <story>:<forks|single>[:<most live sandboxes>] …
# A story that forks starts only while at most that many sandboxes (default 2) are live in the fixture's
# environment, everyone's counted: raildev's stacker has 16 GB. Exits with the story's own exit code.
cd "$(dirname "$0")/../.." || exit 1
logs="$1"; shift
export RLOCAL_RAILDEV_ROOT="${RLOCAL_RAILDEV_ROOT:-$HOME/Code/monorepo}"
while :; do
  for spec in "$@"; do
    story=$(echo "$spec" | cut -d: -f1); kind=$(echo "$spec" | cut -d: -f2); most=$(echo "$spec" | cut -d: -f3); most="${most:-2}"
    if [ "$kind" = "forks" ]; then
      live=$(node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/probe/room.ts 2>/dev/null) || continue
      [ "$live" -le "$most" ] || continue
    fi
    STORY_TRY=1 test/probe/story.sh "$story" "$kind" "$logs/$story-$(date -u +%H%M).log"
    code=$?
    if [ $code -ne 75 ]; then echo "queue.sh: ran $story (exit $code)"; exit $code; fi
  done
  sleep 15
done
