/**
 * WebSocket Hub / Peer 双向中继核心调度模块
 *
 * 职责说明：
 * 1. 首个实例作为 Hub 占用本地回环端口，托管扩展 WebSocket 长连接、MCP Peer 转发与 HTTP 状态路由。
 * 2. 后续并发启动的 MCP 实例自动降级为 Peer，持独立 `sessionId` 接入，避免会话间互相篡改默认浏览器。
 * 3. 所有敏感通道与控制接口均经由 `auth.js` 校验本地共享 Token 与扩展来源。
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { BRIDGE_CONFIG } from "../config/constants.js";
import { authorizeUpgradeRequest, ensureLocalBridgeToken, verifyBridgeToken } from "./auth.js";
import { BrowserRegistry } from "./browser-registry.js";
import { handleHubHttpRequest } from "./http-routes.js";
import { readLocalTrayConfig } from "./native-host.js";
import { UpdateManager } from "./updater.js";

/**
 * 桥接中继管理器类
 */
export class BridgeHubManager {
  /**
   * 初始化桥接管理器实例
   * @param {typeof BRIDGE_CONFIG} [config] 运行配置对象
   */
  constructor(config = BRIDGE_CONFIG) {
    /** 运行配置 */
    this.config = config;
    /** 当前运行实例专属会话 ID（保证并发 MCP 客户端互不覆盖默认浏览器） */
    this.sessionId = `session-${crypto.randomUUID()}`;
    /** 本机共享鉴权 Token */
    this.bridgeToken = ensureLocalBridgeToken();
    /** 当前运行角色：starting | hub | peer */
    this.mode = "starting";
    /** HTTP 基础服务器实例 */
    this.httpServer = null;
    /** WebSocket 服务实例 */
    this.wss = null;
    /** 多浏览器注册表与按会话路由映射 */
    this.registry = new BrowserRegistry();
    /** 当前连入的 MCP Peer 客户端集合 */
    this.peerClients = new Set();
    /** 当前进程是否直接承载 Agent 的 stdio 会话。 */
    this.servesStdio = false;
    /** 请求 ID 到来源 Peer 的路由表 */
    this.peerRouteMap = new Map();
    /** Peer 模式下连向 Hub 的 WebSocket 客户端 */
    this.peerSocket = null;
    /** Peer 模式下感知的 Hub 是否已挂载扩展连接 */
    this.peerHasExtensions = false;
    /** Peer 模式重连定时器 */
    this.peerReconnectTimer = null;
    /** 最近一次扩展接入时间 */
    this.clientConnectedAt = null;
    /** 最近一次扩展心跳时间 */
    this.lastHeartbeatAt = null;
    /** 最近网络错误信息 */
    this.lastNetworkError = null;
    /** 等待桥接就绪的回调队列 */
    this.readyWaiters = [];
    /** 待返回结果的挂起请求表 */
    this.pendingRequests = new Map();
    /** WebSocket 死链检测定时器 */
    this.wsWatchdogTimer = null;
    /** GitHub 自动更新检测器 */
    this.updater = new UpdateManager();
    /** 后台自动更新定时器 */
    this.autoUpdateTimer = null;
    /** 后台自动更新首轮检查定时器 */
    this.autoUpdateStartupTimer = null;
    /** 是否处于主动停止阶段 */
    this.stopping = false;
  }

  /**
   * 获取当前本机 WebSocket 服务地址
   * @returns {string} WebSocket URL
   */
  getWsUrl() {
    return `ws://${this.config.host}:${this.config.port}`;
  }

  /**
   * 唤醒当前所有正在等待桥接通道就绪的调用方（仅在条件满足时由 waiter 自行移除，避免误丢未就绪等待者）
   */
  notifyReady() {
    for (const waiter of [...this.readyWaiters]) {
      waiter?.();
    }
  }

