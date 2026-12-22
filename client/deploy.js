/**
 * 桌面端部署子进程。只接受目录表里的 ID 和固定动作，标准输出只含一份结果；
 * 运行位置为 mcp-server/dist/deploy.js，所有给 Agent 的路径均为绝对路径。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentCatalog, configSnippet } from "./agent-catalog.js";
import { configureAgent } from "./config-store.js";
import { readBrowserOption } from "../mcp-server/src/bridge/agent-session.js";

/** 处理复制配置、查看状态和按用户勾选批量写入 / 移除。 */
function run(args) {
  const launch = {
    node: process.execPath,
    entry: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js"),
  };
  if (!fs.existsSync(launch.entry) || !fs.existsSync(path.join(path.dirname(launch.entry), "dist", "index.js"))) {
    throw new Error("未找到 MCP 服务，请重新构建客户端。");
  }
  const browser = readBrowserOption(args);
  const [operation = "--list", ids] = args;
  if (operation === "--copy") {
    if (ids === "cli") {
      const command = [launch.node, launch.entry].map((file) => "'" + file.replaceAll("'", "''") + "'").join(" ");
      return "& " + command + (browser ? " --browser=" + browser : "") + " --call chrome_list_browsers";
    }
    return configSnippet(ids, launch, browser, "\r\n");
  }
  if (!["--list", "--apply", "--remove"].includes(operation)) throw new Error("不支持的部署操作");
  const action = operation.slice(2);
  const catalog = getAgentCatalog();
  const targets = new Set((ids || "").split(","));
  if (action !== "list" && [...targets].some((id) => !catalog.some((agent) => agent.id === id))) {
    throw new Error("请指定有效的 Agent ID。");
  }
  const result = catalog.filter((agent) => action === "list" || targets.has(agent.id))
    .map((agent) => configureAgent(agent, launch, action, browser));
  if (action !== "list" && result.some((agent) => !agent.ok)) process.exitCode = 2;
  return JSON.stringify(result);
}

try {
  process.stdout.write(run(process.argv.slice(2)) + "\n");
} catch (error) {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
}
