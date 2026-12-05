#!/bin/sh
# Runs a shell command (or, with "rlocal" first, an rlocal command) inside the proof sandbox.
S=/private/tmp/claude-501/-Users-jaredlunde-Code/426e6152-0908-47c4-ba62-2d0dd3dfb6e5/scratchpad
cd $S/proof/demo || exit 1
export RLOCAL_RAILWAY_BIN=/Users/jaredlunde/.local/share/mise/installs/railway/5.77.1/railway RLOCAL_INSTANCE=sidecar RLOCAL_RAILDEV_TOKEN="$(cat $S/pw/.token)" NO_COLOR=1
if [ "$1" = "rlocal" ]; then shift; exec /Users/jaredlunde/Code/railway-local/bin/rlocal sandbox exec --target raildev --instance sidecar "$@"; fi
exec /Users/jaredlunde/Code/railway-local/bin/rlocal sandbox sh --target raildev "$@"
