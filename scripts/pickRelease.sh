#!/bin/bash
# The first job of release.yml: decides whether there is something to release, and
# writes the release's name and notes. Without a name, no other job runs.
#
#   scripts/pickRelease.sh NOW      # NOW is UTC, as in 2026-12-27-0415
set -euo pipefail
now=$1

say() { printf '%s\n' "$*" | tee -a "$GITHUB_STEP_SUMMARY"; }
die() { say "Nothing released: $*"; exit 1; }

[ "$GITHUB_REF" = refs/heads/main ] || die "only main is released, not $GITHUB_REF."
urgent=${REASON//[[:space:]]/}
if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then
  case "$PLANNED_WINDOW:${urgent:+urgent}" in
    true: | false:urgent) ;;
    *) die "a run by hand needs either planned-window or a reason, not both." ;;
  esac
fi

# When the current window began: the last of release.yml's times that has passed.
today=${now%-*}
window=$(date -u -d "$today 1 day ago" +%Y-%m-%d)-2215
for start in 0415 1015 1615 2215; do
  [[ "${now##*-}" < "$start" ]] || window=$today-$start
done

# The names sort by time.
previous=$(git tag --list 'release-*' | sort | tail -n 1)
if [ -n "$previous" ]; then
  since=$(git rev-parse "$previous^{commit}")
  if [ "$since" = "$GITHUB_SHA" ]; then
    say "Nothing to release: $previous is main's newest commit, $GITHUB_SHA."
    exit 0
  fi
  if [ -z "$urgent" ] && [[ ! "$previous" < "release-$window" ]]; then
    say "Nothing to release: the window that began at $window UTC already has $previous."
    exit 0
  fi
  follows="\`$previous\`, [what changed](https://github.com/$GITHUB_REPOSITORY/compare/$since...$GITHUB_SHA)"
  range=$since..$GITHUB_SHA
else
  since=$(git hash-object -t tree /dev/null) # The empty tree.
  follows="nothing, it is the first. This lists everything there is."
  range=$GITHUB_SHA
fi

subjects=$(git log --format=%s "$range")
tickets=$(grep -oE '\bHEY-[0-9]+' <<<"$subjects" | sort -uV | paste -sd, | sed 's/,/, /g' || true)
files=$(git diff --no-renames --name-status "$since" "$GITHUB_SHA" -- .env.schema src/database.ts k8s | sed -E 's/^(.)\t(.*)$/- \1 `\2`/')
notes="**Commit:** \`$GITHUB_SHA\`
**Follows:** $follows
${urgent:+**Urgent:** $REASON
}
### Tickets
${tickets:-None}

### Commits
$(sed 's/^/- /' <<<"$subjects")

### Settings, database and Kubernetes files
${files:-None changed}"

end=$(cat /proc/sys/kernel/random/uuid)
{
  echo "name=release-$now"
  echo "previous=$previous"
  printf 'notes<<%s\n%s\n%s\n' "$end" "$notes" "$end"
} >>"$GITHUB_OUTPUT"
say "Testing release-$now. It is released only if everything passes."
say ""
say "$notes"
