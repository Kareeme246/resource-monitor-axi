#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

step() {
  local name="$1"
  shift
  printf '\n==> %s\n' "$name"
  if ! "$@"; then
    printf '\nverify: %s failed\n' "$name" >&2
    exit 1
  fi
}

biome_clean() {
  pnpm exec biome ci --error-on-warnings .
  local summary
  summary="$(pnpm exec biome ci --colors=off --reporter=summary . 2>&1 || true)"
  if grep -qE 'Found [0-9]+ info' <<<"$summary"; then
    pnpm exec biome ci --diagnostic-level=info .
    echo "biome reported info diagnostics; fix them" >&2
    return 1
  fi
}

step "guardrails" node scripts/guardrails.mjs
step "biome" biome_clean
step "typecheck" pnpm exec tsc -p .
step "knip" pnpm exec knip
step "tests" pnpm test
printf '\nverify: all checks passed\n'
