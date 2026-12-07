// mcp-server/src/index.js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// mcp-server/src/config/constants.js
var BRIDGE_CONFIG = {
  /** 仅绑定本机回环地址，防止局域网暴露 */
  host: "127.0.0.1",
  /** 默认 WebSocket / HTTP 健康检查端口，支持环境变量覆盖 */
  port: Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10),
  /** 单次扩展指令默认超时时间（毫秒） */
  defaultTimeoutMs: 25e3,
  /** 等待扩展或 Hub 就绪的最大阻塞时间（毫秒） */
  bridgeReadyWaitMs: 3500,
  /** Peer 模式断开后尝试重新竞选 Hub 或重连的间隔（毫秒） */
  peerReconnectDelayMs: 250,
  /** MCP 服务注册名称 */
  serverName: "chrome-agent-bridge",
  /** MCP 服务版本号 */
  serverVersion: "1.3.0"
};

// mcp-server/src/bridge/ws-hub.js
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
var BridgeHubManager = class {
  /**
   * 初始化桥接管理器实例
   * @param {typeof BRIDGE_CONFIG} [config] 可选自定义配置对象
   */
  constructor(config = BRIDGE_CONFIG) {
    this.config = config;
    this.mode = "starting";
    this.httpServer = null;
    this.wss = null;
    this.activeExtension = null;
    this.peerClients = /* @__PURE__ */ new Set();
    this.peerRouteMap = /* @__PURE__ */ new Map();
    this.peerSocket = null;
    this.peerReconnectTimer = null;
    this.clientConnectedAt = null;
    this.lastHeartbeatAt = null;
    this.lastNetworkError = null;
    this.readyWaiters = [];
    this.pendingRequests = /* @__PURE__ */ new Map();
    this.wsWatchdogTimer = null;
    this.stopping = false;
  }
  /**
   * 获取当前本机服务的基础 WebSocket 地址
   * @returns {string} WebSocket URL
   */
  getWsUrl() {
    return `ws://${this.config.host}:${this.config.port}`;
  }
  /**
   * 唤醒所有正在等待桥接就绪的调用方
   */
  notifyReady() {
    while (this.readyWaiters.length > 0) {
      const waiter = this.readyWaiters.shift();
      waiter?.();
    }
  }
  /**
   * 批量拒绝所有尚未收到回复的挂起请求
   * @param {string} reason 失败原因描述
   */
  rejectAllPending(reason) {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRequests.delete(reqId);
    }
  }
  /**
   * 启动 Hub 服务；若端口已被占用则自动转入 Peer 中继模式
   */
  start() {
    this.stopping = false;
    this.cleanupHubServers();
    const httpServer = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false
    });
    httpServer.on("upgrade", (req, socket, head) => {
      if (!this.isAllowedUpgradeOrigin(req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });
    wss.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
      const role = reqUrl.searchParams.get("role");
      if (role === "mcp-peer") {
        this.handlePeerConnection(ws);
      } else {
        this.handleExtensionConnection(ws);
      }
    });
    httpServer.once("listening", () => {
      this.httpServer = httpServer;
      this.wss = wss;
      this.mode = "hub";
      this.lastNetworkError = null;
      this.startWsWatchdog();
      console.error(`[chrome-agent-bridge] Hub \u670D\u52A1\u5DF2\u542F\u52A8: ${this.getWsUrl()}`);
    });
    httpServer.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`[chrome-agent-bridge] \u7AEF\u53E3 ${this.config.port} \u5DF2\u88AB\u5360\u7528\uFF0C\u5207\u6362\u4E3A Peer \u4E2D\u7EE7\u6A21\u5F0F`);
        try {
          wss.close();
          httpServer.close();
        } catch {
        }
        this.connectAsPeer();
        return;
      }
      this.lastNetworkError = err?.message || String(err);
      console.error(`[chrome-agent-bridge] Hub \u76D1\u542C\u5F02\u5E38 (${this.getWsUrl()}): ${this.lastNetworkError}`);
    });
    httpServer.listen(this.config.port, this.config.host);
  }
  /**
   * 启动 WebSocket 死链检测定时器，定期发送协议层 ping 以清理睡眠唤醒后的半开连接
   */
  startWsWatchdog() {
    this.stopWsWatchdog();
    this.wsWatchdogTimer = setInterval(() => {
      if (this.peerRouteMap.size > 0) {
        const now = Date.now();
        for (const [reqId, route] of this.peerRouteMap.entries()) {
          if (!route || now - route.createdAt > 7e4) {
            this.peerRouteMap.delete(reqId);
          }
        }
      }
      if (!this.wss) return;
      for (const client of this.wss.clients) {
        if (client.isAlive === false) {
          try {
            client.terminate();
          } catch {
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ping();
        } catch {
        }
      }
    }, 25e3);
    if (typeof this.wsWatchdogTimer.unref === "function") {
      this.wsWatchdogTimer.unref();
    }
  }
  /**
   * 停止 WebSocket 死链检测定时器
   */
  stopWsWatchdog() {
    if (this.wsWatchdogTimer) {
      clearInterval(this.wsWatchdogTimer);
      this.wsWatchdogTimer = null;
    }
  }
  /**
   * 释放旧的 HTTP / WebSocket Server 实例
   */
  cleanupHubServers() {
    this.stopWsWatchdog();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
      }
      this.httpServer = null;
    }
  }
  /**
   * 优雅关闭所有监听与连接，供进程退出时调用
   * @returns {Promise<void>}
   */
  async stop() {
    this.stopping = true;
    if (this.peerReconnectTimer) {
      clearTimeout(this.peerReconnectTimer);
      this.peerReconnectTimer = null;
    }
    this.rejectAllPending("Bridge hub stopping.");
    const ext = this.activeExtension;
    this.activeExtension = null;
    try {
      ext?.close(1e3, "Server shutting down");
    } catch {
    }
    const peer = this.peerSocket;
    this.peerSocket = null;
    try {
      peer?.close(1e3, "Peer shutting down");
    } catch {
    }
    for (const peerClient of this.peerClients) {
      try {
        peerClient.close(1e3, "Server shutting down");
      } catch {
      }
    }
    this.peerClients.clear();
    this.cleanupHubServers();
  }
  /**
   * 读取本机 HTTP POST 请求体并解析为 JSON 对象（限制最大 64 KB）
   * @param {http.IncomingMessage} req 请求对象
   * @returns {Promise<Record<string, any>>} 解析后的 JSON 对象
   */
  readJsonBody(req) {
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
   * 校验 WebSocket 握手请求来源，防止任意网页通过本地回环地址劫持扩展或 Peer 通道
   * @param {http.IncomingMessage} req HTTP 升级请求
   * @returns {boolean} 是否允许握手
   */
  isAllowedUpgradeOrigin(req) {
    const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
    const role = reqUrl.searchParams.get("role");
    const origin = String(req.headers.origin || "").trim();
    if (role === "mcp-peer") {
      return origin === "";
    }
    if (!origin) return true;
    return origin.startsWith("chrome-extension://");
  }
  /**
   * 校验本机 HTTP 请求是否来自浏览器网页跨站调用（拦截网页 CSRF）
   * @param {http.IncomingMessage} req HTTP 请求
   * @returns {boolean} 是否允许处理
   */
  isAllowedHttpRequest(req) {
    const origin = String(req.headers.origin || "").trim();
    if (!origin) return true;
    return origin.startsWith("chrome-extension://");
  }
  /**
   * 统一输出 JSON 格式 HTTP 响应
   * @param {http.ServerResponse} res 响应对象
   * @param {number} statusCode HTTP 状态码
   * @param {Record<string, any>} payload 响应体对象
   */
  sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }
  /**
   * 处理本机 HTTP 请求（供桌面托盘程序查询实时状态与发送联动控制指令）
   * @param {http.IncomingMessage} req 请求对象
   * @param {http.ServerResponse} res 响应对象
   */
  async handleHttpRequest(req, res) {
    if (!this.isAllowedHttpRequest(req)) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
    const extensionConnected = Boolean(
      this.activeExtension && this.activeExtension.readyState === WebSocket.OPEN
    );
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      this.sendJson(res, 200, {
        ok: true,
        service: this.config.serverName,
        version: this.config.serverVersion,
        mode: this.mode,
        wsUrl: this.getWsUrl(),
        extensionConnected,
        clientConnectedAt: this.clientConnectedAt,
        lastHeartbeatAt: this.lastHeartbeatAt,
        peerCount: this.peerClients.size
      });
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/status") {
      if (!extensionConnected) {
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: false,
          peerCount: this.peerClients.size
        });
        return;
      }
      try {
        const status = await this.callExtension("status", {}, 2e3);
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: true,
          peerCount: this.peerClients.size,
          ...status
        });
      } catch (err) {
        this.sendJson(res, 200, {
          ok: false,
          mode: this.mode,
          extensionConnected,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/control") {
      if (!extensionConnected) {
        this.sendJson(res, 503, { ok: false, error: "Extension not connected" });
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const action = String(body.action || "");
        const allowed = /* @__PURE__ */ new Set([
          "toggle_pause",
          "set_theme",
          "set_dock",
          "set_visibility",
          "reload_extension"
        ]);
        if (!allowed.has(action)) {
          this.sendJson(res, 400, { ok: false, error: "Unsupported control action" });
          return;
        }
        const result = await this.callExtension(action, body.params || {}, 2500);
        this.sendJson(res, 200, { ok: true, result });
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    this.sendJson(res, 404, { ok: false, error: "Not Found" });
  }
  /**
   * 处理 Chrome 扩展接入的 WebSocket 连接
   * @param {WebSocket} ws 扩展侧 Socket
   */
  handleExtensionConnection(ws) {
    if (this.activeExtension && this.activeExtension !== ws && this.activeExtension.readyState === WebSocket.OPEN) {
      console.error("[chrome-agent-bridge] \u68C0\u6D4B\u5230\u65B0\u7684\u6269\u5C55\u8FDE\u63A5\uFF0C\u66FF\u6362\u65E7\u8FDE\u63A5");
      try {
        this.activeExtension.close(1e3, "Replaced by newer connection");
      } catch {
      }
    }
    this.activeExtension = ws;
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    this.clientConnectedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.lastHeartbeatAt = this.clientConnectedAt;
    console.error(`[chrome-agent-bridge] Chrome \u6269\u5C55\u5DF2\u8FDE\u63A5: ${this.clientConnectedAt}`);
    this.notifyReady();
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "ping") {
        this.lastHeartbeatAt = (/* @__PURE__ */ new Date()).toISOString();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
        return;
      }
      if (msg.type === "response" && msg.requestId) {
        const route = this.peerRouteMap.get(msg.requestId);
        if (route) {
          this.peerRouteMap.delete(msg.requestId);
          const targetPeer = route.ws;
          if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
            targetPeer.send(JSON.stringify(msg));
          }
          return;
        }
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) return;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Extension action failed"));
        }
      }
    });
    ws.on("close", () => {
      if (this.activeExtension !== ws) return;
      this.activeExtension = null;
      console.error("[chrome-agent-bridge] Chrome \u6269\u5C55\u5DF2\u65AD\u5F00");
      this.rejectAllPending("Chrome extension disconnected while executing command.");
      for (const [reqId, route] of this.peerRouteMap.entries()) {
        const targetPeer = route?.ws;
        if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(
            JSON.stringify({
              type: "response",
              requestId: reqId,
              ok: false,
              error: "Chrome extension disconnected while executing command."
            })
          );
        }
        this.peerRouteMap.delete(reqId);
      }
    });
    ws.on("error", (err) => {
      console.error(`[chrome-agent-bridge] \u6269\u5C55 Socket \u5F02\u5E38: ${err.message}`);
    });
  }
  /**
   * 处理 Peer MCP 客户端连入 Hub 的连接
   * @param {WebSocket} peerWs Peer 侧 Socket
   */
  handlePeerConnection(peerWs) {
    this.peerClients.add(peerWs);
    peerWs.isAlive = true;
    peerWs.on("pong", () => {
      peerWs.isAlive = true;
    });
    console.error(`[chrome-agent-bridge] MCP Peer \u5DF2\u8FDE\u5165\uFF08\u5F53\u524D\u603B\u6570: ${this.peerClients.size}\uFF09`);
    peerWs.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "peer_status" && msg.requestId) {
        const connected = Boolean(
          this.activeExtension && this.activeExtension.readyState === WebSocket.OPEN
        );
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: true,
            result: {
              hubConnectedToExtension: connected,
              clientConnectedAt: this.clientConnectedAt,
              lastHeartbeatAt: this.lastHeartbeatAt
            }
          })
        );
        return;
      }
      if (msg.type === "request" && msg.requestId) {
        if (!this.activeExtension || this.activeExtension.readyState !== WebSocket.OPEN) {
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: `Chrome extension is not connected to ${this.getWsUrl()}. Make sure the Antigravity Chrome Bridge extension is loaded and enabled in your Chrome.`
            })
          );
          return;
        }
        this.peerRouteMap.set(msg.requestId, { ws: peerWs, createdAt: Date.now() });
        try {
          this.activeExtension.send(JSON.stringify(msg));
        } catch (err) {
          this.peerRouteMap.delete(msg.requestId);
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          );
        }
      }
    });
    peerWs.on("close", () => {
      this.peerClients.delete(peerWs);
      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.ws === peerWs) this.peerRouteMap.delete(reqId);
      }
    });
  }
  /**
   * 以 Peer 身份连接到当前运行的 Hub
   */
  connectAsPeer() {
    this.mode = "peer";
    if (this.peerSocket && (this.peerSocket.readyState === WebSocket.OPEN || this.peerSocket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const ws = new WebSocket(`${this.getWsUrl()}/?role=mcp-peer`, {
      perMessageDeflate: false
    });
    this.peerSocket = ws;
    ws.on("open", () => {
      this.lastNetworkError = null;
      console.error("[chrome-agent-bridge] \u5DF2\u4F5C\u4E3A Peer \u63A5\u5165\u73B0\u6709 Hub");
      this.notifyReady();
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "response" && msg.requestId) {
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) return;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Extension action failed"));
        }
      }
    });
    ws.on("close", () => {
      if (this.peerSocket !== ws) return;
      this.peerSocket = null;
      this.rejectAllPending("Hub connection closed; reconnecting...");
      if (!this.stopping && !this.peerReconnectTimer) {
        this.peerReconnectTimer = setTimeout(() => {
          this.peerReconnectTimer = null;
          if (!this.stopping) this.start();
        }, this.config.peerReconnectDelayMs);
      }
    });
    ws.on("error", (err) => {
      this.lastNetworkError = err?.message || String(err);
    });
  }
  /**
   * 判断当前桥接通道是否就绪
   * @returns {boolean} 是否可发送指令
   */
  isBridgeReady() {
    if (this.mode === "hub") {
      return Boolean(this.activeExtension && this.activeExtension.readyState === WebSocket.OPEN);
    }
    if (this.mode === "peer") {
      return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN);
    }
    return false;
  }
  /**
   * 等待桥接链路就绪，超时后抛出清晰提示
   * @param {number} [waitMs] 最大等待毫秒数
   * @returns {Promise<void>}
   */
  ensureBridgeReady(waitMs = this.config.bridgeReadyWaitMs) {
    if (this.isBridgeReady()) {
      return Promise.resolve();
    }
    if (this.lastNetworkError && this.mode === "starting") {
      return Promise.reject(
        new Error(`Local WebSocket port ${this.config.port} error (${this.lastNetworkError}).`)
      );
    }
    return new Promise((resolve, reject) => {
      const onReady = () => {
        if (!this.isBridgeReady()) return;
        clearTimeout(timer);
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        reject(
          new Error(
            `Chrome extension is not connected to ${this.getWsUrl()} (mode=${this.mode}). Make sure the Antigravity Chrome Bridge extension is loaded and enabled in your Chrome.`
          )
        );
      }, waitMs);
      this.readyWaiters.push(onReady);
    });
  }
  /**
   * 向 Chrome 扩展派发指令并等待异步回包
   * @param {string} action 动作名称
   * @param {Record<string, any>} [params] 动作参数
   * @param {number} [timeoutMs] 超时毫秒数
   * @returns {Promise<any>} 扩展执行结果
   */
  async callExtension(action, params = {}, timeoutMs = this.config.defaultTimeoutMs) {
    await this.ensureBridgeReady();
    const targetSocket = this.mode === "hub" ? this.activeExtension : this.peerSocket;
    if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
      throw new Error("Chrome bridge socket is not open.");
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Chrome action "${action}".`));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      try {
        targetSocket.send(
          JSON.stringify({
            type: action === "__peer_status__" ? "peer_status" : "request",
            requestId,
            action,
            params
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  /**
   * 查询完整连接状态（兼容 Hub 与 Peer 两种运行模式）
   * @returns {Promise<Record<string, any>>} 状态对象
   */
  async getFullStatus() {
    if (this.mode === "hub") {
      const connected = Boolean(
        this.activeExtension && this.activeExtension.readyState === WebSocket.OPEN
      );
      if (!connected) {
        return {
          mode: this.mode,
          connected: false,
          wsUrl: this.getWsUrl(),
          hint: `Load the extension in chrome://extensions (Developer mode -> Load unpacked) and make sure it points to ${this.getWsUrl()}.`
        };
      }
      const status = await this.callExtension("status", {}, 5e3);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        clientConnectedAt: this.clientConnectedAt,
        lastHeartbeatAt: this.lastHeartbeatAt,
        ...status
      };
    }
    if (this.mode === "peer" && this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN) {
      const peerStatus = await this.callExtension("__peer_status__", {}, 3e3);
      if (!peerStatus.hubConnectedToExtension) {
        return {
          mode: this.mode,
          connected: false,
          wsUrl: this.getWsUrl(),
          hint: "Hub is running, waiting for the Chrome extension to connect."
        };
      }
      const status = await this.callExtension("status", {}, 5e3);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        ...peerStatus,
        ...status
      };
    }
    return {
      mode: this.mode,
      connected: false,
      wsUrl: this.getWsUrl(),
      lastNetworkError: this.lastNetworkError
    };
  }
};

