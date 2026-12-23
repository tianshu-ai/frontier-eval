import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TIANSHU_ROOT =
  process.env.TIANSHU_PACKAGE_ROOT ||
  "/Applications/Tianshu.app/Contents/Resources/resources/server/node_modules/@tianshu-ai/tianshu";

const serverDist = path.join(TIANSHU_ROOT, "packages/server/dist");
const coreMod = await import(pathToFileURL(path.join(serverDist, "core/index.js")).href);
const loopMod = await import(pathToFileURL(path.join(serverDist, "chat/agent-loop.js")).href);

const { GlobalOps, UserStore, getTianshuHome, clearConfigCache } = coreMod;
const { runAgentLoop } = loopMod;

const cfgFile = process.argv[2];
if (!cfgFile) {
  console.error("Usage: node tianshu_runner.mjs <run-config.json>");
  process.exit(2);
}
const runCfg = JSON.parse(fs.readFileSync(cfgFile, "utf-8"));
const {
  instruction,
  modelId: rawModelId,
  bridgeUrl,
  logsDir,
  sessionTitle = "FrontierHarness Trial",
  tenantId = process.env.TIANSHU_EVAL_TENANT || "frontier-eval",
  username = process.env.TIANSHU_EVAL_USER || "frontier-eval",
  maxRunMs = 30 * 60 * 1000,
  maxTurns = 120,
  baseUrlOverride,
  apiKeyOverride,
  apiFormatOverride,
} = runCfg;

