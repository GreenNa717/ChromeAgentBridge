/**
 * 核心后端、SQLite 数据库与 Agent 部署回归测试（精简核心套 1/2）
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const backendRequire = createRequire(new URL("../backend/package.json", import.meta.url));
const { WebSocket } = backendRequire("ws");
import { APP_META, LEGACY_META } from "../shared/constants.js";
import { BridgeDatabase } from "../database/repositories.js";
import { closeDatabase } from "../database/connection.js";
import { migrateLegacyUserData } from "../database/migrate-legacy.js";
import { authorizeHttpRequest, authorizeUpgradeRequest, ensureLocalBridgeToken } from "../backend/src/core/auth.js";
import { BridgeHubManager } from "../backend/src/core/ws-hub.js";
import { configureAgent } from "../backend/src/deploy/config-store.js";
import { configSnippet } from "../backend/src/deploy/agent-catalog.js";

test("SQLite 数据库门面支持配置、主题、安全规则、审计日志与旧版迁移", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bab-db-test-"));
  const dataDir = path.join(tmpRoot, "BrowserAgentBridge");
  const legacyDir = path.join(tmpRoot, "ChromeAgentBridge");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, "config.json"), JSON.stringify({ Port: 19988, Theme: "light", AutoUpdate: false }));
  fs.writeFileSync(path.join(legacyDir, "bridge-token"), "a".repeat(64) + "\n");

  const dbPath = path.join(dataDir, "bridge.db");
  const db = new BridgeDatabase(dbPath);
  try {
    const mig = migrateLegacyUserData({ dataDir, legacyDir, database: db });
    assert.equal(mig.migrated, true);
    assert.equal(mig.migratedConfig, true);
    assert.equal(mig.migratedToken, true);

    const settings = db.settings.getAll();
    assert.equal(settings.port, 19988);
    assert.equal(settings.themeId, "light");
    assert.equal(settings.autoUpdate, false);

    db.themes.upsertCustomTheme({ id: "ocean", name: "自定义海洋", mode: "dark", accent: "#0ea5e9" });
    assert.ok(db.themes.listAll().some((t) => t.id === "ocean"));

    const savedDomains = db.securityRules.replacePatterns("protected_domain", ["Alipay.com", "bank.cn", "alipay.com"]);
    assert.deepEqual(savedDomains, ["alipay.com", "bank.cn"]);

    db.auditLogs.append({ source: "test", action: "ping", status: "ok", summary: "单元测试记录" });
    assert.ok(db.auditLogs.listRecent(10).some((l) => l.action === "ping"));
  } finally {
    closeDatabase(dbPath);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("本地鉴权严格拦截非回环 Host、网页 Origin 与无 Token 控制请求", () => {
  const token = "f".repeat(64);
  const url = new URL("http://127.0.0.1:18923/control");
  assert.equal(authorizeHttpRequest({ method: "POST", headers: { host: "evil.com" } }, url, token).status, 403);
  assert.equal(authorizeHttpRequest({ method: "POST", headers: { host: "127.0.0.1:18923", origin: "https://evil.com" } }, url, token).status, 403);
  assert.equal(authorizeHttpRequest({ method: "POST", headers: { host: "127.0.0.1:18923" } }, url, token).status, 401);
  assert.equal(
    authorizeHttpRequest({ method: "POST", headers: { host: "127.0.0.1:18923", authorization: `Bearer ${token}` } }, url, token).ok,
    true
  );

  const wsUrl = new URL("http://127.0.0.1:18923/?role=extension");
  const extAuth = authorizeUpgradeRequest(
    { headers: { host: "127.0.0.1:18923", origin: "chrome-extension://abc" } },
    wsUrl,
    token
  );
  assert.equal(extAuth.ok, true);
  assert.equal(extAuth.authenticated, false);
});

test("Agent 部署器写入 browser-agent-bridge 并自动清理旧 chrome-agent-bridge", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bab-deploy-test-"));
  try {
    const jsonFile = path.join(tmpRoot, "mcp.json");
    fs.writeFileSync(
      jsonFile,
      JSON.stringify(
        {
          mcpServers: {
            other: { command: "node", args: ["other.js"] },
            [LEGACY_META.serviceName]: { command: "node", args: ["D:/repo/mcp-server/index.js"] },
          },
        },
        null,
        2
      )
    );
    const launch = { node: "C:/node/node.exe", entry: "D:/repo/backend/index.js" };
    const agent = { id: "cursor", name: "Cursor", file: jsonFile, format: "json", detected: true };

    const applied = configureAgent(agent, launch, "apply", "edge");
    assert.equal(applied.ok, true);
    assert.equal(applied.changed, true);
    assert.equal(applied.legacyCleaned, true);

    const parsed = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    assert.ok(parsed.mcpServers.other);
    assert.equal(parsed.mcpServers[LEGACY_META.serviceName], undefined);
    assert.deepEqual(parsed.mcpServers[APP_META.serviceName].args, ["D:/repo/backend/index.js", "--browser=edge"]);

    // 校验 Codex TOML 同样能自动清理旧块并写入新块
    const tomlFile = path.join(tmpRoot, "config.toml");
    const legacyBlock = configSnippet("codex", { node: "node", entry: "D:/repo/mcp-server/index.js" }, "", "\n", LEGACY_META.serviceName, LEGACY_META.productName);
    fs.writeFileSync(tomlFile, `${legacyBlock}\n`);
    const codexAgent = { id: "codex", name: "Codex", file: tomlFile, format: "codex", detected: true };
    const codexApplied = configureAgent(codexAgent, launch, "apply", "chrome");
    assert.equal(codexApplied.ok, true);
    assert.equal(codexApplied.legacyCleaned, true);
    const tomlOut = fs.readFileSync(tomlFile, "utf8");
    assert.ok(tomlOut.includes(`[mcp_servers.${APP_META.serviceName}]`));
    assert.ok(!tomlOut.includes(`[mcp_servers.${LEGACY_META.serviceName}]`));

    // 校验 DeepSeek Harness YAML（保留其它插件、注释与 !!js 表达式，并支持完整部署与移除）
    const dshFile = path.join(tmpRoot, "cordis.patch.yml");
    fs.writeFileSync(
      dshFile,
      [
        "# 顶部注释保留",
        "- id: ui-theme",
        "  name: '@deepseek-ai/dsh-client-ui-theme'",
        "  config:",
        "    preference: system",
        "- id: mcp-manager",
        "  name: '@deepseek-ai/dsh-mcp-manager'",
        "  config:",
        "    servers:",
        "      existing-srv:",
        "        transport: stdio",
        "        command: node",
        "        env:",
        "          TOKEN: !!js process.env.DEMO_TOKEN",
        `      ${LEGACY_META.serviceName}:`,
        "        transport: stdio",
        "        command: node",
        "        args:",
        "          - D:/repo/mcp-server/index.js",
        "",
      ].join("\n")
    );
    const dshAgent = { id: "deepseek-harness", name: "DeepSeek Harness", file: dshFile, format: "dsh", detected: true };
    const dshApplied = configureAgent(dshAgent, launch, "apply", "edge");
    assert.equal(dshApplied.ok, true);
    assert.equal(dshApplied.changed, true);
    assert.equal(dshApplied.legacyCleaned, true);

    const dshOut = fs.readFileSync(dshFile, "utf8");
    assert.ok(dshOut.includes("# 顶部注释保留"));
    assert.ok(dshOut.includes("!!js"));
    assert.ok(dshOut.includes("existing-srv"));
    assert.ok(dshOut.includes(APP_META.serviceName));
    assert.ok(!dshOut.includes(LEGACY_META.serviceName));

    const dshListed = configureAgent(dshAgent, launch, "list");
    assert.equal(dshListed.ok, true);
    assert.equal(dshListed.browser, "edge");

    const dshRemoved = configureAgent(dshAgent, launch, "remove");
    assert.equal(dshRemoved.ok, true);
    assert.equal(dshRemoved.changed, true);
    const dshAfterRemove = fs.readFileSync(dshFile, "utf8");
    assert.ok(dshAfterRemove.includes("existing-srv"));
    assert.ok(!dshAfterRemove.includes(APP_META.serviceName));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Hub 正常完成扩展首帧鉴权、多浏览器注册与 HTTP /settings 读写", async () => {
  const port = 19500 + Math.floor(Math.random() * 400);
  const db = new BridgeDatabase(":memory:");
  const hub = new BridgeHubManager(
    {
      host: "127.0.0.1",
      port,
      defaultTimeoutMs: 3000,
      bridgeReadyWaitMs: 1500,
      peerReconnectDelayMs: 100,
      autoUpdate: false,
      serverName: APP_META.serviceName,
      serverVersion: APP_META.version,
    },
    { database: db }
  );
  hub.start();
  await hub.ensureBridgeReady(1500, false);

  const token = ensureLocalBridgeToken();
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: "chrome-extension://testext" } });

  try {
    await new Promise((resolve, reject) => {
      ws.once("open", () => ws.send(JSON.stringify({ type: "auth", token })));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "auth_ok") {
          ws.send(JSON.stringify({ type: "hello", instanceId: "inst-1", browser: "edge", browserName: "Microsoft Edge", version: "130.0" }));
          setTimeout(resolve, 40);
        }
      });
      ws.once("error", reject);
    });

    const list = await hub.listBrowsers();
    assert.equal(list.browsers.length, 1);
    assert.equal(list.browsers[0].browserId, "edge");

    const resp = await fetch(`http://127.0.0.1:${port}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ themeId: "warm", accent: "#b45309" }),
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.settings.themeId, "warm");
    assert.equal(json.settings.accent, "#b45309");
  } finally {
    ws.close();
    await hub.stop();
  }
});
