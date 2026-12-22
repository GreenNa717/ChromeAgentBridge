/**
 * 扩展 WebSocket 自动发现、Native Messaging 免密鉴权与长连接客户端模块
 *
 * 职责说明：
 * 1. 通过 Native Messaging (`com.browser_agent_bridge.host`) 免密拉取本机最新端口与高熵鉴权密钥。
 * 2. 连接建立后在首帧发送 `auth` 完成校验，绝不把 Token 写入 URL 查询参数。
 * 3. 自动持续探测本机服务，上线即连、断线自愈，并支持后台节流自动检测更新。
 */

import { APP_META } from "../../../../shared/constants.js";
import { isLoopbackUrl } from "../../../../shared/semver.js";
import {
  runtimeState,
  pushActionLog,
  persistAndBroadcastState,
} from "../storage/state-store.js";
import { getBrowserProfile } from "./browser-info.js";

/** Native Messaging 宿主名称 */
const NATIVE_HOST_NAME = APP_META.nativeHostName;
/** WebSocket 心跳周期（毫秒） */
const HEARTBEAT_MS = 20000;
/** 断线自动探测重连周期（毫秒） */
const RECONNECT_MS = 2000;

/**
 * 通过 Native Messaging 向本机拉取最新桥接端口、Token 与 Hub 在线状态
 * @returns {Promise<{ ok: boolean, token?: string, wsUrl?: string, port?: number, hubReachable?: boolean, autoUpdate?: boolean, error?: string }>}
 */