async function bridgeExec(command, { cwd = null, timeoutSec = 180 } = {}) {
  const resp = await fetch(`${bridgeUrl}/exec`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command, cwd, timeout_sec: timeoutSec }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Bridge HTTP ${resp.status}: ${errText}`);
  }
  return await resp.json();
}

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function truncateText(text, maxChars = 24000) {
  if (!text || text.length <= maxChars) return text || "";
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return (
    text.slice(0, head) +
    `\n\n... [truncated ${text.length - maxChars} chars] ...\n\n` +
    text.slice(-tail)
  );
}

function buildContainerTools() {
  const execTool = {
    schema: {
      name: "exec",
      description:
        "Execute a bash command inside the task container. Use for running tests, searching files (rg/grep/find), git, building, and inspecting the environment. Returns exit_code, stdout, stderr.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Bash command to run via bash -lc." },
          cwd: { type: "string", description: "Optional working directory inside the container." },
          timeout_sec: { type: "number", description: "Timeout in seconds (default 180, max 600)." },
        },
        required: ["command"],
      },
    },
    async execute(args) {
      const cmd = String(args.command ?? "");
      const cwd = args.cwd ? String(args.cwd) : null;
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 180, 5), 600);
      const res = await bridgeExec(cmd, { cwd, timeoutSec });
      const parts = [`exit_code: ${res.return_code}`];
      if (res.stdout) parts.push(`stdout:\n${truncateText(res.stdout, 20000)}`);
      if (res.stderr) parts.push(`stderr:\n${truncateText(res.stderr, 8000)}`);
      return { ok: res.return_code === 0, text: parts.join("\n") };
    },
  };

  const readFileTool = {
    schema: {
      name: "read_file",
      description:
        "Read a text file inside the task container with line numbers. Supports optional start_line (1-based) and max_lines.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path inside the container (relative or absolute)." },
          start_line: { type: "number", description: "1-based line number to start from (default 1)." },
          max_lines: { type: "number", description: "Maximum lines to read (default 300)." },
        },
        required: ["path"],
      },
    },
    async execute(args) {
      const filePath = String(args.path ?? "");
      const startLine = Math.max(1, Number(args.start_line) || 1);
      const maxLines = Math.min(Math.max(1, Number(args.max_lines) || 300), 1000);
      const endLine = startLine + maxLines - 1;
      const cmd = `if [ ! -e ${shQuote(filePath)} ]; then echo "__NOT_FOUND__"; exit 1; fi; total=$(wc -l < ${shQuote(filePath)}); echo "__TOTAL_LINES__:$total"; nl -ba ${shQuote(filePath)} | sed -n '${startLine},${endLine}p'`;
      const res = await bridgeExec(cmd, { timeoutSec: 30 });
      if (res.return_code !== 0) {
        return { ok: false, text: res.stderr || res.stdout || `Failed to read ${filePath}` };
      }
      return { ok: true, text: truncateText(res.stdout, 24000) };
    },
  };

  const writeFileTool = {
    schema: {
      name: "write_file",
      description: "Create or overwrite a UTF-8 file inside the task container. Parent directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Destination path inside the container." },
          content: { type: "string", description: "Full UTF-8 text content to write." },
        },
        required: ["path", "content"],
      },
    },
    async execute(args) {
      const filePath = String(args.path ?? "");
      const content = String(args.content ?? "");
      const b64 = Buffer.from(content, "utf-8").toString("base64");
      const cmd = `mkdir -p "$(dirname ${shQuote(filePath)})" && printf '%s' ${shQuote(b64)} | (base64 -d 2>/dev/null || base64 -D) > ${shQuote(filePath)}`;
      const res = await bridgeExec(cmd, { timeoutSec: 30 });
      if (res.return_code !== 0) {
        return { ok: false, text: res.stderr || res.stdout || `Failed to write ${filePath}` };
      }
      return { ok: true, text: `Wrote ${Buffer.byteLength(content, "utf-8")} bytes to ${filePath}` };
    },
  };

  const editFileTool = {
    schema: {
      name: "edit_file",
      description:
        "Apply one or more exact-text replacements in an existing file inside the task container. Each old_text must match uniquely unless replace_all is true.",
      parameters: {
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
    async execute(args) {
      const filePath = String(args.path ?? "");
      const edits = Array.isArray(args.edits) ? args.edits : [];
      if (!edits.length) return { ok: false, text: "edits array must be non-empty" };
      const readRes = await bridgeExec(`base64 < ${shQuote(filePath)}`, { timeoutSec: 30 });
      if (readRes.return_code !== 0) {
        return { ok: false, text: `Cannot read ${filePath}: ${readRes.stderr || readRes.stdout}` };
      }
      let text = Buffer.from((readRes.stdout || "").replace(/\s+/g, ""), "base64").toString("utf-8");
      for (let i = 0; i < edits.length; i++) {
        const { old_text, new_text, replace_all } = edits[i];
        const count = old_text ? text.split(old_text).length - 1 : 0;
        if (count === 0) {
          return { ok: false, text: `Edit #${i + 1} failed: old_text not found in ${filePath}` };
        }
        if (!replace_all && count > 1) {
          return { ok: false, text: `Edit #${i + 1} failed: old_text matched ${count} times (must be unique or set replace_all: true)` };
        }
        text = replace_all ? text.split(old_text).join(new_text) : text.replace(old_text, new_text);
      }
      const b64 = Buffer.from(text, "utf-8").toString("base64");
      const writeRes = await bridgeExec(`printf '%s' ${shQuote(b64)} | (base64 -d 2>/dev/null || base64 -D) > ${shQuote(filePath)}`, { timeoutSec: 30 });
      if (writeRes.return_code !== 0) {
        return { ok: false, text: `Failed writing ${filePath}: ${writeRes.stderr}` };
      }
      return { ok: true, text: `Applied ${edits.length} edit(s) to ${filePath}` };
    },
  };

  const taskCompleteTool = {
    schema: {
      name: "task_complete",
      description:
        "Call this ONLY after you have fully completed the task AND verified your solution with tests/checks inside the container.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "Concise summary of what was done and how it was verified." },
          files: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of key files modified or created.",
          },
        },
        required: ["summary"],
      },
    },
    async execute(args) {
      return { ok: true, text: `Task completed: ${args.summary || "done"}` };
    },
  };

  return [
    { pluginId: "harbor-env", tool: execTool },
    { pluginId: "harbor-env", tool: readFileTool },
    { pluginId: "harbor-env", tool: writeFileTool },
    { pluginId: "harbor-env", tool: editFileTool },
    { pluginId: "harbor-workboard", tool: taskCompleteTool },
  ];
}

// Open real isolated Tianshu tenant & dedicated eval user (never touches `default` tenant)
if (tenantId === "default") {
  console.error("[tianshu-runner] Refusing to run benchmark against 'default' tenant; use a dedicated tenant such as 'frontier-eval'.");
  process.exit(2);
}

const tianshuHome = getTianshuHome();
const userStore = new UserStore(tianshuHome);
let localUser = userStore.getByUsername(username);
if (!localUser) {
  localUser = userStore.ensureUser(username, process.env.TIANSHU_EVAL_PASSWORD || "EvalRunner!2026", `${username}@local`);
}
userStore.setRole(localUser.id, tenantId, "admin");
userStore.close();

const ops = new GlobalOps({ home: tianshuHome });
let ctx = ops.ensure(tenantId);
ctx.db.pragma("journal_mode = WAL");
ctx.db.pragma("busy_timeout = 15000");

ops.ensureUser(ctx, {
  userId: localUser.id,
  provider: "local",
  externalId: localUser.username,
  displayName: "Frontier Eval Runner",
});

