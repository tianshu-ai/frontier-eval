#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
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

const SERVER_URL = process.env.TIANSHU_SERVER_URL || "http://localhost:3110";
const WS_URL = SERVER_URL.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
const EVAL_TENANT = process.env.TIANSHU_EVAL_TENANT || "frontier-eval";

const tianshuHome = getTianshuHome();
const globalCfg = JSON.parse(fs.readFileSync(path.join(tianshuHome, "config.json"), "utf8"));
const sessionSecret = globalCfg?.auth?.sessionSecret;

const authDb = new DatabaseSync(path.join(tianshuHome, "auth.db"), { readOnly: true });
const evalUsers = authDb
  .prepare("SELECT id, username, email FROM users WHERE username LIKE ?")
  .all(`${EVAL_TENANT}%`);
authDb.close();

const tenantDbPath = path.join(tianshuHome, `tenants/${EVAL_TENANT}/db.sqlite`);
const db = new DatabaseSync(tenantDbPath);
const cutoff = Date.now() - 4 * 3600 * 1000;

async function abortUserSession(user, sessionId) {
  db.prepare("UPDATE sessions SET status = 'archived' WHERE user_id = ? AND status = 'active'").run(user.id);
  db.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(sessionId);

  const token = mintSession(
    {
      sub: user.id,
      tenant: EVAL_TENANT,
      email: user.email || `${user.username}@local`,
      name: user.username,
      provider: "local",
    },
    sessionSecret,
    600,
  );

  await new Promise((resolve) => {
    const ws = new WebSocket(WS_URL, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      resolve();
    }, 3000);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "abort" }));
      setTimeout(() => {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        resolve();
      }, 200);
    });
    ws.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(sessionId);
}

let abortedCount = 0;
for (const u of evalUsers) {
  const sessions = db
    .prepare("SELECT id, title, status FROM sessions WHERE user_id = ? AND (status = 'active' OR created_at > ?) ORDER BY created_at DESC")
    .all(u.id, cutoff);
  for (const s of sessions) {
    await abortUserSession(u, s.id);
    abortedCount++;
    console.log(`Aborted & archived: user=${u.username} session=${s.id} (${s.title})`);
  }
}
db.close();
console.log(`Total sessions aborted & archived: ${abortedCount}`);
