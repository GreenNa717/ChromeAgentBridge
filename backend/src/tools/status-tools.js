/**
 * 状态管理、多浏览器路由与调试器控制类 MCP 工具模块（共 8 个工具）
 * 包含：browser_list_browsers、browser_select_browser、browser_status、browser_check_update、
 *      browser_detach_debugger、browser_set_status、browser_dialog、browser_reload_extension。
 */

import { z } from "zod";
import { APP_META } from "../../../shared/constants.js";
import { browserSchemaField, toolName, withToolErrorHandling } from "./registry.js";

/**
 * 注册状态与多浏览器控制类工具组
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../core/agent-session.js").AgentSession} session 会话代理实例
 */
export function registerStatusTools(server, session) {
  server.tool(
    toolName("list_browsers"),
    "List all connected desktop browsers (Edge, Chrome, Brave, Opera, Vivaldi, Firefox, etc.), their capabilities, and which one is currently selected as default.",
    {},
    () => withToolErrorHandling(() => session.listBrowsers())
  );

  server.tool(
    toolName("select_browser"),
    "Switch the default target browser controlled by subsequent MCP calls in this session (e.g. 'edge', 'chrome', 'firefox', or exact browserId like 'edge-2').",
    {
      browser: z.string().min(1).describe("Target browserId or browser type (e.g. 'edge', 'chrome', 'firefox')"),
    },
    ({ browser }) => withToolErrorHandling(() => session.selectBrowser(browser))
  );

  server.tool(
    toolName("status"),
    "Check whether companion browser extensions are connected, plus current pause/HUD/debugger/capability state.",
    {
      browser: browserSchemaField,
    },
    ({ browser }) => withToolErrorHandling(() => session.getFullStatus(browser))
  );

  server.tool(
    toolName("check_update"),
    `Check whether a newer version or commit of ${APP_META.productName} is available on GitHub compared to the local repository.`,
    {
      force: z.boolean().optional().describe("Bypass the 10-minute cache and query GitHub directly"),
    },
    ({ force }) => withToolErrorHandling(() => session.updater.checkForUpdates({ force: Boolean(force) }))
  );

  server.tool(
    toolName("detach_debugger"),
    "Detach chrome.debugger from a tab (removes Chromium debugging infobar after trusted CDP input).",
    {
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ tabId, browser }) =>
      withToolErrorHandling(() => session.callExtension("detach_debugger", { tabId, browser }))
  );

  server.tool(
    toolName("set_status"),
    "Update the on-page HUD status banner and optionally highlight an element to show the user what you are doing or waiting for.",
    {
      state: z.enum(["thinking", "working", "waiting_user", "done", "error"]).describe("HUD status badge state"),
      message: z.string().describe("Status message shown in the HUD"),
      uid: z.string().optional().describe("Optional element uid to highlight"),
      selector: z.string().optional().describe("Optional CSS selector to highlight"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ state, message, uid, selector, frameId, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("set_status", { state, message, uid, selector, frameId, tabId, browser })
      )
  );

  server.tool(
    toolName("dialog"),
    "Inspect or handle a native browser JavaScript dialog (alert, confirm, prompt, or beforeunload) via chrome.debugger (Chromium browsers).",
    {
      action: z.enum(["status", "accept", "dismiss"]).describe("Query open dialog state, accept (OK), or dismiss (Cancel)"),
      promptText: z.string().optional().describe("Optional text entered when accepting a prompt() dialog"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ action, promptText, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("dialog", { action, promptText, tabId, browser })
      )
  );

  server.tool(
    toolName("reload_extension"),
    "Reload the companion browser extension (chrome.runtime.reload) and optionally refresh the active/controlled tab.",
    {
      refreshTabs: z.boolean().optional().describe("Reload active/controlled browser tab after extension reload (default true)"),
      browser: browserSchemaField,
    },
    ({ refreshTabs, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("reload_extension", { refreshTabs: refreshTabs ?? true, browser })
      )
  );
}
