/**
 * Agent 配置安全持久化、自动备份与旧版配置清理模块
 *
 * 职责说明：
 * 1. 使用成熟解析器（`jsonc-parser` 与 `smol-toml`）进行最小化差量修改，完整保留用户其他 MCP 服务与注释。
 * 2. 写入前在同目录备份为 `*.bab-*.bak`，写入后二次解析校验除本服务外其余字段零变化。
 * 3. 在部署（`apply`）或移除（`remove`）时自动识别并安全清理旧版 `chrome-agent-bridge` 托管条目，杜绝新旧重复。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, getNodeValue, modify, parseTree } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { LEGACY_META } from "../../../shared/constants.js";
import { LEGACY_SERVICE, SECTIONS, SERVICE, configSnippet, serverEntry } from "./agent-catalog.js";

/** 可安全直接展示给用户的配置错误类 */
class ConfigError extends Error {}

/**
 * 检查 JSONC 对象中某键是否唯一（防止重复键造成歧义写入）
 * @param {any} node JSONC AST 节点
 * @param {string} name 键名
 * @returns {any} 子值节点
 */
function uniqueChild(node, name) {
  const entries = (node.children || []).filter((item) => item.children?.[0]?.value === name);
  if (entries.length > 1) throw new ConfigError(`配置存在重复键：${name}`);
  return entries[0]?.children?.[1];
}

/**
 * 解码并校验 JSON/JSONC 或 TOML 配置文本
 * @param {string} text 文件文本（不含 BOM）
 * @param {string} format 配置方言
 * @returns {Record<string, any>}
 */
function decode(text, format) {
  if (!text.trim()) return {};
  const section = SECTIONS[format];
  let result;
  if (format === "codex") {
    try {
      result = parseToml(text);
    } catch {
      throw new ConfigError("TOML 格式错误，请先修复原配置");
    }
  } else {
    const errors = [];
    const root = parseTree(text, errors, { allowTrailingComma: true });
    if (errors.length || root?.type !== "object") throw new ConfigError("JSON 格式错误，请先修复原配置");
    const group = uniqueChild(root, section);
    if (group?.type === "object") {
      uniqueChild(group, SERVICE);
      uniqueChild(group, LEGACY_SERVICE);
    }
    result = getNodeValue(root);
  }
  const map = result[section];
  if (map !== undefined && (!map || typeof map !== "object" || Array.isArray(map))) {
    throw new ConfigError(`${section} 不是有效的服务列表`);
  }
  return result;
}

/**
 * 校验服务条目是否归当前客户端安装所有，并提取其中配置的 `--browser=` 值
 * @param {Record<string, any>} entry 配置项对象
 * @param {string} format 配置方言
 * @param {{ node: string, entry: string }} launch 启动路径对象
 * @returns {string} 浏览器标识
 */
function ownedBrowser(entry, format, launch) {
  const argv = format === "opencode" ? entry?.command : entry?.args;
  const option = Array.isArray(argv) ? argv.at(-1) : null;
  const target =
    typeof option === "string" && /^--browser=[a-z0-9_-]{1,64}$/.test(option) ? option.slice(10) : "";
  if (!isDeepStrictEqual({ ...entry }, serverEntry(format, launch, target))) {
    throw new ConfigError("同名配置非本客户端管理，请先检查原文件");
  }
  return target;
}

/**
 * 判断旧版 `chrome-agent-bridge` 条目是否指向本项目旧入口（用于安全清理，绝不误删外部同名服务）
 * @param {Record<string, any> | undefined} entry 旧条目对象
 * @param {string} format 配置方言
 * @returns {boolean}
 */
function isLegacyManagedEntry(entry, format) {
  if (!entry || typeof entry !== "object") return false;
  const argv = format === "opencode" ? entry.command : entry.args;
  if (!Array.isArray(argv)) return false;
  return argv.some((arg) => {
    const text = String(arg || "").replaceAll("\\", "/").toLowerCase();
    return text.endsWith("/mcp-server/index.js") || text.includes("chromeagentbridge");
  });
}

/**
 * 读取配置文件原始内容并剥离可选 UTF-8 BOM
 * @param {string} file 配置文件绝对路径
 * @returns {{ original: Buffer | null, text: string, bom: string }}
 */
function readConfig(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return { original: null, text: "", bom: "" };
  if (!info.isFile() || info.isSymbolicLink()) throw new ConfigError("目标不是普通文件");
  const original = fs.readFileSync(file);
  const raw = original.toString("utf8");
  if (!Buffer.from(raw).equals(original)) throw new ConfigError("原配置不是有效 UTF-8 编码");
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { original, text: raw.slice(bom.length), bom };
}

/**
 * 带自动备份与并发防覆盖校验的原子写盘函数
 * @param {string} file 目标路径
 * @param {Buffer | null} original 原始文件字节
 * @param {string} next 新文本内容
 * @returns {string | null} 备份文件路径（新文件时返回 null）
 */
