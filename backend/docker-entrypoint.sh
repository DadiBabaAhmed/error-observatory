#!/bin/sh
# P2-03, container level (plan §5): the app's stdout and stderr are appended to
# /var/log/app/stderr.log, which Alloy tails as {source="backend", stream="stderr"}.
# This catches what the JSON logger cannot: crashes before it exists (bad config,
# unwritable LOG_FILE, import/syntax errors) and anything printed by Node itself.
# Errors after startup go to app.json through the logger, never to the console.
set -eu

STDERR_LOG="${STDERR_LOG:-$(dirname "${LOG_FILE:-/var/log/app/app.json}")/stderr.log}"

if ! touch "$STDERR_LOG" 2>/dev/null; then
  echo "docker-entrypoint: cannot write $STDERR_LOG (app-logs volume must be writable by uid $(id -u))" >&2
  exec "$@"
fi

exec "$@" >>"$STDERR_LOG" 2>&1
