/**
 * 扩展持久化存储与安全边界状态管理模块
 *
 * 职责说明：
 * 1. 集中维护运行期状态对象 `runtimeState`（连接状态、暂停控制、HUD 配置、主题、保护域名与日志）。
 * 2. 封装 `chrome.storage.local` 的加载与防抖写入，避免动作热路径阻塞磁盘 I/O。
 * 3. 提供受保护域名匹配与高风险动作检测，并在用户点击继续后记录当前会话放行。
 */

import {
  HIGH_RISK_ZH_PHRASES,
  matchSensitiveEvalCode,
  matchSensitiveText,
} from "../../../shared/guard-rules.js";

/** 默认本地 WebSocket 服务地址 */
export const DEFAULT_WS_URL = "ws://127.0.0.1:18923";
/** 保留的最大动作日志条数 */
export const MAX_ACTION_LOGS = 15;
/** 受保护标签页单次人工确认后的临时放行窗口（20 秒或消费后立即失效） */
const PROTECTED_TAB_GRACE_MS = 20000;

/** 触发高风险保护的中文精确短语列表（向后兼容导出） */
export const HIGH_RISK_KEYWORDS = HIGH_RISK_ZH_PHRASES;

/** 扩展运行期内存状态对象 */
export const runtimeState = {
  wsUrl: DEFAULT_WS_URL,
  wsUrlCustomized: false,
  lastNativeWsUrl: "",
  bridgeToken: "",
  connected: false,
  hubReachable: false,
  nativeHostAvailable: null,
  nativeHostError: "",
  connectionStatus: "initializing",
  autoUpdateEnabled: true,
  updateInfo: null,
  paused: false,
  lastPauseCategory: "",
  hudVisible: true,
  hudDock: "bottom",
  hudTheme: "dark",
  hudAccent: "#2563eb",
  hudState: "idle",
  hudMessage: "等待连接本地 MCP 服务...",
  lastControlledTabId: null,
  actionLog: [],
  protectedDomains: [],
  guardSensitiveActions: true,
  allowedTabsOnly: false,
};

/** 已获用户手动点「继续」放行的 tabId -> hostname 映射，避免同一受保护站点重复弹窗死循环 */
const approvedProtectedTabs = new Map();

/** 在标签页隔离模式（allowedTabsOnly）下获准操控的标签页 ID 集合 */
const authorizedTabIds = new Set();

/** 防抖持久化定时器句柄 */
let persistTimer = null;

/**
 * 判断标签页 URL 是否允许注入内容脚本
 * @param {string | undefined} url 标签页 URL
 * @returns {boolean} 是否可注入
 */
export function isInjectableUrl(url) {
  if (!url) return false;
  return (
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url.startsWith("file://")
  );
}

/**
 * 规范化单条域名保护规则（支持纯域名、`*.domain.com` 或 URL 形式）
 * @param {string} rawRule 原始规则
 * @returns {string} 规范化小写域名
 */
function normalizeDomainRule(rawRule) {
  let rule = String(rawRule || "").trim().toLowerCase();
  if (!rule) return "";
  if (rule.includes("://")) {
    rule = extractHostname(rule);
  } else {
    rule = rule.replace(/^\*\./, "").split("/")[0].split(":")[0].trim();
  }
  return rule.replace(/^\.+|\.+$/g, "");
}

/**
 * 解析逗号或换行分隔的域名规则文本为规范化小写数组
 * @param {string} rawText 原始输入文本
 * @returns {string[]} 去重后的域名规则列表
 */
export function parseDomainRules(rawText) {
  if (typeof rawText !== "string") return [];
  const items = rawText
    .split(/[\n,，;\s]+/)
    .map((s) => normalizeDomainRule(s))
    .filter(Boolean);
  return Array.from(new Set(items));
}

/**
 * 提取 URL 的小写主机名
 * @param {string | undefined} url 页面 URL
 * @returns {string} 主机名（如 `example.com`），非网络 URL 返回空串
 */