// mcp-server/src/tools/registry.js
function textResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2)
      }
    ]
  };
}
function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }]
  };
}
async function withToolErrorHandling(fn) {
  try {
    const result = await fn();
    return textResult(result);
  } catch (err) {
    return errorResult(err);
  }
}
function registerAllTools(server, hub, registrars) {
  for (const registerGroup of registrars) {
    registerGroup(server, hub);
  }
}

// mcp-server/src/tools/status-tools.js
import { z } from "zod";
function registerStatusTools(server, hub) {
  server.tool(
    "chrome_status",
    "Check whether the companion Chrome extension is connected, plus current pause/HUD/debugger state.",
    {},
    () => withToolErrorHandling(() => hub.getFullStatus())
  );
  server.tool(
    "chrome_detach_debugger",
    "Detach chrome.debugger from a tab (removes Chrome's debugging infobar after using trusted: true input).",
    {
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("detach_debugger", { tabId }))
  );
  server.tool(
    "chrome_set_status",
    "Update the on-page Chrome HUD status banner and optionally highlight an element to show the user what you are doing or waiting for.",
    {
      state: z.enum(["thinking", "working", "waiting_user", "done", "error"]).describe("HUD status badge state"),
      message: z.string().describe("Status message shown in the Chrome HUD"),
      uid: z.string().optional().describe("Optional element uid to highlight"),
      selector: z.string().optional().describe("Optional CSS selector to highlight"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z.number().int().optional().describe("Optional Chrome tab ID")
    },
    ({ state, message, uid, selector, frameId, tabId }) => withToolErrorHandling(
      () => hub.callExtension("set_status", { state, message, uid, selector, frameId, tabId })
    )
  );
  server.tool(
    "chrome_dialog",
    "Inspect or handle a native browser JavaScript dialog (alert, confirm, prompt, or beforeunload) on a Chrome tab via chrome.debugger.",
    {
      action: z.enum(["status", "accept", "dismiss"]).describe("Query open dialog state, accept (OK), or dismiss (Cancel)"),
      promptText: z.string().optional().describe("Optional text entered when accepting a prompt() dialog"),
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ action, promptText, tabId }) => withToolErrorHandling(
      () => hub.callExtension("dialog", { action, promptText, tabId })
    )
  );
  server.tool(
    "chrome_reload_extension",
    "Reload the companion Chrome extension (chrome.runtime.reload) and automatically refresh the active/controlled tab so updated extension code takes effect without manual chrome://extensions clicks.",
    {
      refreshTabs: z.boolean().optional().describe("Reload active/controlled browser tab after extension reload (default true)")
    },
    ({ refreshTabs }) => withToolErrorHandling(
      () => hub.callExtension("reload_extension", { refreshTabs: refreshTabs ?? true })
    )
  );
}