function saveConfig(file, original, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = `.bab-${randomUUID()}`;
  const temp = `${file}${suffix}.tmp`;
  const backup = original ? `${file}${suffix}.bak` : null;
  try {
    fs.writeFileSync(temp, next, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (original) {
      fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      if (!fs.readFileSync(file).equals(original)) {
        throw new ConfigError("配置刚被其它程序修改，请刷新重试");
      }
      fs.renameSync(temp, file);
    } else {
      fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
    }
    return backup;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/**
 * 移除 Codex TOML 中的旧版 ChromeAgentBridge 托管注释块
 * @param {string} text TOML 原文
 * @param {string} eol 换行符
 * @returns {string} 清理后的文本
 */
function stripLegacyCodexBlock(text, eol) {
  const pattern = new RegExp(
    `# >>> ${LEGACY_META.productName}[\\s\\S]*?# <<< ${LEGACY_META.productName}(?:\\r?\\n)?`,
    "g"
  );
  return text.replace(pattern, "").replace(/\r?\n{3,}/g, `${eol}${eol}`);
}

/**
 * 仅替换 Codex TOML 中带完整托管注释标记的服务块
 * @param {string} text 原文
 * @param {string | null} previous 旧托管块全文
 * @param {string | null} desired 目标浏览器（null 表示移除）
 * @param {{ node: string, entry: string }} launch 启动路径
 * @param {string} eol 换行符
 * @returns {string}
 */
function editToml(text, previous, desired, launch, eol) {
  const snippet = desired === null ? "" : configSnippet("codex", launch, desired, eol);
  if (previous === null) {
    if (!snippet) return text;
    return `${text}${text && !text.endsWith("\n") ? eol : ""}${snippet}${eol}`;
  }
  const start = text.indexOf(previous);
  if (start < 0 || start !== text.lastIndexOf(previous)) {
    throw new ConfigError("Codex 配置块已被手动编辑，请检查原文件");
  }
  return text.slice(0, start) + snippet + text.slice(start + previous.length);
}

/**
 * 对单个 Agent 执行 list / apply / remove 操作，并自动清理旧版 `chrome-agent-bridge` 托管条目
 * @param {{ id: string, name: string, file: string, format: string, detected: boolean }} agent Agent 描述
 * @param {{ node: string, entry: string }} launch 启动路径
 * @param {"list" | "apply" | "remove"} action 动作类型
 * @param {string} browser 目标浏览器
 * @returns {{ browser: string | null, changed: boolean, backup?: string | null, legacyCleaned: boolean, hasLegacy: boolean }}
 */
function updateConfig(agent, launch, action, browser) {
  const { file, format } = agent;
  const { original, text, bom } = readConfig(file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const before = decode(text, format);
  const section = SECTIONS[format];
  const item = before[section]?.[SERVICE];
  const legacyItem = before[section]?.[LEGACY_SERVICE];
  const hasLegacy = isLegacyManagedEntry(legacyItem, format);

  const current = item === undefined ? null : ownedBrowser(item, format, launch);
  const previous = current !== null && format === "codex" ? configSnippet(format, launch, current, eol) : null;
  if (previous && !text.includes(previous)) throw new ConfigError("缺少完整的 Codex 托管标记");

  const desired = action === "list" ? current : action === "remove" ? null : browser;
  const shouldCleanLegacy = action !== "list" && hasLegacy;

  if (current === desired && !shouldCleanLegacy) {
    return { browser: current, changed: false, legacyCleaned: false, hasLegacy };
  }

  const value = desired === null ? undefined : serverEntry(format, launch, desired);
  let next;

  if (format === "codex") {
    let working = shouldCleanLegacy ? stripLegacyCodexBlock(text, eol) : text;
    next = editToml(working, previous, desired, launch, eol);
  } else {
    let working = text.trim() ? text : "{}";
    if (shouldCleanLegacy) {
      working = applyEdits(
        working,
        modify(working, [section, LEGACY_SERVICE], undefined, {
          formattingOptions: { tabSize: 2, insertSpaces: true, eol },
        })
      );
    }
    next = applyEdits(
      working,
      modify(working, [section, SERVICE], value, {
        formattingOptions: { tabSize: 2, insertSpaces: true, eol },
      })
    );
  }

  const after = decode(next, format);
  const verified = after[section]?.[SERVICE];
  if (value === undefined ? verified !== undefined : !isDeepStrictEqual({ ...verified }, value)) {
    throw new ConfigError("配置写入前校验失败");
  }
  if (shouldCleanLegacy && after[section]?.[LEGACY_SERVICE] !== undefined) {
    throw new ConfigError("旧版 chrome-agent-bridge 配置未完整清理，请检查原文件");
  }

  for (const parsed of [before, after]) {
    if (!parsed[section]) continue;
    delete parsed[section][SERVICE];
    if (shouldCleanLegacy) delete parsed[section][LEGACY_SERVICE];
    if (!Object.keys(parsed[section]).length) delete parsed[section];
  }
  if (!isDeepStrictEqual({ ...before }, { ...after })) {
    throw new ConfigError("检测到其它无关设置发生变化，已取消写入");
  }

  const backup = saveConfig(file, original, bom + next);
  return { browser: desired, changed: true, backup, legacyCleaned: shouldCleanLegacy, hasLegacy: false };
}

/**
 * 面向桌面端与 CLI 的安全配置入口（单个 Agent 异常不影响批量操作）
 * @param {{ id: string, name: string, file: string, format: string, detected: boolean }} agent Agent 项
 * @param {{ node: string, entry: string }} launch 启动路径
 * @param {"list" | "apply" | "remove"} action 操作类型
 * @param {string} [browser=""] 目标浏览器
 * @returns {Record<string, any>}
 */
export function configureAgent(agent, launch, action, browser = "") {
  try {
    if (!["list", "apply", "remove"].includes(action)) throw new ConfigError("未知操作类型");
    const result = updateConfig(agent, launch, action, browser);
    let status;
    if (result.browser !== null) {
      status = `已配置 · ${result.browser || "自动"}${result.hasLegacy ? "（含旧版）" : ""}`;
    } else if (result.hasLegacy) {
      status = "待迁移旧版";
    } else {
      status = agent.detected ? "已检测到" : "未检测到";
    }
    return { ...agent, ...result, status, ok: true };
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : `文件操作失败：${err.code || "无法读写"}`;
    return { ...agent, ok: false, status: "需检查", error: message };
  }
}
