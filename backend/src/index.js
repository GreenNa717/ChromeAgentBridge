/**
 * BrowserAgentBridge 后端主入口模块
 *
 * 支持五种运行模式：
 * 1. 标准 MCP stdio 模式（默认）：拉起 Hub/Peer 中继并绑定 StdioServerTransport，暴露 34 个 `browser_*` 工具。
 * 2. 纯守护模式（`--daemon`）：仅守护本机 WebSocket Hub 与 HTTP API，由桌面托盘程序托管。
 * 3. Native Messaging 原生宿主模式（`--native-host`）：响应浏览器扩展免密配对请求。
 * 4. Native Host 注册模式（`--register-native-host`）：刷新 HKCU 注册表并清理旧版注册项。
 * 5. JSON 命令行模式（`--tools` / `--call`）：供不支持 MCP 的 Agent 直接调用同一套浏览器工具。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { APP_META } from "../../shared/constants.js";
import { migrateLegacyUserData } from "../../database/migrate-legacy.js";
import { getBridgeDatabase } from "../../database/repositories.js";
import { resolveRuntimeConfig } from "./config/runtime-config.js";
import { BridgeHubManager } from "./core/ws-hub.js";
import { registerNativeMessagingHosts, runNativeHostSession } from "./core/native-host.js";
import { AgentSession, readBrowserOption } from "./core/agent-session.js";
import { runToolCommand } from "./tools/cli.js";
import { registerAllTools } from "./tools/registry.js";
import { registerStatusTools } from "./tools/status-tools.js";
import { registerTabTools } from "./tools/tab-tools.js";
import { registerInspectTools } from "./tools/inspect-tools.js";
import { registerActionTools } from "./tools/action-tools.js";
import { registerDebugTools } from "./tools/debug-tools.js";

/** 全部内置工具组注册清单（未来新增能力只需在此追加模块） */
const TOOL_GROUPS = [
  registerStatusTools,
  registerTabTools,
  registerInspectTools,
  registerActionTools,
  registerDebugTools,
];

/**
 * 判断进程是否运行于纯守护模式
 * @param {string[]} argv 命令行参数
 * @returns {boolean}
 */
function isDaemonMode(argv) {
  return argv.includes("--daemon") || argv.includes("--hub-only");
}

/**
 * 后端引导主函数
 * @returns {Promise<void>}
 */
async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--native-host")) {
    await runNativeHostSession();
    process.exit(0);
  }
  if (argv.includes("--register-native-host")) {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    migrateLegacyUserData();
    registerNativeMessagingHosts(projectRoot);
    process.exit(0);
  }

  // 仅查询工具定义时无需抢占端口或连接 Hub，直接秒级输出 34 个工具清单
  if (argv.includes("--tools")) {
    const server = new McpServer({
      name: APP_META.serviceName,
      version: APP_META.version,
    });
    registerAllTools(server, { updater: null, listBrowsers: async () => ({}), selectBrowser: async () => ({}), callExtension: async () => ({}), getFullStatus: async () => ({}) }, TOOL_GROUPS);
    await runToolCommand(server, argv);
    return;
  }

  // 首次启动自动平滑迁移旧版 ChromeAgentBridge 配置与密钥
  const database = getBridgeDatabase();
  migrateLegacyUserData({ database });

  const preferred = readBrowserOption(argv);
  const runtimeConfig = resolveRuntimeConfig({ database, argv });
  const hub = new BridgeHubManager(runtimeConfig, { database });
  hub.start();

  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (isDaemonMode(argv)) {
    console.error(`[${APP_META.serviceName}] 运行于纯守护模式 (--daemon)`);
    return;
  }

  const server = new McpServer({
    name: runtimeConfig.serverName,
    version: runtimeConfig.serverVersion,
  });

  registerAllTools(server, new AgentSession(hub, preferred), TOOL_GROUPS);

  if (argv.includes("--call")) {
    try {
      await hub.ensureBridgeReady(2500, false);
      await runToolCommand(server, argv);
    } finally {
      await hub.stop();
    }
    return;
  }

  process.stdin.once("end", shutdown);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  hub.servesStdio = true;
  console.error(`[${APP_META.serviceName}] MCP stdio 通道已连接`);
}

main().catch((err) => {
  console.error(`[${APP_META.serviceName}] 启动致命错误:`, err);
  process.exit(1);
});