// mcp-server/src/tools/tab-tools.js
import { z as z2 } from "zod";
function registerTabTools(server, hub) {
  server.tool(
    "chrome_list_tabs",
    "List all open tabs in your desktop Chrome browser.",
    {},
    () => withToolErrorHandling(() => hub.callExtension("list_tabs"))
  );
  server.tool(
    "chrome_search_tabs",
    "Search across all open Chrome tabs by title, URL, and optionally visible page text content.",
    {
      query: z2.string().min(1).describe("Keyword or substring to search for across open tabs"),
      searchContent: z2.boolean().optional().describe("Also search inside visible page text of injectable tabs (default false)"),
      caseSensitive: z2.boolean().optional().describe("Case-sensitive match (default false)"),
      maxResults: z2.number().int().min(1).max(50).optional().describe("Max matched tabs to return (default 15)")
    },
    ({ query, searchContent, caseSensitive, maxResults }) => withToolErrorHandling(
      () => hub.callExtension("search_tabs", {
        query,
        searchContent: searchContent ?? false,
        caseSensitive: caseSensitive ?? false,
        maxResults: maxResults ?? 15
      })
    )
  );
  server.tool(
    "chrome_open_tab",
    "Open a new tab in your desktop Chrome browser, load the URL, and wait for initial load.",
    {
      url: z2.string().describe("URL to open (e.g. https://modelscope.cn)"),
      active: z2.boolean().optional().describe("Bring new tab to foreground (default true)"),
      waitUntil: z2.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'")
    },
    ({ url, active, waitUntil }) => withToolErrorHandling(
      () => hub.callExtension(
        "open_tab",
        { url, active: active ?? true, waitUntil: waitUntil ?? "load" },
        35e3
      )
    )
  );
  server.tool(
    "chrome_navigate",
    "Navigate an existing Chrome tab (or the current active tab) to a URL and wait for load.",
    {
      url: z2.string().describe("Target URL"),
      tabId: z2.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
      waitUntil: z2.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'")
    },
    ({ url, tabId, waitUntil }) => withToolErrorHandling(
      () => hub.callExtension("navigate", { url, tabId, waitUntil: waitUntil ?? "load" }, 35e3)
    )
  );
  server.tool(
    "chrome_select_tab",
    "Activate/focus a specific Chrome tab by tabId.",
    {
      tabId: z2.number().int().describe("Chrome tab ID from chrome_list_tabs")
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("select_tab", { tabId }))
  );
  server.tool(
    "chrome_close_tab",
    "Close a Chrome tab by tabId.",
    {
      tabId: z2.number().int().describe("Chrome tab ID to close")
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("close_tab", { tabId }))
  );
  server.tool(
    "chrome_reload_tab",
    "Reload an existing Chrome tab (or the current active tab) and wait for page load.",
    {
      tabId: z2.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
      bypassCache: z2.boolean().optional().describe("Hard reload ignoring browser cache (default false)"),
      waitUntil: z2.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'")
    },
    ({ tabId, bypassCache, waitUntil }) => withToolErrorHandling(
      () => hub.callExtension(
        "reload_tab",
        { tabId, bypassCache: bypassCache ?? false, waitUntil: waitUntil ?? "load" },
        35e3
      )
    )
  );
  server.tool(
    "chrome_history",
    "Navigate backward or forward in the Chrome tab's browsing history.",
    {
      direction: z2.enum(["back", "forward"]).describe("History direction: back or forward"),
      tabId: z2.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ direction, tabId }) => withToolErrorHandling(() => hub.callExtension("history", { direction, tabId }, 35e3))
  );
}

