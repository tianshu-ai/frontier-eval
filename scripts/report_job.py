#!/usr/bin/env python3
"""
Generate a markdown report from a Harbor job directory.

A benchmark run leaves its data spread across one result.json per trial
plus a job-level summary, and answering "what did the model do well and
what did it fail" means walking all of them. This reads the whole job and
writes one file: score, per-task outcome, failure reasons grouped by
cause, and per-task cost.

Usage:
    python3 scripts/report_job.py jobs/qwen4-full
    python3 scripts/report_job.py jobs/qwen4-full --out report.md
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path


def load(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def task_short(name: str | None) -> str:
    if not name:
        return "?"
    return name.split("/")[-1]


def classify_error(exception_text: str | None, trial: dict) -> str:
    """Group failures by what actually went wrong, not by exception class.

    The exception type alone is not useful: RuntimeError covers both a
    broken Docker image pull and a bug in the task. What matters to the
    reader is whether the model failed or the harness did.
    """
    text = (exception_text or "") + " " + json.dumps(trial.get("error") or "")
    low = text.lower()

    if "tls handshake timeout" in low or "failed to copy" in low or "pulling" in low:
        return "镜像拉取失败（网络）"
    if "agenttimeouterror" in low or "timed out after" in low:
        return "Agent 超时"
    if "compose command failed" in low:
        return "容器启动失败"
    if "importerror" in low or "modulenotfound" in low:
        return "环境依赖缺失"
    if "connection" in low and "refused" in low:
        return "服务连接失败"
    return "其他"


def read_agent_summary(trial_dir: Path) -> dict | None:
    p = trial_dir / "agent" / "tianshu-summary.json"
    return load(p) if p.exists() else None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("job_dir", help="Path to a job directory, e.g. jobs/qwen4-full")
    ap.add_argument("--out", help="Write the report here instead of stdout")
    args = ap.parse_args()

    job_dir = Path(args.job_dir)
    if not job_dir.is_dir():
        print(f"not a directory: {job_dir}", file=sys.stderr)
        return 2

    job = load(job_dir / "result.json")
    if not job:
        print(f"no result.json in {job_dir}", file=sys.stderr)
        return 2

    stats = job.get("stats", {})
    model = "?"
    trials: list[dict] = []

    for trial_dir in sorted(job_dir.iterdir()):
        if not trial_dir.is_dir():
            continue
        res = load(trial_dir / "result.json")
        if not res:
            continue
        cfg_agent = (res.get("config") or {}).get("agent") or {}
        model = cfg_agent.get("model_name") or model

        # Harbor stores the score two levels down; the top-level key is
        # absent on every trial, which is why a first pass read 0 scored.
        reward = None
        vr = (res.get("verifier_result") or {}).get("rewards") or {}
        if isinstance(vr.get("reward"), (int, float)):
            reward = float(vr["reward"])
        elif res.get("reward_valid") is False:
            reward = None

        summary = read_agent_summary(trial_dir) or {}
        runtime = (summary.get("durationMs") or 0) / 1000

        exc_file = trial_dir / "exception.txt"
        exc_text = exc_file.read_text(encoding="utf-8", errors="replace") if exc_file.exists() else ""
        if not exc_text:
            info = res.get("exception_info") or {}
            exc_text = str(info.get("exception_message") or info.get("exception_type") or "")

        trials.append(
            {
                "name": trial_dir.name,
                "task": task_short(res.get("task_name")),
                "reward": reward,
                "error": exc_text.strip() or None,
                "turns": summary.get("turns"),
                "tool_calls": summary.get("toolCallCount"),
                "input_tokens": (summary.get("usage") or {}).get("n_input_tokens"),
                "output_tokens": (summary.get("usage") or {}).get("n_output_tokens"),
                "runtime_sec": round(runtime, 1) if runtime else None,
                "res": res,
            }
        )

    total = job.get("n_total_trials") or stats.get("n_completed_trials") or len(trials)
    scored = [t for t in trials if t["reward"] is not None]
    passed = [t for t in scored if (t["reward"] or 0) >= 1.0]
    failed_reward = [t for t in scored if (t["reward"] or 0) < 1.0]
    errored = [t for t in trials if t["error"]]
    unscored = [t for t in trials if t["reward"] is None and not t["error"]]

    lines: list[str] = []
    w = lines.append

    w(f"# 评测报告 · {job_dir.name}")
    w("")
    w(f"- 生成时间：{datetime.now():%Y-%m-%d %H:%M}")
    w(f"- 模型：`{model}`")
    w(f"- 数据集：{next(iter((job.get('config') or {}).get('dataset', {})), '?') if isinstance((job.get('config') or {}).get('dataset'), dict) else 'frontier-harness-eval'}")
    w(f"- 开始：{job.get('started_at', '?')}")
    w(f"- 结束：{job.get('finished_at', '未结束')}")
    w("")

    w("## 总览")
    w("")
    w("| 指标 | 数值 |")
    w("|---|---|")
    w(f"| 任务总数 | {total} |")
    w(f"| 已评分 | {len(scored)} |")
    w(f"| **通过** | **{len(passed)}** |")
    w(f"| 未通过（0 分） | {len(failed_reward)} |")
    w(f"| 报错未评分 | {len(errored)} |")
    if unscored:
        w(f"| 未完成 | {len(unscored)} |")
    if scored:
        w(f"| **通过率** | **{len(passed) / len(scored) * 100:.1f}%** |")
    w("")

    if scored:
        w("## 得分分布")
        w("")
        buckets = Counter(round(float(t["reward"]), 2) for t in scored)
        w("| Reward | 数量 |")
        w("|---|---|")
        for k in sorted(buckets, reverse=True):
            w(f"| {k} | {buckets[k]} |")
        w("")

    if errored:
        w("## 失败原因")
        w("")
        groups: dict[str, list[dict]] = defaultdict(list)
        for t in errored:
            groups[classify_error(t["error"], t["res"])].append(t)
        w("| 原因 | 数量 | 任务 |")
        w("|---|---|---|")
        for cause, items in sorted(groups.items(), key=lambda kv: -len(kv[1])):
            names = ", ".join(f"`{i['task']}`" for i in items)
            w(f"| {cause} | {len(items)} | {names} |")
        w("")

    if failed_reward:
        w("## 未通过的任务（0 分）")
        w("")
        w("| 任务 | 轮数 | 工具调用 | 输入 token | 耗时 |")
        w("|---|---|---|---|---|")
        for t in sorted(failed_reward, key=lambda x: x["task"]):
            w(
                f"| `{t['task']}` | {t['turns'] or '-'} | {t['tool_calls'] or '-'} | "
                f"{(t['input_tokens'] or 0):,} | {t['runtime_sec'] or '-'}s |"
            )
        w("")

    if passed:
        w("## 通过的任务")
        w("")
        w("| 任务 | 轮数 | 工具调用 | 输入 token | 耗时 |")
        w("|---|---|---|---|---|")
        for t in sorted(passed, key=lambda x: x["task"]):
            w(
                f"| `{t['task']}` | {t['turns'] or '-'} | {t['tool_calls'] or '-'} | "
                f"{(t['input_tokens'] or 0):,} | {t['runtime_sec'] or '-'}s |"
            )
        w("")

    # Cost / effort summary — the difference between tasks is instructive.
    with_usage = [t for t in scored if t["input_tokens"]]
    if with_usage:
        tot_in = sum(t["input_tokens"] or 0 for t in with_usage)
        tot_out = sum(t["output_tokens"] or 0 for t in with_usage)
        avg_in = tot_in // len(with_usage)
        p = [t for t in with_usage if (t["reward"] or 0) >= 1.0]
        f = [t for t in with_usage if (t["reward"] or 0) < 1.0]
        w("## 消耗")
        w("")
        w("| 指标 | 通过 | 未通过 |")
        w("|---|---|---|")
        if p:
            w(
                f"| 平均输入 token | {sum(t['input_tokens'] or 0 for t in p) // len(p):,} | "
                f"{sum(t['input_tokens'] or 0 for t in f) // len(f) if f else 0:,} |"
            )
            w(
                f"| 平均轮数 | {sum(t['turns'] or 0 for t in p) / len(p):.1f} | "
                f"{sum(t['turns'] or 0 for t in f) / len(f) if f else 0:.1f} |"
            )
        w(f"| 总计输入 token | {tot_in:,} | |")
        w(f"| 总计输出 token | {tot_out:,} | |")
        w("")

    text = "\n".join(lines)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print(f"written: {args.out} ({len(text)} bytes)")
    else:
        print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
