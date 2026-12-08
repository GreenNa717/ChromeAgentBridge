/**
 * 扩展核心逻辑（隔离过滤、20s 审批核销、waitForTabLoad 防早退、evaluate 多语句与安全序列化）回归测试
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

/** 构建扩展测试所需的最小 chrome API 桩对象 */
function createChromeTestHarness() {
  const tabUpdatedListeners = [];
  let mockTabs = [
    { id: 1, windowId: 10, active: true, status: "complete", title: "Authorized Tab", url: "https://allowed.example/app" },
    { id: 2, windowId: 10, active: false, status: "complete", title: "Private Bank Secret", url: "https://bank.example/secret" },
  ];

  globalThis.chrome = {
    tabs: {
      query: async () => mockTabs,
      get: async (id) => {
        const hit = mockTabs.find((t) => t.id === id);
        if (!hit) throw new Error("Tab not found");
        return hit;
      },
      create: async (opts) => {
        const created = { id: 3, windowId: 10, active: true, status: "complete", title: "New", url: opts.url };
        mockTabs.push(created);
        return created;
      },
      update: async (id, opts) => {
        const hit = mockTabs.find((t) => t.id === id);
        if (hit && opts.url) hit.url = opts.url;
        return hit;
      },
      onUpdated: {
        addListener: (fn) => tabUpdatedListeners.push(fn),
        removeListener: (fn) => {
          const i = tabUpdatedListeners.indexOf(fn);
          if (i !== -1) tabUpdatedListeners.splice(i, 1);
        },
      },
      onCreated: { addListener: () => {} },
      onRemoved: { addListener: () => {} },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    scripting: {
      executeScript: async ({ args, func }) => {
        const res = await func(...args);
        return [{ result: res }];
      },
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };

  return {
    emitTabUpdate: (tabId, changeInfo) => {
      for (const fn of [...tabUpdatedListeners]) fn(tabId, changeInfo);
    },
    setTabStatus: (tabId, status, url) => {
      const t = mockTabs.find((x) => x.id === tabId);
      if (t) {
        t.status = status;
        if (url !== undefined) t.url = url;
      }
    },
  };
}

test("扩展状态护栏、隔离隐藏未授权标签、waitForTabLoad 防早退与 evaluate 序列化", async () => {
  const harness = createChromeTestHarness();

  // 确保 local-token.js 存在（测试独立运行前不依赖预先 build）
  const cfgDir = path.resolve(process.cwd(), "extension/src/config");
  const tokenFile = path.join(cfgDir, "local-token.js");
  if (!fs.existsSync(tokenFile)) {
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(tokenFile, 'export const LOCAL_BRIDGE_TOKEN = "0".repeat(64);\n', "utf8");
  }

  const stateStore = await import("../extension/src/storage/state-store.js");
  const tabGuard = await import("../extension/src/background/tab-guard.js");
  const tabHandler = await import("../extension/src/background/tab-tools-handler.js");
  const cdpInspect = await import("../extension/src/background/cdp-inspect.js");

  // 1. 标签隔离模式下 list_tabs / search_tabs 不得泄漏未授权标签标题与 URL
  stateStore.runtimeState.allowedTabsOnly = true;
  stateStore.authorizeTab(1);
  const listed = await tabHandler.handleTabToolAction("list_tabs", {});
  assert.equal(listed.tabs.length, 1);
  assert.equal(listed.tabs[0].tabId, 1);

  const searched = await tabHandler.handleTabToolAction("search_tabs", { query: "Secret" });
  assert.equal(searched.matchCount, 0);

  // 2. navigate / open_tab 命中受保护域名时必须拦截暂停
  stateStore.runtimeState.protectedDomains = ["bank.example"];
  stateStore.clearApprovedProtectedTabs();
  await assert.rejects(
    () => tabHandler.handleTabToolAction("open_tab", { url: "https://bank.example/transfer" }),
    /受保护域名规则/
  );
  stateStore.runtimeState.paused = false;

  // 3. 受保护标签放行在 consumeProtectedTabApproval 后立即核销
  stateStore.runtimeState.lastControlledTabId = 2;
  await stateStore.approveCurrentTabAfterResume();
  assert.equal(stateStore.isProtectedTabApproved(2, "https://bank.example/secret"), true);
  stateStore.consumeProtectedTabApproval(2);
  assert.equal(stateStore.isProtectedTabApproved(2, "https://bank.example/secret"), false);

  // 4. waitForTabLoad(expectNavigation: true) 不因旧页残留 complete 在 35ms 早退
  let resolvedEarly = false;
  const waitPromise = tabGuard.waitForTabLoad(1, 500, "load", {
    expectNavigation: true,
    previousUrl: "https://allowed.example/app",
  }).then((res) => {
    resolvedEarly = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(resolvedEarly, false, "waitForTabLoad should not resolve prematurely on stale complete");

  harness.setTabStatus(1, "loading", "https://allowed.example/next");
  harness.emitTabUpdate(1, { status: "loading", url: "https://allowed.example/next" });
  harness.setTabStatus(1, "complete", "https://allowed.example/next");
  harness.emitTabUpdate(1, { status: "complete" });
  const loadedTab = await waitPromise;
  assert.equal(loadedTab.url, "https://allowed.example/next");

  // 5. handleEvaluateTool 支持多语句、BigInt、Map/Set 与循环引用
  const singleExpr = await cdpInspect.handleEvaluateTool(1, 0, { expression: "21 * 2" });
  assert.equal(singleExpr.value, 42);

  const multiStmt = await cdpInspect.handleEvaluateTool(1, 0, {
    expression: `
      const obj = { count: 10n, set: new Set(["a", "b"]) };
      obj.self = obj;
      return obj;
    `,
  });
  assert.equal(multiStmt.value.count, "10n");
  assert.deepEqual(multiStmt.value.set, ["a", "b"]);
  assert.equal(multiStmt.value.self, "[Circular]");

  // 验证 extension esbuild 入口可零错误打包
  const bundleCheck = await build({
    entryPoints: ["extension/src/content/index.js", "extension/src/popup/index.js"],
    bundle: true,
    write: false,
    outdir: "mem",
    logLevel: "silent",
  });
  assert.equal(bundleCheck.outputFiles.length, 2);
});
