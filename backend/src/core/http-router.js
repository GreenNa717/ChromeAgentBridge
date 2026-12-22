/**
 * 可扩展本地 HTTP 路由分发模块
 *
 * 职责说明：
 * 1. 采用声明式路由注册表管理所有本地 HTTP 接口，后续新增接口只需注册一条路由，无需改写主分发器。
 * 2. 统一处理健康检查、状态查询、扩展控制、SQLite 配置/主题/规则/审计日志读写与更新接口。
 */

import { syncDesktopCacheFromDatabase } from "../../../database/migrate-legacy.js";
import { authorizeHttpRequest } from "./auth.js";

/** 允许经由 `/control` 下发给扩展的控制动作白名单 */
const ALLOWED_CONTROL_ACTIONS = new Set([
  "toggle_pause",
  "set_theme",
  "set_dock",
  "set_visibility",
  "reload_extension",
]);

/**
 * 读取 HTTP JSON 请求体（最大 64 KB）
 * @param {import("node:http").IncomingMessage} req 请求对象
 * @returns {Promise<Record<string, any>>} 解析后的 JSON 对象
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
 * 输出标准 UTF-8 JSON 响应
 * @param {import("node:http").ServerResponse} res 响应对象
 * @param {number} statusCode HTTP 状态码
 * @param {Record<string, any>} payload 响应数据
 */
function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/**
 * 路由处理器映射表（键格式：`METHOD /pathname`）
 * @type {Record<string, (ctx: {
 *   hub: import("./ws-hub.js").BridgeHubManager,
 *   req: import("node:http").IncomingMessage,
 *   res: import("node:http").ServerResponse,
 *   reqUrl: URL,
 *   auth: { authenticated: boolean },
 *   summary: Record<string, any>
 * }) => Promise<void> | void>}
 */
