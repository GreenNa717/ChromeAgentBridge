/**
 * MCP 工具统一注册与返回格式辅助模块
 * 提供统一的文本/错误打包工具和扩展式工具组挂载器，方便未来按模块增删工具。
 */

import { z } from "zod";

/** 通用可选目标浏览器参数定义（支持按 browserId 或类型路由到 Edge/Chrome/Brave/Firefox） */
export const browserSchemaField = z
  .string()
  .optional()
  .describe("Optional target browser ID or type from chrome_list_browsers (e.g. 'chrome', 'edge', 'firefox')");

/**
 * 将任意返回数据包装为标准 MCP 文本内容块
 * @param {any} data 响应数据（字符串或可序列化对象）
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
 * @param {unknown} err 捕获的错误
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
 * 统一包装扩展调用工具处理器，自动捕获异常并格式化返回
 * @param {() => Promise<any>} fn 异步工具执行逻辑
 * @returns {Promise<any>} 标准 MCP 结果对象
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
 * 按模块数组批量注册所有 MCP 工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 * @param {Array<(server: any, hub: any) => void>} registrars 工具组注册函数数组
 */
export function registerAllTools(server, hub, registrars) {
  for (const registerGroup of registrars) {
    registerGroup(server, hub);
  }
}
