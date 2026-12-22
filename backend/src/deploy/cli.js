/**
 * 独立 Agent 部署子进程命令行入口（编译输出至 `backend/dist/deploy.js`）
 *
 * 职责说明：
 * 1. 供桌面端与命令行用户统一执行 `--list`、`--apply`、`--remove`、`--copy`。
 * 2. 所有写入 Agent 配置的路径均为本机绝对路径，不暴露任何鉴权密钥。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_META } from "../../../shared/constants.js";
import { readBrowserOption } from "../core/agent-session.js";
import { configSnippet, getAgentCatalog } from "./agent-catalog.js";
import { configureAgent } from "./config-store.js";

/**
 * 执行部署命令并返回标准化输出文本
 * @param {string[]} args 命令行参数数组
 * @returns {string} JSON 字符串或可复制配置片段
 */
function run(args) {
  const launch = {
    node: process.execPath,
    entry: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js"),
  };
  if (!fs.existsSync(launch.entry) || !fs.existsSync(path.join(path.dirname(launch.entry), "dist", "index.js"))) {
    throw new Error("未找到已编译的后端 MCP 服务，请先运行 npm run build。");
  }
  const browser = readBrowserOption(args);
  const [operation = "--list", ids] = args;

  if (operation === "--copy") {
    if (ids === "cli") {
      const command = [launch.node, launch.entry].map((f) => `'${f.replaceAll("'", "''")}'`).join(" ");
      return `& ${command}${browser ? ` --browser=${browser}` : ""} --call ${APP_META.toolPrefix}list_browsers`;
    }
    return configSnippet(ids, launch, browser, "\r\n");
  }

  if (!["--list", "--apply", "--remove"].includes(operation)) {
    throw new Error("不支持的部署操作，仅支持 --list / --apply / --remove / --copy");
  }

  const action = operation.slice(2);
  const catalog = getAgentCatalog();
  const targets = new Set((ids || "").split(",").filter(Boolean));
  if (action !== "list" && (targets.size === 0 || [...targets].some((id) => !catalog.some((a) => a.id === id)))) {
    throw new Error("请指定有效的 Agent ID。");
  }

  const result = catalog
    .filter((agent) => action === "list" || targets.has(agent.id))
    .map((agent) => configureAgent(agent, launch, action, browser));

  if (action !== "list" && result.some((agent) => !agent.ok)) {
    process.exitCode = 2;
  }
  return JSON.stringify(result);
}

try {
  process.stdout.write(run(process.argv.slice(2)) + "\n");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
