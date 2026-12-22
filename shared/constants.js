/**
 * 跨前后端与数据库层复用的核心常量模块
 *
 * 职责说明：
 * 1. 统一定义 BrowserAgentBridge 的产品标识、服务名、工具前缀、默认端口与扩展固定 ID。
 * 2. 集中维护旧版 ChromeAgentBridge 的历史标识，供自动迁移与清理模块使用，避免硬编码散落。
 */

/** 当前产品标识与协议元数据 */
export const APP_META = Object.freeze({
  /** 产品展示名称 */
  productName: "BrowserAgentBridge",
  /** 语义版本号 */
  version: "2.0.0",
  /** MCP 服务注册名与 Agent 配置键名 */
  serviceName: "browser-agent-bridge",
  /** MCP 工具统一名称前缀 */
  toolPrefix: "browser_",
  /** Native Messaging 原生宿主标识 */
  nativeHostName: "com.browser_agent_bridge.host",
  /** Chromium 固定扩展 ID（与 manifest.json 公钥一一对应，保留旧 ID 以平滑升级） */
  chromiumExtensionId: "kdgoidndfbolkbhphjohfhehjdafedhf",
  /** Firefox MV3 扩展固定 Gecko ID */
  firefoxExtensionId: "browser-agent-bridge@local",
  /** 标签页隔离模式使用的浏览器标签分组名称 */
  tabGroupTitle: "BrowserBridge",
  /** Windows 用户级数据目录名称 */
  dataDirName: "BrowserAgentBridge",
  /** 非 Windows 平台用户主目录下的隐藏数据目录名称 */
  unixDataDirName: ".browser-agent-bridge",
  /** 默认监听地址（严格限定本机回环） */
  defaultHost: "127.0.0.1",
  /** 默认本地 WebSocket / HTTP 桥接端口 */
  defaultPort: 18923,
  /** 默认 GitHub 仓库归属（用于自动更新检测兜底） */
  githubOwner: "GreenNa717",
  /** 默认 GitHub 仓库名称（origin 存在时优先读取实际 git remote） */
  githubRepo: "ChromeAgentBridge",
  /** 默认更新追踪分支 */
  githubBranch: "main",
});

/** 旧版 ChromeAgentBridge 历史标识（仅用于自动迁移与安全清理） */
export const LEGACY_META = Object.freeze({
  /** 旧产品名 */
  productName: "ChromeAgentBridge",
  /** 旧 MCP 服务配置键名 */
  serviceName: "chrome-agent-bridge",
  /** 旧 Native Messaging 宿主名 */
  nativeHostName: "com.chrome_agent_bridge.host",
  /** 旧 Firefox 扩展 ID */
  firefoxExtensionId: "chrome-agent-bridge@local",
  /** 旧 Windows 数据目录名 */
  dataDirName: "ChromeAgentBridge",
  /** 旧非 Windows 数据目录名 */
  unixDataDirName: ".chrome-agent-bridge",
  /** 旧端口环境变量名 */
  portEnvVar: "CHROME_BRIDGE_PORT",
});
