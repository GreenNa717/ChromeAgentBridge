/**
 * 扩展 WebSocket 自动发现、无感 Native Messaging 鉴权与长连接客户端模块
 *
 * 职责说明：
 * 1. 自动通过 Native Messaging (`com.chrome_agent_bridge.host`) 从本机用户目录获取最新端口与鉴权 Token，免去手动复制粘贴。
 * 2. 连接建立后首帧发送 `auth` 握手，不把密钥暴露在 URL 查询参数中。
 * 3. 自动持续探测本地 Hub/MCP 服务是否启动，上线即连、断线自愈、Token 轮换自动刷新。
 */

import {
  runtimeState,
  pushActionLog,
  persistAndBroadcastState,
} from "../storage/state-store.js";
import { getBrowserProfile } from "./browser-info.js";
import { isLoopbackUrl } from "../../../shared/semver.js";

/** Native Messaging 宿主名称 */
const NATIVE_HOST_NAME = "com.chrome_agent_bridge.host";
/** 心跳周期（毫秒） */
const HEARTBEAT_MS = 20000;
/** 自动探测/重连间隔（毫秒） */
const RECONNECT_MS = 2000;

/**
 * 尝试通过 Native Messaging 从本机自动拉取最新桥接配置（Token、端口与服务存活状态）
 * @returns {Promise<{ ok: boolean, token?: string, wsUrl?: string, port?: number, hubReachable?: boolean, autoUpdate?: boolean } | null>}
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

/** WebSocket 客户端管理类 */
export class BridgeWsClient {
  /**
   * 创建 WebSocket 客户端管理器
   * @param {(action: string, params: Record<string, any>) => Promise<any>} actionHandler 动作执行器回调
   */
  constructor(actionHandler) {
    /** 动作执行函数 */
    this.actionHandler = actionHandler;
    /** 当前 WebSocket 实例 */
    this.ws = null;
    /** 心跳定时器 */
    this.heartbeatTimer = null;
    /** 重连定时器 */
    this.reconnectTimer = null;
    /** 是否正在建立连接中 */
    this.connecting = false;
    /** 当前连接是否已通过首帧 auth 鉴权 */
    this.authenticated = false;
    /** 是否因缺少密钥且 Native Host 不可用而暂停探测 */
    this.authBlocked = false;
    /** 单轮 auth_error 后尝试向 Native Host 自愈刷新的次数 */
    this.nativeRefreshAttempts = 0;
    /** 上次自动检测更新的时间戳（毫秒） */
    this.lastAutoUpdateCheckAt = 0;
    /** 正在自动更新中的防重入标志 */
    this.autoUpdating = false;
  }

  /**
   * 释放当前 Socket 与心跳定时器
   */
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

  /**
   * 确保连接处于活跃状态（供 alarm 保活唤醒调用）
   */
  ensureConnected() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.authBlocked = false;
      this.connect();
    }
  }

  /**
   * 主动断开并立即重新连接
   */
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
   * 通过 Native Host 同步本机最新端口与 Token
   * @param {boolean} [forceRefresh=false] 是否强制以本机最新配置覆盖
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
      // 仅在未手动指定自定义地址、或本机托盘配置端口真实变更时自动对齐
      if (!runtimeState.wsUrlCustomized || nativePortChanged) {
        runtimeState.wsUrl = nativeCfg.wsUrl;
        runtimeState.wsUrlCustomized = false;
      }
    }
    return nativeCfg;
  }

  /**
   * 完成鉴权后发送浏览器档案并启动定期心跳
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
      socket.send(
        JSON.stringify({
          type: "hello",
          ...profile,
        })
      );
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
   * 节流自动检测本地 Hub / 扩展可用更新；开启自动更新且远端有新版本时静默应用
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
      // 忽略网络或测试 Hub 未开放 HTTP 更新接口的异常
    } finally {
      this.autoUpdating = false;
    }
  }

  /**
   * 自动探测并建立到底层本地 WebSocket Hub 的长连接
   */
  async connect() {
    if (this.connecting || this.authBlocked) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.connecting = true;
    this.cleanupSocket();

    try {
      // 优先尝试无感从 Native Host 拉取本机最新端口与鉴权 Token
      const nativeCfg = await this.syncCredentialsFromNativeHost(false);

      // Native Host 已确认本机默认 Hub 尚未启动时，避免盲目发起 WebSocket 导致浏览器错误面板刷 ERR_CONNECTION_REFUSED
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
            ? `自动配对未就绪 (${runtimeState.nativeHostError || "未注册"} · ID: ${chrome.runtime?.id || "unknown"})，请运行 npm run build 或在高级设置粘贴 Token`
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
          socket.send(
            JSON.stringify({
              type: "auth",
              token: runtimeState.bridgeToken,
            })
          );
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
          runtimeState.hudMessage = "本地鉴权失败，请打开弹窗确认密钥或重新构建";
          pushActionLog("error", "鉴权失败：Token 不匹配");
          await persistAndBroadcastState();
          return;
        }

        if (!this.authenticated) return;
        if (msg.type === "pong") return;

        if (msg.type === "request" && msg.requestId) {
          try {
            const result = await this.actionHandler(msg.action, msg.params || {});
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: "response",
                  requestId: msg.requestId,
                  ok: true,
                  result,
                })
              );
            }
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            pushActionLog("error", `错误: ${errorMessage.slice(0, 80)}`);
            await persistAndBroadcastState();
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: "response",
                  requestId: msg.requestId,
                  ok: false,
                  error: errorMessage,
                })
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

        // Gecko 报 1015 表示 TLS 握手失败，并不表示 Native Host 探测不到本机服务。
        // 单独提示协议错误，不让「恢复操控」或反复重试掩盖真正的离线原因。
        if (ev?.code === 1015) {
          this.cleanupSocket();
          runtimeState.connectionStatus = "tls_error";
          runtimeState.hubReachable = Boolean(nativeCfg?.hubReachable && nativeCfg.wsUrl === targetUrl.origin);
          runtimeState.hudState = "error";
          runtimeState.hudMessage = targetUrl.protocol === "ws:"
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
