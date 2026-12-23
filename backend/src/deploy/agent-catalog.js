/**
 * 可扩展本机 Agent 目录与配置方言注册表模块
 *
 * 职责说明：
 * 1. 声明主流本机 MCP Agent 的用户级配置文件位置、协议方言及检测目录（含 DeepSeek Harness）。
 * 2. 统一使用新服务键名 `browser-agent-bridge`，同时导出旧服务键名 `chrome-agent-bridge` 供自动迁移与清理。
 * 3. 新增同格式 Agent 只需在目录数组加一行，无需修改桌面 UI 或原子写盘逻辑。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { APP_META, LEGACY_META } from "../../../shared/constants.js";

/** 当前统一 MCP 服务名 */
export const SERVICE = APP_META.serviceName;
/** 旧版 MCP 服务名（仅用于自动迁移与清理历史配置） */
export const LEGACY_SERVICE = LEGACY_META.serviceName;

/** DeepSeek Harness 内置 MCP 管理器插件常量 */
export const DSH_MCP_MANAGER_ID = "mcp-manager";
export const DSH_MCP_MANAGER_NAME = "@deepseek-ai/dsh-mcp-manager";

/** 各 Agent 配置方言对应的服务字典根节点名 */
export const SECTIONS = Object.freeze({
  json: "mcpServers",
  vscode: "servers",
  codex: "mcp_servers",
  opencode: "mcp",
  dsh: "servers",
});

/**
 * 在多个候选路径间优先复用已存在的文件，避免升级后产生重复配置
 * @param {...string} options 候选文件路径列表
 * @returns {string} 选中的文件路径
 */
function pickExisting(...options) {
  return options.find((file) => fs.existsSync(file)) || options[0];
}

/**
 * 按当前用户环境解析全部受支持本机 Agent 列表
 * @param {string} [home=os.homedir()] 用户主目录（可注入用于测试）
 * @param {NodeJS.ProcessEnv} [env=process.env] 环境变量（可注入用于测试）
 * @returns {Array<{ id: string, name: string, file: string, format: string, detected: boolean }>}
 */
export function getAgentCatalog(home = os.homedir(), env = process.env) {
  const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
  const gemini = path.join(home, ".gemini");
  const openCode = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const dshHome = env.DSH_HOME || path.join(home, ".dsh");

  const definitions = [
    ["codex", "Codex", path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"), "codex"],
    [
      "claude-code",
      "Claude Code",
      env.CLAUDE_CONFIG_DIR ? path.join(claude, ".claude.json") : path.join(home, ".claude.json"),
      "json",
      claude,
    ],
    ["claude", "Claude Desktop", path.join(roaming, "Claude", "claude_desktop_config.json"), "json"],
    ["cursor", "Cursor", path.join(home, ".cursor", "mcp.json"), "json"],
    ["vscode", "VS Code", path.join(roaming, "Code", "User", "mcp.json"), "vscode"],
    ["gemini", "Gemini CLI", path.join(gemini, "settings.json"), "json"],
    [
      "antigravity",
      "Antigravity",
      pickExisting(path.join(gemini, "config", "mcp_config.json"), path.join(gemini, "antigravity", "mcp_config.json")),
      "json",
    ],
    [
      "deepseek-harness",
      "DeepSeek Harness",
      path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"),
      "dsh",
      path.join(dshHome, "profiles", "desktop"),
    ],
    [
      "deepseek-harness-web",
      "DeepSeek Harness Web",
      path.join(dshHome, "profiles", "web", "cordis.patch.yml"),
      "dsh",
      path.join(dshHome, "profiles", "web"),
    ],
    ["opencode", "OpenCode", pickExisting(path.join(openCode, "opencode.json"), path.join(openCode, "opencode.jsonc")), "opencode"],
    ["windsurf", "Windsurf", path.join(home, ".codeium", "windsurf", "mcp_config.json"), "json"],
  ];

  return definitions.map(([id, name, file, format, probeDir]) => {
    if (!path.isAbsolute(file)) throw new Error(`${name} 配置路径必须是绝对路径。`);
    return {
      id,
      name,
      file,
      format,
      detected: fs.existsSync(file) || fs.existsSync(probeDir || path.dirname(file)),
    };
  });
}

/**
 * 将当前 Node 入口与目标浏览器转换为指定方言的 MCP 服务项对象（不含任何本机密钥）
 * @param {string} format 配置方言
 * @param {{ node: string, entry: string }} launch 启动路径对象
 * @param {string} browser 目标浏览器标识（空串表示自动路由）
 * @returns {Record<string, any>}
 */
export function serverEntry(format, launch, browser) {
  const args = browser ? [launch.entry, `--browser=${browser}`] : [launch.entry];
  if (format === "dsh") return { transport: "stdio", command: launch.node, args, enabled: true };
  if (format === "opencode") return { type: "local", command: [launch.node, ...args], enabled: true };
  if (format === "vscode") return { type: "stdio", command: launch.node, args };
  return { command: launch.node, args };
}

/**
 * 生成指定方言的可粘贴配置片段（支持 JSON / Codex TOML / DeepSeek Harness YAML）
 * @param {string} format 配置方言
 * @param {{ node: string, entry: string }} launch 启动路径对象
 * @param {string} browser 目标浏览器标识
 * @param {string} [eol="\n"] 换行符
 * @param {string} [serviceKey=SERVICE] 服务键名
 * @param {string} [markerLabel=APP_META.productName] TOML 注释块标记名称
 * @returns {string}
 */
export function configSnippet(
  format,
  launch,
  browser,
  eol = "\n",
  serviceKey = SERVICE,
  markerLabel = APP_META.productName
) {
  const entry = serverEntry(format, launch, browser);
  if (format === "codex") {
    return [
      `# >>> ${markerLabel}`,
      `[mcp_servers.${serviceKey}]`,
      `command = ${JSON.stringify(entry.command)}`,
      `args = ${JSON.stringify(entry.args)}`,
      `# <<< ${markerLabel}`,
    ].join(eol);
  }
  if (format === "dsh") {
    const patchDoc = [
      {
        id: DSH_MCP_MANAGER_ID,
        name: DSH_MCP_MANAGER_NAME,
        config: {
          servers: {
            [serviceKey]: entry,
          },
        },
      },
    ];
    return stringifyYaml(patchDoc, { lineWidth: 0 }).trimEnd().replaceAll("\n", eol);
  }
  if (!Object.hasOwn(SECTIONS, format)) throw new Error("未知 Agent 配置格式");
  return JSON.stringify({ [SECTIONS[format]]: { [serviceKey]: entry } }, null, 2).replaceAll("\n", eol);
}