// Resolve model: reuse global/tenant config, or inject custom OpenAI/Baseten endpoint ONLY into this eval tenant's config.json
function modelExistsInConfig(cfg, id) {
  if (!id || !id.includes("/")) return false;
  const slash = id.indexOf("/");
  const prov = id.slice(0, slash);
  const mid = id.slice(slash + 1);
  const entry = cfg.models?.providers?.[prov];
  return Boolean(entry && Array.isArray(entry.models) && entry.models.some((m) => m.id === mid));
}

let resolvedModelId = rawModelId || ctx.config.models?.default || "";
const effectiveBaseUrl =
  baseUrlOverride || process.env.TIANSHU_EVAL_BASE_URL || process.env.OPENAI_BASE_URL || null;
const effectiveApiKey =
  apiKeyOverride ||
  process.env.TIANSHU_EVAL_API_KEY ||
  process.env.BASETEN_API_KEY ||
  process.env.OPENAI_API_KEY ||
  null;

if (effectiveBaseUrl || (resolvedModelId && !modelExistsInConfig(ctx.config, resolvedModelId))) {
  const url = effectiveBaseUrl || "https://inference.baseten.co/v1";
  const key = effectiveApiKey || "none";
  const api = apiFormatOverride || process.env.TIANSHU_EVAL_API || "openai-completions";
  const bareModelId = resolvedModelId.includes("/")
    ? resolvedModelId.slice(resolvedModelId.indexOf("/") + 1)
    : resolvedModelId;
  if (bareModelId) {
    const tenantCfgPath = path.join(ctx.root, "config.json");
    let tenantCfg = {};
    if (fs.existsSync(tenantCfgPath)) {
      try {
        tenantCfg = JSON.parse(fs.readFileSync(tenantCfgPath, "utf-8"));
      } catch {}
    }
    tenantCfg.models = tenantCfg.models || {};
    tenantCfg.models.providers = tenantCfg.models.providers || {};
    tenantCfg.models.providers["harbor-eval"] = {
      baseUrl: url,
      api,
      apiKey: key,
      models: [
        {
          id: bareModelId,
          name: bareModelId,
          reasoning: true,
          contextWindow: Number(process.env.TIANSHU_EVAL_CONTEXT_WINDOW) || 131072,
          maxTokens: Number(process.env.TIANSHU_EVAL_MAX_TOKENS) || 16384,
          compat: {
            supportsDeveloperRole: false,
          },
        },
      ],
    };
    fs.writeFileSync(tenantCfgPath, JSON.stringify(tenantCfg, null, 2));
    clearConfigCache();
    ctx = ops.open(tenantId);
    ctx.db.pragma("busy_timeout = 15000");
    resolvedModelId = `harbor-eval/${bareModelId}`;
  }
}

if (!resolvedModelId) {
  console.error("[tianshu-runner] No modelId specified and no default model found.");
  ops.closePool();
  process.exit(2);
}

const containerTools = buildContainerTools();
const pluginRegistry = {
  async refreshStaleToolsets() {},
  toolsForTenant() {
    return containerTools;
  },
  mirroredSkillsForTenant() {
    return [];
  },
  hostCapabilities() {
    return {
      hasExec: true,
      hasFiles: true,
      hasSearch: false,
      hasWiki: false,
      hasWorkboard: false,
      hasBoard: false,
    };
  },
  systemPromptFragmentsForTenant() {
    return [
      {
        pluginId: "harbor-env",
        text: [
          "You are running inside an isolated Linux software-engineering evaluation container.",
          "All file and shell tools (`exec`, `read_file`, `write_file`, `edit_file`) operate directly on the task container.",
          "Work methodically, verify every requirement with actual commands/tests inside the container before finishing, and call `task_complete` ONLY when all checks pass.",
          "Never fabricate test results or claim success without verifying the final state on disk.",
        ].join("\n"),
      },
    ];
  },
  toolGroupsForTenant() {
    return [];
  },
};

const userHomeDir = ctx.userHomeDir(localUser.id);
fs.mkdirSync(userHomeDir, { recursive: true });

const startedAt = Date.now();
let loopResult;
let fatalError = null;

// Expose the session in Web UI sidebar as soon as runAgentLoop creates it (instead of waiting until completion)
const exposeTimer = setInterval(() => {
  try {
    const info = ctx.db
      .prepare(`UPDATE sessions SET kind = 'user' WHERE title = ? AND user_id = ? AND kind != 'user'`)
      .run(sessionTitle, localUser.id);
    if (info?.changes > 0) clearInterval(exposeTimer);
  } catch {}
}, 1500);
exposeTimer.unref?.();

