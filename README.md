# tianshu-ai/frontier-eval

Harbor / [FrontierHarness](https://github.com/runta-ai/frontier-harness-eval) evaluation harness for **Tianshu (天枢) Agent**.

Runs Tianshu's native agent loop against isolated Docker task containers via Tianshu's `reverse-mcp` Local Bridge protocol, with full multi-trial concurrency, real-time streaming visibility in the Tianshu Web UI, and accurate token usage reporting back to Harbor.

## Architecture

```text
Harbor (harbor run -n 4)
  └─ tianshu_harbor_agent.py (BaseAgent adapter + aiohttp container bridge + slot locks)
       └─ tianshu_server_runner.mjs (WS client + reverse-mcp device c_<trial>)
            └─ Tianshu Server (http://localhost:3110, isolated `frontier-eval` tenant)
                 └─ tool calls (exec / exec_wait / read_file / write_file / edit_file)
                      └─ Harbor Docker Task Container
```

### Key Design Details

- **Isolated Evaluation Tenant**: Runs against a dedicated `frontier-eval` tenant with only `reverse-mcp` enabled (see `tenant-config.example.json`), keeping workspace/wiki/workboard plugins out of benchmark prompts.
- **Concurrent Slot Pool**: `tianshu_harbor_agent.py` acquires cross-process `fcntl` slot locks (`frontier-eval-1` .. `frontier-eval-8`) so parallel trials never collide on user sessions.
- **Per-Trial Device Isolation**: Each trial registers a unique bridge device ID (`c_<trialShortId>`) and filters WS events strictly by `sessionId`, preventing cross-trial container hijacking.
- **Async Long-Running Commands**: Shell commands exceeding 45s automatically yield a `job_id` polled via `exec_wait`, avoiding `reverse-mcp`'s 60s RPC timeout.
- **Graceful Cleanup**: `SIGTERM`/`SIGINT` triggers server-side session `abort` and bridge unregistration so interrupted trials do not leak tokens.

## Files

| File | Description |
|------|-------------|
| `tianshu_harbor_agent.py` | Harbor `BaseAgent` adapter, localhost `aiohttp` container bridge, and concurrent user slot pool |
| `tianshu_server_runner.mjs` | Primary runner connecting to Tianshu Server `/ws` with `reverse-mcp` tool registration and SQLite token aggregation |
| `tianshu_runner.mjs` | Legacy standalone runner invoking Tianshu's embedded `runAgentLoop` directly without a running server |
| `run_eval.sh` | Convenience wrapper around `harbor run` |
| `watch_eval.sh` | Progress monitor and optional `--auto-resume` watchdog |
| `abort_eval_sessions.mjs` | Emergency cleanup utility to abort and archive active `frontier-eval*` server sessions |
| `smoke_test.py` | End-to-end smoke test for the container bridge and runner outside Harbor |
| `tenant-config.example.json` | Minimal tenant plugin configuration for `frontier-eval` |

## Prerequisites

1. **Tianshu Server** running locally (default `http://localhost:3110`) with Node 22 bundled in Tianshu (or set `TIANSHU_NODE_BIN` and `TIANSHU_NODE_MODULES`).
2. **Docker** running locally.
3. **Harbor CLI** installed (e.g. via `uv tool install harbor`).
4. **Isolated `frontier-eval` tenant** created under `~/.tianshu/tenants/frontier-eval/`:
   - Copy `tenant-config.example.json` to `~/.tianshu/tenants/frontier-eval/config.json`.
   - Create `frontier-eval-1` .. `frontier-eval-8` users in `frontier-eval` (match `TIANSHU_EVAL_PARALLEL_USERS`).

## Usage

### Run Evaluation

```bash
MODEL="google/gemini-2.5-pro" \
CONCURRENCY=4 \
LIMIT=all \
TIANSHU_RUNNER_MODE=server \
TIANSHU_EVAL_PARALLEL_USERS=8 \
./run_eval.sh --job-name full-62
```

On macOS, wrap long runs with `caffeinate -is` so host sleep does not consume per-trial wall-clock budgets.

### Monitor / Auto-Resume

```bash
./watch_eval.sh <job_name>
./watch_eval.sh <job_name> --auto-resume
```

### Emergency Stop & Session Cleanup

```bash
pkill -TERM -f "harbor run"
pkill -TERM -f "tianshu_server_runner"
"${TIANSHU_NODE_BIN:-/Applications/Tianshu.app/Contents/MacOS/node}" ./abort_eval_sessions.mjs
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TIANSHU_SERVER_URL` | `http://localhost:3110` | Running Tianshu Server URL |
| `TIANSHU_RUNNER_MODE` | `server` | `server` (`tianshu_server_runner.mjs`) or `embedded` (`tianshu_runner.mjs`) |
| `TIANSHU_EVAL_TENANT` | `frontier-eval` | Tenant slug used for evaluation |
| `TIANSHU_EVAL_USER` | `frontier-eval` | Base username prefix for concurrent slot users |
| `TIANSHU_EVAL_PARALLEL_USERS` | `8` | Max concurrent user slots (`<user>-1` .. `<user>-N`) |
| `TIANSHU_NODE_BIN` | `/Applications/Tianshu.app/Contents/MacOS/node` | Path to Node 22 binary |
| `TIANSHU_NODE_MODULES` | `/Applications/Tianshu.app/Contents/Resources/resources/server/node_modules` | Path to Tianshu server `node_modules` |
