/**
 * Agent 配置持久化层。只允许更改自己生成的一项；遇到冲突、无效配置或
 * 并发写入时返回具体原因，不打印原文（其中可能含其它服务的私密信息）。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { parseTree, getNodeValue, modify, applyEdits } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import { SECTIONS, SERVICE, configSnippet, serverEntry } from "./agent-catalog.js";

/** 标记允许显示给用户的错误，第三方解析器的原始错误不直接透出。 */
class ConfigError extends Error {}

/** JSONC 对重复键默认采用最后一项；写入前拒绝歧义，防止修改到另一项。 */
function uniqueChild(node, name) {
  const entries = node.children.filter((item) => item.children[0].value === name);
  if (entries.length > 1) throw new ConfigError("配置存在重复键：" + name);
  return entries[0]?.children[1];
}

/** 解析并检查目标字典结构，空文件视为全新配置。 */
function decode(text, format) {
  if (!text.trim()) return {};
  const section = SECTIONS[format];
  let result;
  if (format === "codex") {
    try { result = parseToml(text); }
    catch { throw new ConfigError("TOML 格式错误，请先修复原配置"); }
  } else {
    const errors = [];
    const root = parseTree(text, errors, { allowTrailingComma: true });
    if (errors.length || root?.type !== "object") throw new ConfigError("JSON 格式错误，请先修复原配置");
    const group = uniqueChild(root, section);
    if (group?.type === "object") uniqueChild(group, SERVICE);
    result = getNodeValue(root);
  }
  const map = result[section];
  if (map !== undefined && (!map || typeof map !== "object" || Array.isArray(map))) {
    throw new ConfigError(section + " 不是有效的服务列表");
  }
  return result;
}

/** 只认领命令、参数、字段与当前安装完全匹配的条目，避免覆盖同名服务及手工修改。 */
function ownedBrowser(entry, format, launch) {
  const argv = format === "opencode" ? entry?.command : entry?.args;
  const option = Array.isArray(argv) ? argv.at(-1) : null;
  const target = typeof option === "string" && /^--browser=[a-z0-9_-]{1,64}$/.test(option) ? option.slice(10) : "";
  if (!isDeepStrictEqual({ ...entry }, serverEntry(format, launch, target))) {
    throw new ConfigError("同名配置非本客户端管理，请先检查原文件");
  }
  return target;
}

/** 获取文件文本与版本，拒绝链接、目录或不能无损回写的非 UTF-8 文本。 */
function readConfig(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return { original: null, text: "", bom: "" };
  if (!info.isFile() || info.isSymbolicLink()) throw new ConfigError("目标不是普通文件");
  const original = fs.readFileSync(file);
  const raw = original.toString("utf8");
  if (!Buffer.from(raw).equals(original)) throw new ConfigError("原配置不是 UTF-8");
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { original, text: raw.slice(bom.length), bom };
}

/** 先写同目录临时文件，备份原始字节并校验未被其它程序改写，最后原子替换。 */
function saveConfig(file, original, next) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const suffix = ".cab-" + randomUUID();
  const temp = file + suffix + ".tmp";
  const backup = original ? file + suffix + ".bak" : null;
  try {
    fs.writeFileSync(temp, next, { encoding: "utf8", flag: "wx", mode: 0o600 });
    if (original) {
      fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
      if (!fs.readFileSync(file).equals(original)) throw new ConfigError("配置刚被其它程序修改，请刷新重试");
      fs.renameSync(temp, file);
    } else {
      // 首次创建不覆盖并发出现的文件。
      fs.copyFileSync(temp, file, fs.constants.COPYFILE_EXCL);
    }
    return backup;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** 只替换带完整托管标记的 TOML 块，保留其余设置的字节顺序和注释。 */
function editToml(text, previous, desired, launch, eol) {
  const snippet = desired === null ? "" : configSnippet("codex", launch, desired, eol);
  if (previous === null) return text + (text && !text.endsWith("\n") ? eol : "") + snippet + eol;
  const start = text.indexOf(previous);
  if (start < 0 || start !== text.lastIndexOf(previous)) throw new ConfigError("Codex 配置已被手动编辑");
  return text.slice(0, start) + snippet + text.slice(start + previous.length);
}

/** 处理单个目标：list 只读，apply 新增或更新，remove 只移除当前安装的条目。 */
function updateConfig(agent, launch, action, browser) {
  const { file, format } = agent;
  const { original, text, bom } = readConfig(file);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const before = decode(text, format);
  const section = SECTIONS[format];
  const item = before[section]?.[SERVICE];
  const current = item === undefined ? null : ownedBrowser(item, format, launch);
  const previous = current !== null && format === "codex" ? configSnippet(format, launch, current, eol) : null;
  if (previous && !text.includes(previous)) throw new ConfigError("缺少完整的 Codex 托管标记");
  const desired = action === "list" ? current : action === "remove" ? null : browser;
  if (current === desired) return { browser: current, changed: false };

  const value = desired === null ? undefined : serverEntry(format, launch, desired);
  const source = text.trim() ? text : "{}";
  const next = format === "codex"
    ? editToml(text, previous, desired, launch, eol)
    : applyEdits(source, modify(source, [section, SERVICE], value, {
        formattingOptions: { tabSize: 2, insertSpaces: true, eol },
      }));
  // 二次解析检查新增、移除和无关字段，保证任何结构性偏差都不会落盘。
  const after = decode(next, format);
  const verified = after[section]?.[SERVICE];
  if (value === undefined ? verified !== undefined : !isDeepStrictEqual({ ...verified }, value)) {
    throw new ConfigError("配置校验失败");
  }
  for (const parsed of [before, after]) {
    if (!parsed[section]) continue;
    delete parsed[section][SERVICE];
    if (!Object.keys(parsed[section]).length) delete parsed[section];
  }
  if (!isDeepStrictEqual({ ...before }, { ...after })) throw new ConfigError("其它设置发生变化，已取消写入");
  const backup = saveConfig(file, original, bom + next);
  return { browser: desired, changed: true, backup };
}

/** 返回可供 UI 展示的结果；批量部署时单个失败不会阻止其它目标。 */
export function configureAgent(agent, launch, action, browser = "") {
  try {
    if (!["list", "apply", "remove"].includes(action)) throw new ConfigError("未知操作");
    const result = updateConfig(agent, launch, action, browser);
    const status = result.browser === null ? (agent.detected ? "已检测到" : "未检测到") : "已配置 · " + (result.browser || "自动");
    return { ...agent, ...result, status, ok: true };
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : "文件操作失败：" + (err.code || "无法读写");
    return { ...agent, ok: false, status: "需检查", error: message };
  }
}
