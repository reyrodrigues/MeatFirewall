#!/bin/sh
# Run once inside a new git worktree. Clones node_modules copy-on-write, so it costs almost no disk.
set -eu
top=$(git rev-parse --show-toplevel)
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
[ "$top" = "$main" ] && { echo "Run this in a worktree, not the main checkout." >&2; exit 1; }
for d in node_modules apps/desktop/node_modules packages/core/node_modules packages/shared/node_modules cloud/node_modules; do
  if [ -d "$main/$d" ] && [ ! -e "$top/$d" ]; then cp -cR "$main/$d" "$top/$d"; fi
done
echo "Ready: $top on $(git branch --show-current)"