// mcp-server/src/tools/inspect-tools.js
import { z as z3 } from "zod";
function registerInspectTools(server, hub) {
  server.tool(
    "chrome_snapshot",
    "Capture interactive elements (uid e1, e2... including open Shadow DOM), scrollable containers (uid s1, s2...), page metadata, and visible text excerpt from a Chrome tab. Use compact=true for a token-efficient accessibility-like tree.",
    {
      tabId: z3.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
      maxElements: z3.number().int().min(10).max(500).optional().describe("Max interactive elements to return (default 180)"),
      includeText: z3.boolean().optional().describe("Include visible page text excerpt (default true unless compact=true)"),
      viewportOnly: z3.boolean().optional().describe("Only collect elements intersecting the current viewport to reduce token usage (default false)"),
      compact: z3.boolean().optional().describe("Return token-efficient semantic summary omitting pixel rects and empty metadata (default false)")
    },
    ({ tabId, maxElements, includeText, viewportOnly, compact }) => withToolErrorHandling(
      () => hub.callExtension("snapshot", {
        tabId,
        maxElements: maxElements ?? 180,
        includeText: includeText ?? !(compact ?? false),
        viewportOnly: viewportOnly ?? false,
        compact: compact ?? false
      })
    )
  );
  server.tool(
    "chrome_get_text",
    "Read visible text from the whole page or a specific CSS selector.",
    {
      selector: z3.string().optional().describe("Optional CSS selector to read text from"),
      frameId: z3.number().int().optional().describe("Optional iframe frameId when reading from an iframe"),
      maxLength: z3.number().int().min(200).max(5e4).optional().describe("Max characters to return (default 12000)"),
      tabId: z3.number().int().optional().describe("Optional Chrome tab ID")
    },
    ({ selector, frameId, maxLength, tabId }) => withToolErrorHandling(
      () => hub.callExtension("get_text", {
        selector,
        frameId,
        maxLength: maxLength ?? 12e3,
        tabId
      })
    )
  );
  server.tool(
    "chrome_screenshot",
    "Capture a visible screenshot or full-page screenshot of the Chrome tab, optionally cropped to a uid, CSS selector, or clip box and upscaled for tiny text.",
    {
      tabId: z3.number().int().optional().describe("Optional Chrome tab ID"),
      uid: z3.string().optional().describe("Crop screenshot to this element uid"),
      selector: z3.string().optional().describe("Crop screenshot to this CSS selector"),
      frameId: z3.number().int().optional().describe("Optional iframe frameId when cropping by CSS selector"),
      clip: z3.object({
        x: z3.number(),
        y: z3.number(),
        width: z3.number().positive(),
        height: z3.number().positive()
      }).optional().describe("Explicit viewport CSS pixel crop box"),
      padding: z3.number().min(0).max(100).optional().describe("Extra pixel padding around cropped element (default 8)"),
      scale: z3.number().min(1).max(4).optional().describe("Upscale factor for cropped region (default 2 when cropping, 1 for full viewport)"),
      format: z3.enum(["jpeg", "png"]).optional().describe("Image format (default png when cropping, jpeg for full viewport)"),
      quality: z3.number().int().min(20).max(100).optional().describe("JPEG quality 20-100 (default 85)"),
      hideOverlay: z3.boolean().optional().describe("Temporarily hide the HUD overlay during capture (default true when cropping or fullPage)"),
      annotate: z3.boolean().optional().describe("Overlay temporary Set-of-Mark uid badges (e1, e2...) on visible interactive elements during capture for visual grounding (default false)"),
      fullPage: z3.boolean().optional().describe("Capture the entire scrollable page via CDP Page.captureScreenshot (ignored if uid/selector/clip is provided)"),
      autoDetach: z3.boolean().optional().describe("Automatically detach temporary CDP debugger after fullPage screenshot (default true)")
    },
    async (params) => {
      try {
        const res = await hub.callExtension("screenshot", params, params.fullPage ? 35e3 : void 0);
        return {
          content: [
            {
              type: "image",
              data: res.base64,
              mimeType: res.mimeType
            },
            {
              type: "text",
              text: JSON.stringify({
                tabId: res.tabId,
                title: res.title,
                url: res.url,
                cropped: res.cropped,
                annotated: Boolean(res.annotated),
                fullPage: Boolean(res.fullPage),
                clip: res.clip,
                scale: res.scale,
                width: res.width,
                height: res.height
              })
            }
          ]
        };
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

// mcp-server/src/tools/action-tools.js
import { z as z4 } from "zod";
var modifierEnum = z4.enum(["ctrl", "shift", "alt", "meta"]);
function assertClickTargetProvided(params) {
  if (!params.uid && !params.selector && (params.x === void 0 || params.y === void 0)) {
    throw new Error("Provide uid, selector, or both x and y coordinates.");
  }
}
function registerActionTools(server, hub) {
  server.tool(
    "chrome_click",
    "Move the HUD cursor to an element or (x, y) viewport coordinates, highlight it, and click with real clientX/clientY coordinates. Supports doubleClick, right/middle button, modifiers, iframes, and optional trusted CDP mode.",
    {
      uid: z4.string().optional().describe("Element uid from chrome_snapshot (e.g. e12 or f2_e3)"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z4.number().optional().describe("Viewport X coordinate (useful for Canvas or exact points)"),
      y: z4.number().optional().describe("Viewport Y coordinate (useful for Canvas or exact points)"),
      offsetX: z4.number().optional().describe("Horizontal pixel offset from element center"),
      offsetY: z4.number().optional().describe("Vertical pixel offset from element center"),
      doubleClick: z4.boolean().optional().describe("Dispatch a double click sequence (detail=1 -> detail=2 -> dblclick)"),
      clickCount: z4.number().int().min(1).max(3).optional().describe("Number of clicks (1, 2, or 3)"),
      button: z4.enum(["left", "middle", "right"]).optional().describe("Mouse button (default left)"),
      modifiers: z4.array(modifierEnum).optional().describe("Optional modifier keys held during click"),
      trusted: z4.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent for isTrusted=true (shows Chrome debugging bar while attached)"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("click", params);
    })
  );
  server.tool(
    "chrome_double_click",
    "Double-click an element or (x, y) viewport coordinates (dispatches detail=1, detail=2, and dblclick).",
    {
      uid: z4.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z4.number().optional().describe("Viewport X coordinate"),
      y: z4.number().optional().describe("Viewport Y coordinate"),
      offsetX: z4.number().optional().describe("Horizontal offset from element center"),
      offsetY: z4.number().optional().describe("Vertical offset from element center"),
      modifiers: z4.array(modifierEnum).optional().describe("Optional modifier keys"),
      trusted: z4.boolean().optional().describe("Use chrome.debugger CDP input for isTrusted=true"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("double_click", { ...params, doubleClick: true, clickCount: 2 });
    })
  );
  server.tool(
    "chrome_hover",
    "Move the virtual cursor over an element or (x, y) viewport coordinates and dispatch hover events (pointerover/mouseover/pointerenter/mousemove) to reveal dropdowns or tooltips.",
    {
      uid: z4.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z4.number().optional().describe("Viewport X coordinate"),
      y: z4.number().optional().describe("Viewport Y coordinate"),
      offsetX: z4.number().optional().describe("Horizontal offset from element center"),
      offsetY: z4.number().optional().describe("Vertical offset from element center"),
      trusted: z4.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent mouseMoved for isTrusted=true"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("hover", params);
    })
  );
  server.tool(
    "chrome_drag",
    "Press mouse down at source, smoothly interpolate pointermove/mousemove (and HTML5 drag events) across multiple steps, and release at target.",
    {
      fromUid: z4.string().optional().describe("Source element uid from chrome_snapshot"),
      fromSelector: z4.string().optional().describe("Source CSS selector"),
      fromX: z4.number().optional().describe("Source viewport X coordinate"),
      fromY: z4.number().optional().describe("Source viewport Y coordinate"),
      fromOffsetX: z4.number().optional().describe("Horizontal offset from source center"),
      fromOffsetY: z4.number().optional().describe("Vertical offset from source center"),
      toUid: z4.string().optional().describe("Destination element uid from chrome_snapshot"),
      toSelector: z4.string().optional().describe("Destination CSS selector"),
      toX: z4.number().optional().describe("Destination viewport X coordinate"),
      toY: z4.number().optional().describe("Destination viewport Y coordinate"),
      toOffsetX: z4.number().optional().describe("Horizontal offset from destination center"),
      toOffsetY: z4.number().optional().describe("Vertical offset from destination center"),
      offsetX: z4.number().optional().describe("Relative X delta from source point (if toUid/toX omitted)"),
      offsetY: z4.number().optional().describe("Relative Y delta from source point (if toUid/toX omitted)"),
      steps: z4.number().int().min(2).max(60).optional().describe("Number of interpolated move steps (default 10)"),
      durationMs: z4.number().int().min(40).max(3e3).optional().describe("Total drag duration in ms (default 140)"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when dragging inside an iframe"),
      trusted: z4.boolean().optional().describe("Use chrome.debugger CDP mouse events for isTrusted=true"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    (params) => withToolErrorHandling(() => hub.callExtension("drag", params))
  );
  server.tool(
    "chrome_fill",
    "Visually highlight an input/textarea/contenteditable element and type text into it (works with React/Vue inputs).",
    {
      text: z4.string().describe("Text value to enter"),
      uid: z4.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      clear: z4.boolean().optional().describe("Clear existing value before typing (default true)"),
      pressEnter: z4.boolean().optional().describe("Dispatch Enter key after typing (default false)"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    ({ text, uid, selector, frameId, clear, pressEnter, tabId, label }) => withToolErrorHandling(async () => {
      if (!uid && !selector) {
        throw new Error("Provide either uid or selector.");
      }
      return hub.callExtension("fill", {
        text,
        uid,
        selector,
        frameId,
        clear: clear ?? true,
        pressEnter: pressEnter ?? false,
        tabId,
        label
      });
    })
  );
  server.tool(
    "chrome_set_input_files",
    "Assign one or more local file paths directly to an <input type='file'> element via CDP without opening a native OS file picker.",
    {
      files: z4.array(z4.string().min(1)).min(1).describe("Absolute local file paths to attach"),
      uid: z4.string().optional().describe("File input uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector for the <input type='file'> element"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    ({ files, uid, selector, frameId, tabId, label }) => withToolErrorHandling(async () => {
      if (!uid && !selector) {
        throw new Error("Provide either uid or selector.");
      }
      return hub.callExtension("set_input_files", { files, uid, selector, frameId, tabId, label });
    })
  );
  server.tool(
    "chrome_select_option",
    "Select one or multiple options in a <select> dropdown by value/text (or values/texts arrays for <select multiple>).",
    {
      uid: z4.string().optional().describe("Select element uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      value: z4.string().optional().describe("Single option value attribute"),
      text: z4.string().optional().describe("Single option visible text"),
      values: z4.array(z4.string()).optional().describe("Multiple option values (for <select multiple>)"),
      texts: z4.array(z4.string()).optional().describe("Multiple option visible texts (for <select multiple>)"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID")
    },
    ({ uid, selector, frameId, value, text, values, texts, tabId }) => withToolErrorHandling(async () => {
      if (!uid && !selector) throw new Error("Provide either uid or selector.");
      if (value === void 0 && text === void 0 && (!Array.isArray(values) || values.length === 0) && (!Array.isArray(texts) || texts.length === 0)) {
        throw new Error("Provide value, text, values, or texts.");
      }
      return hub.callExtension("select_option", { uid, selector, frameId, value, text, values, texts, tabId });
    })
  );
  server.tool(
    "chrome_check",
    "Idempotently set a checkbox, switch, or radio control to checked or unchecked (clicks only when current state differs).",
    {
      checked: z4.boolean().describe("Desired checked state (true = checked, false = unchecked)"),
      uid: z4.string().optional().describe("Control uid from chrome_snapshot"),
      selector: z4.string().optional().describe("CSS selector fallback"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID"),
      label: z4.string().optional().describe("Optional short description shown in the on-page HUD")
    },
    ({ checked, uid, selector, frameId, tabId, label }) => withToolErrorHandling(async () => {
      if (!uid && !selector) throw new Error("Provide either uid or selector.");
      return hub.callExtension("check", { checked, uid, selector, frameId, tabId, label });
    })
  );
  server.tool(
    "chrome_press_key",
    "Dispatch a keyboard key press (with optional modifier keys like ctrl/shift/alt/meta) on an element or document.activeElement.",
    {
      key: z4.string().describe("Key name, e.g. Enter, Escape, Tab, ArrowDown, a, c, v"),
      modifiers: z4.array(modifierEnum).optional().describe("Modifier keys held during key press, e.g. ['ctrl'] or ['ctrl', 'shift']"),
      uid: z4.string().optional().describe("Optional target element uid"),
      selector: z4.string().optional().describe("Optional target CSS selector"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      trusted: z4.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchKeyEvent for isTrusted=true"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID")
    },
    ({ key, modifiers, uid, selector, frameId, trusted, tabId }) => withToolErrorHandling(
      () => hub.callExtension("press_key", { key, modifiers, uid, selector, frameId, trusted, tabId })
    )
  );
  server.tool(
    "chrome_scroll",
    "Scroll the page, scroll an element into view, or scroll a specific overflow container by pixels (using containerUid or containerSelector).",
    {
      direction: z4.enum(["down", "up", "top", "bottom", "left", "right"]).optional().describe("Scroll direction (default down)"),
      amount: z4.number().int().min(20).max(1e4).optional().describe("Pixels to scroll for up/down/left/right (default 600)"),
      containerUid: z4.string().optional().describe("Scrollable container uid from chrome_snapshot (e.g. s1 or e5)"),
      containerSelector: z4.string().optional().describe("CSS selector for an internal scrollable container"),
      uid: z4.string().optional().describe("Scroll a specific target element uid into view"),
      selector: z4.string().optional().describe("Scroll a specific CSS selector into view"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when scrolling inside an iframe"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID")
    },
    (params) => withToolErrorHandling(
      () => hub.callExtension("scroll", {
        direction: params.direction ?? "down",
        amount: params.amount ?? 600,
        containerUid: params.containerUid,
        containerSelector: params.containerSelector,
        uid: params.uid,
        selector: params.selector,
        frameId: params.frameId,
        tabId: params.tabId
      })
    )
  );
  server.tool(
    "chrome_wait",
    "Wait for text, a CSS selector, or URL substring to appear (or disappear when hidden=true), or wait a fixed duration.",
    {
      text: z4.string().optional().describe("Wait until visible page text includes (or lacks when hidden=true) this substring"),
      selector: z4.string().optional().describe("Wait until this CSS selector exists (or disappears when hidden=true) in the DOM"),
      urlIncludes: z4.string().optional().describe("Wait until location.href includes this substring"),
      hidden: z4.boolean().optional().describe("When true, wait until the specified selector or text is no longer present (default false)"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when waiting inside an iframe"),
      ms: z4.number().int().min(100).max(3e4).optional().describe("Timeout or fixed sleep in milliseconds (default 8000 if condition given, else 1000)"),
      tabId: z4.number().int().optional().describe("Optional Chrome tab ID")
    },
    ({ text, selector, urlIncludes, hidden, frameId, ms, tabId }) => withToolErrorHandling(() => {
      const hasCondition = Boolean(text || selector || urlIncludes);
      const timeoutMs = ms ?? (hasCondition ? 8e3 : 1e3);
      return hub.callExtension(
        "wait",
        { text, selector, urlIncludes, hidden: hidden ?? false, frameId, ms: timeoutMs, tabId },
        timeoutMs + 5e3
      );
    })
  );
  server.tool(
    "chrome_batch",
    "Execute a sequence of browser actions (click, double_click, hover, drag, fill, set_input_files, dialog, press_key, scroll, wait, navigate, reload_tab, history, snapshot, evaluate, set_status) in a single MCP round-trip to minimize latency.",
    {
      actions: z4.array(
        z4.object({
          action: z4.enum([
            "navigate",
            "reload_tab",
            "history",
            "click",
            "double_click",
            "hover",
            "drag",
            "fill",
            "set_input_files",
            "dialog",
            "select_option",
            "check",
            "press_key",
            "scroll",
            "wait",
            "snapshot",
            "get_text",
            "evaluate",
            "set_status"
          ]),
          params: z4.record(z4.any()).optional()
        })
      ).min(1).max(30).describe("Ordered list of actions to execute sequentially"),
      tabId: z4.number().int().optional().describe("Default tabId applied to steps that omit tabId"),
      stopOnError: z4.boolean().optional().describe("Stop immediately on first step error (default true)")
    },
    ({ actions, tabId, stopOnError }) => withToolErrorHandling(
      () => hub.callExtension("batch", { actions, tabId, stopOnError: stopOnError ?? true }, 6e4)
    )
  );
}

// mcp-server/src/tools/debug-tools.js
import { z as z5 } from "zod";
function registerDebugTools(server, hub) {
  server.tool(
    "chrome_console",
    "Capture or read browser console logs (console.log/warn/error and uncaught errors) for a Chrome tab via chrome.debugger.",
    {
      action: z5.enum(["enable", "read", "clear", "disable"]).describe("Enable capture, read buffered logs, clear buffer, or disable capture"),
      level: z5.enum(["all", "log", "info", "warn", "error"]).optional().describe("Filter read logs by severity level (default all)"),
      limit: z5.number().int().min(1).max(200).optional().describe("Maximum number of latest log entries to return (default 50)"),
      tabId: z5.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ action, level, limit, tabId }) => withToolErrorHandling(
      () => hub.callExtension("console", {
        action,
        level: level ?? "all",
        limit: limit ?? 50,
        tabId
      })
    )
  );
  server.tool(
    "chrome_network",
    "Capture or inspect HTTP/XHR/Fetch network requests and status codes for a Chrome tab via chrome.debugger.",
    {
      action: z5.enum(["enable", "read", "clear", "disable"]).describe("Enable network tracking, read captured requests, clear buffer, or disable tracking"),
      urlIncludes: z5.string().optional().describe("Filter captured requests whose URL contains this substring"),
      failedOnly: z5.boolean().optional().describe("Only return failed or HTTP >= 400 requests (default false)"),
      limit: z5.number().int().min(1).max(200).optional().describe("Maximum number of latest requests to return (default 50)"),
      tabId: z5.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ action, urlIncludes, failedOnly, limit, tabId }) => withToolErrorHandling(
      () => hub.callExtension("network", {
        action,
        urlIncludes,
        failedOnly: failedOnly ?? false,
        limit: limit ?? 50,
        tabId
      })
    )
  );
  server.tool(
    "chrome_evaluate",
    "Evaluate a JavaScript expression or async function body in the page's MAIN world and return its JSON-serializable result.",
    {
      expression: z5.string().min(1).describe("JavaScript expression or async IIFE to evaluate in the page context"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId"),
      awaitPromise: z5.boolean().optional().describe("Await returned Promise if expression evaluates to a Promise (default true)"),
      trusted: z5.boolean().optional().describe("Use CDP Runtime.evaluate instead of chrome.scripting.executeScript (default false)"),
      tabId: z5.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab")
    },
    ({ expression, frameId, awaitPromise, trusted, tabId }) => withToolErrorHandling(
      () => hub.callExtension("evaluate", {
        expression,
        frameId,
        awaitPromise: awaitPromise ?? true,
        trusted: trusted ?? false,
        tabId
      })
    )
  );
}

// mcp-server/src/index.js
function isDaemonMode(argv) {
  return argv.includes("--daemon") || argv.includes("--hub-only");
}
async function main() {
  const hub = new BridgeHubManager(BRIDGE_CONFIG);
  hub.start();
  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (isDaemonMode(process.argv.slice(2))) {
    console.error("[chrome-agent-bridge] \u8FD0\u884C\u4E8E\u7EAF\u5B88\u62A4\u6A21\u5F0F (--daemon)");
    return;
  }
  const server = new McpServer({
    name: BRIDGE_CONFIG.serverName,
    version: BRIDGE_CONFIG.serverVersion
  });
  registerAllTools(server, hub, [
    registerStatusTools,
    registerTabTools,
    registerInspectTools,
    registerActionTools,
    registerDebugTools
  ]);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[chrome-agent-bridge] MCP stdio \u901A\u9053\u5DF2\u8FDE\u63A5");
}
main().catch((err) => {
  console.error("[chrome-agent-bridge] \u542F\u52A8\u81F4\u547D\u9519\u8BEF:", err);
  process.exit(1);
});
