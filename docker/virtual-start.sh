#!/bin/sh
set -eu
if [ -z "${KICK_VIRTUAL_BROWSER_PATH:-}" ] && command -v chromium >/dev/null 2>&1; then
  KICK_VIRTUAL_BROWSER_PATH=$(command -v chromium)
  export KICK_VIRTUAL_BROWSER_PATH
fi
display_file=$(mktemp)
trap 'rm -f "$display_file"' EXIT
Xvfb -displayfd 3 -screen 0 1280x900x24 -nolisten tcp 3>"$display_file" &
display_server=$!
attempt=0
until read -r display <"$display_file"; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 50 ] || ! kill -0 "$display_server" 2>/dev/null; then
    echo "Virtual display did not start" >&2
    exit 1
  fi
  sleep 0.1
done
export DISPLAY=":$display"
rm -f "$display_file"
trap - EXIT
openbox >/tmp/kick-openbox.log 2>&1 &
exec node src/virtual.ts
