/**
 * 无 MCP 客户端的 JSON 命令行调用适配模块
 *
 * 职责说明：
 * 通过 MCP SDK 内置的 `InMemoryTransport` 直接复用完整工具注册、参数校验与扩展安全护栏，
 * 让任何支持执行本机命令的 Agent 都能通过 `--tools` 与 `--call` 操控桌面浏览器。
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { APP_META } from "../../../shared/constants.js";

/**
 * 解析命令行参数或标准输入（`-`）传入的 JSON 对象参数
 * @param {string | undefined} raw 原始参数字符串或 `-`
 * @returns {Promise<Record<string, any>>} 解析后的参数对象
 */
async function readArguments(raw) {
  if (raw === "-") {
    process.stdin.setEncoding("utf8");
    raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 1024 * 1024) throw new Error("工具参数超过 1 MiB 上限");
    }
  }
  const value = JSON.parse(raw ?? "{}");
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("工具参数必须是合法 JSON 对象");
  }
  return value;
}

/**
 * 执行 `--tools` 列出工具清单或 `--call <toolName> [json|-]` 单次调用
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {string[]} argv 命令行参数
 * @returns {Promise<void>}
 */
export async function runToolCommand(server, argv) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({
    name: `${APP_META.serviceName}-cli`,
    version: APP_META.version,
  });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    let result;
    if (argv.includes("--tools")) {
      result = await client.listTools();
    } else {
      const index = argv.indexOf("--call");
      const name = argv[index + 1];
      if (!name || name.startsWith("--")) {
        throw new Error(`请指定工具名，例如 --call ${APP_META.toolPrefix}list_browsers`);
      }
      const next = argv[index + 2];
      const args = await readArguments(next?.startsWith("--") ? undefined : next);
      result = await client.callTool({ name, arguments: args });
    }
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
    await server.close();
  }
}