  /**
   * 批量拒绝挂起中的请求（可限定仅拒绝指定浏览器）
   * @param {string} reason 失败说明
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
   * 启动 Hub 监听；端口已被占用时自动以当前用户 Token 转入 Peer 中继模式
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
   * 启动 WebSocket 死链检测定时器并清理超时 Peer 路由条目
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
   * 释放旧 HTTP/WebSocket Server 资源
   */
  cleanupHubServers() {
    this.stopWsWatchdog();
    this.stopAutoUpdateLoop();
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
        this.httpServer.closeAllConnections?.();
        this.httpServer.close();
      } catch {
        // 忽略关闭异常
      }
      this.httpServer = null;
    }
  }

  /**
   * 优雅停止服务并通知下线，释放端口与 Socket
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
        // 忽略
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
   * 激活已通过本地 Token 鉴权的浏览器扩展连接并写入注册表
   * @param {WebSocket} ws 扩展 Socket
   * @param {string} origin 扩展来源 Origin
   */
  activateExtensionConnection(ws, origin) {
    const initial = this.registry.registerPendingSocket(ws, origin);
    this.clientConnectedAt = initial.connectedAt;
    this.lastHeartbeatAt = initial.lastHeartbeatAt;
    console.error(`[chrome-agent-bridge] 浏览器扩展已连接 [${initial.browserId}]: ${initial.connectedAt}`);
    this.notifyReady();
    this.broadcastExtensionsStateToPeers();
  }

  /**
   * 处理浏览器扩展连入 WebSocket（未在握手头附带 Token 时强制要求首帧 `auth` 完成校验）
   * @param {WebSocket} ws 扩展 Socket
   * @param {http.IncomingMessage} [req] 握手请求
   * @param {boolean} [preAuthenticated=false] 升级阶段是否已通过请求头 Token 校验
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
          // 忽略关闭异常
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
        if (msg?.type !== "auth") {
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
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
          if (authTimer) {
            clearTimeout(authTimer);
            authTimer = null;
          }
          try {
            ws.send(JSON.stringify({ type: "auth_error", error: "Invalid bridge token" }));
            ws.close(4001, "Unauthorized");
          } catch {
            // 忽略异常
          }
          return;
        }

        if (authTimer) {
          clearTimeout(authTimer);
          authTimer = null;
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
          console.error(
            `[chrome-agent-bridge] 浏览器注册完成: ${updated.browserName} (${updated.browserId}${updated.version ? ` v${updated.version}` : ""})`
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
      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      if (!authenticated) return;
      const closedId = this.registry.removeSocket(ws);
      if (!closedId) return;
      console.error(`[chrome-agent-bridge] 浏览器扩展已断开 [${closedId}]`);
      this.broadcastExtensionsStateToPeers();

      this.rejectAllPending(
        `Browser extension "${closedId}" disconnected while executing command.`,
        closedId
      );

      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.browserId && route.browserId !== closedId) continue;
        const targetPeer = route?.ws;
        if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(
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
      console.error(`[chrome-agent-bridge] 扩展 Socket 异常: ${err.message}`);
    });
  }

  /**
   * 将当前 Hub 下游浏览器扩展在线状态同步通知全部 Peer 客户端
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
          // 忽略断开异常
        }
      }
    }
  }

  /**
   * 处理带独立会话标识的 MCP Peer 连接
   * @param {WebSocket} peerWs Peer Socket
   * @param {string} peerSessionId 该 Peer 的隔离会话 ID
   */
  handlePeerConnection(peerWs, peerSessionId) {
    this.peerClients.add(peerWs);
    peerWs.isAlive = true;
    peerWs.on("pong", () => {
      peerWs.isAlive = true;
    });
    console.error(`[chrome-agent-bridge] MCP Peer 已连入 [${peerSessionId}]（当前总数: ${this.peerClients.size}）`);

    try {
      peerWs.send(
        JSON.stringify({
          type: "hub_extensions_state",
          connected: this.registry.browsers.size > 0,
        })
      );
    } catch {
      // 忽略瞬时关闭异常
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
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: true,
              result,
            })
          );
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
            ? `Target browser "${msg.browser}" is not connected.`
            : `No browser extension is connected to ${this.getWsUrl()}. Load the companion extension in Chrome/Edge/Brave/Firefox.`;
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: hint,
            })
          );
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
   * 携本机鉴权 Token 与独立会话 ID 作为 Peer 接入现有 Hub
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
      headers: {
        "x-bridge-token": token,
      },
    });
    this.peerSocket = ws;

    ws.on("open", () => {
      this.lastNetworkError = null;
      console.error(`[chrome-agent-bridge] 已作为 Peer [${this.sessionId}] 接入现有 Hub`);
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
        if (this.peerHasExtensions) {
          this.notifyReady();
        }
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
   * 判断当前桥接通道是否就绪（Peer 模式要求同步感知 Hub 下游存在已连接扩展）
   * @returns {boolean} 是否可发送指令
   */
  isBridgeReady() {
    if (this.mode === "hub") {
      return Boolean(this.registry.resolveBrowserEntry(undefined, this.sessionId));
    }
    if (this.mode === "peer") {
      return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN && this.peerHasExtensions);
    }
    return false;
  }

  /**
   * 判断内部通道（不含扩展要求）是否已可供 Hub 元信息查询
   * @returns {boolean}
   */
  isTransportConnected() {
    if (this.mode === "hub") return true;
    if (this.mode === "peer") {
      return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN);
    }
    return false;
  }

  /**
   * 等待桥接通道就绪
   * @param {number} [waitMs] 最大阻塞毫秒数
   * @param {boolean} [requireExtension=true] 是否要求同时已有扩展在线
   * @returns {Promise<void>}
   */
  ensureBridgeReady(waitMs = this.config.bridgeReadyWaitMs, requireExtension = true) {
    const readyNow = requireExtension ? this.isBridgeReady() : this.isTransportConnected();
    if (readyNow) {
      return Promise.resolve();
    }
    if (this.lastNetworkError && this.mode === "starting") {
      return Promise.reject(
        new Error(`Local WebSocket port ${this.config.port} error (${this.lastNetworkError}).`)
      );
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
            `No browser extension is connected to ${this.getWsUrl()} (mode=${this.mode}). Make sure the ChromeAgentBridge extension is loaded and enabled in Chrome, Edge, Brave, or Firefox.`
          )
        );
      }, waitMs);

      this.readyWaiters.push(onReady);
    });
  }

  /**
   * 列出当前在线浏览器列表（不因无扩展连接而阻塞 1.5s，仅在刚启动瞬间短暂等待监听完成）
   * @returns {Promise<Record<string, any>>} 浏览器列表与默认选择
   */
  async listBrowsers() {
    if (this.mode === "starting") {
      const startDeadline = Date.now() + 250;
      while (this.mode === "starting" && Date.now() < startDeadline) {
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
   * 为当前 MCP 会话切换默认目标浏览器（不会影响其他并发 AI 会话）
   * @param {string} browser 目标 browserId 或类型名
   * @returns {Promise<Record<string, any>>} 切换结果
   */
  async selectBrowser(browser) {
    if (this.mode === "hub") {
      return this.registry.selectBrowser(browser, this.sessionId);
    }
    return this.callExtension("__select_browser__", { browser }, 3000);
  }

  /**
   * 向目标浏览器扩展派发指令并等待异步回包
   * @param {string} action 动作名
   * @param {Record<string, any>} [params] 参数
   * @param {number} [timeoutMs] 超时毫秒数
   * @returns {Promise<any>} 执行结果
   */
  async callExtension(action, params = {}, timeoutMs = this.config.defaultTimeoutMs) {
    const isMetaAction =
      action === "__peer_status__" || action === "__list_browsers__" || action === "__select_browser__";
    if (!isMetaAction) {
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
   * 启动后台定时自动更新检测与应用循环（仅当 config.autoUpdate === true 且本地配置开启时生效）
   */
  startAutoUpdateLoop() {
    this.stopAutoUpdateLoop();
    if (this.config.autoUpdate !== true) return;
    if (readLocalTrayConfig().autoUpdate === false) return;

    const runCycle = async () => {
      if (this.stopping || this.mode !== "hub") return;
      if (readLocalTrayConfig().autoUpdate === false) return;
      try {
        const check = await this.updater.checkForUpdates({ force: false });
        if (check?.ok && check.hasUpdate && check.canAutoUpdate) {
          console.error(`[chrome-agent-bridge] 发现远端更新 (${check.latestCommit || check.latestVersion})，正在自动拉取重建...`);
          await this.applyAndReloadUpdate({ skipExe: true });
        }
      } catch {
        // 忽略后台周期检测异常（如离线）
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
   * 统一执行更新拉取重建、温和重载在线浏览器扩展，并在独立守护模式下平滑自重启
   * @param {{ skipExe?: boolean }} [options={}] 更新选项
   * @returns {Promise<Record<string, any>>}
   */
  async applyAndReloadUpdate(options = {}) {
    const result = await this.updater.applyUpdate(options);
    if (!result?.ok || !result.updated) {
      return result;
    }

    // 向所有在线扩展下发温和重载（不强刷用户网页，由扩展重启后主动重注 HUD）
    const browsers = this.registry.getConnectedBrowsersSummary(this.sessionId);
    for (const b of browsers) {
      this.callExtension("reload_extension", { browser: b.browserId, refreshTabs: false }, 2000).catch(() => {});
    }

    // 若后端源码变化且当前为独立 --daemon（非托盘托管），释放端口后自举拉起新版守护接班
    const isStandaloneDaemon =
      process.argv.includes("--daemon") &&
      process.env.CAB_MANAGED_BY_TRAY !== "1" &&
      this.mode === "hub";

    if (result.mcpChanged && isStandaloneDaemon) {
      const entryPath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "index.js"
      );
      setTimeout(async () => {
        try {
          await this.stop();
          const child = spawn(process.execPath, [entryPath, "--daemon"], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env, CHROME_BRIDGE_PORT: String(this.config.port) },
          });
          child.unref();
        } catch {
          // 忽略自重启拉起异常
        } finally {
          process.exit(0);
        }
      }, 300);
    }

    return result;
  }

  /**
   * 查询完整连接状态
   * @param {string} [browser] 可选目标浏览器
   * @returns {Promise<Record<string, any>>} 状态对象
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
          hint: `Load the unpacked extension in Chrome/Edge/Brave/Opera (extension/) or Firefox (dist/firefox-extension/) pointing to ${this.getWsUrl()}.`,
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
          hint: "Hub is running, waiting for a browser extension to connect.",
        };
      }
      const status = await this.callExtension("status", browser ? { browser } : {}, 5000);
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
      sessionId: this.sessionId,
      connected: false,
      wsUrl: this.getWsUrl(),
      browsers: [],
      lastNetworkError: this.lastNetworkError,
    };
  }
}
