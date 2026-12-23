#!/usr/bin/env node
/**
 * Tianshu Server Runner for Harbor / FrontierHarness.
 *
 * Connects directly to the running Tianshu 3110 Server over WebSocket (`/ws`):
 *   1. Authenticates as the isolated `frontier-eval` tenant + user via Tianshu's native session token.
 *   2. Archives any previous active session and opens a fresh clean `kind='user'` session so
 *      the user sees the live streaming run in real time on http://localhost:3110 (frontier-eval tenant).
 *   3. Registers the Docker task container's tools (`exec`, `exec_wait`, `read_file`, `write_file`, `edit_file`)
 *      via Tianshu's native `reverse-mcp` protocol over the same `/ws` socket.
 *      - Long-running commands (>45s) automatically yield a `job_id` so they never hit reverse-mcp's 60s RPC timeout.
 *   4. Sends a standard `prompt` frame to 3110 Server (`runPrompt` + `broadcastToUser`).
 *   5. Unregisters cleanly on completion (`reverse_mcp_unregister`) and writes `tianshu-summary.json`
 *      with real token/cost metrics from the `frontier-eval` SQLite database.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

const TIANSHU_NM =
  process.env.TIANSHU_NODE_MODULES ||
  "/Applications/Tianshu.app/Contents/Resources/resources/server/node_modules";
const TIANSHU_DIST = path.join(TIANSHU_NM, "@tianshu-ai/tianshu/packages/server/dist");

const { mintSession } = await import(path.join(TIANSHU_DIST, "core/auth/session.js"));
const { getTianshuHome } = await import(path.join(TIANSHU_DIST, "core/paths.js"));
const require = createRequire(import.meta.url);
const WebSocket = require(path.join(TIANSHU_NM, "ws"));

const cfgPath = process.argv[2];
if (!cfgPath || !fs.existsSync(cfgPath)) {
  console.error("Usage: node tianshu_server_runner.mjs <config.json>");
  process.exit(2);
}

const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
const {
  instruction,
  modelId,
  bridgeUrl,
  logsDir,
  trialName = "trial",
  sessionTitle: cfgSessionTitle,
  tenantId = process.env.TIANSHU_EVAL_TENANT || "frontier-eval",
  username = process.env.TIANSHU_EVAL_USER || "frontier-eval",
  serverUrl = process.env.TIANSHU_SERVER_URL || "http://localhost:3110",
  deviceId: cfgDeviceId = process.env.TIANSHU_BRIDGE_DEVICE_ID || "",
  maxRunMs = Number(process.env.TIANSHU_MAX_RUN_MS || 2_400_000),
} = cfg;

// Derive a trial-unique deviceId so a stale/orphaned session on the same user
// can NEVER hijack or collide with a new trial's Docker container bridge.
const trialSuffix = String(trialName)
  .split("__")
  .pop()
  .replace(/[^a-zA-Z0-9]+/g, "")
  .toLowerCase()
  .slice(-10) || crypto.randomBytes(4).toString("hex");
const deviceId = cfgDeviceId || `c_${trialSuffix}`;

if (tenantId === "default") {
  console.error("[tianshu-server-runner] Refusing to run benchmark against 'default' tenant.");
  process.exit(2);
}

fs.mkdirSync(logsDir, { recursive: true });
const tianshuHome = getTianshuHome();
const globalCfg = JSON.parse(fs.readFileSync(path.join(tianshuHome, "config.json"), "utf8"));
const sessionSecret = globalCfg?.auth?.sessionSecret;
if (!sessionSecret) {
  console.error("[tianshu-server-runner] Missing auth.sessionSecret in ~/.tianshu/config.json");
  process.exit(2);
}

// Resolve user id from auth.db
const authDb = new DatabaseSync(path.join(tianshuHome, "auth.db"), { readOnly: true });
const userRow = authDb
  .prepare("SELECT id, username, email FROM users WHERE username = ?")
  .get(username);
authDb.close();
if (!userRow) {
  console.error(`[tianshu-server-runner] User '${username}' not found in auth.db`);
  process.exit(2);
}

const token = mintSession(
  {
    sub: userRow.id,
    tenant: tenantId,
    email: userRow.email || `${username}@local`,
    name: userRow.username || username,
    provider: "local",
  },
  sessionSecret,
  12 * 3600,
);

const httpBase = serverUrl.replace(/\/+$/, "");
const wsBase = httpBase.replace(/^http/i, "ws") + "/ws";

// ─── Health check against 3110 Server ─────────────────────────────────────
{
  const r = await fetch(`${httpBase}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) {
    console.error(`[tianshu-server-runner] 3110 Server auth/health check failed: HTTP ${r.status}`);
    process.exit(2);
  }
  const me = await r.json();
  console.log(`[tianshu-server-runner] Connected identity: tenant=${me.tenantId} user=${me.userId} server=${httpBase}`);
}

// ─── Harbor Container Exec Bridge ─────────────────────────────────────────
function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function truncateText(text, maxBytes = 64_000) {
  if (!text) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const head = buf.subarray(0, Math.floor(maxBytes * 0.6)).toString("utf8");
  const tail = buf.subarray(buf.length - Math.floor(maxBytes * 0.35)).toString("utf8");
  return `${head}\n\n... [truncated ${buf.length - maxBytes} bytes] ...\n\n${tail}`;
}

async function harborExec(command, { cwd, timeoutSec = 300 } = {}) {
  const resp = await fetch(`${bridgeUrl}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, cwd: cwd || null, timeout_sec: timeoutSec }),
  });
  if (!resp.ok) {
    throw new Error(`Harbor bridge HTTP ${resp.status}: ${await resp.text()}`);
  }
  return await resp.json();
}

// Track async jobs that outlive a single reverse-mcp 45s window so we never hit the 60s RPC timeout.
const SYNC_SLICE_MS = 45_000;
let jobSeq = 0;
const asyncJobs = new Map(); // jobId -> { promise, startedAt, command, done, result, error }

async function waitForJob(job, sliceMs = SYNC_SLICE_MS) {
  if (job.done) {
    return job.error
      ? { isError: true, text: `exec error: ${job.error}` }
      : { isError: false, text: formatExecResult(job.result) };
  }
  const raced = await Promise.race([
    job.promise.then(() => "done"),
    new Promise((r) => setTimeout(() => r("slice"), sliceMs)),
  ]);
  if (raced === "done" || job.done) {
    asyncJobs.delete(job.id);
    return job.error
      ? { isError: true, text: `exec error: ${job.error}` }
      : { isError: false, text: formatExecResult(job.result) };
  }
  const elapsedSec = Math.round((Date.now() - job.startedAt) / 1000);
  return {
    isError: false,
    text: JSON.stringify({
      running: true,
      job_id: job.id,
      elapsed_sec: elapsedSec,
      command_preview: job.command.slice(0, 160),
      hint: `Command is still running in the container after ${elapsedSec}s. Call bridge_${deviceId}_exec_wait with {"job_id": "${job.id}"} to keep waiting for its output.`,
    }),
  };
}

function formatExecResult(res) {
  const parts = [];
  if (res.stdout) parts.push(`STDOUT:\n${truncateText(res.stdout)}`);
  if (res.stderr) parts.push(`STDERR:\n${truncateText(res.stderr)}`);
  parts.push(`EXIT_CODE: ${res.return_code}`);
  return parts.join("\n\n");
}

// ─── Reverse-MCP Container Tool Definitions ───────────────────────────────
const toolDefs = [
  {
    name: "exec",
    description:
      "Run a bash shell command inside the isolated Linux task container (not the host). " +
      "Commands finishing within 45s return stdout/stderr/exit_code directly; longer commands return running=true with a job_id so you can continue waiting via exec_wait.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute inside the container." },
        cwd: { type: "string", description: "Optional working directory inside the container." },
        timeout_sec: { type: "number", description: "Max execution time in seconds (default 300, max 600)." },
      },
      required: ["command"],
    },
  },
  {
    name: "exec_wait",
    description:
      "Wait up to 45s more for a still-running container command started by exec. Call repeatedly until it completes.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "The job_id returned by exec when running=true." },
      },
      required: ["job_id"],
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file inside the task container. Optionally pass 1-based line offset and limit.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path inside the container." },
        offset: { type: "number", description: "1-based start line number (optional)." },
        limit: { type: "number", description: "Max lines to return (optional, default 400)." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a UTF-8 file inside the task container. Parent directories are created automatically.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Destination file path inside the container." },
        content: { type: "string", description: "Full UTF-8 text content to write." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Apply one or more exact-text replacements in an existing file inside the task container. Each old_text must match uniquely unless replace_all is true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path inside the container." },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              old_text: { type: "string" },
              new_text: { type: "string" },
              replace_all: { type: "boolean" },
            },
            required: ["old_text", "new_text"],
          },
        },
      },
      required: ["path", "edits"],
    },
  },
];

let toolCallCount = 0;

async function handleToolCall(name, args = {}) {
  toolCallCount++;
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[tianshu-server-runner] ${ts} tool#${toolCallCount} ${name} ${JSON.stringify(args).slice(0, 140)}`);

  if (name === "exec") {
    const command = String(args.command ?? "");
    const cwd = args.cwd ? String(args.cwd) : undefined;
    const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 300, 1), 600);
    const id = `job_${++jobSeq}`;
    const job = {
      id,
      command,
      startedAt: Date.now(),
      done: false,
      result: null,
      error: null,
      promise: null,
    };
    job.promise = harborExec(command, { cwd, timeoutSec })
      .then((res) => {
        job.result = res;
        job.done = true;
      })
      .catch((err) => {
        job.error = err?.message || String(err);
        job.done = true;
      });
    asyncJobs.set(id, job);
    return await waitForJob(job, SYNC_SLICE_MS);
  }

  if (name === "exec_wait") {
    const id = String(args.job_id ?? "");
    const job = asyncJobs.get(id);
    if (!job) {
      return { isError: true, text: `Unknown or already completed job_id: ${id}` };
    }
    return await waitForJob(job, SYNC_SLICE_MS);
  }

  if (name === "read_file") {
    const filePath = String(args.path ?? "");
    const offset = args.offset ? Math.max(1, Number(args.offset)) : 1;
    const limit = args.limit ? Math.max(1, Number(args.limit)) : 400;
    const endLine = offset + limit - 1;
    const cmd = `if [ ! -e ${shQuote(filePath)} ]; then echo "FILE_NOT_FOUND" >&2; exit 2; fi; wc -l < ${shQuote(filePath)}; echo "---CONTENT---"; sed -n '${offset},${endLine}p' ${shQuote(filePath)}`;
    const res = await harborExec(cmd, { timeoutSec: 30 });
    if (res.return_code !== 0) {
      return { isError: true, text: res.stderr || res.stdout || `Failed to read ${filePath}` };
    }
    const marker = "---CONTENT---\n";
    const idx = res.stdout.indexOf(marker);
    const totalLines = idx >= 0 ? res.stdout.slice(0, idx).trim() : "?";
    const body = idx >= 0 ? res.stdout.slice(idx + marker.length) : res.stdout;
    return {
      isError: false,
      text: `File: ${filePath} (lines ${offset}..${endLine} of ${totalLines})\n${truncateText(body)}`,
    };
  }

  if (name === "write_file") {
    const filePath = String(args.path ?? "");
    const content = String(args.content ?? "");
    const b64 = Buffer.from(content, "utf8").toString("base64");
    const cmd = `mkdir -p "$(dirname ${shQuote(filePath)})" && printf '%s' ${shQuote(b64)} | (base64 -d 2>/dev/null || base64 -D) > ${shQuote(filePath)}`;
    const res = await harborExec(cmd, { timeoutSec: 30 });
    if (res.return_code !== 0) {
      return { isError: true, text: res.stderr || res.stdout || `Failed to write ${filePath}` };
    }
    return { isError: false, text: `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${filePath}` };
  }

  if (name === "edit_file") {
    const filePath = String(args.path ?? "");
    const edits = Array.isArray(args.edits) ? args.edits : [];
    if (!edits.length) return { isError: true, text: "edits array must be non-empty" };
    const readRes = await harborExec(`base64 < ${shQuote(filePath)}`, { timeoutSec: 30 });
    if (readRes.return_code !== 0) {
      return { isError: true, text: `Cannot read ${filePath}: ${readRes.stderr || readRes.stdout}` };
    }
    let text = Buffer.from((readRes.stdout || "").replace(/\s+/g, ""), "base64").toString("utf8");
    for (let i = 0; i < edits.length; i++) {
      const { old_text, new_text, replace_all } = edits[i];
      const count = old_text ? text.split(old_text).length - 1 : 0;
      if (count === 0) {
        return { isError: true, text: `Edit #${i + 1} failed: old_text not found in ${filePath}` };
      }
      if (!replace_all && count > 1) {
        return { isError: true, text: `Edit #${i + 1} failed: old_text matched ${count} times (must be unique or set replace_all: true)` };
      }
      text = replace_all ? text.split(old_text).join(new_text) : text.replace(old_text, new_text);
    }
    const b64 = Buffer.from(text, "utf8").toString("base64");
    const writeRes = await harborExec(
      `printf '%s' ${shQuote(b64)} | (base64 -d 2>/dev/null || base64 -D) > ${shQuote(filePath)}`,
      { timeoutSec: 30 },
    );
    if (writeRes.return_code !== 0) {
      return { isError: true, text: `Failed writing ${filePath}: ${writeRes.stderr}` };
    }
    return { isError: false, text: `Applied ${edits.length} edit(s) to ${filePath}` };
  }

  return { isError: true, text: `Unknown container tool: ${name}` };
}

// ─── Prepare a fresh clean active session for this trial ──────────────────
const tenantDbPath = path.join(tianshuHome, "tenants", tenantId, "db.sqlite");
const sessionId = `session_${crypto.randomUUID()}`;
const sessionTitle = cfgSessionTitle || `[FrontierHarness] ${trialName}`;

// Safety pre-flight: if this user still has an active session in 3110 Server
// (e.g. from a previously interrupted run), send WS `abort` BEFORE archiving it
// so no orphaned server-side agent loop stays alive in memory.
{
  let hadPrevActive = false;
  try {
    const dbCheck = new DatabaseSync(tenantDbPath, { readOnly: true });
    const prev = dbCheck
      .prepare(
        `SELECT id FROM sessions WHERE user_id = ? AND status = 'active' AND kind = 'user' AND channel_id IS NULL LIMIT 1`,
      )
      .get(userRow.id);
    dbCheck.close();
    hadPrevActive = !!prev;
  } catch {}

  if (hadPrevActive) {
    await new Promise((resolve) => {
      const preWs = new WebSocket(wsBase, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const t = setTimeout(() => {
        try { preWs.close(); } catch {}
        resolve();
      }, 2000);
      preWs.on("open", () => {
        try {
          preWs.send(JSON.stringify({ type: "abort" }));
        } catch {}
        setTimeout(() => {
          clearTimeout(t);
          try { preWs.close(); } catch {}
          resolve();
        }, 200);
      });
      preWs.on("error", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

{
  const db = new DatabaseSync(tenantDbPath);
  db.exec("PRAGMA busy_timeout = 10000;");
  const now = Date.now();
  // Ensure user row exists in tenant DB as well
  db.prepare(
    `INSERT OR IGNORE INTO users (id, external_id, provider, display_name, created_at) VALUES (?, ?, 'local', ?, ?)`,
  ).run(userRow.id, username, username, now);
  // Archive previous active sessions specifically for this user account (not other concurrent users)
  db.prepare(
    `UPDATE sessions SET status = 'archived', ended_at = ? WHERE user_id = ? AND status = 'active' AND kind = 'user' AND channel_id IS NULL`,
  ).run(now, userRow.id);
  db.prepare(
    `INSERT INTO sessions (id, user_id, kind, status, title, created_at) VALUES (?, ?, 'user', 'active', ?, ?)`,
  ).run(sessionId, userRow.id, sessionTitle, now);
  db.close();
  console.log(`[tianshu-server-runner] Created fresh active session ${sessionId} (${sessionTitle})`);
}

// ─── Build clean container task prompt ────────────────────────────────────
const toolPrefix = `bridge_${deviceId.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase()}`;
const promptContent = [
  `[FrontierHarness Task Container Connected: device=${deviceId}]`,
  `Available container tools:`,
  `- ${toolPrefix}_exec: run bash commands inside the Linux task container`,
  `- ${toolPrefix}_exec_wait: continue waiting on a >45s container command using its job_id`,
  `- ${toolPrefix}_read_file / ${toolPrefix}_write_file / ${toolPrefix}_edit_file: read/write/edit files inside the container`,
  ``,
  `Solve the task completely inside the container, verify all requirements by running tests/checks, and then provide a concise final summary.`,
  ``,
  `--- TASK INSTRUCTION ---`,
  instruction,
].join("\n");

// ─── Run via live 3110 Server WebSocket ───────────────────────────────────
const startedAt = Date.now();
let finalText = "";
let fatalError = null;
let streamEnded = false;
let turnsObserved = 0;

await new Promise((resolve) => {
  let settled = false;
  let heartbeatTimer = null;
  let runTimeout = null;
  let registered = false;
  let promptSent = false;
  let streamStarted = false;

  const ws = new WebSocket(wsBase, {
    headers: { Authorization: `Bearer ${token}` },
  });

  const finish = (err = null, { sendAbort = false } = {}) => {
    if (settled) return;
    settled = true;
    if (err && !fatalError) fatalError = err;
    clearInterval(heartbeatTimer);
    clearTimeout(runTimeout);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
    try {
      if (ws.readyState === WebSocket.OPEN) {
        if (sendAbort || (err && !streamEnded)) {
          ws.send(JSON.stringify({ type: "abort" }));
        }
        ws.send(JSON.stringify({ type: "reverse_mcp_unregister" }));
      }
    } catch {}
    setTimeout(() => {
      try { ws.close(); } catch {}
      resolve();
    }, 250);
  };

  const onSigTerm = () => {
    console.warn("[tianshu-server-runner] SIGTERM received; aborting server session & unregistering bridge...");
    finish("Interrupted by SIGTERM", { sendAbort: true });
  };
  const onSigInt = () => {
    console.warn("[tianshu-server-runner] SIGINT received; aborting server session & unregistering bridge...");
    finish("Interrupted by SIGINT", { sendAbort: true });
  };
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  runTimeout = setTimeout(() => {
    finish(`Run exceeded maxRunMs=${maxRunMs}ms`, { sendAbort: true });
  }, maxRunMs);

  ws.on("open", () => {
    console.log(`[tianshu-server-runner] WS open -> ${wsBase}; registering ${toolDefs.length} container tools as device='${deviceId}'`);
    const regMsg = JSON.stringify({
      type: "reverse_mcp_register",
      deviceId,
      label: `Harbor Container (${trialName})`,
      tools: toolDefs,
    });
    ws.send(regMsg);
    heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(regMsg);
      }
    }, 20_000);
  });

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }

    if (msg.type === "reverse_mcp_registered") {
      if (!msg.ok) {
        finish(`reverse_mcp_register failed: ${msg.error || "unknown"}`);
        return;
      }
      if (!registered) {
        registered = true;
        promptSent = true;
        console.log(`[tianshu-server-runner] Bridge registered (device=${msg.deviceId}). Sending prompt to 3110 Server (model=${modelId})...`);
        ws.send(
          JSON.stringify({
            type: "prompt",
            content: promptContent,
            modelId,
            sessionId,
          }),
        );
      }
      return;
    }

    if (msg.type === "reverse_mcp_request") {
      const { id, method, params } = msg;
      if (method === "$/cancel") return;
      if (method === "tools/list") {
        ws.send(JSON.stringify({ type: "reverse_mcp_response", id, result: { tools: toolDefs } }));
        return;
      }
      if (method === "tools/call") {
        try {
          const out = await handleToolCall(params?.name, params?.arguments || {});
          ws.send(
            JSON.stringify({
              type: "reverse_mcp_response",
              id,
              result: {
                content: [{ type: "text", text: out.text }],
                isError: !!out.isError,
              },
            }),
          );
        } catch (err) {
          ws.send(
            JSON.stringify({
              type: "reverse_mcp_response",
              id,
              result: {
                content: [{ type: "text", text: `Container tool error: ${err?.message || String(err)}` }],
                isError: true,
              },
            }),
          );
        }
        return;
      }
      ws.send(
        JSON.stringify({
          type: "reverse_mcp_response",
          id,
          error: { code: -32601, message: `Unsupported method: ${method}` },
        }),
      );
      return;
    }

    if (msg.type === "stream_start") {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      if (promptSent) {
        streamStarted = true;
        console.log(`[tianshu-server-runner] stream_start received (session=${msg.sessionId || sessionId})`);
      }
      return;
    }
    if (msg.type === "stream_delta" && msg.kind === "text" && typeof msg.delta === "string") {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      if (promptSent) finalText += msg.delta;
      return;
    }
    if (msg.type === "tool_call") {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      if (promptSent) turnsObserved++;
      return;
    }
    if (msg.type === "stream_error") {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      if (!promptSent) return;
      console.error(`[tianshu-server-runner] stream_error: ${msg.reason || JSON.stringify(msg)}`);
      finish(`stream_error: ${msg.reason || "unknown"}`, { sendAbort: true });
      return;
    }
    if (msg.type === "stream_end") {
      if (msg.sessionId && msg.sessionId !== sessionId) return;
      // Ignore the initial idle stream_end frame sent immediately on WS connect before our prompt starts
      if (!promptSent || !streamStarted) return;
      streamEnded = true;
      console.log(`[tianshu-server-runner] stream_end received (toolCalls=${toolCallCount}, elapsed=${Math.round((Date.now() - startedAt) / 1000)}s)`);
      finish(null);
      return;
    }
  });

  ws.on("error", (err) => {
    console.error("[tianshu-server-runner] WS error:", err?.message || err);
    finish(`WS error: ${err?.message || String(err)}`);
  });

  ws.on("close", (code, reason) => {
    if (!settled) {
      finish(`WS closed unexpectedly (code=${code}, reason=${reason?.toString?.() || ""})`);
    }
  });
});

// ─── Aggregate real token usage from 3110's SQLite DB ─────────────────────
let inputTokens = 0;
let cacheTokens = 0;
let outputTokens = 0;
let costUsd = 0;
let assistantMessages = 0;

try {
  const db = new DatabaseSync(tenantDbPath, { readOnly: true });
  const rows = db
    .prepare("SELECT role, content FROM messages WHERE session_id = ? ORDER BY rowid ASC")
    .all(sessionId);
  for (const r of rows) {
    if (r.role !== "assistant") continue;
    assistantMessages++;
    try {
      const parsed = JSON.parse(r.content);
      const u = parsed?.usage;
      if (u) {
        inputTokens += Number(u.input || u.inputTokens || 0);
        cacheTokens += Number(u.cacheRead || u.cache_read_input_tokens || 0);
        outputTokens += Number(u.output || u.outputTokens || 0);
        costUsd += Number(u.cost?.total ?? u.cost ?? 0);
      }
      if (!finalText && Array.isArray(parsed?.content)) {
        const txt = parsed.content
          .filter((c) => c?.type === "text" && c.text)
          .map((c) => c.text)
          .join("\n");
        if (txt) finalText = txt;
      }
    } catch {}
  }
  db.close();
} catch (err) {
  console.warn("[tianshu-server-runner] failed to read token usage from DB:", err?.message || err);
}

const durationMs = Date.now() - startedAt;
const ok = streamEnded && !fatalError;
const summary = {
  ok,
  status: ok ? "completed" : "failed",
  reason: fatalError || (ok ? "stream_end" : "unknown"),
  mode: "server-3110",
  serverUrl: httpBase,
  tenantId,
  username,
  userId: userRow.id,
  sessionId,
  sessionTitle,
  modelId,
  durationMs,
  turns: assistantMessages || turnsObserved,
  toolCallCount,
  usage: {
    n_input_tokens: inputTokens,
    n_cache_tokens: cacheTokens,
    n_output_tokens: outputTokens,
    cost_usd: costUsd,
  },
  summary: finalText.slice(0, 4000),
  error: fatalError,
};

fs.writeFileSync(path.join(logsDir, "tianshu-summary.json"), JSON.stringify(summary, null, 2), "utf8");
console.log(`[tianshu-server-runner] Done ok=${summary.ok} turns=${summary.turns} toolCalls=${summary.toolCallCount} in=${inputTokens} out=${outputTokens} elapsed=${Math.round(durationMs / 1000)}s`);

if (!summary.ok) {
  process.exit(1);
}
