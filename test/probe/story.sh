#!/bin/sh
# Runs one door-B story thread (test/probe/s2.ts … s9.ts) under the raildev coordination rules
# (docs/DIRECTIVES.md, "Running on raildev"), filmed, and releases what it took the moment the run ends.
#
#   test/probe/story.sh <s2|s3|…|s9> <forks|single|local> <log file> [arguments for the story…]
# `local` (S8) runs on this machine's Docker and makes no sandbox: it takes the thread lock and no slot.
#
# A real T3 thread holds /tmp/t3-harness.lock with `thread` as the first line of its owner file; its
# sandboxes hold one functional slot: /tmp/raildev-slot-1 or -2 for a story that forks, -3 as well for a
# story with exactly one small sandbox. Both are taken together or not at all (nothing is held while
# waiting), /tmp/raildev-hold is honoured, and nothing is ever removed that this script did not make.
# The film goes to test/probe/film (2 frames a second); the script waits for the encoder and then
# removes that film's raw frames. STORY_SCRIPT names the story's script when it is not test/probe/<story>.ts
# (S1 on this harness: STORY_SCRIPT=test/probe/s1-door-b.ts … story.sh s1 single <log>). With STORY_TRY=1 it does not wait: it exits 75 when the lock or a slot is taken.
cd "$(dirname "$0")/../.." || exit 1
story="$1"; kind="$2"; log="$3"; shift 3
LOCK=/tmp/t3-harness.lock
if [ "$kind" = "local" ]; then slots=""; elif [ "$kind" = "forks" ]; then slots="/tmp/raildev-slot-1 /tmp/raildev-slot-2"; else slots="/tmp/raildev-slot-3 /tmp/raildev-slot-1 /tmp/raildev-slot-2"; fi
# The slot is taken here; the thread lock is taken by the story itself (test/probe/story.ts, STORY_THREAD_LOCK=1) just
# before its thread starts and released at its end, so a story's own staging does not hold it. A start is not tried
# while another holds the thread lock or /tmp/raildev-hold exists.
slot=""; waited=0
while [ -z "$slot" ]; do
  # STORY_STAGE_BEHIND_LOCK=1 (S6): the story's own staging may start while another holds the thread lock; its thread waits for it.
  if [ ! -e /tmp/raildev-hold ] && { [ ! -e "$LOCK" ] || [ -n "$STORY_STAGE_BEHIND_LOCK" ]; }; then
    if [ "$kind" = "local" ]; then slot="none"; fi
    for candidate in $slots; do
      if mkdir "$candidate" 2>/dev/null; then slot="$candidate"; break; fi
    done
  fi
  if [ -z "$slot" ] && [ -n "$STORY_TRY" ]; then exit 75; fi
  if [ -z "$slot" ]; then
    sleep 10; waited=$((waited + 10))
    if [ $((waited % 300)) -eq 0 ]; then echo "story.sh: still waiting for a free thread lock and a slot after ${waited}s" >&2; fi
  fi
done
release() { if [ "$slot" != "none" ]; then rm -f "$slot/owner"; rmdir "$slot" 2>/dev/null; fi; }
trap release EXIT
trap 'exit 130' INT TERM
[ "$slot" = "none" ] || printf 'story agent (test/probe): door-B story %s (%s): the sandboxes of one real T3 thread, small\npid %s, since %s\n' "$story" "$kind" "$$" "$(date -u +%H:%M:%SZ)" > "$slot/owner"
echo "story.sh: holding $slot after ${waited}s (the thread lock is taken by the story when its thread starts)" >&2
# STORY_MAIN: the main checkout, when this runs from a clean worktree pinned to a commit (a ledger run): the film is
# recorded there, and the report and the trace are copied there when the run ends.
film="${STORY_MAIN:-$PWD}/test/probe/film"
STORY_THREAD_LOCK=1 T3_RECORD=1 T3_RECORD_FPS=2 T3_RECORD_MAX_MB=250 T3_RECORD_DIR="$film" RLOCAL_RAILDEV_ROOT="${RLOCAL_RAILDEV_ROOT:-$HOME/Code/monorepo}" \
  node --experimental-strip-types --disable-warning=ExperimentalWarning --use-system-ca "${STORY_SCRIPT:-test/probe/$story.ts}" "$@" > "$log" 2>&1
code=$?
release; trap - EXIT
if [ -n "$STORY_MAIN" ] && [ "$STORY_MAIN" != "$PWD" ]; then
  cp "test/reports/$story-door-b.json" "$STORY_MAIN/test/reports/$story-door-b.json" 2>/dev/null
  cp "test/probe/runs/$story-door-b.mcp-trace.jsonl" "$STORY_MAIN/test/probe/runs/$story-door-b.mcp-trace.jsonl" 2>/dev/null
fi
# The film: encoded in the background when the browser closed. Wait for it, then drop its raw frames.
label=$(ls "$film/raw" 2>/dev/null | grep "^probe-$story-" | sort | tail -1)
if [ -n "$label" ]; then
  n=0
  while [ $n -lt 90 ]; do
    if [ -s "$film/$label.mp4" ] && ! pgrep -f "encode.swift $film/raw/$label" >/dev/null 2>&1; then break; fi
    sleep 5; n=$((n + 1))
  done
  if [ -s "$film/$label.mp4" ]; then rm -rf "$film/raw/$label"; echo "story.sh: film test/probe/film/$label.mp4 ($(du -h "$film/$label.mp4" | cut -f1))" >&2; else echo "story.sh: NO film for $label (raw frames kept in $film/raw/$label)" >&2; fi
fi
echo "story.sh: $story exited $code: $(grep -E 'checks passed in' "$log" | tail -1)" >&2
exit $code
