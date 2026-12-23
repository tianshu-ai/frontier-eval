import asyncio
import json
import os
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

from harbor.models.agent.context import AgentContext
from tianshu_harbor_agent import TianshuAgent


@dataclass
class FakeExecResult:
    return_code: int
    stdout: str
    stderr: str


class LocalMockEnvironment:
    def __init__(self, workdir: Path):
        self.workdir = workdir

    async def exec(self, command: str, cwd: str | None = None, env=None, timeout_sec: int | None = 60, user=None):
        run_cwd = cwd or str(self.workdir)
        proc = await asyncio.create_subprocess_exec(
            "/bin/bash",
            "-lc",
            command,
            cwd=run_cwd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec or 60)
        except asyncio.TimeoutError:
            proc.kill()
            return FakeExecResult(124, "", "timeout")
        return FakeExecResult(proc.returncode or 0, out.decode("utf-8", "replace"), err.decode("utf-8", "replace"))


async def main():
    model = os.environ.get("SMOKE_MODEL")
    if not model:
        cfg = json.loads(Path("~/.tianshu/config.json").expanduser().read_text())
        model = cfg.get("models", {}).get("default")
    print(f"[smoke] Testing TianshuAgent with model: {model}")

    with tempfile.TemporaryDirectory(prefix="tianshu-smoke-env-") as env_dir, \
         tempfile.TemporaryDirectory(prefix="tianshu-smoke-logs-") as logs_dir:
        workdir = Path(env_dir)
        (workdir / "calc.py").write_text(
            "def add_evens(nums):\n    # BUG: currently sums odd numbers\n    return sum(n for n in nums if n % 2 == 1)\n"
        )
        (workdir / "test_calc.py").write_text(
            "from calc import add_evens\n"
            "assert add_evens([1, 2, 3, 4, 6]) == 12\n"
            "assert add_evens([1, 3, 5]) == 0\n"
            "print('ALL TESTS PASSED')\n"
        )

        env = LocalMockEnvironment(workdir)
        agent = TianshuAgent(logs_dir=Path(logs_dir), model_name=model)
        ctx = AgentContext()

        await agent.setup(env)
        await agent.run(
            instruction="Fix the bug in calc.py so that `python3 test_calc.py` passes. Verify by running the test, then call task_complete.",
            environment=env,
            context=ctx,
        )

        print("\n=== AgentContext ===")
        print(ctx.model_dump_json(indent=2))

        verify = subprocess.run(["python3", "test_calc.py"], cwd=workdir, capture_output=True, text=True)
        print("\n=== External Verifier ===")
        print("rc:", verify.returncode, "stdout:", verify.stdout.strip(), "stderr:", verify.stderr.strip())
        if verify.returncode != 0:
            print("=== Runner Log ===")
            log_file = Path(logs_dir) / "tianshu-runner.log"
            if log_file.exists():
                print(log_file.read_text()[-3000:])
            raise SystemExit(1)


if __name__ == "__main__":
    asyncio.run(main())
