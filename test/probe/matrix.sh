#!/bin/sh
# Runs probe threads one after another, each under the thread lock for its own length only
# (docs/DIRECTIVES.md "Running on raildev").
#   test/probe/matrix.sh <log dir> "<model> <condition> <round> <label> [server]" …
# Set FILM=<label> to film that one run (2 frames a second, at most 250 MB of raw frames, into test/probe/film).
cd "$(dirname "$0")/../.." || exit 1
logs="$1"; shift
for spec in "$@"; do
  set -- $spec
  model="$1"; condition="$2"; round="$3"; label="$4"; server="${5:-probe}"
  if [ "$FILM" = "$label" ]; then record="T3_RECORD=1 T3_RECORD_FPS=2 T3_RECORD_MAX_MB=250 T3_RECORD_DIR=$PWD/test/probe/film"; else record="T3_RECORD=0"; fi
  env $record RLOCAL_RAILDEV_ROOT="$HOME/Code/monorepo" test/probe/locked.sh exclusive "S1 probe thread $label, about 15 min" \
    node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca test/probe/s1.ts --model "$model" --condition "$condition" --round "$round" --label "$label" --server "$server" > "$logs/run-$label.log" 2>&1
  echo "DONE $label: $(grep -E 'checks passed in' "$logs/run-$label.log" | tail -1)"
done
