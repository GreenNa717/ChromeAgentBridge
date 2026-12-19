/** 将 Cua 原生 MCP 工具提供给只能执行本地命令的 Agent。只运行一次调用，不开放监听端口。 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cuaLaunch, requireCua } from "../../../shared/cua-launch.js";
import { readArguments } from "./cli.js";

/** 按协议遍历工具页；循环游标说明服务端异常，不能无限请求。 */
async function discover(client) {
  const tools = [];
  const seen = new Set();
  let cursor;
  do {
    if (seen.has(cursor)) throw new Error("Cua 返回重复的工具列表游标");
    seen.add(cursor);
    const page = await client.listTools({ cursor }, { timeout: 5000 });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

/** 真实握手后调用只读指南，不读取用户桌面、窗口内容或剪贴板。 */
async function check(client, tools) {
  const names = new Set(tools.map(tool => tool.name));
  // 权限策略可以隐藏脚本、截图等工具；不能把这些限制误判为协议不通。
  if (!names.has("get_guide")) throw new Error("MCP 已连接，但当前工具列表没有 get_guide，无法试调指南");
  const guide = await client.callTool({ name: "get_guide", arguments: { topic: "overview" } },
    undefined, { timeout: 5000 });
  if (guide.isError || !guide.content.some(part => part.type === "text" && part.text.trim())) {
    throw new Error("Cua 指南试调用失败");
  }
  return { ok: true, server: client.getServerVersion(), transport: "stdio", toolCount: names.size };
}

/** 标准输出只有一条 JSON，禁止把调用失败当成功，也不自动重放输入。 */
export async function runCuaCommand(root, argv) {
  const [mode, action, name, raw] = argv;
  const valid = action === "--call"
    ? argv.length <= 4 && name && !name.startsWith("-")
    : ["--tools", "--check"].includes(action) && argv.length === 2;
  if (mode !== "--cua" || !valid) throw new Error("用法：--cua --check | --tools | --call <工具名> [JSON|-]");
  const launch = cuaLaunch(root);
  requireCua(launch);
  const input = action === "--call" ? await readArguments(raw) : undefined;
  const client = new Client({ name: "chrome-agent-bridge-cua", version: "1.0.0" });
  // SDK 默认仅继承基础系统变量，另保留用户指定的驱动权限、状态和运行选项。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    key.startsWith("CUA_DRIVER_") || ["CUA_HOME", "CUA_TELEMETRY", "CUA_TELEMETRY_ENABLED", "DO_NOT_TRACK"].includes(key)));
  env.CUA_DRIVER_RS_UPDATE_CHECK = "false";
  const transport = new StdioClientTransport({ command: launch.command, args: launch.args, env });
  try {
    await client.connect(transport, { timeout: 5000 });
    let result;
    if (action === "--call") {
      // 长批次及脚本有各自的驱动内预算，外层只留出应答余量。
      result = await client.callTool({ name, arguments: input }, undefined, { timeout: 130000 });
      if (result.isError) process.exitCode = 1;
    } else {
      const tools = await discover(client);
      result = action === "--check" ? await check(client, tools) : { tools };
    }
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await client.close();
  }
}
