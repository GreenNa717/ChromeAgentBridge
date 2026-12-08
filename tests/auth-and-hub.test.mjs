/**
 * 鉴权边界、Hub/Peer 中继、Peer 在线感知与多会话隔离自动化测试
 */

import assert from "node:assert/strict";
import test from "node:test";
import wsPkg from "../mcp-server/node_modules/ws/index.js";
const { WebSocket } = wsPkg;
import { McpServer } from "../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import {
  authorizeHttpRequest,
  authorizeUpgradeRequest,
  ensureLocalBridgeToken,
  verifyBridgeToken,
} from "../mcp-server/src/bridge/auth.js";
import { BridgeHubManager } from "../mcp-server/src/bridge/ws-hub.js";
import { registerStatusTools } from "../mcp-server/src/tools/status-tools.js";
import { registerTabTools } from "../mcp-server/src/tools/tab-tools.js";
import { registerInspectTools } from "../mcp-server/src/tools/inspect-tools.js";
import { registerActionTools } from "../mcp-server/src/tools/action-tools.js";
import { registerDebugTools } from "../mcp-server/src/tools/debug-tools.js";

test("auth.js 严格校验证书来源与恒定时间 Token 比对", () => {
  const token = "a".repeat(64);
  assert.equal(verifyBridgeToken(token, token), true);
  assert.equal(verifyBridgeToken("b".repeat(64), token), false);
  assert.equal(verifyBridgeToken("short", token), false);

  // 非 mcp-peer 必须携带合法扩展协议 Origin（无 Origin 的本地 curl 不得冒充扩展）
  const noOriginExt = authorizeUpgradeRequest(
    { headers: { "x-bridge-token": token }, url: "/" },
    new URL("http://127.0.0.1:18923/"),
    token
  );
  assert.equal(noOriginExt.ok, false);
  assert.equal(noOriginExt.status, 403);

  // mcp-peer 严禁携带浏览器 Origin
  const peerWithOrigin = authorizeUpgradeRequest(
    { headers: { origin: "chrome-extension://abc", "x-bridge-token": token }, url: "/?role=mcp-peer" },
    new URL("http://127.0.0.1:18923/?role=mcp-peer"),
    token
  );
  assert.equal(peerWithOrigin.ok, false);
  assert.equal(peerWithOrigin.status, 403);

  // HTTP 敏感接口即使伪造扩展 Origin 无 Token 也必须 401
  const httpSpoof = authorizeHttpRequest(
    { method: "POST", headers: { origin: "chrome-extension://fake" }, url: "/update-apply" },
    new URL("http://127.0.0.1:18923/update-apply"),
    token
  );
  assert.equal(httpSpoof.ok, false);
  assert.equal(httpSpoof.status, 401);
});

test("Hub/Peer 鉴权拦截、非阻塞 listBrowsers、Peer 就绪追踪与按会话路由隔离", async () => {
  const token = ensureLocalBridgeToken();
  const port = 19931;
  const cfg = {
    host: "127.0.0.1",
    port,
    serverName: "test-hub",
    serverVersion: "1.3.0",
    defaultTimeoutMs: 4000,
    bridgeReadyWaitMs: 1200,
    peerReconnectDelayMs: 150,
  };

  const hub = new BridgeHubManager(cfg);
  const mcpServer = new McpServer({ name: "test", version: "1.3.0" });
  registerStatusTools(mcpServer, hub);
  registerTabTools(mcpServer, hub);
  registerInspectTools(mcpServer, hub);
  registerActionTools(mcpServer, hub);
  registerDebugTools(mcpServer, hub);
  assert.equal(Object.keys(mcpServer._registeredTools).length, 34);

  hub.start();
  await new Promise((r) => setTimeout(r, 120));

  const peerNoExt = new BridgeHubManager(cfg);
  let peerA, peerB, chromeWs, edgeWs;

  try {
    // 1. listBrowsers 在无扩展连接时不卡死 1.5s
    const t0 = performance.now();
    const emptyList = await hub.listBrowsers();
    const dt = performance.now() - t0;
    assert.deepEqual(emptyList.browsers, []);
    assert.ok(dt < 400, `listBrowsers took too long: ${dt}ms`);

    // 2. Peer 在 Hub 无扩展时 isBridgeReady 必须为 false
    peerNoExt.start();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(peerNoExt.isBridgeReady(), false);

    // 3. HTTP /health 区分鉴权，未鉴权不得泄漏 pid；敏感路由 401/403
    const unauthHealth = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(unauthHealth.authRequired, true);
    assert.equal(unauthHealth.pid, undefined);

    const authHealth = await (
      await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(typeof authHealth.pid, "number");

    assert.equal((await fetch(`http://127.0.0.1:${port}/status`)).status, 401);
    assert.equal(
      (
        await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { Origin: "https://evil.example", Authorization: `Bearer ${token}` },
        })
      ).status,
      403
    );

    const badWsCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.on("error", () => {});
    });
    assert.equal(badWsCode, 403);

    // 4. 接入两路模拟浏览器与两个并发 Peer 验证独立默认浏览器
    const connectMock = (browser, browserName, instanceId) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, {
          headers: { Origin: "chrome-extension://test-id" },
        });
        ws.on("open", () => {
          ws.send(JSON.stringify({ type: "hello", browser, browserName, instanceId }));
          resolve(ws);
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "request" && msg.requestId) {
            ws.send(
              JSON.stringify({
                type: "response",
                requestId: msg.requestId,
                ok: true,
                result: { respondedFrom: browser },
              })
            );
          }
        });
        ws.on("error", reject);
      });

    chromeWs = await connectMock("chrome", "Google Chrome", "inst-chrome");
    edgeWs = await connectMock("edge", "Microsoft Edge", "inst-edge");
    await new Promise((r) => setTimeout(r, 120));

    // Hub 有扩展后 peerNoExt 应收到通知并就绪
    assert.equal(peerNoExt.isBridgeReady(), true);

    peerA = new BridgeHubManager(cfg);
    peerB = new BridgeHubManager(cfg);
    peerA.start();
    peerB.start();
    await peerA.ensureBridgeReady(1500);
    await peerB.ensureBridgeReady(1500);

    await peerA.selectBrowser("edge");
    const listA = await peerA.listBrowsers();
    const listB = await peerB.listBrowsers();
    assert.equal(listA.defaultBrowserId, "edge");
    assert.equal(listB.defaultBrowserId, "chrome");

    assert.equal((await peerA.callExtension("snapshot", {})).respondedFrom, "edge");
    assert.equal((await peerB.callExtension("snapshot", {})).respondedFrom, "chrome");
  } finally {
    try { chromeWs?.close(); } catch {}
    try { edgeWs?.close(); } catch {}
    await peerNoExt.stop().catch(() => {});
    await peerA?.stop().catch(() => {});
    await peerB?.stop().catch(() => {});
    await hub.stop().catch(() => {});
  }
});