export function extractHostname(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    return (parsed.hostname || "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 判断当前标签页是否命中用户配置的受保护域名规则（严格按域名层级边界匹配，不做任意子串误匹配）
 * @param {string | undefined} url 标签页 URL
 * @returns {string | null} 命中的规则文本，未命中返回 null
 */
export function findMatchedProtectedDomain(url) {
  const host = extractHostname(url);
  if (!host || runtimeState.protectedDomains.length === 0) return null;
  for (const rawRule of runtimeState.protectedDomains) {
    const rule = normalizeDomainRule(rawRule);
    if (!rule) continue;
    if (host === rule || host.endsWith(`.${rule}`)) {
      return rule;
    }
  }
  return null;
}

/**
 * 检测文本中是否包含高风险不可逆操作关键词（中文短语 + 英文单词边界匹配）
 * @param {string} rawText 待检测文本
 * @returns {string | null} 命中的风险关键词，未命中返回 null
 */
export function findSensitiveTextKeyword(rawText) {
  if (!runtimeState.guardSensitiveActions) return null;
  return matchSensitiveText(rawText);
}

/**
 * 检测 `evaluate` 表达式是否访问高危浏览器凭据或触发程序化提交等敏感模式
 * @param {string} expression JS 表达式或代码块
 * @returns {string | null} 命中的敏感模式标识，未命中返回 null
 */
export function findSensitiveEvalPattern(expression) {
  if (!runtimeState.guardSensitiveActions) return null;
  return matchSensitiveEvalCode(expression);
}

/**
 * 判断某次动作目标是否属于高风险支付或不可逆操作
 * @param {string} action 动作名
 * @param {Record<string, any>} params 动作参数
 * @param {string} [resolvedText=""] 已解析到的元素文本或标签（如 uid 缓存文本）
 * @returns {string | null} 命中的风险关键词，未命中返回 null
 */
export function findSensitiveActionKeyword(action, params, resolvedText = "") {
  if (!runtimeState.guardSensitiveActions) return null;
  if (action !== "click" && action !== "double_click" && action !== "press_key") return null;
  return findSensitiveTextKeyword(
    `${params?.label || ""} ${params?.selector || ""} ${resolvedText || ""}`
  );
}

/**
 * 当用户在 HUD、弹窗或托盘中主动点击「继续」恢复操控时，放行当前受控标签页的当前域名
 * @returns {Promise<void>}
 */
export async function approveCurrentTabAfterResume() {
  const category = runtimeState.lastPauseCategory || "protected_domain";
  runtimeState.lastPauseCategory = "";
  if (typeof runtimeState.lastControlledTabId !== "number") return;
  try {
    const tab = await chrome.tabs.get(runtimeState.lastControlledTabId);
    const host = extractHostname(tab?.url);
    if (host) {
      approvedProtectedTabs.set(tab.id, {
        host,
        category,
        expiresAt: Date.now() + PROTECTED_TAB_GRACE_MS,
      });
    }
  } catch {
    // 忽略标签页已关闭的异常
  }
}

/**
 * 清除所有已记录的受保护域名临时放行状态
 */
export function clearApprovedProtectedTabs() {
  runtimeState.lastPauseCategory = "";
  approvedProtectedTabs.clear();
}

/**
 * 在受保护标签页上消费掉单次人工放行额度（防止一次同意后无限免检）
 * @param {number} tabId 标签页 ID
 */
export function consumeProtectedTabApproval(tabId) {
  approvedProtectedTabs.delete(tabId);
}

/**
 * 检查某个标签页是否尚处于人工恢复后的临时放行窗口内
 * @param {number} tabId 标签页 ID
 * @param {string | undefined} url 当前 URL
 * @param {string} [requiredCategory] 可选限定放行类别（如 `"sensitive_eval"`，防止跨动作类型串用放行额度）
 * @returns {boolean} 是否临时放行
 */
export function isProtectedTabApproved(tabId, url, requiredCategory) {
  const host = extractHostname(url);
  if (!host) return false;
  const record = approvedProtectedTabs.get(tabId);
  if (!record || record.host !== host) return false;
  if (Date.now() > record.expiresAt) {
    approvedProtectedTabs.delete(tabId);
    return false;
  }
  if (requiredCategory && record.category !== requiredCategory) {
    return false;
  }
  return true;
}

/**
 * 将指定标签页加入 AI 授权控制白名单
 * @param {number} tabId 标签页 ID
 */
export function authorizeTab(tabId) {
  if (typeof tabId === "number") {
    authorizedTabIds.add(tabId);
  }
}

/**
 * 从 AI 授权白名单中移除指定标签页
 * @param {number} tabId 标签页 ID
 */
export function revokeTabAuthorization(tabId) {
  if (typeof tabId === "number") {
    authorizedTabIds.delete(tabId);
  }
}

/**
 * 判断标签页在隔离模式下是否已获 AI 操作授权
 * @param {number} tabId 标签页 ID
 * @returns {boolean} 未开启隔离模式时恒为 true
 */
export function isTabAuthorized(tabId) {
  if (!runtimeState.allowedTabsOnly) return true;
  return typeof tabId === "number" && authorizedTabIds.has(tabId);
}

/**
 * 批量读取当前所有已授权标签页 ID 列表
 * @returns {number[]} 标签页 ID 数组
 */
export function getAuthorizedTabIds() {
  return Array.from(authorizedTabIds);
}

/**
 * 生成 `HH:MM:SS` 格式当前时间字符串
 * @returns {string} 时间文本
 */
function nowTimeStr() {
  return new Date().toTimeString().slice(0, 8);
}

/**
 * 写入一条操作时间线记录并更新当前状态文案
 * @param {"idle" | "working" | "thinking" | "waiting_user" | "done" | "paused" | "error" | "offline"} state 状态枚举
 * @param {string} text 展示文案
 */
export function pushActionLog(state, text) {
  runtimeState.hudState = state;
  runtimeState.hudMessage = text;
  runtimeState.actionLog.unshift({
    ts: nowTimeStr(),
    state,
    text,
  });
  if (runtimeState.actionLog.length > MAX_ACTION_LOGS) {
    runtimeState.actionLog = runtimeState.actionLog.slice(0, MAX_ACTION_LOGS);
  }
}

/**
 * 构建下发给页面 HUD 与弹窗的轻量状态快照
 * @returns {Record<string, any>} HUD 快照对象
 */
export function getHudSnapshot() {
  return {
    wsUrl: runtimeState.wsUrl,
    connected: runtimeState.connected,
    hasBridgeToken: Boolean(runtimeState.bridgeToken),
    hubReachable: runtimeState.hubReachable,
    nativeHostAvailable: runtimeState.nativeHostAvailable,
    nativeHostError: runtimeState.nativeHostError,
    connectionStatus: runtimeState.connectionStatus,
    autoUpdateEnabled: runtimeState.autoUpdateEnabled,
    updateInfo: runtimeState.updateInfo,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    actionLog: runtimeState.actionLog,
    protectedDomains: runtimeState.protectedDomains,
    guardSensitiveActions: runtimeState.guardSensitiveActions,
    allowedTabsOnly: runtimeState.allowedTabsOnly,
    authorizedTabIds: Array.from(authorizedTabIds),
  };
}

/**
 * 将当前连接/暂停状态同步到 Chrome 工具栏扩展图标徽标
 * @returns {Promise<void>}
 */
export async function syncExtensionBadge() {
  const actionApi = chrome.action || chrome.browserAction;
  if (!actionApi?.setBadgeText) return;
  if (runtimeState.paused) {
    await actionApi.setBadgeText({ text: "||" });
    await actionApi.setBadgeBackgroundColor?.({ color: "#d97706" });
  } else if (runtimeState.connected) {
    await actionApi.setBadgeText({ text: "ON" });
    await actionApi.setBadgeBackgroundColor?.({ color: "#16a34a" });
  } else {
    await actionApi.setBadgeText({ text: "OFF" });
    await actionApi.setBadgeBackgroundColor?.({ color: "#64748b" });
  }
}

/**
 * 将最新 HUD 状态推送到所有活跃标签页的顶层窗口
 * @returns {Promise<void>}
 */
export async function broadcastHudToActiveTabs() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    const snapshot = getHudSnapshot();
    for (const tab of tabs) {
      if (tab.id && isInjectableUrl(tab.url)) {
        chrome.tabs
          .sendMessage(
            tab.id,
            {
              type: "hud_state",
              payload: {
                ...snapshot,
                currentTabAuthorized: isTabAuthorized(tab.id),
              },
            },
            { frameId: 0 }
          )
          .catch(() => {});
      }
    }
  } catch {
    // 忽略标签页未就绪导致的广播异常
  }
}

