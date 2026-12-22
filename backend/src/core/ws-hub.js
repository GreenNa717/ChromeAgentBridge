/**
 * WebSocket Hub / Peer 双向中继核心调度模块
 *
 * 职责说明：
 * 1. 首个实例作为 Hub 绑定本地回环端口，托管多浏览器扩展连接、MCP Peer 转发与本地 HTTP 路由。
 * 2. 并发启动的其余 MCP 实例自动降级为 Peer，持独立 `sessionId` 接入，避免会话间互相覆盖目标浏览器。
 * 3. 接入独立 SQLite 数据库门面，记录关键连接与操作审计日志，并在后台执行温和自动更新。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { APP_META } from "../../../shared/constants.js";
import { getBridgeDatabase } from "../../../database/repositories.js";
import { authorizeUpgradeRequest, ensureLocalBridgeToken, verifyBridgeToken } from "./auth.js";
import { BrowserRegistry } from "./browser-registry.js";
import { handleHubHttpRequest } from "./http-router.js";
import { readLocalBridgeSettings } from "./native-host.js";
import { UpdateManager } from "./updater.js";

/**
 * 桥接中继管理器类
 */
export class BridgeHubManager {
  /**
   * 构造 Hub/Peer 中继管理器
   * @param {Record<string, any>} config 运行时配置对象
   * @param {{ database?: import("../../../database/repositories.js").BridgeDatabase }} [deps={}] 可注入依赖
   */
  constructor(config, deps = {}) {
    /** 当前运行配置 */
    this.config = config;
    /** SQLite 持久化数据库门面 */
    this.database = deps.database || getBridgeDatabase();
    /** 当前实例专属会话 ID */
    this.sessionId = `session-${crypto.randomUUID()}`;
    /** 本机共享鉴权 Token */
    this.bridgeToken = ensureLocalBridgeToken();
    /** 运行角色：starting | hub | peer */
    this.mode = "starting";
    /** HTTP 基础服务器 */
    this.httpServer = null;
    /** WebSocket 服务器 */
    this.wss = null;
    /** 多浏览器注册表 */
    this.registry = new BrowserRegistry();
    /** 已接入的 MCP Peer 集合 */
    this.peerClients = new Set();
    /** 当前进程是否同时直接承载 MCP stdio 会话 */
    this.servesStdio = false;
    /** Peer 请求路由表（requestId -> { ws, browserId, createdAt }） */
    this.peerRouteMap = new Map();
    /** Peer 模式连向 Hub 的客户端 Socket */
    this.peerSocket = null;
    /** Peer 模式感知 Hub 下游是否有扩展在线 */
    this.peerHasExtensions = false;
    /** Peer 断线重连定时器 */
    this.peerReconnectTimer = null;
    /** 最近扩展连接时间 */
    this.clientConnectedAt = null;
    /** 最近扩展心跳时间 */
    this.lastHeartbeatAt = null;
    /** 最近网络错误信息 */
    this.lastNetworkError = null;
    /** 等待通道就绪的回调队列 */
    this.readyWaiters = [];
    /** 挂起请求表（requestId -> Promise 控制器） */
    this.pendingRequests = new Map();
    /** WebSocket 死链检测定时器 */
    this.wsWatchdogTimer = null;
    /** GitHub 自动更新管理器 */
    this.updater = new UpdateManager(undefined, this.database);
    /** 后台周期更新定时器 */
    this.autoUpdateTimer = null;
    /** 启动后首轮更新检查定时器 */
    this.autoUpdateStartupTimer = null;
    /** 停止标志位 */
    this.stopping = false;
  }

  /**
   * 获取本地 WebSocket 监听地址
   * @returns {string}
   */
  getWsUrl() {
    return `ws://${this.config.host}:${this.config.port}`;
  }

