/**
 * MCP Agent 专属视图。只改变本次 stdio 会话的缺省浏览器，不改变共享 Hub、
 * 托盘和其他 Agent 的目标。断连时保留指定目标，不擅自切到首个在线浏览器。
 */
import { normalizeBrowser } from "./browser-registry.js";

/** 从命令行读取可选的 --browser=edge；不接受空值或重复指定。 */
export function readBrowserOption(args) {
  const options = args.filter((arg) => arg.startsWith("--browser="));
  if (!options.length) return "";
  const target = normalizeBrowser(options[0].slice("--browser=".length));
  if (options.length > 1 || !/^[a-z0-9_-]{1,64}$/.test(target)) {
    throw new Error("请用 --browser=edge 或 --browser=edge-2 指定一个有效浏览器。");
  }
  return target === "auto" ? "" : target;
}

/** 对工具层保持 Hub 的接口，允许多个 Agent 独立选择不同的默认目标。 */
export class AgentSession {
  /** 注入实际的 Hub/Peer，保留更新工具所需的管理器。 */
  constructor(hub, preferred) {
    this.hub = hub;
    this.updater = hub.updater;
    this.preferred = preferred;
  }

  /** 按当前 Agent 目标重算默认标记。未连接时明确返回 null 和期望值。 */
  describe(result) {
    if (!this.preferred) return result;
    const entries = result.browsers || [];
    const selected = entries.find((b) => b.browserId === this.preferred) ||
      entries.find((b) => b.browser === this.preferred);
    return {
      ...result,
      requestedBrowser: this.preferred,
      defaultBrowserId: selected?.browserId ?? null,
      browsers: entries.map((b) => ({ ...b, isDefault: b === selected })),
    };
  }

  /** 列表查询不依赖目标在线，方便 Agent 诊断未配对的浏览器。 */
  async listBrowsers() {
    return this.describe(await this.hub.listBrowsers());
  }

  /** 显式切换必须在 Hub 上成功，失败时保留上一次选择。 */
  async selectBrowser(browser) {
    const result = await this.hub.selectBrowser(normalizeBrowser(browser));
    this.preferred = result.selectedBrowserId;
    return result;
  }

  /** 单次调用的 browser 参数优先于部署选项，不改变后续调用的默认值。 */
  callExtension(action, params = {}, timeoutMs) {
    const browser = normalizeBrowser(params.browser) || this.preferred;
    return this.hub.callExtension(action, { ...params, browser }, timeoutMs);
  }

  /** 状态查询与实际路由一致；目标离线时即使其它浏览器在线也不向其发指令。 */
  async getFullStatus(browser) {
    const target = normalizeBrowser(browser) || this.preferred;
    if (target) {
      const summary = await this.listBrowsers();
      const entry = summary.browsers.find((b) => b.browserId === target || b.browser === target);
      if (!entry) {
        return { ...summary, connected: false, activeBrowserId: null, hint: "目标浏览器未连接：" + target };
      }
    }
    return this.describe(await this.hub.getFullStatus(target));
  }
}
