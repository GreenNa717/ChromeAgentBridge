/**
 * 状态与调试器类 MCP 工具模块
 * 包含：chrome_status、chrome_detach_debugger、chrome_set_status。
 */

import { z } from "zod";
import { withToolErrorHandling } from "./registry.js";

/**
 * 注册状态管理与调试器控制类工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerStatusTools(server, hub) {
  server.tool(
    "chrome_status",
    "Check whether the companion Chrome extension is connected, plus current pause/HUD/debugger state.",
    {},
    () => withToolErrorHandling(() => hub.getFullStatus())
  );

  server.tool(
    "chrome_detach_debugger",
    "Detach chrome.debugger from a tab (removes Chrome's debugging infobar after using trusted: true input).",
    {
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("detach_debugger", { tabId }))
  );

  server.tool(
    "chrome_set_status",
    "Update the on-page Chrome HUD status banner and optionally highlight an element to show the user what you are doing or waiting for.",
    {
      state: z.enum(["thinking", "working", "waiting_user", "done", "error"]).describe("HUD status badge state"),
      message: z.string().describe("Status message shown in the Chrome HUD"),
      uid: z.string().optional().describe("Optional element uid to highlight"),
      selector: z.string().optional().describe("Optional CSS selector to highlight"),
      tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    },
    ({ state, message, uid, selector, tabId }) =>
      withToolErrorHandling(() =>
        hub.callExtension("set_status", { state, message, uid, selector, tabId })
      )
  );
}
