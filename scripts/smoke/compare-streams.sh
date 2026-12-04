#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
driver="$root/harness/scripts/smoke"
mkdir -p results

compose() {
  local revision=$1
  shift
  local port=18080
  if [[ "$revision" == after ]]; then port=18081; fi
  BENCH_REVISION="$revision" BENCH_PORT="$port" docker compose \
    --project-name "benchmark-$revision" --project-directory "$root/$revision" \
    -f "$root/$revision/docker-compose.advisor.yml" -f "$root/$revision/docker-compose.ci.yml" \
    -f "$driver/benchmark.compose.yml" "$@"
}

[[ "$(git -C before rev-parse HEAD)" == "$BEFORE_SHA" ]]
[[ "$(git -C after rev-parse HEAD)" == "$AFTER_SHA" ]]
for revision in before after; do
  compose "$revision" build agent web
done
compose before pull postgres fake-anthropic
for revision in before after; do
  compose "$revision" up -d --no-build --pull never --wait --wait-timeout 300 web
  compose "$revision" exec -T agent node -e \
    "if (process.env.ANTHROPIC_BASE_URL !== 'http://fake-anthropic:9999') process.exit(1)"
  compose "$revision" pause postgres agent fake-anthropic web
done

# Preserve the warmed processes and database while the other revision is running.
batch() {
  local revision=$1 label=$2 port=18080
  if [[ "$revision" == after ]]; then port=18081; fi
  compose "$revision" unpause postgres fake-anthropic agent web
  curl -fsS --retry 10 --retry-connrefused --max-time 5 "http://127.0.0.1:$port/api/ready" >/dev/null
  local file="results/$revision-$label.json"
  # A stream failure belongs in the result. Keep all later rounds and validate
  # that this batch recorded every attempt before proceeding.
  BASE_URL="http://127.0.0.1:$port" LOAD_CONCURRENCY=20 node "$driver/load.mjs" >"$file" || {
    node -e 'const r = require("./" + process.argv[1]); if (r.attempts !== 20 || !r.failures) process.exit(1)' "$file"
  }
  compose "$revision" pause postgres agent fake-anthropic web
}

for revision in before after; do batch "$revision" warmup; done
for round in 1 2 3 4 5; do
  order=(before after)
  if (( round % 2 == 0 )); then order=(after before); fi
  for revision in "${order[@]}"; do
    batch "$revision" "$round"
    printf '%s %s\n' "$round" "$revision" >>results/order.txt
  done
done

. /etc/os-release
export BENCH_OS="$PRETTY_NAME" BENCH_CPUS="$(nproc)" BENCH_RAM_KIB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
node "$driver/report-streams.mjs" | tee results/report.md
cat results/report.md >>"$GITHUB_STEP_SUMMARY"