const ROUTE_HANDLERS = {
  /** GET /health：最小存活探测与已鉴权健康摘要 */
  "GET /health"({ hub, res, auth, summary }) {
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
      ...summary,
    });
  },

  /** GET /status：查询实时服务与目标浏览器扩展状态 */
  async "GET /status"({ hub, res, reqUrl, summary }) {
    if (!summary.extensionConnected) {
      sendJson(res, 200, { ok: true, mode: hub.mode, pid: process.pid, ...summary });
      return;
    }
    try {
      const targetBrowser = reqUrl.searchParams.get("browser") || undefined;
      const extStatus = await hub.callExtension(
        "status",
        targetBrowser ? { browser: targetBrowser } : {},
        2000
      );
      sendJson(res, 200, { ok: true, mode: hub.mode, pid: process.pid, ...summary, ...extStatus });
    } catch (err) {
      sendJson(res, 200, {
        ok: false,
        mode: hub.mode,
        pid: process.pid,
        ...summary,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  /** POST /control：由桌面端或构建脚本触发的扩展联动控制与优雅关闭 */
  async "POST /control"({ hub, req, res, summary }) {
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
      setTimeout(() => hub.stop().finally(() => process.exit(0)), 60);
      return;
    }

    if (!summary.extensionConnected) {
      sendJson(res, 503, { ok: false, error: "Extension not connected" });
      return;
    }

    if (!ALLOWED_CONTROL_ACTIONS.has(action)) {
      sendJson(res, 400, { ok: false, error: "Unsupported control action" });
      return;
    }

    try {
      const params = { ...(body.params || {}) };
      if (body.browser) params.browser = body.browser;
      const result = await hub.callExtension(action, params, 2500);
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  /** GET /settings：读取 SQLite 持久化应用设置 */
  "GET /settings"({ hub, res }) {
    sendJson(res, 200, { ok: true, settings: hub.database.settings.getAll() });
  },

  /** POST /settings：更新 SQLite 应用设置并同步桌面冷启动缓存 */
  async "POST /settings"({ hub, req, res }) {
    try {
      const body = await readJsonBody(req);
      const updated = hub.database.settings.updateMany(body);
      syncDesktopCacheFromDatabase(hub.database);
      sendJson(res, 200, { ok: true, settings: updated });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  /** GET /themes：列出全部内置与自定义主题方案 */
  "GET /themes"({ hub, res }) {
    sendJson(res, 200, { ok: true, themes: hub.database.themes.listAll() });
  },

  /** POST /themes：保存自定义主题方案到 SQLite */
  async "POST /themes"({ hub, req, res }) {
    try {
      const body = await readJsonBody(req);
      const saved = hub.database.themes.upsertCustomTheme(body);
      sendJson(res, 200, { ok: true, theme: saved });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  /** GET /rules：读取 SQLite 受保护域名等安全规则 */
  "GET /rules"({ hub, res }) {
    const protectedDomains = hub.database.securityRules.listPatterns("protected_domain");
    const settings = hub.database.settings.getAll();
    sendJson(res, 200, {
      ok: true,
      protectedDomains,
      guardSensitiveActions: Boolean(settings.guardSensitiveActions),
      allowedTabsOnly: Boolean(settings.allowedTabsOnly),
    });
  },

  /** POST /rules：更新 SQLite 受保护域名与护栏开关 */
  async "POST /rules"({ hub, req, res }) {
    try {
      const body = await readJsonBody(req);
      const domains = Array.isArray(body.protectedDomains)
        ? hub.database.securityRules.replacePatterns("protected_domain", body.protectedDomains)
        : hub.database.securityRules.listPatterns("protected_domain");
      const patch = {};
      if (typeof body.guardSensitiveActions === "boolean") {
        patch.guardSensitiveActions = body.guardSensitiveActions;
      }
      if (typeof body.allowedTabsOnly === "boolean") {
        patch.allowedTabsOnly = body.allowedTabsOnly;
      }
      const settings = hub.database.settings.updateMany(patch);
      sendJson(res, 200, {
        ok: true,
        protectedDomains: domains,
        guardSensitiveActions: Boolean(settings.guardSensitiveActions),
        allowedTabsOnly: Boolean(settings.allowedTabsOnly),
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  },

  /** GET /logs：分页读取最近的 SQLite 操作审计日志 */
  "GET /logs"({ hub, res, reqUrl }) {
    const limit = Number.parseInt(reqUrl.searchParams.get("limit") || "50", 10);
    sendJson(res, 200, { ok: true, logs: hub.database.auditLogs.listRecent(limit) });
  },

  /** DELETE /logs：清空 SQLite 审计日志 */
  "DELETE /logs"({ hub, res }) {
    hub.database.auditLogs.clear();
    sendJson(res, 200, { ok: true });
  },

  /** GET /update-check：查询 GitHub 是否有新版本 */
  async "GET /update-check"({ hub, res, reqUrl }) {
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
  },

  /** POST /update-apply：拉取最新代码并重建 */
  async "POST /update-apply"({ hub, req, res }) {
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
  },

  /** POST /shutdown：优雅停止 Hub 进程 */
  "POST /shutdown"({ hub, res }) {
    sendJson(res, 200, { ok: true, pid: process.pid, shuttingDown: true });
    setTimeout(() => hub.stop().finally(() => process.exit(0)), 60);
  },
};

/**
 * 统一处理本地 HTTP 请求并派发到对应路由处理器
 * @param {import("./ws-hub.js").BridgeHubManager} hub Hub 管理器实例
 * @param {import("node:http").IncomingMessage} req HTTP 请求
 * @param {import("node:http").ServerResponse} res HTTP 响应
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
  const defaultEntry = hub.registry.resolveBrowserEntry();
  const summary = {
    extensionConnected: browsers.length > 0,
    defaultBrowserId: hub.registry.getDefaultBrowserId(),
    browsers,
    clientConnectedAt: defaultEntry?.connectedAt || hub.clientConnectedAt,
    lastHeartbeatAt: defaultEntry?.lastHeartbeatAt || hub.lastHeartbeatAt,
    peerCount: hub.peerClients.size,
    agentCount: hub.peerClients.size + (hub.servesStdio ? 1 : 0),
  };

  const routeKey = `${String(req.method || "GET").toUpperCase()} ${reqUrl.pathname}`;
  const handler = ROUTE_HANDLERS[routeKey];
  if (!handler) {
    sendJson(res, 404, { ok: false, error: "Not Found" });
    return;
  }
  await handler({ hub, req, res, reqUrl, auth, summary });
}