/**
 * 从 `chrome.storage.local` 恢复持久化的配置与日志状态
 * @returns {Promise<void>}
 */
export async function loadInitialState() {
  const stored = await chrome.storage.local.get([
    "wsUrl",
    "wsUrlCustomized",
    "bridgeToken",
    "autoUpdateEnabled",
    "paused",
    "hudVisible",
    "hudDock",
    "hudTheme",
    "hudAccent",
    "actionLog",
    "lastControlledTabId",
    "protectedDomains",
    "guardSensitiveActions",
    "allowedTabsOnly",
    "authorizedTabIds",
  ]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) {
    runtimeState.wsUrl = stored.wsUrl.trim();
  }
  if (typeof stored.wsUrlCustomized === "boolean") {
    runtimeState.wsUrlCustomized = stored.wsUrlCustomized;
  }
  if (typeof stored.bridgeToken === "string" && stored.bridgeToken.trim()) {
    runtimeState.bridgeToken = stored.bridgeToken.trim();
  }
  if (typeof stored.autoUpdateEnabled === "boolean") {
    runtimeState.autoUpdateEnabled = stored.autoUpdateEnabled;
  }
  if (typeof stored.paused === "boolean") {
    runtimeState.paused = stored.paused;
  }
  if (typeof stored.hudVisible === "boolean") {
    runtimeState.hudVisible = stored.hudVisible;
  }
  if (stored.hudDock === "bottom" || stored.hudDock === "top" || stored.hudDock === "right") {
    runtimeState.hudDock = stored.hudDock;
  }
  if (stored.hudTheme === "dark" || stored.hudTheme === "light") {
    runtimeState.hudTheme = stored.hudTheme;
  }
  if (typeof stored.hudAccent === "string" && /^#[0-9a-fA-F]{6}$/.test(stored.hudAccent)) {
    runtimeState.hudAccent = stored.hudAccent;
  }
  if (Array.isArray(stored.actionLog)) {
    runtimeState.actionLog = stored.actionLog.slice(0, MAX_ACTION_LOGS);
  }
  if (typeof stored.lastControlledTabId === "number") {
    runtimeState.lastControlledTabId = stored.lastControlledTabId;
  }
  if (Array.isArray(stored.protectedDomains)) {
    runtimeState.protectedDomains = stored.protectedDomains
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
  }
  if (typeof stored.guardSensitiveActions === "boolean") {
    runtimeState.guardSensitiveActions = stored.guardSensitiveActions;
  }
  if (typeof stored.allowedTabsOnly === "boolean") {
    runtimeState.allowedTabsOnly = stored.allowedTabsOnly;
  }
  if (Array.isArray(stored.authorizedTabIds)) {
    try {
      const openTabs = await chrome.tabs.query({});
      const openIdSet = new Set(openTabs.map((t) => t.id).filter((id) => typeof id === "number"));
      for (const id of stored.authorizedTabIds) {
        if (typeof id === "number" && openIdSet.has(id)) {
          authorizedTabIds.add(id);
        }
      }
    } catch {
      // 忽略启动阶段标签查询异常
    }
  }
  await syncExtensionBadge();
}

