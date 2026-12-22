/**
 * 标签页生命周期与全文检索类 MCP 工具模块（共 8 个工具）
 * 包含：browser_list_tabs、browser_search_tabs、browser_open_tab、browser_navigate、
 *      browser_select_tab、browser_close_tab、browser_reload_tab、browser_history。
 */

import { z } from "zod";
import { browserSchemaField, toolName, withToolErrorHandling } from "./registry.js";

/**
 * 注册浏览器标签页生命周期管理工具组
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../core/agent-session.js").AgentSession} session 会话代理实例
 */
export function registerTabTools(server, session) {
  server.tool(
    toolName("list_tabs"),
    "List all open tabs in the target desktop browser.",
    {
      browser: browserSchemaField,
    },
    ({ browser }) => withToolErrorHandling(() => session.callExtension("list_tabs", { browser }))
  );

  server.tool(
    toolName("search_tabs"),
    "Search across all open tabs by title, URL, and optionally visible page text content.",
    {
      query: z.string().min(1).describe("Keyword or substring to search for across open tabs"),
      searchContent: z.boolean().optional().describe("Also search inside visible page text of injectable tabs (default false)"),
      caseSensitive: z.boolean().optional().describe("Case-sensitive match (default false)"),
      maxResults: z.number().int().min(1).max(50).optional().describe("Max matched tabs to return (default 15)"),
      browser: browserSchemaField,
    },
    ({ query, searchContent, caseSensitive, maxResults, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("search_tabs", {
          query,
          searchContent: searchContent ?? false,
          caseSensitive: caseSensitive ?? false,
          maxResults: maxResults ?? 15,
          browser,
        })
      )
  );

  server.tool(
    toolName("open_tab"),
    "Open a new tab in the desktop browser, load the URL, and wait for initial load.",
    {
      url: z.string().describe("URL to open (e.g. https://example.com)"),
      active: z.boolean().optional().describe("Bring new tab to foreground (default true)"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField,
    },
    ({ url, active, waitUntil, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension(
          "open_tab",
          { url, active: active ?? true, waitUntil: waitUntil ?? "load", browser },
          35000
        )
      )
  );

  server.tool(
    toolName("navigate"),
    "Navigate an existing tab (or the current active tab) to a URL and wait for load.",
    {
      url: z.string().describe("Target URL"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField,
    },
    ({ url, tabId, waitUntil, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("navigate", { url, tabId, waitUntil: waitUntil ?? "load", browser }, 35000)
      )
  );

  server.tool(
    toolName("select_tab"),
    "Activate/focus a specific browser tab by tabId.",
    {
      tabId: z.number().int().describe("Tab ID from browser_list_tabs"),
      browser: browserSchemaField,
    },
    ({ tabId, browser }) => withToolErrorHandling(() => session.callExtension("select_tab", { tabId, browser }))
  );

  server.tool(
    toolName("close_tab"),
    "Close a browser tab by tabId.",
    {
      tabId: z.number().int().describe("Tab ID to close"),
      browser: browserSchemaField,
    },
    ({ tabId, browser }) => withToolErrorHandling(() => session.callExtension("close_tab", { tabId, browser }))
  );

  server.tool(
    toolName("reload_tab"),
    "Reload an existing tab (or the current active tab) and wait for page load.",
    {
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      bypassCache: z.boolean().optional().describe("Hard reload ignoring browser cache (default false)"),
      waitUntil: z
        .enum(["load", "domcontentloaded"])
        .optional()
        .describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField,
    },
    ({ tabId, bypassCache, waitUntil, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension(
          "reload_tab",
          { tabId, bypassCache: bypassCache ?? false, waitUntil: waitUntil ?? "load", browser },
          35000
        )
      )
  );

  server.tool(
    toolName("history"),
    "Navigate backward or forward in the tab's browsing history.",
    {
      direction: z.enum(["back", "forward"]).describe("History direction: back or forward"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ direction, tabId, browser }) =>
      withToolErrorHandling(() => session.callExtension("history", { direction, tabId, browser }, 35000))
  );
}
