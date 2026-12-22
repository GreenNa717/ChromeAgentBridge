/**
 * 页面控制台、网络请求观测与脚本求值类 MCP 工具模块（共 3 个工具）
 * 包含：browser_console、browser_network、browser_evaluate。
 */

import { z } from "zod";
import { browserSchemaField, toolName, withToolErrorHandling } from "./registry.js";

/**
 * 注册页面调试观测与脚本求值工具组
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../core/agent-session.js").AgentSession} session 会话代理实例
 */
export function registerDebugTools(server, session) {
  server.tool(
    toolName("console"),
    "Capture or read browser console logs (console.log/warn/error and uncaught exceptions) for a Chromium tab via chrome.debugger.",
    {
      action: z.enum(["enable", "read", "clear", "disable"]).describe("Enable, read, clear, or disable console capture"),
      level: z.enum(["all", "log", "info", "warn", "error"]).optional().describe("Filter logs by severity level (default all)"),
      limit: z.number().int().min(1).max(200).optional().describe("Max latest log entries to return (default 50)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ action, level, limit, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("console", {
          action,
          level: level ?? "all",
          limit: limit ?? 50,
          tabId,
          browser,
        })
      )
  );

  server.tool(
    toolName("network"),
    "Capture or inspect HTTP/XHR/Fetch network requests and status codes for a Chromium tab via chrome.debugger.",
    {
      action: z.enum(["enable", "read", "clear", "disable"]).describe("Enable, read, clear, or disable network tracking"),
      urlIncludes: z.string().optional().describe("Filter requests whose URL contains this substring"),
      failedOnly: z.boolean().optional().describe("Only return failed or HTTP >= 400 requests (default false)"),
      limit: z.number().int().min(1).max(200).optional().describe("Max latest requests to return (default 50)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ action, urlIncludes, failedOnly, limit, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("network", {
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
    toolName("evaluate"),
    "Evaluate a JavaScript expression or async function body in the page MAIN world and return its JSON-serializable result.",
    {
      expression: z.string().min(1).describe("JavaScript expression or async IIFE to evaluate"),
      frameId: z.number().int().optional().describe("Optional iframe frameId"),
      awaitPromise: z.boolean().optional().describe("Await returned Promise if applicable (default true)"),
      trusted: z.boolean().optional().describe("Use CDP Runtime.evaluate instead of chrome.scripting.executeScript (default false)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ expression, frameId, awaitPromise, trusted, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("evaluate", {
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
