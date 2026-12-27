#!/bin/bash
# `pnpm run ci`: what CI's `test` job runs, and what agents run on a commit
# before they push it. The tests go through Déjà vu, which leaves out those that
# passed on this commit before. See "Déjà vu" in AGENTS.md.
set -euo pipefail

# Déjà vu sees only what is committed, so the packages have to match the lockfile.
corepack pnpm install --frozen-lockfile
node --run typecheck

# On main, or for a release, every test runs, whatever was recorded.
if [ -n "${GITHUB_ACTIONS:-}" ] && [ "${GITHUB_EVENT_NAME:-}" != pull_request ]; then
  exec node --run test
fi
exec scripts/dejavu run --suite test -- node --test "test/*.test.ts" # The same as in dejavu.json.
