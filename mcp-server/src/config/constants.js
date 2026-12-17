/**
 * 后端服务全局配置模块
 * 集中管理本地监听地址、端口、超时阈值与协议元数据，便于统一调整与扩展。
 */

/** @type {{ host: string, port: number, defaultTimeoutMs: number, bridgeReadyWaitMs: number, peerReconnectDelayMs: number, autoUpdate: boolean, serverName: string, serverVersion: string }} */
export const BRIDGE_CONFIG = {
  /** 仅绑定本机回环地址，防止局域网暴露 */
  host: "127.0.0.1",
  /** 默认 WebSocket / HTTP 健康检查端口，支持环境变量覆盖 */
  port: Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10),
  /** 单次扩展指令默认超时时间（毫秒） */
  defaultTimeoutMs: 25000,
  /** 等待扩展或 Hub 就绪的最大阻塞时间（毫秒） */
  bridgeReadyWaitMs: 3500,
  /** Peer 模式断开后尝试重新竞选 Hub 或重连的间隔（毫秒） */
  peerReconnectDelayMs: 250,
  /** 是否在 Hub 后台启用自动检测与自动更新（可通过 --no-auto-update 关闭） */
  autoUpdate: !process.argv.includes("--no-auto-update"),
  /** MCP 服务注册名称 */
  serverName: "chrome-agent-bridge",
  /** MCP 服务版本号 */
  serverVersion: "1.4.1",
};
