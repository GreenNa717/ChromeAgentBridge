/**
 * 扩展 WebSocket 长连接与心跳客户端模块
 *
 * 负责连接本机 MCP Hub（默认 `ws://127.0.0.1:18923`），维持定期心跳、
 * 断线自动重连以及收发指令响应。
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
  }

  /**
   * 释放当前 Socket 与心跳定时器
   */
  cleanupSocket() {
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
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_MS);
  }

  /**
   * 确保连接处于活跃状态（供 alarm 保活唤醒调用）
   */
  ensureConnected() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
    }
  }

  /**
   * 主动断开并重新连接
   */
  reconnectNow() {
    this.cleanupSocket();
    this.connect();
  }

  /**
   * 建立到底层本地 WebSocket Hub 的长连接
   */
  connect() {
    if (this.connecting) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.connecting = true;
    this.cleanupSocket();

    try {
      const targetUrl = new URL(runtimeState.wsUrl);
      if (runtimeState.bridgeToken && isLoopbackUrl(targetUrl.toString())) {
        targetUrl.searchParams.set("token", runtimeState.bridgeToken);
      }
      const socket = new WebSocket(targetUrl.toString());
      this.ws = socket;

      socket.onopen = async () => {
        this.connecting = false;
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

        this.heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, HEARTBEAT_MS);
      };

      socket.onmessage = async (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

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

      socket.onclose = async () => {
        this.connecting = false;
        const wasConnected = runtimeState.connected;
        runtimeState.connected = false;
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
