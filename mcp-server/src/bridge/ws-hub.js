/**
 * WebSocket Hub / Peer 双向中继与本机 HTTP 状态服务模块
 *
 * 职责说明：
 * 1. 首个启动的实例作为 Hub 占用本地端口，同时承载 HTTP `/health` 查询与 WebSocket 升级。
 * 2. 后续并发启动的 MCP 实例遇到端口占用（EADDRINUSE）时，自动退避为 Peer 客户端并透过 Hub 转发指令。
 * 3. 当 Hub 退出时，Peer 会在短延迟后自动重新竞选成为新的 Hub，保证多会话切换不断连。
 */

import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { BRIDGE_CONFIG } from "../config/constants.js";

/**
 * 桥接中继管理器类
 * 封装 Hub/Peer 状态机、扩展长连接维护、请求超时管理与 HTTP 状态接口。
 */
export class BridgeHubManager {
  /**
   * 初始化桥接管理器实例
   * @param {typeof BRIDGE_CONFIG} [config] 可选自定义配置对象
   */
  constructor(config = BRIDGE_CONFIG) {
    /** 运行配置 */
    this.config = config;
    /** 当前运行角色：starting | hub | peer */
    this.mode = "starting";
    /** HTTP 基础服务器实例（Hub 模式下有效） */
    this.httpServer = null;
    /** WebSocket 无独立端口升级服务（Hub 模式下有效） */
    this.wss = null;
    /** 当前连接的 Chrome 扩展 WebSocket 客户端 */
    this.activeExtension = null;
    /** 当前连接过来的其他 MCP Peer 客户端集合 */
    this.peerClients = new Set();
    /** 请求 ID 到来源 Peer 的路由表，用于将扩展响应精准回传 */
    this.peerRouteMap = new Map();
    /** Peer 模式下连向 Hub 的 WebSocket 客户端 */
    this.peerSocket = null;
    /** Peer 模式重连定时器 */
    this.peerReconnectTimer = null;
    /** 扩展最近一次连接时间（ISO 字符串） */
    this.clientConnectedAt = null;
    /** 扩展最近一次心跳时间（ISO 字符串） */
    this.lastHeartbeatAt = null;
    /** 最近一次网络错误信息 */
    this.lastNetworkError = null;
    /** 等待桥接就绪的回调队列 */
    this.readyWaiters = [];
    /** 待返回结果的挂起请求表（requestId -> { resolve, reject, timer }） */
    this.pendingRequests = new Map();
    /** WebSocket 死链检测心跳定时器 */
    this.wsWatchdogTimer = null;
    /** 是否处于主动停止阶段（防止 stop() 后触发 Peer 重连） */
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
      perMessageDeflate: false,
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
      console.error(`[chrome-agent-bridge] Hub 服务已启动: ${this.getWsUrl()}`);
    });

    httpServer.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`[chrome-agent-bridge] 端口 ${this.config.port} 已被占用，切换为 Peer 中继模式`);
        try {
          wss.close();
          httpServer.close();
        } catch {
          // 忽略关闭异常
        }
        this.connectAsPeer();
        return;
      }

      this.lastNetworkError = err?.message || String(err);
      console.error(`[chrome-agent-bridge] Hub 监听异常 (${this.getWsUrl()}): ${this.lastNetworkError}`);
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
          if (!route || now - route.createdAt > 70000) {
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
            // 忽略异常
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ping();
        } catch {
          // 忽略异常
        }
      }
    }, 25000);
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
        // 忽略关闭异常
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
        // 忽略关闭异常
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
      ext?.close(1000, "Server shutting down");
    } catch {
      // 忽略
    }
    const peer = this.peerSocket;
    this.peerSocket = null;
    try {
      peer?.close(1000, "Peer shutting down");
    } catch {
      // 忽略
    }
    for (const peerClient of this.peerClients) {
      try {
        peerClient.close(1000, "Server shutting down");
      } catch {
        // 忽略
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
      // Peer 端为本机 Node.js 进程，不应携带浏览器网页 Origin
      return origin === "";
    }

    // Chrome 扩展连接允许 chrome-extension:// 来源（或本地非浏览器调试客户端无 Origin）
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
        peerCount: this.peerClients.size,
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/status") {
      if (!extensionConnected) {
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: false,
          peerCount: this.peerClients.size,
        });
        return;
      }
      try {
        const status = await this.callExtension("status", {}, 2000);
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: true,
          peerCount: this.peerClients.size,
          ...status,
        });
      } catch (err) {
        this.sendJson(res, 200, {
          ok: false,
          mode: this.mode,
          extensionConnected,
          error: err instanceof Error ? err.message : String(err),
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
        const allowed = new Set([
          "toggle_pause",
          "set_theme",
          "set_dock",
          "set_visibility",
          "reload_extension",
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
          error: err instanceof Error ? err.message : String(err),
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
      console.error("[chrome-agent-bridge] 检测到新的扩展连接，替换旧连接");
      try {
        this.activeExtension.close(1000, "Replaced by newer connection");
      } catch {
        // 忽略
      }
    }

    this.activeExtension = ws;
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    this.clientConnectedAt = new Date().toISOString();
    this.lastHeartbeatAt = this.clientConnectedAt;
    console.error(`[chrome-agent-bridge] Chrome 扩展已连接: ${this.clientConnectedAt}`);
    this.notifyReady();

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === "ping") {
        this.lastHeartbeatAt = new Date().toISOString();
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
      console.error("[chrome-agent-bridge] Chrome 扩展已断开");
      this.rejectAllPending("Chrome extension disconnected while executing command.");

      for (const [reqId, route] of this.peerRouteMap.entries()) {
        const targetPeer = route?.ws;
        if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(
            JSON.stringify({
              type: "response",
              requestId: reqId,
              ok: false,
              error: "Chrome extension disconnected while executing command.",
            })
          );
        }
        this.peerRouteMap.delete(reqId);
      }
    });

    ws.on("error", (err) => {
      console.error(`[chrome-agent-bridge] 扩展 Socket 异常: ${err.message}`);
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
    console.error(`[chrome-agent-bridge] MCP Peer 已连入（当前总数: ${this.peerClients.size}）`);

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
              lastHeartbeatAt: this.lastHeartbeatAt,
            },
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
              error: `Chrome extension is not connected to ${this.getWsUrl()}. Make sure the Antigravity Chrome Bridge extension is loaded and enabled in your Chrome.`,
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
              error: err instanceof Error ? err.message : String(err),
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
    if (
      this.peerSocket &&
      (this.peerSocket.readyState === WebSocket.OPEN ||
        this.peerSocket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const ws = new WebSocket(`${this.getWsUrl()}/?role=mcp-peer`, {
      perMessageDeflate: false,
    });
    this.peerSocket = ws;

    ws.on("open", () => {
      this.lastNetworkError = null;
      console.error("[chrome-agent-bridge] 已作为 Peer 接入现有 Hub");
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
            params,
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
          hint: `Load the extension in chrome://extensions (Developer mode -> Load unpacked) and make sure it points to ${this.getWsUrl()}.`,
        };
      }
      const status = await this.callExtension("status", {}, 5000);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        clientConnectedAt: this.clientConnectedAt,
        lastHeartbeatAt: this.lastHeartbeatAt,
        ...status,
      };
    }

    if (this.mode === "peer" && this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN) {
      const peerStatus = await this.callExtension("__peer_status__", {}, 3000);
      if (!peerStatus.hubConnectedToExtension) {
        return {
          mode: this.mode,
          connected: false,
          wsUrl: this.getWsUrl(),
          hint: "Hub is running, waiting for the Chrome extension to connect.",
        };
      }
      const status = await this.callExtension("status", {}, 5000);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        ...peerStatus,
        ...status,
      };
    }

    return {
      mode: this.mode,
      connected: false,
      wsUrl: this.getWsUrl(),
      lastNetworkError: this.lastNetworkError,
    };
  }
}
