#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PYTHONPATH="${SCRIPT_DIR}${PYTHONPATH:+:$PYTHONPATH}"

MODEL="${MODEL:-ali/deepseek-v4.1-flash-1017}"
CONCURRENCY="${CONCURRENCY:-1}"
LIMIT="${LIMIT:-1}"
ATTEMPTS="${ATTEMPTS:-1}"
DATASET="${DATASET:-frontier-harness-eval/frontier-harness-eval@v1.1.0}"
ENV_NAME="${ENV_NAME:-docker}"
EXTRA_ARGS=("$@")

export TIANSHU_EVAL_TENANT="${TIANSHU_EVAL_TENANT:-frontier-eval}"
export TIANSHU_EVAL_USER="${TIANSHU_EVAL_USER:-frontier-eval}"

echo "=== Running Tianshu on FrontierHarness ==="
echo "  Tenant/User : $TIANSHU_EVAL_TENANT / $TIANSHU_EVAL_USER"
echo "  Dataset     : $DATASET"
echo "  Environment : $ENV_NAME"
echo "  Model       : $MODEL"
echo "  Limit/Conc  : limit=$LIMIT, n-concurrent=$CONCURRENCY, k=$ATTEMPTS"

CMD=(
  harbor run
  -d "$DATASET"
  --env "$ENV_NAME"
  -a "tianshu_harbor_agent:TianshuAgent"
  -m "$MODEL"
  -n "$CONCURRENCY"
  -k "$ATTEMPTS"
)

if [[ "$LIMIT" != "all" && -n "$LIMIT" ]]; then
  CMD+=(-l "$LIMIT")
fi

if [[ ${#EXTRA_ARGS[@]} -gt 0 ]]; then
  CMD+=("${EXTRA_ARGS[@]}")
fi

exec "${CMD[@]}"
