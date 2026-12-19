/**
 * 不支持 MCP 但能执行本地命令的 Agent 入口。经由内存中的 MCP 客户端
 * 复用工具注册、参数校验与扩展护栏，不向网络公开新的控制接口。
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

/** 从参数或标准输入（单独的 -）读取工具参数对象，避免把长文本写入命令行。 */
export async function readArguments(raw) {
  if (raw === "-") {
    process.stdin.setEncoding("utf8");
    raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 1024 * 1024) throw new Error("工具参数超过 1 MiB");
    }
  }
  // 解析器的原始报错可能回显输入片段，避免把用户传给工具的内容写到日志中。
  let value;
  try { value = JSON.parse(raw ?? "{}"); }
  catch { throw new Error("工具参数不是有效 JSON"); }
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("工具参数必须是 JSON 对象");
  return value;
}

/** --tools 列出工具定义；--call <名称> [JSON|-] 输出原始 MCP 结果，失败返回非零状态。 */
export async function runToolCommand(server, argv) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "chrome-agent-bridge-cli", version: "1.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    let result;
    if (argv.includes("--tools")) {
      result = await client.listTools();
    } else {
      const index = argv.indexOf("--call");
      const name = argv[index + 1];
      if (!name || name.startsWith("--")) throw new Error("请指定工具名，例如 --call chrome_list_browsers");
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
