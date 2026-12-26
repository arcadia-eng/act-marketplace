#!/bin/sh
unset BUN_OPTIONS BUN_INSPECT BUN_INSPECT_CONNECT_TO BUN_INSPECT_NOTIFY BUN_INSPECT_PRELOAD NODE_OPTIONS
for b in \
  "$(command -v bun 2>/dev/null)" \
  "$HOME/.bun/bin/bun" \
  /opt/homebrew/bin/bun \
  /usr/local/bin/bun
do
  if [ -n "$b" ] && [ -x "$b" ]; then exec "$b" --no-env-file --config=/dev/null --tsconfig-override=/dev/null "$@"; fi
done
echo "act: Bun not found. Install Bun from https://bun.sh." >&2
exit 127