/**
 * 立即落盘当前状态到 `chrome.storage.local` 并刷新徽标和活跃标签页
 * @returns {Promise<void>}
 */
export async function persistAndBroadcastState() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await chrome.storage.local.set({
    wsUrl: runtimeState.wsUrl,
    wsUrlCustomized: runtimeState.wsUrlCustomized,
    bridgeToken: runtimeState.bridgeToken,
    autoUpdateEnabled: runtimeState.autoUpdateEnabled,
    connected: runtimeState.connected,
    connectionStatus: runtimeState.connectionStatus,
    hubReachable: runtimeState.hubReachable,
    nativeHostAvailable: runtimeState.nativeHostAvailable,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    lastControlledTabId: runtimeState.lastControlledTabId,
    actionLog: runtimeState.actionLog,
    protectedDomains: runtimeState.protectedDomains,
    guardSensitiveActions: runtimeState.guardSensitiveActions,
    allowedTabsOnly: runtimeState.allowedTabsOnly,
    authorizedTabIds: Array.from(authorizedTabIds),
  });
  await syncExtensionBadge();
  await broadcastHudToActiveTabs();
}

/**
 * 非阻塞防抖落盘状态（用于高频动作链路，避免拖慢执行速度）
 * @param {number} [delayMs=80] 防抖延迟毫秒数
 */
export function schedulePersistAndBroadcast(delayMs = 80) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistAndBroadcastState().catch(() => {});
  }, delayMs);
}
