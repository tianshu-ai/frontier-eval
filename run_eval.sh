#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PYTHONPATH="${SCRIPT_DIR}${PYTHONPATH:+:$PYTHONPATH}"

MODEL="${MODEL:-ali/deepseek-v4.1-flash-1017}"
# Default 1: the model server handles one stream well and degrades badly
# on two. Measured on schemelike-metacircular-eval with seppia/qwen4-35b-a3b:
#   concurrent=1  46 turns, 3.87M in-tokens, 15m -> reward 1.0
#   concurrent=2   7 turns, 0.29M in-tokens,  6m -> reward 0.0
# The short run ended its stream after 7 turns, which looks like the
# upstream cutting the connection rather than the model finishing. Raise
# this only after checking that the host can serve N streams. Also note
# each concurrent trial takes its own frontier-eval-N user.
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
