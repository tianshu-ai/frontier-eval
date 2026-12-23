#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_URL="${TIANSHU_SERVER_URL:-http://localhost:3110}"
NODE_BIN="${TIANSHU_NODE_BIN:-/Applications/Tianshu.app/Contents/MacOS/node}"
if [ -n "${1:-}" ]; then
  JOB_NAME="$1"
else
  JOB_NAME="$(ls -1t "$SCRIPT_DIR/jobs" 2>/dev/null | head -n 1 || true)"
fi
AUTO_RESUME="${2:-}"
if [ -z "$JOB_NAME" ]; then
  echo "Usage: $0 <job_name> [--auto-resume]"
  exit 1
fi
JOB_DIR="$SCRIPT_DIR/jobs/$JOB_NAME"
TOTAL_EXPECTED="${TOTAL_EXPECTED:-62}"

if [ ! -d "$JOB_DIR" ]; then
  echo "STATE=ERROR reason=job_dir_not_found path=$JOB_DIR"
  exit 1
fi

HARBOR_PIDS=$(pgrep -f "harbor (run|jobs resume).*${JOB_NAME}" || true)
RUNNER_CNT=$({ pgrep -f "tianshu_server_runner.mjs" || true; } | wc -l | tr -d ' ')
CONTAINER_CNT=$(docker ps -q 2>/dev/null | wc -l | tr -d ' ')
SERVER_OK=$(curl -s -o /dev/null -w "%{http_code}" "${SERVER_URL}/" 2>/dev/null || echo "000")

# Compute trial stats via python3 for accuracy
python3 - "$JOB_DIR" "$TOTAL_EXPECTED" << 'PY'
import json, os, sys, time
from pathlib import Path

job_dir = Path(sys.argv[1])
expected = int(sys.argv[2])

done = passed = failed = errored = 0
live = []
recent_done = []

for d in sorted(job_dir.iterdir()):
    if not d.is_dir():
        continue
    name = d.name
    reward_file = d / "verifier" / "reward.txt"
    result_file = d / "result.json"
    summary_file = d / "agent" / "tianshu-summary.json"
    log_file = d / "agent" / "tianshu-runner.log"

    if reward_file.exists():
        raw = reward_file.read_text(encoding="utf-8", errors="ignore").strip()
        try:
            val = float(raw)
        except Exception:
            val = 0.0
        done += 1
        if val >= 0.999:
            passed += 1
        else:
            failed += 1
        elapsed = "?"
        tools = "?"
        user = "?"
        if summary_file.exists():
            try:
                s = json.loads(summary_file.read_text(encoding="utf-8"))
                elapsed = f"{round(s.get('durationMs', 0)/1000)}s"
                tools = str(s.get("toolCallCount", "?"))
                user = s.get("username", "?")
            except Exception:
                pass
        mtime = reward_file.stat().st_mtime
        recent_done.append((mtime, name, val, elapsed, tools, user))
    elif result_file.exists():
        # Trial finished with an exception (no verifier reward)
        done += 1
        errored += 1
        err_type = "unknown"
        try:
            rj = json.loads(result_file.read_text(encoding="utf-8"))
            exc = rj.get("exception_info") or {}
            err_type = exc.get("exception_type") or "no_reward"
        except Exception:
            pass
        recent_done.append((result_file.stat().st_mtime, name, f"ERR:{err_type}", "?", "?", "?"))
    else:
        age = "?"
        last_line = "(pulling/starting)"
        if log_file.exists():
            age_s = int(time.time() - log_file.stat().st_mtime)
            age = f"{age_s}s_ago"
            lines = [ln.strip() for ln in log_file.read_text(encoding="utf-8", errors="ignore").splitlines() if ln.strip()]
            if lines:
                last_line = lines[-1][:110]
        live.append((name, age, last_line))

recent_done.sort(reverse=True)
print(f"PROGRESS: done={done}/{expected} pass={passed} fail={failed} err={errored} live={len(live)}")
print("RECENT_DONE:")
for _, name, val, elapsed, tools, user in recent_done[:8]:
    print(f"  - {name}: reward={val} elapsed={elapsed} tools={tools} user={user}")
print("LIVE_TRIALS:")
for name, age, last_line in live:
    print(f"  - {name} (log_updated={age}): {last_line}")
PY

DONE_CNT=$(python3 -c "
from pathlib import Path
job = Path('$JOB_DIR')
c = sum(1 for d in job.iterdir() if d.is_dir() and ((d/'verifier'/'reward.txt').exists() or (d/'result.json').exists()))
print(c)
")

JOB_RESULT_EXISTS="no"
[ -f "$JOB_DIR/result.json" ] && JOB_RESULT_EXISTS="yes"

echo "ENV: server_http=$SERVER_OK harbor_pids='${HARBOR_PIDS//$'\n'/ }' runners=$RUNNER_CNT containers=$CONTAINER_CNT job_result=$JOB_RESULT_EXISTS"

if [ -n "$HARBOR_PIDS" ]; then
  echo "STATE=RUNNING"
  exit 0
fi

if [ "$DONE_CNT" -ge "$TOTAL_EXPECTED" ] && [ "$JOB_RESULT_EXISTS" = "yes" ]; then
  echo "STATE=ALL_DONE"
  exit 0
fi

echo "STATE=STOPPED_INCOMPLETE done=$DONE_CNT/$TOTAL_EXPECTED"

if [ "$AUTO_RESUME" = "--auto-resume" ]; then
  echo "ACTION=AUTO_RESUMING"
  pkill -f "tianshu_server_runner.mjs" 2>/dev/null || true
  sleep 1
  pkill -9 -f "tianshu_server_runner.mjs" 2>/dev/null || true
  for c in $(docker ps -aq --filter "name=__env-main"); do
    docker rm -f "$c" >/dev/null 2>&1 || true
  done
  "$NODE_BIN" "$SCRIPT_DIR/abort_eval_sessions.mjs" >/dev/null 2>&1 || true

  cd "$SCRIPT_DIR"
  nohup env \
    PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH" \
    PYTHONPATH="$SCRIPT_DIR" \
    TIANSHU_EVAL_TENANT="${TIANSHU_EVAL_TENANT:-frontier-eval}" \
    TIANSHU_EVAL_USER="${TIANSHU_EVAL_USER:-frontier-eval}" \
    TIANSHU_RUNNER_MODE=server \
    TIANSHU_SERVER_URL="$SERVER_URL" \
    TIANSHU_EVAL_PARALLEL_USERS="${TIANSHU_EVAL_PARALLEL_USERS:-8}" \
    harbor jobs resume -p "$JOB_DIR" \
    >> "$SCRIPT_DIR/logs/${JOB_NAME}.resume.log" 2>&1 < /dev/null &
  NEW_PID=$!
  sleep 2
  echo "RESUMED_PID=$NEW_PID"
  ps -p "$NEW_PID" -o pid,command || true
fi
