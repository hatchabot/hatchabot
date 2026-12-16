# shellcheck shell=bash
# The literal directory and complete file that link-cli.sh writes and uninstall.sh recognizes.
escape_for_quotes() { printf '%s' "$1" | LC_ALL=C sed 's/[\\$`"]/\\&/g'; }

bundle_launcher() { # command name, already escaped absolute directory
  printf '#!/usr/bin/env bash\n# Hatchabot (%s) — written by scripts/link-cli.sh\nexec "%s/.node/bin/node" "%s/bin/hatchabot.mjs" "$@"\n' "$1" "$2" "$2"
}

# Compare the entire file, including its final newline, before using its directory.
# Early writers put a known checkout into the same template without escaping it.
# A raw backslash before an ordinary character was literal inside double quotes.
recorded_launcher_dir() { # bundle|migration, file, known raw checkout
  local encoded dir literal
  [ -f "$2" ] || return 1
  if [ "$1" = migration ]; then
    encoded="$(LC_ALL=C sed -n '2s|^cd "\(/.*\)" && exec node_modules/\.bin/tsx src/cli\.ts "\$@"$|\1|p;2q' "$2")"
    [ -n "$encoded" ] || return 1
    printf '#!/usr/bin/env bash\ncd "%s" && exec node_modules/.bin/tsx src/cli.ts "$@"\n' "$encoded" | cmp -s - "$2" || return 1
  else
    encoded="$(LC_ALL=C sed -n '3s|^exec "\(/.*\)/\.node/bin/node" ".*$|\1|p;3q' "$2")"
    [ -n "$encoded" ] || return 1
    bundle_launcher hatchabot "$encoded" | cmp -s - "$2" ||
      bundle_launcher hbt "$encoded" | cmp -s - "$2" || return 1
  fi
  dir="$(printf '%s' "$encoded" | LC_ALL=C sed 's/\\\([\\$`"]\)/\1/g')" || return 1
  # Mask the four escapes that Bash interprets in double quotes. A remaining
  # quote, dollar or backtick makes an unknown shell word ambiguous. Never
  # evaluate it or probe it as a directory. The old writer can still be
  # identified by the exact template for its independently known destination.
  literal="$(printf '%s' "$encoded" | LC_ALL=C sed 's/\\[\\$`"]/x/g')" || return 1
  case "$literal" in
    *\"*|*\$*|*\`*|*\\)
      [ "$encoded" = "$3" ] || return 1
      printf '%s' "$3" ;;
    *) printf '%s' "$dir" ;;
  esac
}
