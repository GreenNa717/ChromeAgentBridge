/**
 * 标签页生命周期管理 MCP 工具模块
 * 包含：chrome_list_tabs、chrome_search_tabs、chrome_open_tab、chrome_navigate、
 *      chrome_reload_tab、chrome_history、chrome_select_tab、chrome_close_tab。
 */

import { z } from "zod";
import { withToolErrorHandling } from "./registry.js";

/**
 * 注册浏览器标签页管理类工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerTabTools(server, hub) {
  server.tool(
    "chrome_list_tabs",
    "List all open tabs in your desktop Chrome browser.",
    {},
    () => withToolErrorHandling(() => hub.callExtension("list_tabs"))
  );

  server.tool(
    "chrome_search_tabs",
    "Search across all open Chrome tabs by title, URL, and optionally visible page text content.",
    {
      query: z.string().min(1).describe("Keyword or substring to search for across open tabs"),
      searchContent: z.boolean().optional().describe("Also search inside visible page text of injectable tabs (default false)"),
      caseSensitive: z.boolean().optional().describe("Case-sensitive match (default false)"),
      maxResults: z.number().int().min(1).max(50).optional().describe("Max matched tabs to return (default 15)"),
    },
    ({ query, searchContent, caseSensitive, maxResults }) =>
      withToolErrorHandling(() =>
        hub.callExtension("search_tabs", {
          query,
          searchContent: searchContent ?? false,
          caseSensitive: caseSensitive ?? false,
          maxResults: maxResults ?? 15,
        })
      )
  );

  server.tool(
    "chrome_open_tab",
    "Open a new tab in your desktop Chrome browser, load the URL, and wait for initial load.",
    {
      url: z.string().describe("URL to open (e.g. https://modelscope.cn)"),
      active: z.boolean().optional().describe("Bring new tab to foreground (default true)"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
    },
    ({ url, active, waitUntil }) =>
      withToolErrorHandling(() =>
        hub.callExtension(
          "open_tab",
          { url, active: active ?? true, waitUntil: waitUntil ?? "load" },
          35000
        )
      )
  );

  server.tool(
    "chrome_navigate",
    "Navigate an existing Chrome tab (or the current active tab) to a URL and wait for load.",
    {
      url: z.string().describe("Target URL"),
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
    },
    ({ url, tabId, waitUntil }) =>
      withToolErrorHandling(() =>
        hub.callExtension("navigate", { url, tabId, waitUntil: waitUntil ?? "load" }, 35000)
      )
  );

  server.tool(
    "chrome_select_tab",
    "Activate/focus a specific Chrome tab by tabId.",
    {
      tabId: z.number().int().describe("Chrome tab ID from chrome_list_tabs"),
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("select_tab", { tabId }))
  );

  server.tool(
    "chrome_close_tab",
    "Close a Chrome tab by tabId.",
    {
      tabId: z.number().int().describe("Chrome tab ID to close"),
    },
    ({ tabId }) => withToolErrorHandling(() => hub.callExtension("close_tab", { tabId }))
  );

  server.tool(
    "chrome_reload_tab",
    "Reload an existing Chrome tab (or the current active tab) and wait for page load.",
    {
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
      bypassCache: z.boolean().optional().describe("Hard reload ignoring browser cache (default false)"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
    },
    ({ tabId, bypassCache, waitUntil }) =>
      withToolErrorHandling(() =>
        hub.callExtension(
          "reload_tab",
          { tabId, bypassCache: bypassCache ?? false, waitUntil: waitUntil ?? "load" },
          35000
        )
      )
  );

  server.tool(
    "chrome_history",
    "Navigate backward or forward in the Chrome tab's browsing history.",
    {
      direction: z.enum(["back", "forward"]).describe("History direction: back or forward"),
      tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
    },
    ({ direction, tabId }) =>
      withToolErrorHandling(() => hub.callExtension("history", { direction, tabId }, 35000))
  );
}