try {
  loopResult = await runAgentLoop({
    ctx,
    userId: localUser.id,
    sessionTitle,
    initialUserMessage: instruction,
    modelId: resolvedModelId,
    pluginRegistry,
    homeDir: userHomeDir,
    workerRole: "coder",
    maxTurns,
    timeouts: {
      firstResponseMs: 300_000,
      idleMs: 300_000,
      maxRunMs,
    },
    extraSystemPrompt: [
      "## Benchmark Execution Rules",
      "- Prefer concise, high-signal shell commands via `exec` (e.g. `rg`, `find`, `pytest`, `git status`).",
      "- Minimize unnecessary round-trips; batch related inspection commands when practical.",
      "- Before calling `task_complete`, explicitly re-run the relevant tests or verification checks against the final files.",
    ].join("\n"),
  });
} catch (err) {
  fatalError = err?.stack || String(err);
  console.error("[tianshu-runner] fatal error:", fatalError);
} finally {
  clearInterval(exposeTimer);
}

const durationMs = Date.now() - startedAt;
const sessionId = loopResult?.sessionId || null;

// Mark session as kind='user', status='active' so it shows up directly in the Tianshu Web UI sidebar for this isolated eval user
if (sessionId) {
  try {
    ctx.db.prepare(`UPDATE sessions SET kind = 'user', status = 'active' WHERE id = ?`).run(sessionId);
  } catch {}
}

// Extract token usage & trajectory scoped strictly to THIS sessionId
let inputTokens = 0;
let cacheReadTokens = 0;
let cacheWriteTokens = 0;
let outputTokens = 0;
let totalCost = 0;
let assistantMessages = 0;
let toolCallCount = 0;
const trajectory = [];

if (sessionId) {
  try {
    const rows = ctx.db
      .prepare(
        `SELECT id, role, content, entry_type, entry_details, created_at
         FROM messages
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(sessionId);

    for (const row of rows) {
      let msg = null;
      if (row.entry_type === "message" && row.content) {
        try {
          msg = JSON.parse(row.content);
        } catch {}
      } else if (row.entry_details) {
        try {
          const details = JSON.parse(row.entry_details);
          msg = details?.message || details;
        } catch {}
      }
      if (msg && msg.role === "assistant") {
        assistantMessages += 1;
        const u = msg.usage || {};
        inputTokens += Number(u.input || 0);
        cacheReadTokens += Number(u.cacheRead || 0);
        cacheWriteTokens += Number(u.cacheWrite || 0);
        outputTokens += Number(u.output || 0);
        if (typeof u.cost === "number") totalCost += u.cost;
        else if (u.cost && typeof u.cost.total === "number") totalCost += u.cost.total;
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block?.type === "toolCall" || block?.type === "tool_use") toolCallCount += 1;
          }
        }
      }
      trajectory.push({
        id: row.id,
        role: row.role,
        entry_type: row.entry_type,
        created_at: row.created_at,
        content: row.content ? row.content.slice(0, 4000) : "",
        usage: msg?.usage || null,
      });
    }
  } catch (err) {
    console.error("[tianshu-runner] failed extracting trajectory:", err.message);
  }
}

const totalInputInclCache = inputTokens + cacheReadTokens + cacheWriteTokens;

const summary = {
  harness: "tianshu",
  tenantId,
  username,
  userId: localUser.id,
  sessionId,
  sessionTitle,
  modelId: resolvedModelId,
  status: loopResult?.status || (fatalError ? "error" : "unknown"),
  reason: loopResult?.reason || (fatalError ? "exception" : "unknown"),
  summary: loopResult?.summary || fatalError || "",
  turns: loopResult?.turns ?? assistantMessages,
  assistantMessages,
  toolCallCount,
  durationMs,
  usage: {
    n_input_tokens: totalInputInclCache,
    n_cache_tokens: cacheReadTokens,
    n_cache_write_tokens: cacheWriteTokens,
    n_uncached_input_tokens: inputTokens,
    n_output_tokens: outputTokens,
    cost_usd: totalCost > 0 ? totalCost : null,
  },
};

fs.mkdirSync(logsDir, { recursive: true });
fs.writeFileSync(path.join(logsDir, "tianshu-summary.json"), JSON.stringify(summary, null, 2));
fs.writeFileSync(path.join(logsDir, "tianshu-trajectory.json"), JSON.stringify(trajectory, null, 2));

console.log(
  "[tianshu-runner] done:",
  JSON.stringify({ tenantId, username, sessionId, status: summary.status, turns: summary.turns, usage: summary.usage })
);

ops.closePool();
process.exit(fatalError ? 1 : 0);
