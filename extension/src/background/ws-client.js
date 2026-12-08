/**
 * 扩展 WebSocket 长连接与心跳客户端模块
 *
 * 负责连接本机 MCP Hub（默认 `ws://127.0.0.1:18923`），
 * 通过连接建立后首帧 `auth` 消息完成本地鉴权（绝不把 Token 暴露在 URL 查询参数中），
 * 并维持定期心跳、断线自动重连以及收发指令响应。
 */

import {
  runtimeState,
  pushActionLog,
  persistAndBroadcastState,
} from "../storage/state-store.js";
import { getBrowserProfile } from "./browser-info.js";
import { isLoopbackUrl } from "../../../shared/semver.js";

/** 心跳周期（毫秒） */
const HEARTBEAT_MS = 20000;
/** 断线重连延迟（毫秒） */
const RECONNECT_MS = 2000;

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
    /** 是否因鉴权失败或缺少 Token 暂停自动重连 */
    this.authBlocked = false;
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
   * 调度一次延迟重连
   */
  scheduleReconnect() {
    if (this.authBlocked || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_MS);
  }

  /**
   * 确保连接处于活跃状态（供 alarm 保活唤醒调用）
   */
  ensureConnected() {
    if (this.authBlocked) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
    }
  }

  /**
   * 主动断开并重新连接（重置鉴权阻塞标志）
   */
  reconnectNow() {
    this.authBlocked = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSocket();
    this.connect();
  }

  /**
   * 完成鉴权后发送浏览器档案并启动定期心跳
   * @param {WebSocket} socket 已鉴权 Socket
   */
  async onAuthenticated(socket) {
    this.authenticated = true;
    const profile = await getBrowserProfile().catch(() => null);
    if (profile && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: "hello",
          ...profile,
        })
      );
    }
    runtimeState.connected = true;
    if (!runtimeState.paused) {
      runtimeState.hudState = "idle";
      const bName = profile?.browserName ? ` (${profile.browserName})` : "";
      runtimeState.hudMessage = `已连接本地 MCP 服务${bName}，待命`;
    }
    await persistAndBroadcastState();

    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.authenticated) {
        this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      }
    }, HEARTBEAT_MS);
  }

  /**
   * 建立到底层本地 WebSocket Hub 的长连接
   */
  connect() {
    if (this.connecting || this.authBlocked) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const token = String(runtimeState.bridgeToken || "").trim();
    if (!token) {
      runtimeState.connected = false;
      runtimeState.hudState = "offline";
      runtimeState.hudMessage = "未配置配对 Token，请在扩展弹窗填入本机 bridge-token";
      persistAndBroadcastState().catch(() => {});
      return;
    }

    let targetUrl;
    try {
      targetUrl = new URL(runtimeState.wsUrl);
      if (!isLoopbackUrl(targetUrl.toString())) {
        runtimeState.connected = false;
        runtimeState.hudState = "error";
        runtimeState.hudMessage = "安全拦截：拒绝向非本机回环地址发送 Token";
        persistAndBroadcastState().catch(() => {});
        return;
      }
    } catch {
      runtimeState.connected = false;
      runtimeState.hudState = "error";
      runtimeState.hudMessage = "无效的 WebSocket 地址";
      persistAndBroadcastState().catch(() => {});
      return;
    }

    this.connecting = true;
    this.cleanupSocket();

    try {
      const socket = new WebSocket(targetUrl.toString());
      this.ws = socket;

      socket.onopen = () => {
        this.connecting = false;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              type: "auth",
              token,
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
          this.authBlocked = true;
          runtimeState.connected = false;
          runtimeState.hudState = "error";
          runtimeState.hudMessage = "本机鉴权 Token 不匹配，请在弹窗更新配对 Token";
          pushActionLog("error", "鉴权失败：Token 无效，请从托盘复制最新配对 Token");
          await persistAndBroadcastState();
          this.cleanupSocket();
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
          this.authBlocked = true;
          if (!runtimeState.hudMessage.includes("Token")) {
            runtimeState.hudState = "error";
            runtimeState.hudMessage = "鉴权被拒绝，请在弹窗核对本机 Token";
          }
          await persistAndBroadcastState();
          this.cleanupSocket();
          return;
        }
        if (wasConnected) {
          runtimeState.hudState = "offline";
          runtimeState.hudMessage = "与本地 MCP 断开，正在重连...";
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
