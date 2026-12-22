/**
 * MCP 工具统一注册表与标准返回封装模块
 *
 * 职责说明：
 * 1. 统一管理 `browser_*` 工具前缀与通用 `browser` 路由参数定义，方便未来快速扩展新工具组。
 * 2. 提供标准文本、错误包装与异常兜底函数，消除各工具模块间的重复样板代码。
 */

import { z } from "zod";
import { APP_META } from "../../../shared/constants.js";

/** 通用可选目标浏览器参数 Schema（支持精确 browserId 或品牌别名） */
export const browserSchemaField = z
  .string()
  .optional()
  .describe(
    `Optional target browser ID or type from ${APP_META.toolPrefix}list_browsers (e.g. 'edge', 'chrome', 'firefox')`
  );

/**
 * 拼接带统一前缀的 MCP 工具名称
 * @param {string} suffix 工具短名（不含前缀，如 `click`）
 * @returns {string} 完整工具名（如 `browser_click`）
 */
export function toolName(suffix) {
  return `${APP_META.toolPrefix}${suffix}`;
}

/**
 * 将任意可序列化对象包装为标准 MCP 文本结果块
 * @param {any} data 结果数据
 * @returns {{ content: Array<{ type: "text", text: string }> }}
 */
export function textResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

/**
 * 将异常对象包装为标准 MCP 错误响应
 * @param {unknown} err 异常对象
 * @returns {{ isError: true, content: Array<{ type: "text", text: string }> }}
 */
export function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }],
  };
}

/**
 * 包装异步工具处理器，统一捕获错误并格式化为标准 MCP 响应
 * @param {() => Promise<any>} fn 实际业务回调
 * @returns {Promise<Record<string, any>>}
 */
export async function withToolErrorHandling(fn) {
  try {
    const result = await fn();
    return textResult(result);
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * 按模块列表批量挂载全部 MCP 工具组
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../core/agent-session.js").AgentSession} session 会话代理实例
 * @param {Array<(server: any, session: any) => void>} registrars 工具组注册函数数组
 */
export function registerAllTools(server, session, registrars) {
  for (const registerGroup of registrars) {
    registerGroup(server, session);
  }
}