  /**
   * 写入一条系统或连接审计日志（容错静默，不阻断主流程）
   * @param {string} source 来源标识
   * @param {string} action 动作名
   * @param {string} status 状态
   * @param {string} summary 简明描述
   * @param {string} [browserId=""] 关联浏览器 ID
   */
  recordAudit(source, action, status, summary, browserId = "") {
    try {
      this.database.auditLogs.append({ source, browserId, action, status, summary });
    } catch {
      // 忽略日志写盘异常
    }
  }

  /**
   * 唤醒所有等待桥接就绪的调用方
   */
  notifyReady() {
    for (const waiter of [...this.readyWaiters]) {
      waiter?.();
    }
  }

  /**
   * 拒绝当前挂起中的指令请求（可限定只拒绝指定浏览器）
   * @param {string} reason 拒绝原因
   * @param {string | null} [browserId=null] 指定 browserId
   */
  rejectAllPending(reason, browserId = null) {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      if (browserId && pending.browserId && pending.browserId !== browserId) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRequests.delete(reqId);
    }
  }

  /**
   * 启动本地 Hub 服务；若端口已占用则自动降级为 Peer 中继模式
   */
  start() {
    this.stopping = false;
    this.cleanupHubServers();
    this.bridgeToken = ensureLocalBridgeToken();

    const httpServer = http.createServer((req, res) => {
      handleHubHttpRequest(this, req, res);
    });

    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
    });

    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
      const auth = authorizeUpgradeRequest(req, reqUrl, this.bridgeToken);
      if (!auth.ok) {
        const statusLine = auth.status === 401 ? "401 Unauthorized" : "403 Forbidden";
        socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req, reqUrl, auth);
      });
    });

    wss.on("connection", (ws, req, reqUrl, auth) => {
      const urlObj = reqUrl || new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
      const role = urlObj.searchParams.get("role");
      if (role === "mcp-peer") {
        const peerSessionId = urlObj.searchParams.get("sessionId") || `peer-${crypto.randomUUID()}`;
        this.handlePeerConnection(ws, peerSessionId);
      } else {
        this.handleExtensionConnection(ws, req, Boolean(auth?.authenticated));
      }
    });

    httpServer.once("listening", () => {
      this.httpServer = httpServer;
      this.wss = wss;
      this.mode = "hub";
      this.lastNetworkError = null;
      this.notifyReady();
      this.startWsWatchdog();
      this.startAutoUpdateLoop();
      this.recordAudit("hub", "start", "ok", `Hub 已启动监听 ${this.getWsUrl()}`);
      console.error(`[${APP_META.serviceName}] Hub 服务已启动: ${this.getWsUrl()}`);
    });

    httpServer.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`[${APP_META.serviceName}] 端口 ${this.config.port} 已被占用，切换为 Peer 中继模式`);
        try {
          wss.close();
          httpServer.close();
        } catch {
          // 忽略异常
        }
        this.connectAsPeer();
        return;
      }
      this.lastNetworkError = err?.message || String(err);
      console.error(`[${APP_META.serviceName}] Hub 监听异常 (${this.getWsUrl()}): ${this.lastNetworkError}`);
    });

    httpServer.listen(this.config.port, this.config.host);
  }

  /**
   * 启动 25 秒 WebSocket 协议心跳看门狗与超时 Peer 路由清理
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
    this.wsWatchdogTimer.unref?.();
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
   * 释放旧 HTTP/WebSocket Server 资源
   */
  cleanupHubServers() {
    this.stopWsWatchdog();
    this.stopAutoUpdateLoop();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // 忽略异常
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.closeAllConnections?.();
        this.httpServer.close();
      } catch {
        // 忽略异常
      }
      this.httpServer = null;
    }
  }

  /**
   * 优雅停止服务、断开连接并释放端口
   * @returns {Promise<void>}
   */
  async stop() {
    this.stopping = true;
    if (this.peerReconnectTimer) {
      clearTimeout(this.peerReconnectTimer);
      this.peerReconnectTimer = null;
    }
    this.rejectAllPending("Bridge hub stopping.");
    for (const entry of this.registry.browsers.values()) {
      try {
        entry.ws?.close(1000, "Server shutting down");
      } catch {
        // 忽略异常
      }
    }
    this.registry.browsers.clear();
    this.registry.socketToBrowserId.clear();
    this.registry.sessionDefaults.clear();
    this.registry.globalDefaultBrowserId = null;

    const peer = this.peerSocket;
    this.peerSocket = null;
    try {
      peer?.close(1000, "Peer shutting down");
    } catch {
      // 忽略异常
    }
    for (const peerClient of this.peerClients) {
      try {
        peerClient.close(1000, "Server shutting down");
      } catch {
        // 忽略异常
      }
    }
    this.peerClients.clear();
    this.cleanupHubServers();
  }

  /**
   * 激活通过鉴权的浏览器扩展连接
   * @param {WebSocket} ws 扩展 Socket
   * @param {string} origin 扩展来源 Origin
   */
  activateExtensionConnection(ws, origin) {
    const initial = this.registry.registerPendingSocket(ws, origin);
    this.clientConnectedAt = initial.connectedAt;
    this.lastHeartbeatAt = initial.lastHeartbeatAt;
    console.error(`[${APP_META.serviceName}] 浏览器扩展已连接 [${initial.browserId}]`);
    this.notifyReady();
    this.broadcastExtensionsStateToPeers();
  }

  /**
   * 处理浏览器扩展 WebSocket 生命周期与首帧 auth 握手
   * @param {WebSocket} ws 扩展 Socket
   * @param {http.IncomingMessage} [req] 握手请求
   * @param {boolean} [preAuthenticated=false] 是否已在升级头完成鉴权
   */
  handleExtensionConnection(ws, req, preAuthenticated = false) {
    const origin = String(req?.headers?.origin || "").trim();
    let authenticated = Boolean(preAuthenticated);
    let authTimer = null;

    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    if (authenticated) {
      this.activateExtensionConnection(ws, origin);
    } else {
      authTimer = setTimeout(() => {
        authTimer = null;
        if (authenticated) return;
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "auth_error", error: "Authentication timeout" }));
          }
          ws.close(4001, "Authentication timeout");
        } catch {
          // 忽略异常
        }
      }, 2500);
    }

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!authenticated) {
        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        if (msg?.type !== "auth") {
          try {
            ws.send(JSON.stringify({ type: "auth_error", error: "Unauthorized: auth frame required first" }));
            ws.close(4001, "Unauthorized");
          } catch {
            // 忽略异常
          }
          return;
        }
        const candidate = String(msg.token || "").trim();
        if (!verifyBridgeToken(candidate, this.bridgeToken)) {
          try {
            ws.send(JSON.stringify({ type: "auth_error", error: "Invalid bridge token" }));
            ws.close(4001, "Unauthorized");
          } catch {
            // 忽略异常
          }
          return;
        }
        authenticated = true;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "auth_ok" }));
        }
        this.activateExtensionConnection(ws, origin);
        return;
      }

      if (msg.type === "hello") {
        const updated = this.registry.handleHello(ws, msg);
        if (updated) {
          this.recordAudit(
            "extension",
            "connect",
            "ok",
            `${updated.browserName} (${updated.browserId}) 已上线`,
            updated.browserId
          );
          console.error(
            `[${APP_META.serviceName}] 浏览器注册完成: ${updated.browserName} (${updated.browserId})`
          );
        }
        return;
      }

      if (msg.type === "ping") {
        const curId = this.registry.socketToBrowserId.get(ws);
        const curEntry = curId ? this.registry.browsers.get(curId) : null;
        const tsIso = new Date().toISOString();
        if (curEntry) curEntry.lastHeartbeatAt = tsIso;
        this.lastHeartbeatAt = tsIso;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
        return;
      }

      if (msg.type === "response" && msg.requestId) {
        const route = this.peerRouteMap.get(msg.requestId);
        if (route) {
          this.peerRouteMap.delete(msg.requestId);
          if (route.ws && route.ws.readyState === WebSocket.OPEN) {
            route.ws.send(JSON.stringify(msg));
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
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (!authenticated) return;
      const closedId = this.registry.removeSocket(ws);
      if (!closedId) return;
      this.recordAudit("extension", "disconnect", "warn", `浏览器扩展已断开`, closedId);
      console.error(`[${APP_META.serviceName}] 浏览器扩展已断开 [${closedId}]`);
      this.broadcastExtensionsStateToPeers();

      this.rejectAllPending(
        `Browser extension "${closedId}" disconnected while executing command.`,
        closedId
      );

      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.browserId && route.browserId !== closedId) continue;
        if (route?.ws && route.ws.readyState === WebSocket.OPEN) {
          route.ws.send(
            JSON.stringify({
              type: "response",
              requestId: reqId,
              ok: false,
              error: `Browser extension "${closedId}" disconnected while executing command.`,
            })
          );
        }
        this.peerRouteMap.delete(reqId);
      }
    });

    ws.on("error", (err) => {
      console.error(`[${APP_META.serviceName}] 扩展 Socket 异常: ${err.message}`);
    });
  }

  /**
   * 广播当前 Hub 下游是否存在在线扩展给全部 Peer
   */
  broadcastExtensionsStateToPeers() {
    if (this.peerClients.size === 0) return;
    const payload = JSON.stringify({
      type: "hub_extensions_state",
      connected: this.registry.browsers.size > 0,
    });
    for (const peerClient of this.peerClients) {
      if (peerClient.readyState === WebSocket.OPEN) {
        try {
          peerClient.send(payload);
        } catch {
          // 忽略瞬时断开异常
        }
      }
    }
  }

  /**
   * 处理连入的 MCP Peer 会话并路由请求到指定浏览器扩展
   * @param {WebSocket} peerWs Peer Socket
   * @param {string} peerSessionId 隔离会话 ID
   */
  handlePeerConnection(peerWs, peerSessionId) {
    this.peerClients.add(peerWs);
    peerWs.isAlive = true;
    peerWs.on("pong", () => {
      peerWs.isAlive = true;
    });

    try {
      peerWs.send(
        JSON.stringify({
          type: "hub_extensions_state",
          connected: this.registry.browsers.size > 0,
        })
      );
    } catch {
      // 忽略异常
    }

    peerWs.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === "peer_status" && msg.requestId) {
        const browsers = this.registry.getConnectedBrowsersSummary(peerSessionId);
        const defEntry = this.registry.resolveBrowserEntry(undefined, peerSessionId);
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: true,
            result: {
              hubConnectedToExtension: browsers.length > 0,
              sessionId: peerSessionId,
              defaultBrowserId: this.registry.getDefaultBrowserId(peerSessionId),
              browsers,
              clientConnectedAt: defEntry?.connectedAt || this.clientConnectedAt,
              lastHeartbeatAt: defEntry?.lastHeartbeatAt || this.lastHeartbeatAt,
            },
          })
        );
        return;
      }

      if (msg.type === "list_browsers" && msg.requestId) {
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: true,
            result: {
              sessionId: peerSessionId,
              defaultBrowserId: this.registry.getDefaultBrowserId(peerSessionId),
              browsers: this.registry.getConnectedBrowsersSummary(peerSessionId),
            },
          })
        );
        return;
      }

      if (msg.type === "select_browser" && msg.requestId) {
        try {
          const result = this.registry.selectBrowser(msg.browser, peerSessionId);
          peerWs.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, result }));
        } catch (err) {
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
        return;
      }

      if (msg.type === "request" && msg.requestId) {
        const targetEntry = this.registry.resolveBrowserEntry(msg.browser, peerSessionId);
        if (!targetEntry || !targetEntry.ws || targetEntry.ws.readyState !== WebSocket.OPEN) {
          const hint = msg.browser
            ? `目标浏览器 "${msg.browser}" 未连接。`
            : `尚未有浏览器扩展连接到 ${this.getWsUrl()}，请先加载 BrowserAgentBridge 扩展。`;
          peerWs.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: false, error: hint }));
          return;
        }

        this.peerRouteMap.set(msg.requestId, {
          ws: peerWs,
          browserId: targetEntry.browserId,
          createdAt: Date.now(),
        });
        try {
          targetEntry.ws.send(JSON.stringify(msg));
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
      this.registry.clearSession(peerSessionId);
      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.ws === peerWs) this.peerRouteMap.delete(reqId);
      }
    });
  }

  /**
   * 作为 Peer 连接至已运行的本机 Hub，并在 Hub 退出时自动竞选接管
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

    const token = ensureLocalBridgeToken();
    const peerUrl = `${this.getWsUrl()}/?role=mcp-peer&sessionId=${encodeURIComponent(this.sessionId)}`;
    const ws = new WebSocket(peerUrl, {
      perMessageDeflate: false,
      headers: { "x-bridge-token": token },
    });
    this.peerSocket = ws;

    ws.on("open", () => {
      this.lastNetworkError = null;
      this.notifyReady();
    });

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === "hub_extensions_state") {
        this.peerHasExtensions = Boolean(msg.connected);
        if (this.peerHasExtensions) this.notifyReady();
        return;
      }

      if (msg.type === "response" && msg.requestId) {
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) return;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);

        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || "Extension action failed"));
      }
    });

    ws.on("close", () => {
      if (this.peerSocket !== ws) return;
      this.peerSocket = null;
      this.peerHasExtensions = false;
      this.rejectAllPending("Hub connection closed; reconnecting...");
      if (!this.stopping && !this.peerReconnectTimer) {
        const jitter = Math.floor(Math.random() * 120);
        this.peerReconnectTimer = setTimeout(() => {
          this.peerReconnectTimer = null;
          if (!this.stopping) this.start();
        }, this.config.peerReconnectDelayMs + jitter);
      }
    });

    ws.on("error", (err) => {
      this.lastNetworkError = err?.message || String(err);
    });
  }

  /**
   * 判断桥接与至少一个浏览器扩展是否就绪
   * @returns {boolean}
   */
  isBridgeReady() {
    if (this.mode === "hub") return Boolean(this.registry.resolveBrowserEntry(undefined, this.sessionId));
    if (this.mode === "peer") {
      return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN && this.peerHasExtensions);
    }
    return false;
  }

  /**
   * 判断底层传输（Hub 自身或 Peer 到 Hub 通道）是否就绪
   * @returns {boolean}
   */
  isTransportConnected() {
    if (this.mode === "hub") return true;
    if (this.mode === "peer") return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN);
    return false;
  }

  /**
   * 阻塞等待桥接通道就绪
   * @param {number} [waitMs] 最大等待毫秒数
   * @param {boolean} [requireExtension=true] 是否要求同时已有扩展在线
   * @returns {Promise<void>}
   */
  ensureBridgeReady(waitMs = this.config.bridgeReadyWaitMs, requireExtension = true) {
    const readyNow = requireExtension ? this.isBridgeReady() : this.isTransportConnected();
    if (readyNow) return Promise.resolve();
    if (this.lastNetworkError && this.mode === "starting") {
      return Promise.reject(new Error(`Local WebSocket port ${this.config.port} error (${this.lastNetworkError}).`));
    }

    return new Promise((resolve, reject) => {
      const onReady = () => {
        const ok = requireExtension ? this.isBridgeReady() : this.isTransportConnected();
        if (!ok) return;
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
            `No browser extension is connected to ${this.getWsUrl()} (mode=${this.mode}). Make sure the ${APP_META.productName} extension is loaded and enabled.`
          )
        );
      }, waitMs);

      this.readyWaiters.push(onReady);
    });
  }

  /**
   * 列出所有在线桌面浏览器实例
   * @returns {Promise<Record<string, any>>}
   */
  async listBrowsers() {
    if (this.mode === "starting") {
      const deadline = Date.now() + 250;
      while (this.mode === "starting" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (this.mode === "hub") {
      return {
        sessionId: this.sessionId,
        defaultBrowserId: this.registry.getDefaultBrowserId(this.sessionId),
        browsers: this.registry.getConnectedBrowsersSummary(this.sessionId),
      };
    }
    if (this.mode === "peer" && this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN) {
      return this.callExtension("__list_browsers__", {}, 3000);
    }
    return { sessionId: this.sessionId, defaultBrowserId: null, browsers: [] };
  }

  /**
   * 切换当前会话默认目标浏览器
   * @param {string} browser 目标 browserId 或类型名
   * @returns {Promise<Record<string, any>>}
   */
  async selectBrowser(browser) {
    if (this.mode === "hub") {
      return this.registry.selectBrowser(browser, this.sessionId);
    }
    return this.callExtension("__select_browser__", { browser }, 3000);
  }

  /**
   * 向目标浏览器扩展发送控制/查询动作并等待异步响应
   * @param {string} action 动作名
   * @param {Record<string, any>} [params={}] 参数
   * @param {number} [timeoutMs] 超时毫秒数
   * @returns {Promise<any>}
   */
  async callExtension(action, params = {}, timeoutMs = this.config.defaultTimeoutMs) {
    const isMeta =
      action === "__peer_status__" || action === "__list_browsers__" || action === "__select_browser__";
    if (!isMeta) {
      await this.ensureBridgeReady(this.config.bridgeReadyWaitMs, true);
    } else if (!this.isTransportConnected()) {
      await this.ensureBridgeReady(1500, false).catch(() => {});
    }

    const cleanParams = params && typeof params === "object" ? { ...params } : {};
    const targetBrowser =
      typeof cleanParams.browser === "string" && cleanParams.browser.trim()
        ? cleanParams.browser.trim()
        : undefined;
    if ("browser" in cleanParams && action !== "__select_browser__") {
      delete cleanParams.browser;
    }

    let targetSocket;
    let targetBrowserId = null;

    if (this.mode === "hub") {
      const entry = this.registry.resolveBrowserEntry(targetBrowser, this.sessionId);
      if (!entry || !entry.ws || entry.ws.readyState !== WebSocket.OPEN) {
        const online = this.registry
          .getConnectedBrowsersSummary(this.sessionId)
          .map((b) => `${b.browserId} (${b.browserName})`)
          .join(", ");
        throw new Error(
          targetBrowser
            ? `Target browser "${targetBrowser}" is not connected. Online: ${online || "none"}`
            : "No browser bridge socket is open."
        );
      }
      targetSocket = entry.ws;
      targetBrowserId = entry.browserId;
    } else {
      targetSocket = this.peerSocket;
      if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
        throw new Error("MCP Peer socket to Hub is not open.");
      }
    }

    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for browser action "${action}".`));
      }, timeoutMs);

      this.pendingRequests.set(requestId, { resolve, reject, timer, browserId: targetBrowserId });

      const msgType =
        action === "__peer_status__"
          ? "peer_status"
          : action === "__list_browsers__"
            ? "list_browsers"
            : action === "__select_browser__"
              ? "select_browser"
              : "request";

      try {
        targetSocket.send(
          JSON.stringify({
            type: msgType,
            requestId,
            action,
            browser: targetBrowser,
            params: cleanParams,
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
   * 启动后台定时更新检查与应用循环
   */
  startAutoUpdateLoop() {
    this.stopAutoUpdateLoop();
    if (this.config.autoUpdate !== true) return;
    if (readLocalBridgeSettings().autoUpdate === false) return;

    const runCycle = async () => {
      if (this.stopping || this.mode !== "hub") return;
      if (readLocalBridgeSettings().autoUpdate === false) return;
      try {
        const check = await this.updater.checkForUpdates({ force: false });
        if (check?.ok && check.hasUpdate && check.canAutoUpdate) {
          await this.applyAndReloadUpdate({ skipExe: true });
        }
      } catch {
        // 忽略离线等后台检测异常
      }
    };

    this.autoUpdateStartupTimer = setTimeout(() => {
      this.autoUpdateStartupTimer = null;
      runCycle();
    }, 8000);
    this.autoUpdateStartupTimer.unref?.();

    this.autoUpdateTimer = setInterval(runCycle, 3 * 60 * 60 * 1000);
    this.autoUpdateTimer.unref?.();
  }

  /**
   * 停止后台自动更新定时器
   */
  stopAutoUpdateLoop() {
    if (this.autoUpdateStartupTimer) {
      clearTimeout(this.autoUpdateStartupTimer);
      this.autoUpdateStartupTimer = null;
    }
    if (this.autoUpdateTimer) {
      clearInterval(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
  }

  /**
   * 拉取重建更新、向所有在线扩展下发温和重载并在独立守护模式下平滑自举重启
   * @param {{ skipExe?: boolean }} [options={}] 更新选项
   * @returns {Promise<Record<string, any>>}
   */
  async applyAndReloadUpdate(options = {}) {
    const result = await this.updater.applyUpdate(options);
    if (!result?.ok || !result.updated) return result;

    const browsers = this.registry.getConnectedBrowsersSummary(this.sessionId);
    for (const b of browsers) {
      this.callExtension("reload_extension", { browser: b.browserId, refreshTabs: false }, 2000).catch(() => {});
    }

    const isStandaloneDaemon =
      process.argv.includes("--daemon") &&
      process.env.BAB_MANAGED_BY_TRAY !== "1" &&
      this.mode === "hub";

    if (result.backendChanged && isStandaloneDaemon) {
      const entryPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "index.js");
      setTimeout(async () => {
        try {
          await this.stop();
          const child = spawn(process.execPath, [entryPath, "--daemon"], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, BROWSER_BRIDGE_PORT: String(this.config.port) },
          });
          child.unref();
        } catch {
          // 忽略拉起异常
        } finally {
          process.exit(0);
        }
      }, 300);
    }
    return result;
  }

  /**
   * 查询完整桥接与浏览器状态
   * @param {string} [browser] 可选指定浏览器
   * @returns {Promise<Record<string, any>>}
   */
  async getFullStatus(browser) {
    if (this.mode === "hub") {
      const browsers = this.registry.getConnectedBrowsersSummary(this.sessionId);
      const entry = this.registry.resolveBrowserEntry(browser, this.sessionId);
      if (!entry) {
        return {
          mode: this.mode,
          sessionId: this.sessionId,
          connected: false,
          wsUrl: this.getWsUrl(),
          defaultBrowserId: this.registry.getDefaultBrowserId(this.sessionId),
          browsers,
          hint: `请在 Chrome/Edge/Brave/Opera（frontend/extension/）或 Firefox（dist/firefox-extension/）中加载 ${APP_META.productName} 扩展。`,
        };
      }
      const status = await this.callExtension("status", browser ? { browser } : {}, 5000);
      return {
        mode: this.mode,
        sessionId: this.sessionId,
        connected: true,
        wsUrl: this.getWsUrl(),
        defaultBrowserId: this.registry.getDefaultBrowserId(this.sessionId),
        activeBrowserId: entry.browserId,
        browsers,
        clientConnectedAt: entry.connectedAt,
        lastHeartbeatAt: entry.lastHeartbeatAt,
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
          defaultBrowserId: peerStatus.defaultBrowserId || null,
          browsers: peerStatus.browsers || [],
          hint: "本地 Hub 正在运行，等待浏览器扩展连接。",
        };
      }
      const status = await this.callExtension("status", browser ? { browser } : {}, 5000);
      return { mode: this.mode, connected: true, wsUrl: this.getWsUrl(), ...peerStatus, ...status };
    }

    return {
      mode: this.mode,
      sessionId: this.sessionId,
      connected: false,
      wsUrl: this.getWsUrl(),
      browsers: [],
      lastNetworkError: this.lastNetworkError,
    };
  }
}
