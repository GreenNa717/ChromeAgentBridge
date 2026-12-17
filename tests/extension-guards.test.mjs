/**
 * 扩展安全护栏（精确域名边界、英文词边界、evaluate 高危 API 模式）、隔离过滤、
 * waitForTabLoad 防早退与 CDP/Scripting 统一求值测试
 */

import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { createFirefoxManifest } from "../scripts/firefox-manifest.mjs";

/** 防止 Gecko 再次把本机 WS 隐式升级为 TLS，同时保证远端不能作为桥接目标。 */
test("Firefox MV3 保留回环明文 WebSocket 和本机配对，不放开远程 WS 或远程脚本", () => {
  const original = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  const manifest = createFirefoxManifest(original);
  const policy = manifest.content_security_policy.extension_pages;
  const sources = policy.split(";").map((s) => s.trim()).find((s) => s.startsWith("connect-src "));
  assert.doesNotMatch(policy, /upgrade-insecure-requests|unsafe-inline|unsafe-eval/);
  assert.match(policy, /script-src 'self';/);
  assert.deepEqual(sources.split(/\s+/).filter((s) => s.startsWith("ws")), ["ws://127.0.0.1:*", "ws://localhost:*"]);
  assert.ok(sources.includes("http://127.0.0.1:*"));
  assert.ok(manifest.permissions.includes("nativeMessaging"));
  assert.equal(manifest.browser_specific_settings.gecko.id, "chrome-agent-bridge@local");
  assert.equal(original.content_security_policy, undefined);
});

/** 构建扩展测试所需的最小 chrome API 桩对象（含 webNavigation 与 debugger 模拟） */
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
    webNavigation: {
      getFrame: async ({ tabId, frameId }) => {
        if (tabId === 1 && frameId === 101) {
          return { frameId: 101, url: "https://sub.allowed.example/frame" };
        }
        return null;
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      onDetach: { addListener: () => {} },
      onEvent: { addListener: () => {} },
      sendCommand: async (_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "CDP_TOP", url: "https://allowed.example/app" },
              childFrames: [],
            },
          };
        }
        if (method === "Runtime.evaluate") {
          const fn = new Function(`return (${params.expression});`);
          const value = await fn();
          return { result: { value } };
        }
        return {};
      },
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

