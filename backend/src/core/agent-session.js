/**
 * MCP Agent 会话专属视图模块
 *
 * 职责说明：
 * 1. 解析 Agent 启动参数中的 `--browser=<target>`，限定当前会话默认路由目标。
 * 2. 指定目标浏览器离线时不擅自改投其它浏览器，避免误操作用户日常网页。
 */

import { normalizeBrowser } from "./browser-registry.js";

/**
 * 从命令行参数解析可选的 `--browser=<id>` 选项
 * @param {string[]} args 进程参数列表
 * @returns {string} 归一化目标标识；未指定或为 `auto` 时返回空串
 */
export function readBrowserOption(args) {
  const options = args.filter((arg) => arg.startsWith("--browser="));
  if (!options.length) return "";
  const target = normalizeBrowser(options[0].slice("--browser=".length));
  if (options.length > 1 || !/^[a-z0-9_-]{1,64}$/.test(target)) {
    throw new Error("请使用 --browser=edge 或 --browser=edge-2 指定一个有效的目标浏览器。");
  }
  return target === "auto" ? "" : target;
}

/**
 * MCP Agent 会话代理类（对外保持与 Hub 一致的调用接口）
 */
export class AgentSession {
  /**
   * 创建会话代理
   * @param {import("./ws-hub.js").BridgeHubManager} hub 底层 Hub/Peer 管理器
   * @param {string} preferred 启动时指定的默认目标浏览器（空串代表自动）
   */
  constructor(hub, preferred = "") {
    /** 底层桥接管理器 */
    this.hub = hub;
    /** 更新管理器透传引用 */
    this.updater = hub.updater;
    /** 当前会话锁定的目标浏览器 */
    this.preferred = preferred;
  }

  /**
   * 根据当前会话偏好重新标注在线列表中的默认项
   * @param {Record<string, any>} result Hub 返回的原始摘要
   * @returns {Record<string, any>} 贴合当前会话视角的摘要
   */
  describe(result) {
    if (!this.preferred) return result;
    const entries = result.browsers || [];
    const selected =
      entries.find((b) => b.browserId === this.preferred) ||
      entries.find((b) => b.browser === this.preferred);
    return {
      ...result,
      requestedBrowser: this.preferred,
      defaultBrowserId: selected?.browserId ?? null,
      browsers: entries.map((b) => ({ ...b, isDefault: b === selected })),
    };
  }

  /**
   * 列出全部在线浏览器（不因目标离线报错，便于诊断配对状态）
   * @returns {Promise<Record<string, any>>}
   */
  async listBrowsers() {
    return this.describe(await this.hub.listBrowsers());
  }

  /**
   * 切换当前会话后续调用的默认目标浏览器
   * @param {string} browser 目标浏览器标识
   * @returns {Promise<Record<string, any>>}
   */
  async selectBrowser(browser) {
    const result = await this.hub.selectBrowser(normalizeBrowser(browser));
    this.preferred = result.selectedBrowserId;
    return result;
  }

  /**
   * 向浏览器扩展派发动作指令（单次显式 `params.browser` 优先于会话默认目标）
   * @param {string} action 动作名
   * @param {Record<string, any>} [params={}] 动作参数
   * @param {number} [timeoutMs] 超时毫秒数
   * @returns {Promise<any>}
   */
  callExtension(action, params = {}, timeoutMs) {
    const browser = normalizeBrowser(params.browser) || this.preferred;
    return this.hub.callExtension(action, { ...params, browser }, timeoutMs);
  }

  /**
   * 查询目标浏览器完整状态（目标离线时明确返回未连接，不越权发指令给其它浏览器）
   * @param {string} [browser] 可选指定浏览器
   * @returns {Promise<Record<string, any>>}
   */
  async getFullStatus(browser) {
    const target = normalizeBrowser(browser) || this.preferred;
    if (target) {
      const summary = await this.listBrowsers();
      const entry = summary.browsers.find((b) => b.browserId === target || b.browser === target);
      if (!entry) {
        return {
          ...summary,
          connected: false,
          activeBrowserId: null,
          hint: `目标浏览器未连接：${target}`,
        };
      }
    }
    return this.describe(await this.hub.getFullStatus(target));
  }
}
