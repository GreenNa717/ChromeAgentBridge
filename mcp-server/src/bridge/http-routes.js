/**
 * 本地 HTTP 状态、联动控制、优雅关闭与更新路由处理模块
 *
 * 职责说明：
 * 1. 处理来自 Windows 托盘端与扩展弹窗的本地 HTTP 请求。
 * 2. 除 `/health` 的最小存活探测外，所有敏感接口均需通过本地 Token 与来源校验。
 */

import { authorizeHttpRequest } from "./auth.js";

/**
 * 读取 HTTP POST JSON 请求体（限制最大 64 KB）
 * @param {import("node:http").IncomingMessage} req HTTP 请求
 * @returns {Promise<Record<string, any>>} 解析结果
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 65536) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * 统一输出 JSON 响应
 * @param {import("node:http").ServerResponse} res HTTP 响应
 * @param {number} statusCode 状态码
 * @param {Record<string, any>} payload 响应负载
 */
function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/**
 * 派发本地 HTTP 请求到对应服务处理器
 * @param {import("./ws-hub.js").BridgeHubManager} hub Hub 管理器实例
 * @param {import("node:http").IncomingMessage} req 请求对象
 * @param {import("node:http").ServerResponse} res 响应对象
 * @returns {Promise<void>}
 */
export async function handleHubHttpRequest(hub, req, res) {
  const reqUrl = new URL(req.url || "/", `http://${hub.config.host}:${hub.config.port}`);
  const auth = authorizeHttpRequest(req, reqUrl, hub.bridgeToken);
  if (!auth.ok) {
    sendJson(res, auth.status || 403, { ok: false, error: auth.error || "Forbidden" });
    return;
  }

  const browsers = hub.registry.getConnectedBrowsersSummary();
  // 首个 Agent 可能自己就是 Hub，守护模式则只需统计 Peer。
  const agentCount = hub.peerClients.size + (hub.servesStdio ? 1 : 0);
  const extensionConnected = browsers.length > 0;
  const defaultBrowserId = hub.registry.getDefaultBrowserId();
  const defaultEntry = hub.registry.resolveBrowserEntry();

  if (req.method === "GET" && reqUrl.pathname === "/health") {
    if (!auth.authenticated) {
      sendJson(res, 200, {
        ok: true,
        service: hub.config.serverName,
        version: hub.config.serverVersion,
        mode: hub.mode,
        authRequired: true,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      service: hub.config.serverName,
      version: hub.config.serverVersion,
      mode: hub.mode,
      pid: process.pid,
      wsUrl: hub.getWsUrl(),
      extensionConnected,
      defaultBrowserId,
      browsers,
      clientConnectedAt: defaultEntry?.connectedAt || hub.clientConnectedAt,
      lastHeartbeatAt: defaultEntry?.lastHeartbeatAt || hub.lastHeartbeatAt,
      peerCount: hub.peerClients.size,
      agentCount,
    });
    return;
  }

  if (req.method === "GET" && reqUrl.pathname === "/status") {
    if (!extensionConnected) {
      sendJson(res, 200, {
        ok: true,
        mode: hub.mode,
        pid: process.pid,
        extensionConnected: false,
        defaultBrowserId: null,
        browsers: [],
        peerCount: hub.peerClients.size,
        agentCount,
      });
      return;
    }
    try {
      const targetBrowser = reqUrl.searchParams.get("browser") || undefined;
      const status = await hub.callExtension("status", targetBrowser ? { browser: targetBrowser } : {}, 2000);
      sendJson(res, 200, {
        ok: true,
        mode: hub.mode,
        pid: process.pid,
        extensionConnected: true,
        defaultBrowserId,
        browsers,
        peerCount: hub.peerClients.size,
        agentCount,
        ...status,
      });
    } catch (err) {
      sendJson(res, 200, {
        ok: false,
        mode: hub.mode,
        pid: process.pid,
        extensionConnected,
        defaultBrowserId,
        browsers,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "POST" && reqUrl.pathname === "/control") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const action = String(body.action || "");
    if (action === "shutdown_hub") {
      sendJson(res, 200, { ok: true, pid: process.pid, shuttingDown: true });
      setTimeout(() => {
        hub.stop().finally(() => process.exit(0));
      }, 60);
      return;
    }

    if (!extensionConnected) {
      sendJson(res, 503, { ok: false, error: "Extension not connected" });
      return;
    }

    const allowed = new Set([
      "toggle_pause",
      "set_theme",
      "set_dock",
      "set_visibility",
      "reload_extension",
    ]);
    if (!allowed.has(action)) {
      sendJson(res, 400, { ok: false, error: "Unsupported control action" });
      return;
    }

    try {
      const params = { ...(body.params || {}) };
      if (body.browser) params.browser = body.browser;
      const result = await hub.callExtension(action, params, 2500);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "GET" && reqUrl.pathname === "/update-check") {
    try {
      const forceParam = reqUrl.searchParams.get("force");
      const force = forceParam === "1" || forceParam === "true";
      const result = await hub.updater.checkForUpdates({ force });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        hasUpdate: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "POST" && reqUrl.pathname === "/update-apply") {
    try {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await hub.applyAndReloadUpdate({ skipExe: Boolean(body?.skipExe) });
      sendJson(res, result.ok ? 200 : 409, result);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        updated: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (req.method === "POST" && reqUrl.pathname === "/shutdown") {
    sendJson(res, 200, { ok: true, pid: process.pid, shuttingDown: true });
    setTimeout(() => {
      hub.stop().finally(() => process.exit(0));
    }, 60);
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not Found" });
}
