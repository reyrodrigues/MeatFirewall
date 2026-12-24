#!/bin/sh
# meatfirewall-hook v1. Installed by MeatFirewall; edits are overwritten.
#
# usage: mf-hook <claude-code|antigravity>    (hook event JSON on stdin)
#
# Saves session starts and `gh pr create` or `glab mr create` events to <home>/inbox for the app to
# process. It decides nothing: the strict check lives in the app. It must never
# disturb the agent, so it always exits 0 and prints nothing ({} for Antigravity).

agent=${1:-claude-code}
tmp=

mf_main() {
  LC_ALL=C
  export LC_ALL
  PATH="${PATH:-/usr/bin:/bin}:/usr/bin:/bin"
  umask 077
  trap '' XFSZ

  payload=$(head -c 4194305)
  cat >/dev/null # drain, so the agent never sees a broken pipe
  [ -z "${MEATFIREWALL_REVIEW:-}" ] || return # the app itself started this agent, to write a brief

  case $agent in
    claude-code | antigravity) ;;
    *) return ;;
  esac
  [ ${#payload} -le 4194304 ] || return

  if printf '%s' "$payload" | grep -E -q '(gh([[:space:]]|\\[tn])+pr|glab([[:space:]]|\\[tn])+mr)([[:space:]]|\\[tn])+(create|new)'; then
    kind=p
    max=1000
  elif printf '%s' "$payload" | grep -E -q '"(hook_event_name|hookEventName)"[[:space:]]*:[[:space:]]*"SessionStart"'; then
    kind=s
    max=500
    [ ${#payload} -le 65536 ] || return
  else
    return
  fi

  dir=${0%/*}
  if [ -n "${MEATFIREWALL_HOME:-}" ]; then
    case "$MEATFIREWALL_HOME" in
      /*) home=$MEATFIREWALL_HOME ;;
      *) return ;;
    esac
  elif [ "${dir##*/}" = bin ]; then
    home=${dir%/*}
  elif [ -n "${HOME:-}" ]; then
    home=$HOME/.local/share/meatfirewall
  else
    return
  fi
  inbox=$home/inbox
  [ -d "$inbox" ] || mkdir -p "$inbox" || return
  [ ! -L "$inbox" ] || return
  set -- "$inbox/$kind".*.json
  [ $# -lt $max ] || return

  # Where it happened. Values containing quotes or backslashes are left out.
  cwd=
  m=$(printf '%s' "$payload" | grep -o -E '"cwd"[[:space:]]*:[[:space:]]*"[^"\\]*"' | head -n 1)
  if [ -z "$m" ]; then
    m=$(printf '%s' "$payload" | grep -o -E '"workspacePaths"[[:space:]]*:[[:space:]]*\[[[:space:]]*"[^"\\]*"' | head -n 1)
    m=${m#*\[}
  else
    m=${m#*:}
  fi
  if [ -n "$m" ]; then
    m=${m#*\"}
    cwd=${m%\"}
  fi

  branch=
  head=
  if [ $kind = p ] && [ -n "$cwd" ] && [ -d "$cwd" ]; then
    # Only search trusted system/package-manager paths so a repo-local ./git in PATH is never executed.
    git=$(PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" command -v git)
    # Without the developer tools, /usr/bin/git opens an install dialog.
    if [ "$git" = /usr/bin/git ] && [ -x /usr/bin/xcode-select ] && ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
      git=
    fi
    if [ -n "$git" ]; then
      branch=$("$git" -C "$cwd" symbolic-ref --quiet --short HEAD | sed 's/\\/\\\\/g; s/"/\\"/g')
      head=$("$git" -C "$cwd" rev-parse --verify --quiet HEAD)
    fi
  fi

  now=$(date +%s)
  tmp=$(mktemp "$inbox/.tmp.XXXXXXXX") || return
  # Through `cat`: when a builtin's write fails, bash flushes its buffer to the agent's stdout.
  if printf '{"payload":%s\n,"mf":1,"agent":"%s","at":%s000,"cwd":"%s","branch":"%s","head":"%s"}\n' \
    "$payload" "$agent" "$now" "$cwd" "$branch" "$head" | cat >"$tmp"; then
    mv -f "$tmp" "$inbox/$kind.$agent.$now.$$.${tmp##*.}.json"
  fi
}

mf_main >/dev/null 2>&1
# Left behind only when the write or the rename failed.
if [ -n "$tmp" ] && [ -f "$tmp" ]; then rm -f "$tmp" 2>/dev/null; fi
if [ "$agent" = antigravity ]; then printf '{}\n' 2>/dev/null; fi
exit 0
