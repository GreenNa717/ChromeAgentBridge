/**
 * 多浏览器注册表与按会话隔离的目标路由管理器
 *
 * 职责说明：
 * 1. 维护所有在线浏览器扩展连接（Chrome、Edge、Brave、Firefox 等）与同实例重连平滑替换。
 * 2. 按独立 `sessionId` 记录各自选择的默认浏览器，彻底避免多 AI 会话并发时互相覆盖默认目标。
 * 3. 解析 `browser` 显式参数（精确 ID 或浏览器类型别名）并输出统一的在线浏览器摘要。
 */

/** 统一桌面别名；精确实例 ID（如 edge-2）不变。 */
export function normalizeBrowser(value) {
  const key = String(value || "").trim().toLowerCase();
  return /^(?:msedge(?:\.exe)?|microsoft[ _-]?edge)$/.test(key) ? "edge" : key;
}

/** 多浏览器与会话路由注册表类 */
export class BrowserRegistry {
  /**
   * 初始化注册表状态
   */
  constructor() {
    /** 已连接浏览器表（browserId -> BrowserEntry） */
    this.browsers = new Map();
    /** WebSocket 实例到 browserId 的反向索引 */
    this.socketToBrowserId = new Map();
    /** 按 MCP 会话 ID 隔离的默认浏览器映射（sessionId -> browserId） */
    this.sessionDefaults = new Map();
    /** 全局最近激活/兜底默认浏览器 ID */
    this.globalDefaultBrowserId = null;
    /** 自增连接序号 */
    this.browserSeq = 0;
  }

  /**
   * 为新接入的浏览器分配人类可读且不重复的唯一 ID（如 `chrome`、`edge`、`edge-2`）
   * @param {string} browserType 浏览器品牌/内核标识
   * @returns {string} 唯一 browserId
   */
  allocateBrowserId(browserType) {
    const base =
      String(browserType || "browser")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "") || "browser";
    if (!this.browsers.has(base)) return base;
    let n = 2;
    while (this.browsers.has(`${base}-${n}`)) {
      n += 1;
    }
    return `${base}-${n}`;
  }

  /**
   * 解析某个会话当前生效的默认 browserId（优先使用会话私有选择，否则回退全局兜底）
   * @param {string} [sessionId] 调用方会话 ID
   * @returns {string | null} 当前有效默认 browserId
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
   * 登记刚完成 WebSocket 升级但尚未发送 `hello` 握手的扩展连接
   * @param {import("ws").WebSocket} ws 扩展侧 Socket
   * @param {string} origin 请求 Origin
   * @returns {Record<string, any>} 注册条目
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
      browserName: fallbackType === "firefox" ? "Firefox" : "Chromium Browser",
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
   * 处理扩展发来的 `hello` 握手消息，升级真实品牌/能力信息并替换同实例旧连接
   * @param {import("ws").WebSocket} ws 扩展侧 Socket
   * @param {Record<string, any>} msg 握手消息体
   * @returns {Record<string, any> | null} 更新后的条目
   */
  handleHello(ws, msg) {
    const curId = this.socketToBrowserId.get(ws);
    const curEntry = curId ? this.browsers.get(curId) : null;
    if (!curEntry) return null;

    const nextType = String(msg.browser || curEntry.browser || "chromium").toLowerCase();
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

    // 同步将临时 ID 上的会话选择迁移到正式 browserId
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
   * 清理已断开的扩展连接并修复失效默认值
   * @param {import("ws").WebSocket} ws 已断开 Socket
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
   * 释放某个断开的 Peer 会话专属选择记录
   * @param {string} sessionId 会话 ID
   */
  clearSession(sessionId) {
    if (sessionId) {
      this.sessionDefaults.delete(sessionId);
    }
  }

  /**
   * 根据目标标识与会话上下文解析在线浏览器条目
   * @param {string} [targetBrowser] 指定 browserId 或类型别名
   * @param {string} [sessionId] 调用方会话 ID
   * @returns {Record<string, any> | null} 匹配的连接条目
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

    if (this.browsers.has(raw)) {
      return this.browsers.get(raw);
    }
    for (const entry of this.browsers.values()) {
      if (entry.browser === raw) return entry;
    }
    for (const entry of this.browsers.values()) {
      if (entry.browserName.toLowerCase().includes(raw)) return entry;
    }
    return null;
  }

  /**
   * 为指定会话切换默认浏览器（不影响其他并发 AI 会话）
   * @param {string} targetBrowser 目标 browserId 或类型名
   * @param {string} [sessionId] 会话 ID
   * @returns {Record<string, any>} 切换结果摘要
   */
  selectBrowser(targetBrowser, sessionId) {
    const entry = this.resolveBrowserEntry(targetBrowser, sessionId);
    if (!entry) {
      const online = this.getConnectedBrowsersSummary(sessionId)
        .map((b) => `${b.browserId} (${b.browserName})`)
        .join(", ");
      throw new Error(
        `Target browser "${targetBrowser}" is not connected. Online browsers: ${online || "none"}`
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
   * @param {string} [sessionId] 当前请求会话 ID（决定 `isDefault` 标记）
   * @returns {Array<Record<string, any>>} 摘要列表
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
