/**
 * 后端运行时配置解析模块
 *
 * 职责说明：
 * 1. 统一汇总 `APP_META` 静态常量、环境变量覆盖（兼容新旧端口环境变量）与 SQLite 持久化设置。
 * 2. 对外提供单一的 `resolveRuntimeConfig()` 工厂函数，方便不同运行模式按需构造配置。
 */

import { APP_META, LEGACY_META } from "../../../shared/constants.js";
import { importDesktopCacheIfNewer } from "../../../database/migrate-legacy.js";
import { getBridgeDatabase } from "../../../database/repositories.js";

/**
 * 解析环境变量指定的端口号（优先读取 BROWSER_BRIDGE_PORT，其次兼容旧 CHROME_BRIDGE_PORT）
 * @param {NodeJS.ProcessEnv} [env=process.env] 环境变量对象
 * @returns {number | null} 合法端口号，未设置或无效时返回 null
 */
export function readPortFromEnv(env = process.env) {
  const raw = env.BROWSER_BRIDGE_PORT || env[LEGACY_META.portEnvVar];
  if (!raw) return null;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  return parsed >= 1024 && parsed <= 65535 ? parsed : null;
}

/**
 * 组装当前进程生效的后端运行配置
 * @param {{ database?: import("../../../database/repositories.js").BridgeDatabase, env?: NodeJS.ProcessEnv, argv?: string[] }} [options={}] 可注入依赖
 * @returns {{
 *   host: string,
 *   port: number,
 *   defaultTimeoutMs: number,
 *   bridgeReadyWaitMs: number,
 *   peerReconnectDelayMs: number,
 *   autoUpdate: boolean,
 *   serverName: string,
 *   serverVersion: string
 * }} 运行配置对象
 */
export function resolveRuntimeConfig(options = {}) {
  const env = options.env || process.env;
  const argv = options.argv || process.argv;
  const db = options.database || getBridgeDatabase();

  // 若桌面端离线改过配置，启动前先合入 SQLite 主库
  importDesktopCacheIfNewer(db);

  const persisted = db.settings.getAll();
  const envPort = readPortFromEnv(env);
  const port = envPort ?? persisted.port ?? APP_META.defaultPort;

  return {
    /** 仅监听本机回环，杜绝局域网暴露 */
    host: APP_META.defaultHost,
    /** 生效监听端口 */
    port,
    /** 单次扩展指令默认超时（毫秒） */
    defaultTimeoutMs: 25000,
    /** 等待扩展或 Hub 就绪的最大阻塞时间（毫秒） */
    bridgeReadyWaitMs: 3500,
    /** Peer 断线后重连或竞选 Hub 的延迟（毫秒） */
    peerReconnectDelayMs: 250,
    /** 是否启用后台自动检测更新（可通过 --no-auto-update 或数据库设置关闭） */
    autoUpdate: !argv.includes("--no-auto-update") && persisted.autoUpdate !== false,
    /** MCP 服务名称 */
    serverName: APP_META.serviceName,
    /** MCP 服务版本号 */
    serverVersion: APP_META.version,
  };
}
