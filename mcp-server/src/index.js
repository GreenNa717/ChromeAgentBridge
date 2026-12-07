/**
 * ChromeAgentBridge 后端主入口模块
 *
 * 支持两种启动模式：
 * 1. 标准 MCP 模式（默认）：启动 Hub/Peer 中继并绑定 StdioServerTransport，供 Antigravity/IDE 调用。
 * 2. 纯守护模式（--daemon）：仅启动本地 WebSocket Hub 与 HTTP `/health`，由桌面托盘程序托管。
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRIDGE_CONFIG } from "./config/constants.js";
import { BridgeHubManager } from "./bridge/ws-hub.js";
import { registerAllTools } from "./tools/registry.js";
import { registerStatusTools } from "./tools/status-tools.js";
import { registerTabTools } from "./tools/tab-tools.js";
import { registerInspectTools } from "./tools/inspect-tools.js";
import { registerActionTools } from "./tools/action-tools.js";
import { registerDebugTools } from "./tools/debug-tools.js";

/**
 * 解析命令行参数判断是否运行于纯守护模式
 * @param {string[]} argv 进程参数列表
 * @returns {boolean} 是否仅守护 WebSocket Hub
 */
function isDaemonMode(argv) {
  return argv.includes("--daemon") || argv.includes("--hub-only");
}

/**
 * 后端引导启动函数
 * @returns {Promise<void>}
 */
async function main() {
  const hub = new BridgeHubManager(BRIDGE_CONFIG);
  hub.start();

  // 注册进程退出信号，确保端口与 Socket 干净释放
  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (isDaemonMode(process.argv.slice(2))) {
    console.error("[chrome-agent-bridge] 运行于纯守护模式 (--daemon)");
    return;
  }

  const server = new McpServer({
    name: BRIDGE_CONFIG.serverName,
    version: BRIDGE_CONFIG.serverVersion,
  });

  registerAllTools(server, hub, [
    registerStatusTools,
    registerTabTools,
    registerInspectTools,
    registerActionTools,
    registerDebugTools,
  ]);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[chrome-agent-bridge] MCP stdio 通道已连接");
}

main().catch((err) => {
  console.error("[chrome-agent-bridge] 启动致命错误:", err);
  process.exit(1);
});
