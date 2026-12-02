#!/bin/sh
# Export scan: run before making a snapshot of a private repo public.
#
#   sh scripts/scan-export.sh <denylist-file>     (or ORQ_SCAN_DENYLIST=<file>)
#
# Scans every text file in the working tree (tracked and untracked, minus
# .gitignore'd) and, once there are commits, every line of `git log --all -p`
# plus commit messages, case-insensitively, for:
#   - the denylist: private hostnames, client and device names, account and
#     team IDs, home paths, personal addresses. It is read from a file kept
#     OUTSIDE this repository (one term per line, # comments), because a
#     public list of private names would itself leak them. Without it the
#     scan refuses to run rather than pass.
#   - secret patterns (below), always.
# Commit author/committer headers are not scanned (the author address is the
# public GitHub noreply address).
#
# Allow-list (path + term, in ALLOW below; anything else is a finding):
#   - "second-brain": the generic name of the note convention, on the Memory
#     page (src/web.ts) and in README.md only. Not the name of anyone's repo.
#   - "atlas": a common word. Flag every hit, review it, and allow it here only
#     where it is not a device name. Currently no hit is allowed.
# Exit status: 0 with zero findings, 1 with findings, 2 on usage errors.
set -eu
cd "$(dirname "$0")/.."

DENY=${1:-${ORQ_SCAN_DENYLIST:-}}
if [ -z "$DENY" ] || [ ! -r "$DENY" ]; then
  echo "usage: sh scripts/scan-export.sh <denylist-file> (kept outside this repo)" >&2
  exit 2
fi

if ! git rev-parse --is-inside-work-tree > /dev/null 2>&1; then
  echo "not a git repository: run git init first" >&2
  exit 2
fi

# "<path> <term>" per line; the scanner's own documentation and patterns are
# allowed in this file only.
ALLOW='README.md second-brain
src/web.ts second-brain
scripts/scan-export.sh second-brain
scripts/scan-export.sh atlas
scripts/scan-export.sh -----BEGIN
scripts/scan-export.sh (^|[^a-z0-9])sk-'

SECRETS='-----BEGIN
(^|[^a-z0-9])sk-
akia[0-9a-z]{4,}
eyj[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}
re_[a-z0-9]{20,}'

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# One stream per source, each line "path<TAB>line<TAB>text".
git ls-files -z --cached --others --exclude-standard | xargs -0 grep -Il '' 2>/dev/null |
  while IFS= read -r f; do
    awk -v p="$f" '{ print p "\t" FNR "\t" $0 }' "$f"
    printf '%s\t0\t%s\n' "$f" "$f" # the path itself
  done > "$tmp/tree"
: > "$tmp/history"
if git rev-parse -q --verify HEAD > /dev/null 2>&1; then
  git log --all -p --format='commit %H%n%B' --no-color |
    awk '/^commit [0-9a-f]+$/ { p = "(message " substr($2, 1, 12) ")" }
         /^diff --git / { p = $4; sub(/^b\//, "", p) }
         { print "history:" p "\t" NR "\t" $0 }' > "$tmp/history"
fi

allowed() { # path term
  want=${1#history:}
  echo "$ALLOW" | while IFS=' ' read -r ap at; do
    if [ "$ap" = "$want" ] && [ "$at" = "$2" ]; then echo yes; fi
  done | grep -q yes
}

check() { # mode(F|E) term
  for src in tree history; do
    grep -i"$1" -- "$2" "$tmp/$src" 2>/dev/null | while IFS="$(printf '\t')" read -r path line text; do
      if allowed "$path" "$2"; then
        printf 'allowed\t%s:%s\t[%s]\n' "$path" "$line" "$2" >> "$tmp/allowed"
      else
        printf '%s:%s\t[%s]\t%s\n' "$path" "$line" "$2" "$(printf '%s' "$text" | cut -c1-160)" >> "$tmp/findings"
      fi
    done || true
  done
}

: > "$tmp/findings"
: > "$tmp/allowed"
n=0
while IFS= read -r term || [ -n "$term" ]; do
  case $term in '' | '#'*) continue ;; esac
  check F "$term"
  n=$((n + 1))
done < "$DENY"
echo "$SECRETS" | while IFS= read -r re; do check E "$re"; done

files=$(cut -f1 "$tmp/tree" | sort -u | wc -l | tr -d ' ')
hist=$(wc -l < "$tmp/history" | tr -d ' ')
if [ "$files" -eq 0 ]; then
  echo "no files scanned" >&2
  exit 2
fi
echo "scanned: $files files, $hist history lines; $n denylist terms, 5 secret patterns"
if [ -s "$tmp/allowed" ]; then
  echo "allow-listed:"
  sort -u "$tmp/allowed" | sed 's/^/  /'
fi
if [ -s "$tmp/findings" ]; then
  echo "FINDINGS: $(wc -l < "$tmp/findings" | tr -d ' ')"
  sort -u "$tmp/findings"
  exit 1
fi
echo "findings: 0"
