/**
 * 状态与调试器类 MCP 工具模块
 * 包含：chrome_list_browsers、chrome_select_browser、chrome_status、
 *      chrome_check_update、chrome_detach_debugger、chrome_set_status、
 *      chrome_dialog、chrome_reload_extension。
 */

import { z } from "zod";
import { browserSchemaField, withToolErrorHandling } from "./registry.js";

/**
 * 注册状态管理、多浏览器路由与调试器控制类工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerStatusTools(server, hub) {
  server.tool(
    "chrome_list_browsers",
    "List all connected desktop browsers (Chrome, Edge, Brave, Opera, Vivaldi, Firefox, etc.), their capabilities, and which one is currently selected as default.",
    {},
    () => withToolErrorHandling(() => hub.listBrowsers())
  );

  server.tool(
    "chrome_select_browser",
    "Switch the default target browser controlled by subsequent MCP calls (e.g. 'edge', 'chrome', 'firefox', or exact browserId like 'edge-2').",
    {
      browser: z.string().min(1).describe("Target browserId or browser type (e.g. 'chrome', 'edge', 'firefox')"),
    },
    ({ browser }) => withToolErrorHandling(() => hub.selectBrowser(browser))
  );

  server.tool(
    "chrome_status",
    "Check whether companion browser extensions are connected, plus current pause/HUD/debugger/capability state.",
    {
      browser: browserSchemaField,
    },
    ({ browser }) => withToolErrorHandling(() => hub.getFullStatus(browser))
  );

  server.tool(
    "chrome_check_update",
    "Check whether a newer version or commit of ChromeAgentBridge is available on GitHub compared to the local repository.",
    {
      force: z.boolean().optional().describe("Bypass the 10-minute cache and query GitHub directly"),
    },
    ({ force }) => withToolErrorHandling(() => hub.updater.checkForUpdates({ force: Boolean(force) }))
  );

  server.tool(
    "chrome_detach_debugger",
    "Detach chrome.debugger from a tab (removes Chrome/Edge debugging infobar after using trusted: true input).",
    {
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ tabId, browser }) =>
      withToolErrorHandling(() => hub.callExtension("detach_debugger", { tabId, browser }))
  );

  server.tool(
    "chrome_set_status",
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
        hub.callExtension("set_status", { state, message, uid, selector, frameId, tabId, browser })
      )
  );

  server.tool(
    "chrome_dialog",
    "Inspect or handle a native browser JavaScript dialog (alert, confirm, prompt, or beforeunload) via chrome.debugger (Chromium browsers).",
    {
      action: z.enum(["status", "accept", "dismiss"]).describe("Query open dialog state, accept (OK), or dismiss (Cancel)"),
      promptText: z.string().optional().describe("Optional text entered when accepting a prompt() dialog"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ action, promptText, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("dialog", { action, promptText, tabId, browser })
      )
  );

  server.tool(
    "chrome_reload_extension",
    "Reload the companion browser extension (chrome.runtime.reload) and automatically refresh the active/controlled tab.",
    {
      refreshTabs: z.boolean().optional().describe("Reload active/controlled browser tab after extension reload (default true)"),
      browser: browserSchemaField,
    },
    ({ refreshTabs, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("reload_extension", { refreshTabs: refreshTabs ?? true, browser })
      )
  );
}
