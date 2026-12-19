/**
 * ChromeAgentBridge 后端主入口模块
 *
 * 支持两种启动模式：
 * 1. 标准 MCP 模式（默认）：启动 Hub/Peer 中继并绑定 StdioServerTransport，供 Antigravity/IDE 调用。
 * 2. 纯守护模式（--daemon）：仅启动本地 WebSocket Hub 与 HTTP `/health`，由桌面托盘程序托管。
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRIDGE_CONFIG } from "./config/constants.js";
import { BridgeHubManager } from "./bridge/ws-hub.js";
import { registerNativeMessagingHosts, runNativeHostSession, readLocalTrayConfig } from "./bridge/native-host.js";
import { AgentSession, readBrowserOption } from "./bridge/agent-session.js";
import { runToolCommand } from "./tools/cli.js";
import { runCuaCommand } from "./tools/cua-cli.js";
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
  const argv = process.argv.slice(2);
  // 显式桌面调用只启动自己的 stdio 子进程，不启动浏览器 Hub 或注册原生宿主。
  if (argv.includes("--cua")) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    return runCuaCommand(root, argv);
  }
  if (argv.includes("--native-host")) {
    await runNativeHostSession();
    process.exit(0);
  }
  if (argv.includes("--register-native-host")) {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
    registerNativeMessagingHosts(projectRoot);
    process.exit(0);
  }

  // Agent 只保存入口和浏览器，不保存 Token 或易失的端口。启动时跟随托盘配置。
  const preferred = readBrowserOption(argv);
  const port = process.env.CHROME_BRIDGE_PORT ? BRIDGE_CONFIG.port : readLocalTrayConfig().port;
  const hub = new BridgeHubManager({ ...BRIDGE_CONFIG, port });
  hub.start();

  // 注册进程退出信号，确保端口与 Socket 干净释放
  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (isDaemonMode(argv)) {
    console.error("[chrome-agent-bridge] 运行于纯守护模式 (--daemon)");
    return;
  }

  const server = new McpServer({
    name: BRIDGE_CONFIG.serverName,
    version: BRIDGE_CONFIG.serverVersion,
  });

  registerAllTools(server, new AgentSession(hub, preferred), [
    registerStatusTools,
    registerTabTools,
    registerInspectTools,
    registerActionTools,
    registerDebugTools,
  ]);

  if (argv.includes("--tools") || argv.includes("--call")) {
    try {
      await hub.ensureBridgeReady(2500, false);
      await runToolCommand(server, argv);
    } finally {
      await hub.stop();
    }
    return;
  }

  // Agent 关闭标准输入时一并释放自己的 Socket，避免短会话留下常驻 Node 进程。
  process.stdin.once("end", shutdown);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // 当前进程也可能本身就是 Hub，此时仅统计 Peer 会漏掉第一个 Agent。
  hub.servesStdio = true;
  console.error("[chrome-agent-bridge] MCP stdio 通道已连接");
}

main().catch((err) => {
  console.error("[chrome-agent-bridge] 启动致命错误:", err);
  process.exit(1);
});