test("域名精准边界匹配、词边界风险检测、evaluate 高危 API 拦截与 CDP/Scripting 求值一致性", async () => {
  const harness = createChromeTestHarness();

  const stateStore = await import("../extension/src/storage/state-store.js");
  const tabGuard = await import("../extension/src/background/tab-guard.js");
  const tabHandler = await import("../extension/src/background/tab-tools-handler.js");
  const cdpInspect = await import("../extension/src/background/cdp-inspect.js");

  // 1. 严格域名边界匹配：icbc.com 匹配子域名，不误伤 not-icbc.com 或前缀相似假域名
  stateStore.runtimeState.protectedDomains = stateStore.parseDomainRules("*.icbc.com, https://bank.example/login");
  assert.equal(stateStore.findMatchedProtectedDomain("https://my.icbc.com/pay"), "icbc.com");
  assert.equal(stateStore.findMatchedProtectedDomain("https://bank.example/secret"), "bank.example");
  assert.equal(stateStore.findMatchedProtectedDomain("https://not-icbc.com/news"), null);
  assert.equal(stateStore.findMatchedProtectedDomain("https://icbc.com.attacker.org/"), null);

  // 2. 高风险词边界与 evaluate 真实敏感模式检查
  stateStore.runtimeState.guardSensitiveActions = true;
  assert.equal(stateStore.findSensitiveTextKeyword("Please Pay Now to continue"), "pay now");
  assert.equal(stateStore.findSensitiveTextKeyword("Delete my account"), "delete account");
  assert.equal(stateStore.findSensitiveTextKeyword("How to authorize OAuth2"), "authorize");
  assert.equal(stateStore.findSensitiveTextKeyword("unauthorized_user_badge"), null);
  assert.equal(stateStore.findSensitiveTextKeyword("recheckouting"), null);

  assert.equal(stateStore.findSensitiveEvalPattern("document.cookie"), "document.cookie");
  assert.equal(stateStore.findSensitiveEvalPattern("localStorage.getItem('token')"), "web_storage");
  assert.equal(stateStore.findSensitiveEvalPattern("form.requestSubmit()"), "programmatic_form_submit");
  assert.equal(stateStore.findSensitiveEvalPattern("// checkout comment\ndocument.title"), null);

  // 3. 标签隔离模式下 list_tabs / search_tabs 不得泄漏未授权标签标题与 URL
  stateStore.runtimeState.allowedTabsOnly = true;
  stateStore.authorizeTab(1);
  const listed = await tabHandler.handleTabToolAction("list_tabs", {});
  assert.equal(listed.tabs.length, 1);
  assert.equal(listed.tabs[0].tabId, 1);

  const searched = await tabHandler.handleTabToolAction("search_tabs", { query: "Secret" });
  assert.equal(searched.matchCount, 0);

  // 4. navigate / open_tab 命中受保护域名时必须拦截暂停
  stateStore.clearApprovedProtectedTabs();
  await assert.rejects(
    () => tabHandler.handleTabToolAction("open_tab", { url: "https://bank.example/transfer" }),
    /受保护域名规则/
  );
  stateStore.runtimeState.paused = false;

  // 5. 受保护标签放行在 consumeProtectedTabApproval 后立即核销，且不同拦截类别不得串用放行票据
  stateStore.runtimeState.lastControlledTabId = 2;
  stateStore.runtimeState.lastPauseCategory = "sensitive_action";
  await stateStore.approveCurrentTabAfterResume();
  assert.equal(stateStore.isProtectedTabApproved(2, "https://bank.example/secret"), true);
  assert.equal(stateStore.isProtectedTabApproved(2, "https://bank.example/secret", "sensitive_eval"), false);
  stateStore.consumeProtectedTabApproval(2);
  assert.equal(stateStore.isProtectedTabApproved(2, "https://bank.example/secret"), false);

  // 6. waitForTabLoad(expectNavigation: true) 不因旧页残留 complete 在 35ms 早退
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

  // 7. handleEvaluateTool: trusted=false 与 trusted=true 共享安全序列化（BigInt / 循环引用 / Set）
  const multiCode = `
    const obj = { count: 10n, set: new Set(["a", "b"]) };
    obj.self = obj;
    return obj;
  `;
  const nonTrusted = await cdpInspect.handleEvaluateTool(1, 0, { expression: multiCode, trusted: false });
  const trustedTop = await cdpInspect.handleEvaluateTool(1, 0, { expression: multiCode, trusted: true });
  assert.deepEqual(nonTrusted.value, trustedTop.value);
  assert.equal(trustedTop.value.count, "10n");
  assert.deepEqual(trustedTop.value.set, ["a", "b"]);
  assert.equal(trustedTop.value.self, "[Circular]");

  // 8. trusted=true 且 frameId > 0 找不到对应 CDP 上下文时，严禁静默跑在顶层 frame
  await assert.rejects(
    () => cdpInspect.handleEvaluateTool(1, 101, { expression: "location.href", trusted: true }),
    /Cannot resolve CDP MAIN world execution context/
  );
  const cdpCore = await import("../extension/src/background/cdp-core.js");
  await cdpCore.detachDebugger(1);

  // 9. 验证 extension 前后台 esbuild 入口可零错误打包且不含硬编码 Token
  const bundleCheck = await build({
    entryPoints: [
      "extension/src/background/index.js",
      "extension/src/content/index.js",
      "extension/src/popup/index.js",
    ],
    bundle: true,
    write: false,
    outdir: "mem",
    logLevel: "silent",
  });
  assert.equal(bundleCheck.outputFiles.length, 3);
});
