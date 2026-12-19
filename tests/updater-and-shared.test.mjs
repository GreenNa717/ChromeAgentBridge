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
import { getAgentCatalog, configSnippet, SECTIONS, SERVICE } from "../client/agent-catalog.js";
import { configureAgent } from "../client/config-store.js";
import { cuaLaunch, CUA_SERVICE, requireCua } from "../shared/cua-launch.js";
import { parse as parseToml } from "smol-toml";
import { runCuaCommand } from "../mcp-server/src/tools/cua-cli.js";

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

test("Cua Fast：9 个适配器并存、精确启动参数、备份及独立移除", () => {
  // 只读写临时的 Agent 配置，检查实际文件而非仅检查生成函数的返回值。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cab-cua-"));
  const desktop = cuaLaunch(path.join(dir, "带 空格的目录"));
  const browser = { node: process.execPath, entry: path.join(dir, "index.js") };
  try {
    for (const agent of getAgentCatalog(path.join(dir, "便携包 真实验收", "临时 用户"), {})) {
      const read = () => {
        const raw = fs.readFileSync(agent.file, "utf8");
        return (agent.format === "codex" ? parseToml(raw) : JSON.parse(raw))[SECTIONS[agent.format]];
      };
      assert.equal(configureAgent(agent, browser, "apply", "edge").ok, true);
      assert.equal(fs.readdirSync(path.dirname(agent.file)).some(name => name.endsWith(".tmp")), false);
      const original = fs.readFileSync(agent.file);
      const previous = read()[SERVICE];
      const applied = configureAgent(agent, desktop, "apply");
      assert.equal(applied.ok, true, agent.id + ": " + applied.error);
      assert.deepEqual(fs.readFileSync(applied.backup), original);
      const group = read();
      assert.deepEqual(group[SERVICE], previous);
      const entry = group[CUA_SERVICE];
      const command = agent.format === "opencode" ? entry.command : [entry.command, ...entry.args];
      assert.deepEqual(command, [desktop.command, "mcp", "--direct"]);
      assert.equal(configureAgent(agent, desktop, "apply").changed, false);
      assert.equal(configureAgent(agent, desktop, "list").configured, true);
      assert.equal(configureAgent(agent, desktop, "remove").configured, false);
      assert.deepEqual(read()[SERVICE], previous);
      assert.equal(read()[CUA_SERVICE], undefined);
      assert.equal(configureAgent(agent, desktop, "apply").ok, true);
      assert.equal(configureAgent(agent, browser, "remove").ok, true);
      assert.deepEqual(read()[CUA_SERVICE], entry);
      const other = cuaLaunch(path.join(dir, "other"));
      const before = fs.readFileSync(agent.file);
      assert.equal(configureAgent(agent, other, "apply").ok, false);
      assert.equal(configureAgent(agent, other, "remove").ok, false);
      assert.deepEqual(fs.readFileSync(agent.file), before);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cua Fast：不接受浏览器混用或缺失的驱动，不触发桌面操作", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cab-no-cua-"));
  try {
    const launch = cuaLaunch(dir);
    assert.throws(() => requireCua(launch), /未找到 Cua Fast/);
    assert.throws(() => configSnippet("json", launch, "edge"), /不使用浏览器/);
    await assert.rejects(runCuaCommand(dir, ["--cua", "--check"]), /未找到 Cua Fast/);
    for (const args of [["--call"], ["--tools", "--daemon"], ["--call", "click", "{}", "--tools"]]) {
      await assert.rejects(runCuaCommand(dir, ["--cua", ...args]), /用法/);
    }
    const agent = getAgentCatalog(dir, {}).find(item => item.id === "cursor");
    fs.mkdirSync(path.dirname(agent.file), { recursive: true });
    const duplicate = '{"mcpServers":{"cua-fast":{}, "cua-fast":{}}}';
    fs.writeFileSync(agent.file, duplicate);
    assert.match(configureAgent(agent, launch, "apply").error, /重复键/);
    assert.equal(fs.readFileSync(agent.file, "utf8"), duplicate);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
