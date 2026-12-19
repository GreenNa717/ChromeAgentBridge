/**
 * Agent 描述表：只定义用户级配置的位置和协议格式。客户端不拼路径、不读密钥；
 * 增加同格式的 Agent 只需要在这里登记，不必修改 WinForms 或写盘逻辑。
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { CUA_SERVICE } from "../shared/cua-launch.js";

/** 各 Agent 共同的服务名，兼容 TOML 裸键以及 MCP 工具命名限制。 */
export const SERVICE = "chrome-agent-bridge";

/** 各配置方言下的服务字典名称。 */
export const SECTIONS = Object.freeze({
  json: "mcpServers", vscode: "servers", codex: "mcp_servers", opencode: "mcp",
});

/** 在新旧位置间优先沿用已有配置，避免升级后写入两个文件。 */
function existing(...options) {
  return options.find((file) => fs.existsSync(file)) || options[0];
}

/** 按当前用户环境解析路径。home 和 env 可替换，测试时无需触碰真实用户配置。 */
export function getAgentCatalog(home = os.homedir(), env = process.env) {
  const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
  const gemini = path.join(home, ".gemini");
  const openCode = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  // 每一行分别是稳定 ID、显示名、目标文件、格式、可选的安装判断目录。
  const agents = [
    ["codex", "Codex", path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"), "codex"],
    ["claude-code", "Claude Code", env.CLAUDE_CONFIG_DIR ? path.join(claude, ".claude.json") : path.join(home, ".claude.json"), "json", claude],
    ["claude", "Claude Desktop", path.join(roaming, "Claude", "claude_desktop_config.json"), "json"],
    ["cursor", "Cursor", path.join(home, ".cursor", "mcp.json"), "json"],
    ["vscode", "VS Code", path.join(roaming, "Code", "User", "mcp.json"), "vscode"],
    ["gemini", "Gemini CLI", path.join(gemini, "settings.json"), "json"],
    ["antigravity", "Antigravity", existing(path.join(gemini, "config", "mcp_config.json"), path.join(gemini, "antigravity", "mcp_config.json")), "json"],
    ["opencode", "OpenCode", existing(path.join(openCode, "opencode.json"), path.join(openCode, "opencode.jsonc")), "opencode"],
    ["windsurf", "Windsurf", path.join(home, ".codeium", "windsurf", "mcp_config.json"), "json"],
  ];
  return agents.map(([id, name, file, format, probe]) => {
    if (!path.isAbsolute(file)) throw new Error(name + " 配置路径必须是绝对路径。");
    return { id, name, file, format, detected: fs.existsSync(file) || fs.existsSync(probe || path.dirname(file)) };
  });
}

/** 将同一条可执行命令转换为对应方言，不在配置中保存本机 Token、端口或用户登录态。 */
export function serverEntry(format, launch, browser) {
  const desktop = launch.service === CUA_SERVICE;
  if (desktop && browser) throw new Error("Cua Fast 不使用浏览器参数");
  const command = desktop ? launch.command : launch.node;
  const args = desktop ? [...launch.args] : browser ? [launch.entry, "--browser=" + browser] : [launch.entry];
  if (format === "opencode") return { type: "local", command: [command, ...args], enabled: true };
  if (format === "vscode") return { type: "stdio", command, args };
  return { command, args };
}

/** 生成可独立粘贴的配置；Codex 注释标记限定自动更新和移除的边界。 */
export function configSnippet(format, launch, browser, eol = "\n") {
  const entry = serverEntry(format, launch, browser);
  const service = launch.service ?? SERVICE;
  if (format === "codex") {
    const marker = service === CUA_SERVICE ? "CuaFast" : "ChromeAgentBridge";
    return [
      "# >>> " + marker,
      "[mcp_servers." + service + "]",
      "command = " + JSON.stringify(entry.command),
      "args = " + JSON.stringify(entry.args),
      "# <<< " + marker,
    ].join(eol);
  }
  if (!Object.hasOwn(SECTIONS, format)) throw new Error("未知 Agent 配置格式");
  return JSON.stringify({ [SECTIONS[format]]: { [service]: entry } }, null, 2).replaceAll("\n", eol);
}
