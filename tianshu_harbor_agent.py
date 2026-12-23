"""
Harbor BaseAgent adapter for Tianshu (天枢) Agent Harness.

Runs Tianshu's native `runAgentLoop` on the host (using Tianshu's bundled Node 22
runtime and `@tianshu-ai/tianshu` package) while routing all file & shell tool calls
into the isolated Harbor/Runta task container via a localhost aiohttp bridge.

Usage with Harbor:
  PYTHONPATH="$HOME/tianshu-frontier-harness" harbor run \
    -d frontier-harness-eval/frontier-harness-eval@v1.1.0 \
    --env runta \
    -a tianshu_harbor_agent:TianshuAgent \
    -m ali/deepseek-v4.1-flash-1017
"""

from __future__ import annotations

import asyncio
import fcntl
import json
import os
import tempfile
from pathlib import Path
from typing import Any

from aiohttp import web
from harbor.agents.base import BaseAgent
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

DEFAULT_NODE_BIN = os.environ.get(
    "TIANSHU_NODE_BIN",
    "/Applications/Tianshu.app/Contents/MacOS/node",
)
SERVER_RUNNER_SCRIPT = Path(__file__).resolve().parent / "tianshu_server_runner.mjs"
EMBEDDED_RUNNER_SCRIPT = Path(__file__).resolve().parent / "tianshu_runner.mjs"

# In-process + cross-process slot lease pool so concurrent trials never share the same
# frontier-eval-N user account (prevents session archiving / bridge device collisions).
_IN_USE_SLOTS: set[int] = set()
_SLOT_LOCK_DIR = Path.home() / ".tianshu" / "tenants" / "frontier-eval" / "slots"


async def _acquire_eval_slot(max_slots: int) -> tuple[int, Any]:
    _SLOT_LOCK_DIR.mkdir(parents=True, exist_ok=True)
    while True:
        for slot in range(1, max_slots + 1):
            if slot in _IN_USE_SLOTS:
                continue
            lock_path = _SLOT_LOCK_DIR / f"slot-{slot}.lock"
            fh = lock_path.open("a+")
            try:
                fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                fh.close()
                continue
            _IN_USE_SLOTS.add(slot)
            return slot, fh
        await asyncio.sleep(0.5)


def _release_eval_slot(slot: int | None, fh: Any) -> None:
    if slot is not None:
        _IN_USE_SLOTS.discard(slot)
    if fh is not None:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            fh.close()
        except OSError:
            pass


