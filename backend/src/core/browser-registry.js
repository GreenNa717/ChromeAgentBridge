/**
 * 多浏览器注册表与按会话隔离的目标路由管理器
 *
 * 职责说明：
 * 1. 维护所有在线浏览器扩展连接（Chrome、Edge、Brave、Opera、Vivaldi、Firefox 等），支持同实例重连平滑替换。
 * 2. 按独立 `sessionId` 隔离每个 MCP 会话的默认目标浏览器，并发多 Agent 互不干扰。
 * 3. 提供可扩展的浏览器别名归一函数，未来接入新浏览器内核只需追加映射规则。
 */

/** 浏览器类型别名归一化映射规则表 */
const BROWSER_ALIAS_PATTERNS = [
  { pattern: /^(?:msedge(?:\.exe)?|microsoft[ _-]?edge)$/, canonical: "edge" },
  { pattern: /^(?:google[ _-]?chrome|chrome(?:\.exe)?)$/, canonical: "chrome" },
  { pattern: /^(?:mozilla[ _-]?firefox|firefox(?:\.exe)?|camoucat)$/, canonical: "firefox" },
  { pattern: /^(?:brave(?:-browser)?(?:\.exe)?)$/, canonical: "brave" },
];

/**
 * 归一化浏览器类型别名（保留精确实例 ID，如 `edge-2`）
 * @param {string | undefined} value 原始浏览器标识
 * @returns {string} 规范化小写标识
 */
export function normalizeBrowser(value) {
  const key = String(value || "").trim().toLowerCase();
  if (!key) return "";
  for (const rule of BROWSER_ALIAS_PATTERNS) {
    if (rule.pattern.test(key)) return rule.canonical;
  }
  return key;
}

/**
 * 多浏览器注册表类
 */
export class BrowserRegistry {
  /**
   * 初始化多浏览器索引与会话路由表
   */
  constructor() {
    /** 已连接浏览器表（browserId -> BrowserEntry） */
    this.browsers = new Map();
    /** WebSocket 实例到 browserId 的反向索引 */
    this.socketToBrowserId = new Map();
    /** 按会话隔离的默认浏览器映射（sessionId -> browserId） */
    this.sessionDefaults = new Map();
    /** 全局最近接入或兜底默认浏览器 ID */
    this.globalDefaultBrowserId = null;
    /** 临时连接自增序号 */
    this.browserSeq = 0;
  }

