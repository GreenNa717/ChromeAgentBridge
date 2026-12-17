/**
 * 鉴权边界、首帧 WS Auth、DNS Rebinding 防护、Hub/Peer 中继、Peer 故障转移与多会话隔离自动化测试
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import wsPkg from "../mcp-server/node_modules/ws/index.js";
const { WebSocket } = wsPkg;
import { McpServer } from "../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js";
import {
  authorizeHttpRequest,
  authorizeUpgradeRequest,
  ensureLocalBridgeToken,
  isLoopbackHostHeader,
  verifyBridgeToken,
} from "../mcp-server/src/bridge/auth.js";
import { BridgeHubManager } from "../mcp-server/src/bridge/ws-hub.js";
import { AgentSession, readBrowserOption } from "../mcp-server/src/bridge/agent-session.js";
import { detectBrowserBrand } from "../extension/src/background/browser-info.js";
import { registerStatusTools } from "../mcp-server/src/tools/status-tools.js";
import { registerTabTools } from "../mcp-server/src/tools/tab-tools.js";
import { registerInspectTools } from "../mcp-server/src/tools/inspect-tools.js";
import { registerActionTools } from "../mcp-server/src/tools/action-tools.js";
import { registerDebugTools } from "../mcp-server/src/tools/debug-tools.js";

test("auth.js 严格校验 Host 回环、扩展 Origin、禁止 URL Query 传 Token 与恒定时间比对", () => {
  const token = "a".repeat(64);
  assert.equal(verifyBridgeToken(token, token), true);
  assert.equal(verifyBridgeToken("b".repeat(64), token), false);
  assert.equal(verifyBridgeToken("short", token), false);

  assert.equal(isLoopbackHostHeader("127.0.0.1:18923"), true);
  assert.equal(isLoopbackHostHeader("localhost:18923"), true);
  assert.equal(isLoopbackHostHeader("[::1]:18923"), true);
  assert.equal(isLoopbackHostHeader("evil.attacker.com:18923"), false);
  assert.equal(isLoopbackHostHeader(""), false);

  // 非 mcp-peer 必须携带合法扩展协议 Origin
  const noOriginExt = authorizeUpgradeRequest(
    { headers: { host: "127.0.0.1:18923", "x-bridge-token": token }, url: "/" },
    new URL("http://127.0.0.1:18923/"),
    token
  );
  assert.equal(noOriginExt.ok, false);
  assert.equal(noOriginExt.status, 403);

  // DNS Rebinding：非回环 Host 头必须直接 403
  const dnsRebindHttp = authorizeHttpRequest(
    { method: "GET", headers: { host: "evil.example:18923", "x-bridge-token": token }, url: "/status" },
    new URL("http://127.0.0.1:18923/status"),
    token
  );
  assert.equal(dnsRebindHttp.ok, false);
  assert.equal(dnsRebindHttp.status, 403);

  // 严禁通过 URL ?token= 传递凭据
  const queryBypassHttp = authorizeHttpRequest(
    { method: "GET", headers: { host: "127.0.0.1:18923" }, url: `/status?token=${token}` },
    new URL(`http://127.0.0.1:18923/status?token=${token}`),
    token
  );
  assert.equal(queryBypassHttp.ok, false);
  assert.equal(queryBypassHttp.status, 401);

  // mcp-peer 严禁携带浏览器 Origin
  const peerWithOrigin = authorizeUpgradeRequest(
    { headers: { host: "127.0.0.1:18923", origin: "chrome-extension://abc", "x-bridge-token": token }, url: "/?role=mcp-peer" },
    new URL("http://127.0.0.1:18923/?role=mcp-peer"),
    token
  );
  assert.equal(peerWithOrigin.ok, false);
  assert.equal(peerWithOrigin.status, 403);

  // 扩展升级请求不带 Header Token 允许进入首帧 auth 隔离状态
  const pendingExtUpgrade = authorizeUpgradeRequest(
    { headers: { host: "127.0.0.1:18923", origin: "chrome-extension://abc" }, url: "/" },
    new URL("http://127.0.0.1:18923/"),
    token
  );
  assert.equal(pendingExtUpgrade.ok, true);
  assert.equal(pendingExtUpgrade.authenticated, false);
});

test("Hub/Peer 首帧 WS Auth 拦截、非阻塞 listBrowsers、会话隔离与 Hub 断线 Failover", async () => {
  const token = ensureLocalBridgeToken();
  const port = 19931;
  const cfg = {
    host: "127.0.0.1",
    port,
    serverName: "test-hub",
    serverVersion: "1.3.0",
    defaultTimeoutMs: 4000,
    bridgeReadyWaitMs: 1200,
    peerReconnectDelayMs: 80,
  };

  let hub = new BridgeHubManager(cfg);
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
    // 1. listBrowsers 在无扩展连接时不阻塞
    const t0 = performance.now();
    const emptyList = await hub.listBrowsers();
    const dt = performance.now() - t0;
    assert.deepEqual(emptyList.browsers, []);
    assert.ok(dt < 400, `listBrowsers took too long: ${dt}ms`);

    // 2. Peer 在 Hub 无扩展时 isBridgeReady 必须为 false
    peerNoExt.start();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(peerNoExt.isBridgeReady(), false);

    // 3. HTTP /health 区分鉴权；敏感接口 401/403，且禁止 ?token=
    const unauthHealth = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(unauthHealth.authRequired, true);
    assert.equal(unauthHealth.pid, undefined);

    assert.equal((await fetch(`http://127.0.0.1:${port}/status?token=${encodeURIComponent(token)}`)).status, 401);

    const authHealth = await (
      await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json();
    assert.equal(typeof authHealth.pid, "number");

    assert.equal(
      (
        await fetch(`http://127.0.0.1:${port}/status`, {
          headers: { Origin: "https://evil.example", Authorization: `Bearer ${token}` },
        })
      ).status,
      403
    );

    // 4. WS 无扩展 Origin 直接 403；扩展首帧发错 token 或直接发 hello 必须被 4001 踢出
    const badWsCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        headers: { "x-bridge-token": token },
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.on("error", () => {});
    });
    assert.equal(badWsCode, 403);

    const badAuthCloseCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        headers: { Origin: "chrome-extension://attacker" },
      });
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: "wrong-token" }));
      });
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(badAuthCloseCode, 4001);

    const unauthHelloCloseCode = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        headers: { Origin: "chrome-extension://attacker" },
      });
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", browser: "chrome" }));
      });
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(unauthHelloCloseCode, 4001);

    // 5. 接入两路使用「首帧 auth」的模拟浏览器，验证无 URL query token 也能安全注册和路由隔离
    const connectMockWithFirstFrameAuth = (browser, browserName, instanceId) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
          headers: { Origin: "chrome-extension://test-id" },
        });
        ws.on("open", () => {
          ws.send(JSON.stringify({ type: "auth", token }));
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.type === "auth_ok") {
            ws.send(JSON.stringify({ type: "hello", browser, browserName, instanceId }));
            resolve(ws);
            return;
          }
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

    chromeWs = await connectMockWithFirstFrameAuth("chrome", "Google Chrome", "inst-chrome");
    edgeWs = await connectMockWithFirstFrameAuth("edge", "Microsoft Edge", "inst-edge");
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(peerNoExt.isBridgeReady(), true);

    peerA = new BridgeHubManager(cfg);
    peerB = new BridgeHubManager(cfg);
    peerA.start();
    peerB.start();
    await peerA.ensureBridgeReady(1500);
    await peerB.ensureBridgeReady(1500);

    await peerA.selectBrowser("edge");
    assert.equal((await peerA.listBrowsers()).defaultBrowserId, "edge");
    assert.equal((await peerB.listBrowsers()).defaultBrowserId, "chrome");

    assert.equal((await peerA.callExtension("snapshot", {})).respondedFrom, "edge");
    assert.equal((await peerB.callExtension("snapshot", {})).respondedFrom, "chrome");

    // 6. 真实 Hub/Peer 路由下，部署指定 Edge 不污染其它会话，单次指定优先；离线不改投。
    const client = new AgentSession(peerB, readBrowserOption(["--browser=msedge"]));
    assert.equal((await client.listBrowsers()).defaultBrowserId, "edge");
    assert.equal((await client.callExtension("snapshot")).respondedFrom, "edge");
    assert.equal((await client.callExtension("snapshot", { browser: "chrome" })).respondedFrom, "chrome");
    assert.equal((await client.getFullStatus()).respondedFrom, "edge");
    assert.equal((await peerB.listBrowsers()).defaultBrowserId, "chrome");
    const offline = new AgentSession(hub, "edge-2");
    assert.equal((await offline.listBrowsers()).defaultBrowserId, null);
    assert.equal((await offline.getFullStatus()).connected, false);
    await assert.rejects(offline.callExtension("snapshot"), /not connected/);
    await client.selectBrowser("chrome");
    assert.equal((await client.callExtension("snapshot")).respondedFrom, "chrome");

    // 7. 模拟原 Hub 突然退出，验证 Peer 自动竞选晋升为新 Hub（Failover）
    try { chromeWs.close(); } catch {}
    try { edgeWs.close(); } catch {}
    await peerB.stop();
    await peerNoExt.stop();
    await hub.stop();
    hub = null;

    await new Promise((r) => setTimeout(r, 350));
    assert.equal(peerA.mode, "hub", "Peer should fail over to become new Hub after old Hub stopped");
  } finally {
    try { chromeWs?.close(); } catch {}
    try { edgeWs?.close(); } catch {}
    await peerNoExt.stop().catch(() => {});
    await peerA?.stop().catch(() => {});
    await peerB?.stop().catch(() => {});
    if (hub) await hub.stop().catch(() => {});
  }
});

test("优先识别 Edge 的 UA 及精简 UA 下的 Client Hints", async () => {
  const userAgent = "Windows Chrome/132.0.0.0 Safari/537.36";
  assert.equal((await detectBrowserBrand({ userAgent })).browser, "chrome");
  assert.equal((await detectBrowserBrand({ userAgent: userAgent + " Edg/132.0.0.0" })).browser, "edge");
  const userAgentData = { brands: [{ brand: "Chromium" }, { brand: "Microsoft Edge", version: "132" }] };
  assert.equal((await detectBrowserBrand({ userAgent, userAgentData })).browser, "edge");
});

test("Native Messaging --native-host 正确按照 4 字节协议头返回本机 Token 与端口", () => {
  const reqJson = Buffer.from(JSON.stringify({ action: "get_bridge_config" }), "utf8");
  const reqHeader = Buffer.alloc(4);
  reqHeader.writeUInt32LE(reqJson.length, 0);
  const res = spawnSync(process.execPath, ["mcp-server/src/index.js", "--native-host"], {
    input: Buffer.concat([reqHeader, reqJson]),
    encoding: null,
    timeout: 5000,
  });
  assert.equal(res.status, 0);
  const out = res.stdout;
  assert.ok(out && out.length > 4, "Native host should output length-prefixed response");
  const len = out.readUInt32LE(0);
  const payload = JSON.parse(out.subarray(4, 4 + len).toString("utf8"));
  assert.equal(payload.ok, true);
  assert.equal(payload.token, ensureLocalBridgeToken());
  assert.match(payload.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+$/);
});
