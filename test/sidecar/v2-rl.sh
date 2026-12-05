#!/bin/sh
# rlocal against raildev from the v2 proof's checkout. Needs V2_CHECKOUT (a git checkout of the demo) and
# RAILDEV_TOKEN (never printed). Usage: v2-rl.sh <rlocal args…>
cd "$V2_CHECKOUT" || exit 1
export RLOCAL_RAILWAY_BIN="${RLOCAL_RAILWAY_BIN:-/Users/jaredlunde/.local/share/mise/installs/railway/5.77.1/railway}" RLOCAL_RAILDEV_TOKEN="$RAILDEV_TOKEN" NO_COLOR=1 RLOCAL_SANDBOX_TARGET=raildev
exec "$(dirname "$0")/../../bin/rlocal" "$@"