  /**
   * 为新接入的浏览器分配人类可读的唯一 ID（如 `edge`、`edge-2`、`firefox`）
   * @param {string} browserType 浏览器品牌类型
   * @returns {string} 唯一 browserId
   */
  allocateBrowserId(browserType) {
    const base =
      String(browserType || "browser")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "") || "browser";
    if (!this.browsers.has(base)) return base;
    let index = 2;
    while (this.browsers.has(`${base}-${index}`)) {
      index += 1;
    }
    return `${base}-${index}`;
  }

  /**
   * 解析某个会话当前生效的默认 browserId（会话私有优先，其次全局兜底）
   * @param {string} [sessionId] 会话 ID
   * @returns {string | null} 当前默认 browserId
   */
  getDefaultBrowserId(sessionId) {
    if (sessionId) {
      const scoped = this.sessionDefaults.get(sessionId);
      if (scoped && this.browsers.has(scoped)) {
        return scoped;
      }
    }
    if (this.globalDefaultBrowserId && this.browsers.has(this.globalDefaultBrowserId)) {
      return this.globalDefaultBrowserId;
    }
    const first = this.browsers.keys().next();
    return first.done ? null : first.value;
  }

  /**
   * 登记刚通过首帧鉴权但尚未发送 `hello` 档案的扩展 Socket
   * @param {import("ws").WebSocket} ws 扩展侧 Socket
   * @param {string} origin 扩展来源 Origin
   * @returns {Record<string, any>} 初始注册条目
   */
  registerPendingSocket(ws, origin) {
    this.browserSeq += 1;
    const fallbackType = origin.startsWith("moz-extension://") ? "firefox" : "chromium";
    const tempId = `${fallbackType}-${this.browserSeq}`;
    const nowIso = new Date().toISOString();

    const entry = {
      browserId: tempId,
      instanceId: null,
      browser: fallbackType,
      browserName: fallbackType === "firefox" ? "Mozilla Firefox" : "Chromium Browser",
      version: "",
      origin,
      capabilities: {
        debugger: fallbackType !== "firefox",
        tabGroups: fallbackType !== "firefox",
        scripting: true,
        webNavigation: true,
      },
      ws,
      connectedAt: nowIso,
      lastHeartbeatAt: nowIso,
    };

    this.browsers.set(tempId, entry);
    this.socketToBrowserId.set(ws, tempId);
    if (!this.globalDefaultBrowserId || !this.browsers.has(this.globalDefaultBrowserId)) {
      this.globalDefaultBrowserId = tempId;
    }
    return entry;
  }

  /**
   * 处理扩展发送的 `hello` 档案消息，升级真实品牌/能力矩阵并平滑替换同实例旧连接
   * @param {import("ws").WebSocket} ws 扩展侧 Socket
   * @param {Record<string, any>} msg 握手消息体
   * @returns {Record<string, any> | null} 更新后的注册条目
   */
  handleHello(ws, msg) {
    const curId = this.socketToBrowserId.get(ws);
    const curEntry = curId ? this.browsers.get(curId) : null;
    if (!curEntry) return null;

    const nextType = normalizeBrowser(msg.browser || curEntry.browser || "chromium") || "chromium";
    const instanceId = typeof msg.instanceId === "string" && msg.instanceId ? msg.instanceId : null;
    let reuseBrowserId = null;

    if (instanceId) {
      for (const [oldId, oldEntry] of this.browsers.entries()) {
        if (oldEntry.ws !== ws && oldEntry.instanceId === instanceId) {
          reuseBrowserId = oldId;
          this.socketToBrowserId.delete(oldEntry.ws);
          this.browsers.delete(oldId);
          try {
            oldEntry.ws.close(1000, "Replaced by same instance reconnect");
          } catch {
            // 忽略旧连接关闭异常
          }
          break;
        }
      }
    }

    const oldTempId = curEntry.browserId;
    const wasGlobalDefault = this.globalDefaultBrowserId === oldTempId;
    this.browsers.delete(oldTempId);

    const nextId = reuseBrowserId || this.allocateBrowserId(nextType);
    curEntry.browserId = nextId;
    curEntry.instanceId = instanceId;
    curEntry.browser = nextType;
    curEntry.browserName = String(msg.browserName || nextType);
    curEntry.version = String(msg.version || "");
    if (msg.capabilities && typeof msg.capabilities === "object") {
      curEntry.capabilities = { ...curEntry.capabilities, ...msg.capabilities };
    }

    this.browsers.set(nextId, curEntry);
    this.socketToBrowserId.set(ws, nextId);

    for (const [sid, bid] of this.sessionDefaults.entries()) {
      if (bid === oldTempId) {
        this.sessionDefaults.set(sid, nextId);
      }
    }
    if (wasGlobalDefault || !this.globalDefaultBrowserId || !this.browsers.has(this.globalDefaultBrowserId)) {
      this.globalDefaultBrowserId = nextId;
    }
    return curEntry;
  }

  /**
   * 清理已断开的扩展连接并维护有效的默认目标
   * @param {import("ws").WebSocket} ws 断开的 Socket
   * @returns {string | null} 被移除的 browserId
   */
  removeSocket(ws) {
    const closedId = this.socketToBrowserId.get(ws);
    this.socketToBrowserId.delete(ws);
    if (!closedId) return null;

    const curEntry = this.browsers.get(closedId);
    if (!curEntry || curEntry.ws !== ws) return null;

    this.browsers.delete(closedId);
    for (const [sid, bid] of this.sessionDefaults.entries()) {
      if (bid === closedId) {
        this.sessionDefaults.delete(sid);
      }
    }
    if (this.globalDefaultBrowserId === closedId) {
      const fallback = this.resolveBrowserEntry();
      this.globalDefaultBrowserId = fallback ? fallback.browserId : null;
    }
    return closedId;
  }

  /**
   * 释放已断开 Peer 会话的默认路由记录
   * @param {string} sessionId 会话 ID
   */
  clearSession(sessionId) {
    if (sessionId) {
      this.sessionDefaults.delete(sessionId);
    }
  }

  /**
   * 根据显式 `browser` 参数与会话上下文解析在线浏览器条目
   * @param {string} [targetBrowser] 指定 browserId 或类型别名
   * @param {string} [sessionId] 会话 ID
   * @returns {Record<string, any> | null} 匹配的浏览器条目
   */
  resolveBrowserEntry(targetBrowser, sessionId) {
    const raw = normalizeBrowser(targetBrowser);
    if (!raw) {
      const defId = this.getDefaultBrowserId(sessionId);
      if (defId && this.browsers.has(defId)) {
        return this.browsers.get(defId);
      }
      const first = this.browsers.values().next();
      return first.done ? null : first.value;
    }

    if (this.browsers.has(raw)) return this.browsers.get(raw);
    for (const entry of this.browsers.values()) {
      if (entry.browser === raw) return entry;
    }
    for (const entry of this.browsers.values()) {
      if (entry.browserName.toLowerCase().includes(raw)) return entry;
    }
    return null;
  }

  /**
   * 为指定会话切换默认目标浏览器
   * @param {string} targetBrowser 目标 browserId 或类型名
   * @param {string} [sessionId] 会话 ID
   * @returns {Record<string, any>} 切换结果与最新列表摘要
   */
  selectBrowser(targetBrowser, sessionId) {
    const entry = this.resolveBrowserEntry(targetBrowser, sessionId);
    if (!entry) {
      const online = this.getConnectedBrowsersSummary(sessionId)
        .map((b) => `${b.browserId} (${b.browserName})`)
        .join(", ");
      throw new Error(
        `目标浏览器 "${targetBrowser}" 未连接。当前在线浏览器：${online || "无"}`
      );
    }
    if (sessionId) {
      this.sessionDefaults.set(sessionId, entry.browserId);
    } else {
      this.globalDefaultBrowserId = entry.browserId;
    }
    return {
      selectedBrowserId: entry.browserId,
      scope: sessionId ? "session" : "global",
      browser: entry.browser,
      browserName: entry.browserName,
      version: entry.version,
      capabilities: entry.capabilities,
      browsers: this.getConnectedBrowsersSummary(sessionId),
    };
  }

  /**
   * 导出所有在线浏览器的精简摘要列表
   * @param {string} [sessionId] 当前请求会话 ID
   * @returns {Array<Record<string, any>>} 摘要数组
   */
  getConnectedBrowsersSummary(sessionId) {
    const effectiveDefault = this.getDefaultBrowserId(sessionId);
    const list = [];
    for (const entry of this.browsers.values()) {
      list.push({
        browserId: entry.browserId,
        browser: entry.browser,
        browserName: entry.browserName,
        version: entry.version,
        capabilities: entry.capabilities,
        isDefault: entry.browserId === effectiveDefault,
        connectedAt: entry.connectedAt,
        lastHeartbeatAt: entry.lastHeartbeatAt,
      });
    }
    return list;
  }
}
