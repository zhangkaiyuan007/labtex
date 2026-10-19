#!/usr/bin/env bash
# `npm run ci` (ARCH §2.1, §9.1, §11 WP10):
#
#   typecheck    tsc -b over shared, server, web, e2e and the tool configs
#   test         vitest: shared, server (incl. core integration), web (happy-dom)
#   worker       cargo test -p labtex-worker
#   build        build:web — vite build + precompress (.br / .zst / .gz)
#   budget       bundle budgets on the .br sizes, actual values printed: entry JS ≤ 120 KB, entry CSS ≤ 70 KB,
#                editor chunk ≤ 300 KB, PDF chunk without the pdf.js worker ≤ 180 KB (packages/server/src/cli/bundle-budget.ts);
#                a feature line is its static closure, its own directory's lazy chunks and the libraries it loads
#                lazily, except that CodeMirror the PDF feature loads lazily (once an editor exists) counts as editor
#                weight; no chunk of the PDF line may contain @codemirror/*; every chunk must be in the build, except
#                with --harness-only
#   e2e-fake     every Playwright spec with the in-process fake runner, including the @latency regressions
#                (their `[latency]` lines are the numbers to watch over time)
#   e2e-worker   e2e/smoke.spec.ts again with the Rust worker (fake engine)
#
# The web app is built once; both e2e steps serve that build (LABTEX_E2E_SKIP_BUILD).
#
# Options:
#   --only a,b       run only these steps (in the order above)
#   --skip a,b       run all steps but these
#   --harness-only   before integration: e2e runs only the harness checks, not the @integration specs, and the
#                    budget step accepts a feature chunk that nothing imports yet
#   --grep <re>      e2e: passed to playwright --grep
#   -h, --help
# Environment:
#   LABTEX_WEB_DIST     build into this directory instead of packages/web/dist (a machine shared with others)
#   LABTEX_E2E_PORT     core's port in e2e (default 4310; `auto` = a free one), with LABTEX_E2E_DIR,
#   LABTEX_E2E_DIR,     LABTEX_E2E_WORKER_BIN: see e2e/harness/env.ts
#   LABTEX_E2E_WORKER_BIN
#   LABTEX_E2E_OUTPUT   playwright --output (test artifacts) instead of ./test-results
#   CARGO_NET_OFFLINE   defaults to true: dependencies are locked and fetched beforehand (`cargo fetch`)
set -euo pipefail
cd "$(dirname "$0")/.."

ALL_STEPS=(typecheck test worker build budget e2e-fake e2e-worker)
only=''
skip=''
harness_only=0
grep_args=()

usage() { sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --only) only="${2:?--only needs a list}"; shift 2 ;;
    --skip) skip="${2:?--skip needs a list}"; shift 2 ;;
    --harness-only) harness_only=1; shift ;;
    --grep) grep_args=(--grep "${2:?--grep needs a pattern}"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ci.sh: unknown argument $1" >&2; usage >&2; exit 2 ;;
  esac
done

in_list() { [[ ",$2," == *",$1,"* ]]; }
for s in ${only//,/ } ${skip//,/ }; do
  in_list "$s" "$(IFS=,; echo "${ALL_STEPS[*]}")" || { echo "ci.sh: unknown step $s (steps: ${ALL_STEPS[*]})" >&2; exit 2; }
done
wanted() {
  if [ -n "$only" ]; then in_list "$1" "$only"; else ! in_list "$1" "$skip"; fi
}

export CARGO_NET_OFFLINE="${CARGO_NET_OFFLINE:-true}"
DIST="${LABTEX_WEB_DIST:-packages/web/dist}"
# Absolute, so playwright's webServer finds it. A separate assignment: `x="$(a)/$(b)" || …` takes the status of
# the last substitution, so a missing parent would slip through as "/<basename>", which build_web then empties.
dist_parent="$(cd "$(dirname "$DIST")" 2>/dev/null && pwd)" || { echo "ci.sh: the parent of $DIST does not exist" >&2; exit 2; }
DIST="$dist_parent/$(basename "$DIST")"

e2e_args=(--reporter=list)
budget_args=(--require-all)
[ "$harness_only" = 1 ] && e2e_args+=(--grep-invert @integration) && budget_args=()
[ -n "${LABTEX_E2E_OUTPUT:-}" ] && e2e_args+=(--output "$LABTEX_E2E_OUTPUT")
e2e_env=(LABTEX_E2E_SKIP_BUILD=1 "LABTEX_E2E_WEB_DIST=$DIST")

summary=()
run_step() {
  local name="$1"; shift
  wanted "$name" || return 0
  echo
  echo "==> $name"
  local start=$SECONDS
  if "$@"; then
    summary+=("ok    $name ($((SECONDS - start)) s)")
  else
    summary+=("FAIL  $name ($((SECONDS - start)) s)")
    echo; echo "ci: step '$name' failed"; printf '  %s\n' "${summary[@]}"
    exit 1
  fi
}

build_web() {
  if [ "$DIST" = "$PWD/packages/web/dist" ]; then
    npm run build:web
  else
    npx vite build packages/web --outDir "$DIST" --emptyOutDir && node scripts/precompress.mjs "$DIST"
  fi
}

run_step typecheck npm run typecheck
run_step test npm test
run_step worker npm run test:worker
run_step build build_web
run_step budget node packages/server/src/cli/bundle-budget.ts "$DIST" "${budget_args[@]}"
run_step e2e-fake env "${e2e_env[@]}" LABTEX_E2E_RUNNER=fake npx playwright test "${e2e_args[@]}" "${grep_args[@]}"
run_step e2e-worker env "${e2e_env[@]}" LABTEX_E2E_RUNNER=worker npx playwright test e2e/smoke.spec.ts "${e2e_args[@]}" "${grep_args[@]}"

echo
echo "ci: all steps passed"
printf '  %s\n' "${summary[@]}"