export function fetchNativeBridgeConfig() {
  return new Promise((resolve) => {
    try {
      if (typeof chrome === "undefined" || !chrome.runtime?.sendNativeMessage) {
        resolve({ ok: false, error: "当前浏览器不支持 Native Messaging API" });
        return;
      }
      chrome.runtime.sendNativeMessage(
        NATIVE_HOST_NAME,
        { action: "get_bridge_config" },
        (response) => {
          if (chrome.runtime.lastError) {
            resolve({
              ok: false,
              error: chrome.runtime.lastError.message || "Native Messaging 调用失败",
            });
            return;
          }
          if (!response || !response.ok) {
            resolve({ ok: false, error: response?.error || "Native Host 返回空响应" });
            return;
          }
          resolve(response);
        }
      );
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * 扩展侧 WebSocket 客户端管理类
 */
export class BridgeWsClient {
  /**
   * 构造客户端实例
   * @param {(action: string, params: Record<string, any>) => Promise<any>} actionHandler 后台动作执行器
   */
  constructor(actionHandler) {
    /** 指令分发回调 */
    this.actionHandler = actionHandler;
    /** 当前 WebSocket 对象 */
    this.ws = null;
    /** 心跳定时器 */
    this.heartbeatTimer = null;
    /** 重连定时器 */
    this.reconnectTimer = null;
    /** 正在连接标志 */
    this.connecting = false;
    /** 首帧鉴权完成标志 */
    this.authenticated = false;
    /** 鉴权失败阻断标志 */
    this.authBlocked = false;
    /** 单轮 auth_error 后的自愈刷新次数 */
    this.nativeRefreshAttempts = 0;
    /** 上次自动更新检查时间戳 */
    this.lastAutoUpdateCheckAt = 0;
    /** 自动更新防重入标志 */
    this.autoUpdating = false;
  }

  /** 清理当前 Socket 连接与心跳定时器 */
  cleanupSocket() {
    this.authenticated = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
        // 忽略关闭异常
      }
      this.ws = null;
    }
  }

  /**
   * 调度一次自动探测重连
   * @param {number} [delayMs=RECONNECT_MS] 延迟毫秒数
   */
  scheduleReconnect(delayMs = RECONNECT_MS) {
    if (this.authBlocked || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  /** 保活唤醒入口：若未在线则立即重连 */
  ensureConnected() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.authBlocked = false;
      this.connect();
    }
  }

  /** 主动重置连接并立即重试 */
  reconnectNow() {
    this.authBlocked = false;
    this.nativeRefreshAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.connect();
  }

  /**
   * 从本机 Native Host 同步最新端口、鉴权 Token 与自动更新开关
   * @param {boolean} [forceRefresh=false] 是否强制覆盖本地密钥
   * @returns {Promise<Record<string, any> | null>}
   */
  async syncCredentialsFromNativeHost(forceRefresh = false) {
    const nativeCfg = await fetchNativeBridgeConfig();
    if (!nativeCfg || !nativeCfg.ok) {
      runtimeState.nativeHostAvailable = false;
      runtimeState.nativeHostError = nativeCfg?.error || "未检测到 Native Host";
      return null;
    }

    runtimeState.nativeHostAvailable = true;
    runtimeState.nativeHostError = "";
    runtimeState.hubReachable = Boolean(nativeCfg.hubReachable);
    if (typeof nativeCfg.autoUpdate === "boolean") {
      runtimeState.autoUpdateEnabled = nativeCfg.autoUpdate;
    }

    if (nativeCfg.token && (forceRefresh || !runtimeState.bridgeToken || nativeCfg.token !== runtimeState.bridgeToken)) {
      runtimeState.bridgeToken = String(nativeCfg.token).trim();
    }
    if (nativeCfg.wsUrl && isLoopbackUrl(nativeCfg.wsUrl)) {
      const nativePortChanged =
        Boolean(runtimeState.lastNativeWsUrl) && runtimeState.lastNativeWsUrl !== nativeCfg.wsUrl;
      runtimeState.lastNativeWsUrl = nativeCfg.wsUrl;
      if (!runtimeState.wsUrlCustomized || nativePortChanged) {
        runtimeState.wsUrl = nativeCfg.wsUrl;
        runtimeState.wsUrlCustomized = false;
      }
    }
    return nativeCfg;
  }

  /**
   * 鉴权通过后上报浏览器档案、启动周期心跳并触发后台更新检测
   * @param {WebSocket} socket 已鉴权 Socket
   */
  async onAuthenticated(socket) {
    this.authenticated = true;
    this.nativeRefreshAttempts = 0;
    runtimeState.connected = true;
    runtimeState.hubReachable = true;
    runtimeState.connectionStatus = "connected";

    const profile = await getBrowserProfile().catch(() => null);
    if (profile && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "hello", ...profile }));
    }

    if (!runtimeState.paused) {
      runtimeState.hudState = "idle";
      const bName = profile?.browserName ? ` (${profile.browserName})` : "";
      runtimeState.hudMessage = `已自动连接本地 MCP 服务${bName}，待命`;
    }
    await persistAndBroadcastState();

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.authenticated) {
        this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
        this.maybeTriggerAutoUpdate();
      }
    }, HEARTBEAT_MS);

    setTimeout(() => {
      if (this.authenticated) this.maybeTriggerAutoUpdate();
    }, 3500);
  }

  /**
   * 节流检测本地服务是否存在 GitHub 新版本，并在开启自动更新时静默拉取重建
   */
  async maybeTriggerAutoUpdate() {
    if (!runtimeState.autoUpdateEnabled || this.autoUpdating || !this.authenticated) return;
    const now = Date.now();
    if (now - this.lastAutoUpdateCheckAt < 30 * 60 * 1000) return;
    if (runtimeState.hudState === "working" || runtimeState.hudState === "thinking") return;

    this.lastAutoUpdateCheckAt = now;
    try {
      const wsParsed = new URL(runtimeState.wsUrl);
      if (!isLoopbackUrl(wsParsed.toString())) return;
      const httpBase = `${wsParsed.protocol === "wss:" ? "https:" : "http:"}//${wsParsed.host}`;
      const token = String(runtimeState.bridgeToken || "").trim();
      const headers = token ? { Authorization: `Bearer ${token}` } : {};

      const checkResp = await fetch(`${httpBase}/update-check`, { headers, cache: "no-store" });
      if (!checkResp.ok) return;
      const checkInfo = await checkResp.json();
      runtimeState.updateInfo = checkInfo;
      await persistAndBroadcastState();

      if (!checkInfo?.ok || !checkInfo.hasUpdate || !checkInfo.canAutoUpdate) return;
      this.autoUpdating = true;
      pushActionLog("idle", `检测到新版本 ${checkInfo.latestCommit || checkInfo.latestVersion}，正在自动更新...`);
      await persistAndBroadcastState();

      const applyResp = await fetch(`${httpBase}/update-apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ skipExe: true }),
      });
      if (applyResp.ok) {
        const applyRes = await applyResp.json();
        if (applyRes?.ok && applyRes.updated) {
          pushActionLog("done", applyRes.message || "自动更新完成，正在平滑切换");
          await persistAndBroadcastState();
        }
      }
    } catch {
      // 忽略网络或测试 Hub 未开放接口异常
    } finally {
      this.autoUpdating = false;
    }
  }

  /**
   * 探测本机服务并建立 WebSocket 长连接
   */
  async connect() {
    if (this.connecting || this.authBlocked) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.connecting = true;
    this.cleanupSocket();

    try {
      const nativeCfg = await this.syncCredentialsFromNativeHost(false);

      if (nativeCfg && nativeCfg.hubReachable === false && !runtimeState.wsUrlCustomized) {
        this.connecting = false;
        runtimeState.connected = false;
        runtimeState.hubReachable = false;
        runtimeState.connectionStatus = "waiting_hub";
        runtimeState.hudState = "offline";
        runtimeState.hudMessage = "等待本地 MCP / 桌面服务启动（自动探测中）...";
        await persistAndBroadcastState();
        this.scheduleReconnect(RECONNECT_MS);
        return;
      }

      const token = String(runtimeState.bridgeToken || "").trim();
      if (!token) {
        this.connecting = false;
        runtimeState.connected = false;
        runtimeState.connectionStatus = "needs_pairing";
        runtimeState.hudState = "offline";
        runtimeState.hudMessage =
          runtimeState.nativeHostAvailable === false
            ? `自动配对未就绪 (${runtimeState.nativeHostError || "未注册"})，请运行构建或在高级设置粘贴密钥`
            : "正在等待本地配对密钥...";
        await persistAndBroadcastState();
        this.scheduleReconnect(4000);
        return;
      }

      let targetUrl;
      try {
        targetUrl = new URL(runtimeState.wsUrl);
        if (!isLoopbackUrl(targetUrl.toString())) {
          this.connecting = false;
          runtimeState.connected = false;
          runtimeState.connectionStatus = "auth_failed";
          runtimeState.hudState = "error";
          runtimeState.hudMessage = "安全拦截：拒绝连接非本机回环地址";
          await persistAndBroadcastState();
          return;
        }
      } catch {
        this.connecting = false;
        runtimeState.connected = false;
        runtimeState.connectionStatus = "waiting_hub";
        runtimeState.hudState = "error";
        runtimeState.hudMessage = "无效的本地服务地址";
        await persistAndBroadcastState();
        return;
      }

      runtimeState.connectionStatus = "connecting";
      const socket = new WebSocket(targetUrl.toString());
      this.ws = socket;

      socket.onopen = () => {
        this.connecting = false;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: "auth", token: runtimeState.bridgeToken }));
        }
      };

      socket.onmessage = async (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === "auth_ok") {
          await this.onAuthenticated(socket);
          return;
        }

        if (msg.type === "auth_error") {
          this.cleanupSocket();
          if (this.nativeRefreshAttempts < 1) {
            this.nativeRefreshAttempts += 1;
            const refreshed = await this.syncCredentialsFromNativeHost(true);
            if (refreshed?.token) {
              this.scheduleReconnect(200);
              return;
            }
          }
          this.authBlocked = true;
          runtimeState.connected = false;
          runtimeState.connectionStatus = "auth_failed";
          runtimeState.hudState = "error";
          runtimeState.hudMessage = "本地鉴权失败，请检查密钥或重新构建";
          pushActionLog("error", "鉴权失败：Token 不匹配");
          await persistAndBroadcastState();
          return;
        }

        if (!this.authenticated || msg.type === "pong") return;

        if (msg.type === "request" && msg.requestId) {
          try {
            const result = await this.actionHandler(msg.action, msg.params || {});
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "response", requestId: msg.requestId, ok: true, result }));
            }
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            pushActionLog("error", `错误: ${errorMessage.slice(0, 80)}`);
            await persistAndBroadcastState();
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({ type: "response", requestId: msg.requestId, ok: false, error: errorMessage })
              );
            }
          }
        }
      };

      socket.onclose = async (ev) => {
        this.connecting = false;
        const wasConnected = runtimeState.connected;
        runtimeState.connected = false;
        if (ev?.code === 4001) {
          this.cleanupSocket();
          if (this.nativeRefreshAttempts < 1) {
            this.nativeRefreshAttempts += 1;
            const refreshed = await this.syncCredentialsFromNativeHost(true);
            if (refreshed?.token) {
              this.scheduleReconnect(200);
              return;
            }
          }
          this.authBlocked = true;
          runtimeState.connectionStatus = "auth_failed";
          runtimeState.hudState = "error";
          runtimeState.hudMessage = "鉴权被拒绝，请检查本地配对密钥";
          await persistAndBroadcastState();
          return;
        }

        if (ev?.code === 1015) {
          this.cleanupSocket();
          runtimeState.connectionStatus = "tls_error";
          runtimeState.hubReachable = Boolean(nativeCfg?.hubReachable && nativeCfg.wsUrl === targetUrl.origin);
          runtimeState.hudState = "error";
          runtimeState.hudMessage =
            targetUrl.protocol === "ws:"
              ? "连接被升级为 TLS（1015），请重新加载最新版扩展。"
              : "TLS 握手失败（1015），请检查服务地址和证书。";
          this.scheduleReconnect(15000);
          await persistAndBroadcastState();
          return;
        }

        runtimeState.hubReachable = false;
        runtimeState.connectionStatus = "waiting_hub";
        if (wasConnected || !runtimeState.hudMessage.includes("等待")) {
          runtimeState.hudState = "offline";
          runtimeState.hudMessage = "等待本地 MCP / 桌面服务启动（自动重连中）...";
          await persistAndBroadcastState();
        }
        this.cleanupSocket();
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        this.connecting = false;
      };
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }
}
