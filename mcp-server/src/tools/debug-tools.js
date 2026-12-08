/**
 * 页面控制台、网络观测与脚本求值类 MCP 工具模块
 * 包含：chrome_console、chrome_network、chrome_evaluate。
 */

import { z } from "zod";
import { browserSchemaField, withToolErrorHandling } from "./registry.js";

/**
 * 注册页面运行态观测（Console/Network）与脚本求值工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerDebugTools(server, hub) {
  server.tool(
    "chrome_console",
    "Capture or read browser console logs (console.log/warn/error and uncaught errors) for a Chrome tab via chrome.debugger.",
    {
      action: z
        .enum(["enable", "read", "clear", "disable"])
        .describe("Enable capture, read buffered logs, clear buffer, or disable capture"),
      level: z
        .enum(["all", "log", "info", "warn", "error"])
        .optional()
        .describe("Filter read logs by severity level (default all)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of latest log entries to return (default 50)"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ action, level, limit, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("console", {
          action,
          level: level ?? "all",
          limit: limit ?? 50,
          tabId,
          browser,
        })
      )
  );

  server.tool(
    "chrome_network",
    "Capture or inspect HTTP/XHR/Fetch network requests and status codes for a Chrome/Chromium tab via chrome.debugger.",
    {
      action: z
        .enum(["enable", "read", "clear", "disable"])
        .describe("Enable network tracking, read captured requests, clear buffer, or disable tracking"),
      urlIncludes: z.string().optional().describe("Filter captured requests whose URL contains this substring"),
      failedOnly: z.boolean().optional().describe("Only return failed or HTTP >= 400 requests (default false)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("Maximum number of latest requests to return (default 50)"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ action, urlIncludes, failedOnly, limit, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("network", {
          action,
          urlIncludes,
          failedOnly: failedOnly ?? false,
          limit: limit ?? 50,
          tabId,
          browser,
        })
      )
  );

  server.tool(
    "chrome_evaluate",
    "Evaluate a JavaScript expression or async function body in the page's MAIN world and return its JSON-serializable result.",
    {
      expression: z.string().min(1).describe("JavaScript expression or async IIFE to evaluate in the page context"),
      frameId: z.number().int().optional().describe("Optional iframe frameId"),
      awaitPromise: z.boolean().optional().describe("Await returned Promise if expression evaluates to a Promise (default true)"),
      trusted: z.boolean().optional().describe("Use CDP Runtime.evaluate instead of chrome.scripting.executeScript (default false)"),
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField,
    },
    ({ expression, frameId, awaitPromise, trusted, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("evaluate", {
          expression,
          frameId,
          awaitPromise: awaitPromise ?? true,
          trusted: trusted ?? false,
          tabId,
          browser,
        })
      )
  );
}
