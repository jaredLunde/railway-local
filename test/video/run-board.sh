#!/bin/zsh
# One filmed board run: thread film from the harness's own browser, panel films from the watcher.
#   test/video/run-board.sh <name> <report.json> <shots glob prefix or -> <watch args or -> <harness.ts> [args…]
# Holds the T3 lock, waits for other T3 harnesses to end, backs up the screenshots the run will replace into
# docs/shots/_prev/, keeps the report that was there as test/.tmp/video/<name>.before.json, starts
# test/video/panel-watch.ts for the length of the run and stops it afterwards. Log: test/.tmp/video/board-<name>.log
name=$1; report=$2; shots=$3; watch=$4; shift 4
cd "$(dirname "$0")/../.."
T=test/.tmp/video; log=$T/board-$name.log; NODE=(node --experimental-strip-types --disable-warning=ExperimentalWarning)
export RLOCAL_RAILDEV_ROOT=${RLOCAL_RAILDEV_ROOT:-$HOME/Code/monorepo}
until mkdir /tmp/t3-harness.lock 2>/dev/null; do sleep 30; done
# The watcher must not outlive the run: TERM, a few seconds for it to close its browser, then KILL, and its browser with it.
stopwatch() {
  [ -n "$wpid" ] || return 0
  local kids; kids=($(pgrep -P $wpid 2>/dev/null))
  kill $wpid 2>/dev/null
  for i in 1 2 3 4 5 6 7 8; do kill -0 $wpid 2>/dev/null || break; sleep 1; done
  kill -9 $wpid 2>/dev/null
  for kid in $kids; do kill -9 $kid 2>/dev/null; done
  pgrep -f "test/video/panel-watch.ts" >/dev/null && echo "watcher still running after the run: $(pgrep -f test/video/panel-watch.ts | tr '\n' ' ')" >> $log
  wpid=""
}
trap 'stopwatch; rmdir /tmp/t3-harness.lock 2>/dev/null' EXIT INT TERM
while pgrep -f "node.*test/(loops/|story/t3|harness/(no-iac-t3|template|review)|parallel/)" >/dev/null; do sleep 20; done
[ -f test/reports/$report ] && cp test/reports/$report $T/$name.before.json
if [ "$shots" != "-" ]; then mkdir -p docs/shots/_prev; cp -p docs/shots/${shots}*.png docs/shots/_prev/ 2>/dev/null; fi
wpid=""
if [ "$watch" != "-" ]; then
  T3_RECORD_LABEL=panel-$name $NODE test/video/panel-watch.ts --minutes 90 ${=watch} > $T/watch-$name.log 2>&1 &
  wpid=$!
  until grep -q "watching" $T/watch-$name.log 2>/dev/null || ! kill -0 $wpid 2>/dev/null; do sleep 2; done
fi
echo "started $(date -u +%H:%M:%S)" > $log
T3_RECORD_MAX_MB=${T3_RECORD_MAX_MB:-3000} $NODE "$@" >> $log 2>&1
code=$?
echo "exit $code at $(date -u +%H:%M:%S)" >> $log
sleep 8
stopwatch
exit $code