class TianshuAgent(BaseAgent):
    """Harbor adapter wrapping the real Tianshu Agent Harness (`runAgentLoop`)."""

    @staticmethod
    def name() -> str:
        return "tianshu"

    def version(self) -> str | None:
        pkg_json = Path(
            os.environ.get(
                "TIANSHU_PACKAGE_ROOT",
                "/Applications/Tianshu.app/Contents/Resources/resources/server/node_modules/@tianshu-ai/tianshu",
            )
        ) / "package.json"
        if pkg_json.exists():
            try:
                return json.loads(pkg_json.read_text(encoding="utf-8")).get("version")
            except Exception:
                pass
        return "0.5.0"

    async def setup(self, environment: BaseEnvironment) -> None:
        # Host-side runner needs no per-container npm install; verify container shell is responsive.
        res = await environment.exec("pwd && uname -a", timeout_sec=30)
        self.logger.info(
            "TianshuAgent setup verified container (rc=%s): %s",
            res.return_code,
            (res.stdout or "").strip().replace("\n", " | "),
        )

    async def _start_bridge(
        self, environment: BaseEnvironment
    ) -> tuple[web.AppRunner, str]:
        async def handle_exec(request: web.Request) -> web.Response:
            try:
                body = await request.json()
                command = str(body.get("command", ""))
                cwd = body.get("cwd") or None
                timeout_sec = int(body.get("timeout_sec") or 180)
                result = await environment.exec(
                    command=command,
                    cwd=cwd,
                    timeout_sec=timeout_sec,
                )
                return web.json_response(
                    {
                        "return_code": result.return_code,
                        "stdout": result.stdout or "",
                        "stderr": result.stderr or "",
                    }
                )
            except Exception as exc:
                self.logger.warning("Bridge exec error: %s", exc)
                return web.json_response(
                    {
                        "return_code": -1,
                        "stdout": "",
                        "stderr": f"Bridge exec exception: {exc}",
                    },
                    status=200,
                )

        app = web.Application(client_max_size=32 * 1024 * 1024)
        app.router.add_post("/exec", handle_exec)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        return runner, f"http://127.0.0.1:{port}"

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        bridge_runner, bridge_url = await self._start_bridge(environment)

        max_turns = int(
            self._model_connection_kwargs.get(
                "max_turns", os.environ.get("TIANSHU_EVAL_MAX_TURNS", "120")
            )
        )
        max_run_ms = int(
            self._model_connection_kwargs.get(
                "max_run_ms", os.environ.get("TIANSHU_EVAL_MAX_RUN_MS", str(30 * 60 * 1000))
            )
        )

        trial_name = (
            self.logs_dir.parent.name
            if self.logs_dir.name == "agent" and self.logs_dir.parent
            else self.logs_dir.name
        )
        tenant_id = str(
            self._model_connection_kwargs.get(
                "tenant_id", os.environ.get("TIANSHU_EVAL_TENANT", "frontier-eval")
            )
        )
        eval_user_base = str(
            self._model_connection_kwargs.get(
                "username", os.environ.get("TIANSHU_EVAL_USER", "frontier-eval")
            )
        )
        parallel_slots = int(
            self._model_connection_kwargs.get(
                "parallel_users", os.environ.get("TIANSHU_EVAL_PARALLEL_USERS", "8")
            )
        )
        leased_slot: int | None = None
        leased_fh: Any = None
        if parallel_slots > 1 and eval_user_base == "frontier-eval":
            leased_slot, leased_fh = await _acquire_eval_slot(parallel_slots)
            username = f"frontier-eval-{leased_slot}"
        else:
            username = eval_user_base

        runner_mode = str(
            self._model_connection_kwargs.get(
                "runner_mode", os.environ.get("TIANSHU_RUNNER_MODE", "server")
            )
        ).strip().lower()
        server_url = str(
            self._model_connection_kwargs.get(
                "server_url", os.environ.get("TIANSHU_SERVER_URL", "http://localhost:3110")
            )
        )
        runner_script = (
            EMBEDDED_RUNNER_SCRIPT if runner_mode == "embedded" else SERVER_RUNNER_SCRIPT
        )

        run_cfg: dict[str, Any] = {
            "instruction": instruction,
            "modelId": self.model_name,
            "bridgeUrl": bridge_url,
            "logsDir": str(self.logs_dir),
            "trialName": trial_name,
            "sessionTitle": f"[FrontierHarness] {trial_name}",
            "tenantId": tenant_id,
            "username": username,
            "serverUrl": server_url,
            "maxTurns": max_turns,
            "maxRunMs": max_run_ms,
            "baseUrlOverride": self._model_connection_kwargs.get("base_url")
            or os.environ.get("TIANSHU_EVAL_BASE_URL"),
            "apiKeyOverride": self._model_connection_kwargs.get("api_key")
            or os.environ.get("TIANSHU_EVAL_API_KEY"),
            "apiFormatOverride": self._model_connection_kwargs.get("api_format")
            or os.environ.get("TIANSHU_EVAL_API"),
        }

        cfg_fd, cfg_path = tempfile.mkstemp(prefix="tianshu-run-cfg-", suffix=".json")
        os.close(cfg_fd)
        Path(cfg_path).write_text(json.dumps(run_cfg, ensure_ascii=False), encoding="utf-8")

        runner_log_path = self.logs_dir / "tianshu-runner.log"
        proc: asyncio.subprocess.Process | None = None

        try:
            env = dict(os.environ)
            env.update(self._extra_env)

            with runner_log_path.open("wb") as log_file:
                proc = await asyncio.create_subprocess_exec(
                    DEFAULT_NODE_BIN,
                    str(runner_script),
                    cfg_path,
                    stdout=log_file,
                    stderr=asyncio.subprocess.STDOUT,
                    env=env,
                )
                rc = await proc.wait()
                self.logger.info("tianshu_runner exited with code %s", rc)
        except asyncio.CancelledError:
            if proc and proc.returncode is None:
                proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=5)
                except asyncio.TimeoutError:
                    proc.kill()
            raise
        finally:
            _release_eval_slot(leased_slot, leased_fh)
            await bridge_runner.cleanup()
            try:
                os.unlink(cfg_path)
            except OSError:
                pass
            self._populate_context_from_summary(context)

    def _populate_context_from_summary(self, context: AgentContext) -> None:
        summary_path = self.logs_dir / "tianshu-summary.json"
        if not summary_path.exists():
            return
        try:
            data = json.loads(summary_path.read_text(encoding="utf-8"))
            usage = data.get("usage") or {}
            context.n_input_tokens = usage.get("n_input_tokens")
            context.n_cache_tokens = usage.get("n_cache_tokens")
            context.n_output_tokens = usage.get("n_output_tokens")
            context.cost_usd = usage.get("cost_usd")
            context.metadata = {
                "harness": "tianshu",
                "tenant_id": data.get("tenantId"),
                "username": data.get("username"),
                "user_id": data.get("userId"),
                "session_id": data.get("sessionId"),
                "model_id": data.get("modelId"),
                "status": data.get("status"),
                "reason": data.get("reason"),
                "turns": data.get("turns"),
                "tool_calls": data.get("toolCallCount"),
                "duration_ms": data.get("durationMs"),
                "summary": data.get("summary"),
            }
        except Exception as exc:
            self.logger.warning("Failed parsing tianshu-summary.json: %s", exc)
