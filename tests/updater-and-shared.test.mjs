/**
 * 共享语义版本/回环地址工具与 UpdateManager 磁盘缓存测试
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compareSemver, isLoopbackUrl } from "../shared/semver.js";
import { UpdateManager } from "../mcp-server/src/bridge/updater.js";
import { getAgentCatalog, configSnippet } from "../client/agent-catalog.js";
import { configureAgent } from "../client/config-store.js";

test("Agent 部署：9 个适配器、路径转义、备份、更新、冲突保护与移除", () => {
  // 只在独立的临时目录生成配置，覆盖 BOM、注释、中文及含空格路径。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cab-agent-test-"));
  const launch = { node: "D:\\我的 应用\\node.exe", entry: "D:\\我的 应用\\mcp-server\\index.js" };
  try {
    const agents = getAgentCatalog(tmpDir, {});
    assert.equal(agents.length, 9);
    for (const agent of agents) {
      const invoke = (action, browser = "edge") => configureAgent(agent, launch, action, browser);
      assert.equal(invoke("list").browser, null);
      assert.equal(invoke("apply").browser, "edge", agent.id);
      assert.equal(invoke("apply").changed, false);
      assert.equal(invoke("remove").browser, null);
      const original = "\uFEFF" + (agent.format === "codex" ? "# keep\r\n[preferences]\r\nlevel = 1\r\n"
        : '{\r\n  // keep\r\n  "preferences": { "level": 1 }\r\n}');
      fs.writeFileSync(agent.file, original);
      const result = invoke("apply");
      assert.equal(result.ok, true, agent.id + ": " + result.error);
      assert.equal(fs.readFileSync(result.backup, "utf8"), original);
      assert.equal(invoke("apply", "chrome").browser, "chrome");
      assert.equal(invoke("list").browser, "chrome");
      assert.equal(invoke("remove").changed, true);
      assert.match(fs.readFileSync(agent.file, "utf8"), /^\uFEFF[\s\S]*keep[\s\S]*level/);
      const foreign = configSnippet(agent.format, { ...launch, node: "other.exe" }, "");
      fs.writeFileSync(agent.file, foreign);
      assert.equal(invoke("apply").ok, false);
      assert.equal(invoke("remove").ok, false);
      assert.equal(fs.readFileSync(agent.file, "utf8"), foreign);
      fs.writeFileSync(agent.file, "[broken");
      assert.equal(invoke("apply").ok, false);
      assert.equal(fs.readFileSync(agent.file, "utf8"), "[broken");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shared/semver.js 正确比较版本号并校验回环 URL", () => {
  assert.equal(compareSemver("1.3.1", "1.3.0"), 1);
  assert.equal(compareSemver("v1.3.0", "1.3.0"), 0);
  assert.equal(compareSemver("1.2.9", "1.3.0"), -1);

  assert.equal(isLoopbackUrl("ws://127.0.0.1:18923"), true);
  assert.equal(isLoopbackUrl("http://localhost:18923/update-check"), true);
  assert.equal(isLoopbackUrl("wss://[::1]:18923"), true);
  assert.equal(isLoopbackUrl("https://evil.example/steal"), false);
  assert.equal(isLoopbackUrl("ws://192.168.1.10:18923"), false);
  assert.equal(isLoopbackUrl("not-a-url"), false);
});

test("UpdateManager 跨实例磁盘缓存持久化与清空生效", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cab-updater-test-"));
  const cachePath = path.join(tmpDir, "update-cache.json");

  try {
    const mgr1 = new UpdateManager(process.cwd(), cachePath);
    const sample = {
      ok: true,
      hasUpdate: false,
      branch: "main",
      currentCommit: "abc1234",
      reason: "cached sample",
    };
    mgr1.writePersistentCache(sample, Date.now());

    // 模拟短命 CLI 子进程启动新实例，应直接命中磁盘缓存
    const mgr2 = new UpdateManager(process.cwd(), cachePath);
    const hit = mgr2.readPersistentCache("main", "abc1234");
    assert.ok(hit);
    assert.equal(hit.cached, true);
    assert.equal(hit.reason, "cached sample");

    // 切换分支或提交后缓存应自动失效
    assert.equal(mgr2.readPersistentCache("main", "def5678"), null);

    mgr2.clearCache();
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(mgr2.readPersistentCache("main", "abc1234"), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("UpdateManager.detectUpdateScopes 准确识别 mcpChanged 与 trayChanged", async () => {
  const mgr = new UpdateManager(process.cwd());
  const same = await mgr.detectUpdateScopes("HEAD", "HEAD");
  assert.deepEqual(same, { rootDeps: false, mcpDeps: false, mcpChanged: false, trayChanged: false });
});
