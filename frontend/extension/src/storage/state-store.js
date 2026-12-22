/**
 * 扩展运行状态、自定义外观持久化与安全边界管理模块
 *
 * 职责说明：
 * 1. 维护运行期状态对象 `runtimeState`（连接状态、高自定义主题参数、受保护域名、隔离白名单与操作日志）。
 * 2. 封装 `chrome.storage.local` 的恢复与防抖广播，避免高频交互阻塞主链路。
 * 3. 提供严格域名层级边界匹配、高风险动作/脚本识别与按类别隔离的单次人工放行窗口。
 */

import { APP_META } from "../../../../shared/constants.js";
import {
  HIGH_RISK_ZH_PHRASES,
  matchSensitiveEvalCode,
  matchSensitiveText,
} from "../../../../shared/guard-rules.js";
import {
  DEFAULT_APPEARANCE,
  normalizeFontScale,
  normalizeHexColor,
  normalizeRadius,
  resolveThemePreset,
} from "../../../../shared/themes.js";

/** 默认本地 WebSocket 地址 */
export const DEFAULT_WS_URL = `ws://${APP_META.defaultHost}:${APP_META.defaultPort}`;
/** 最大保留页内动作日志条数 */
export const MAX_ACTION_LOGS = 15;
/** 人工放行窗口时长（20 秒或消费一次即失效） */
const PROTECTED_TAB_GRACE_MS = 20000;

export const HIGH_RISK_KEYWORDS = HIGH_RISK_ZH_PHRASES;

/** 扩展运行期共享状态对象 */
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
  hudDock: DEFAULT_APPEARANCE.hudDock,
  hudTheme: DEFAULT_APPEARANCE.themeId,
  hudAccent: DEFAULT_APPEARANCE.accent,
  hudFontScale: DEFAULT_APPEARANCE.fontScale,
  hudDensity: DEFAULT_APPEARANCE.density,
  hudRadius: DEFAULT_APPEARANCE.radius,
  hudState: "idle",
  hudMessage: "等待连接本地 MCP 服务...",
  lastControlledTabId: null,
  actionLog: [],
  protectedDomains: [],
  guardSensitiveActions: true,
  allowedTabsOnly: false,
};

/** 人工点击「继续」后的单次临时放行记录（tabId -> { host, category, expiresAt }） */
const approvedProtectedTabs = new Map();
/** 标签页隔离模式下已获授权的标签页 ID 集合 */
const authorizedTabIds = new Set();
/** 防抖持久化定时器句柄 */
let persistTimer = null;

/**
 * 判断标签页 URL 是否允许注入内容脚本
 * @param {string | undefined} url 页面 URL
 * @returns {boolean}
 */
export function isInjectableUrl(url) {
  if (!url) return false;
  return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("file://");
}

/**
 * 规范化单条域名保护规则（支持纯域名、`*.example.com` 或完整 URL）
 * @param {string} rawRule 原始规则
 * @returns {string}
 */
function normalizeDomainRule(rawRule) {
  let rule = String(rawRule || "").trim().toLowerCase();
  if (!rule) return "";
  if (rule.includes("://")) rule = extractHostname(rule);
  else rule = rule.replace(/^\*\./, "").split("/")[0].split(":")[0].trim();
  return rule.replace(/^\.+|\.+$/g, "");
}

/**
 * 将逗号或换行分隔的域名文本解析为去重规范数组
 * @param {string} rawText 原始文本
 * @returns {string[]}
 */
export function parseDomainRules(rawText) {
  if (typeof rawText !== "string") return [];
  return Array.from(
    new Set(
      rawText
        .split(/[\n,，;\s]+/)
        .map((s) => normalizeDomainRule(s))
        .filter(Boolean)
    )
  );
}

/**
 * 提取 URL 的小写主机名
 * @param {string | undefined} url 页面地址
 * @returns {string}
 */
export function extractHostname(url) {
  if (!url) return "";
  try {
    return (new URL(url).hostname || "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 判断 URL 是否命中受保护域名规则（按域名层级严格边界匹配）
 * @param {string | undefined} url 页面 URL
 * @returns {string | null}
 */
export function findMatchedProtectedDomain(url) {
  const host = extractHostname(url);
  if (!host || runtimeState.protectedDomains.length === 0) return null;
  for (const rawRule of runtimeState.protectedDomains) {
    const rule = normalizeDomainRule(rawRule);
    if (!rule) continue;
    if (host === rule || host.endsWith(`.${rule}`)) return rule;
  }
  return null;
}

/**
 * 检测文本中的高风险操作关键词
 * @param {string} rawText 待检测文本
 * @returns {string | null}
 */
export function findSensitiveTextKeyword(rawText) {
  if (!runtimeState.guardSensitiveActions) return null;
  return matchSensitiveText(rawText);
}

/**
 * 检测 JS 求值表达式中的敏感 API 访问模式
 * @param {string} expression 脚本表达式
 * @returns {string | null}
 */
export function findSensitiveEvalPattern(expression) {
  if (!runtimeState.guardSensitiveActions) return null;
  return matchSensitiveEvalCode(expression);
}

/**
 * 判断交互动作及其目标元素文本是否触发高风险确认
 * @param {string} action 动作名
 * @param {Record<string, any>} params 参数
 * @param {string} [resolvedText=""] 元素文本摘要
 * @returns {string | null}
 */
export function findSensitiveActionKeyword(action, params, resolvedText = "") {
  if (!runtimeState.guardSensitiveActions) return null;
  if (action !== "click" && action !== "double_click" && action !== "press_key") return null;
  return findSensitiveTextKeyword(`${params?.label || ""} ${params?.selector || ""} ${resolvedText || ""}`);
}

/**
 * 人工点击「继续」恢复后，为当前受控标签页授予同类别临时放行额度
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
    // 忽略标签页已关闭异常
  }
}

/** 清除全部临时放行记录 */
export function clearApprovedProtectedTabs() {
  runtimeState.lastPauseCategory = "";
  approvedProtectedTabs.clear();
}

/**
 * 消费指定标签页的单次人工放行额度
 * @param {number} tabId 标签页 ID
 */
export function consumeProtectedTabApproval(tabId) {
  approvedProtectedTabs.delete(tabId);
}

/**
 * 检查标签页是否在有效期内且匹配目标放行类别
 * @param {number} tabId 标签页 ID
 * @param {string | undefined} url 当前 URL
 * @param {string} [requiredCategory] 要求的类别
 * @returns {boolean}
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
  if (requiredCategory && record.category !== requiredCategory) return false;
  return true;
}

/** 授权指定标签页允许 AI 操控 */
export function authorizeTab(tabId) {
  if (typeof tabId === "number") authorizedTabIds.add(tabId);
}

/** 撤销指定标签页的 AI 操控授权 */
export function revokeTabAuthorization(tabId) {
  if (typeof tabId === "number") authorizedTabIds.delete(tabId);
}

/** 检查标签页是否已获授权（未开隔离模式时恒为 true） */
export function isTabAuthorized(tabId) {
  if (!runtimeState.allowedTabsOnly) return true;
  return typeof tabId === "number" && authorizedTabIds.has(tabId);
}

/** 列出当前所有已授权标签页 ID */
export function getAuthorizedTabIds() {
  return Array.from(authorizedTabIds);
}

/**
 * 写入一条操作时间线日志并更新状态栏文案
 * @param {string} state 状态标识
 * @param {string} text 文案
 */
export function pushActionLog(state, text) {
  runtimeState.hudState = state;
  runtimeState.hudMessage = text;
  runtimeState.actionLog.unshift({
    ts: new Date().toTimeString().slice(0, 8),
    state,
    text,
  });
  if (runtimeState.actionLog.length > MAX_ACTION_LOGS) {
    runtimeState.actionLog = runtimeState.actionLog.slice(0, MAX_ACTION_LOGS);
  }
}

/**
 * 构建下发给页面 HUD 与弹窗的完整状态快照
 * @returns {Record<string, any>}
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
    hudFontScale: runtimeState.hudFontScale,
    hudDensity: runtimeState.hudDensity,
    hudRadius: runtimeState.hudRadius,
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
 * 同步扩展工具栏图标徽标（ON / OFF / ||）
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
 * 将最新状态快照推送到全部活跃标签页顶层窗口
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
              payload: { ...snapshot, currentTabAuthorized: isTabAuthorized(tab.id) },
            },
            { frameId: 0 }
          )
          .catch(() => {});
      }
    }
  } catch {
    // 忽略广播异常
  }
}

/**
 * 从 `chrome.storage.local` 恢复所有持久化配置与外观参数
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
    "hudFontScale",
    "hudDensity",
    "hudRadius",
    "actionLog",
    "lastControlledTabId",
    "protectedDomains",
    "guardSensitiveActions",
    "allowedTabsOnly",
    "authorizedTabIds",
  ]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) runtimeState.wsUrl = stored.wsUrl.trim();
  if (typeof stored.wsUrlCustomized === "boolean") runtimeState.wsUrlCustomized = stored.wsUrlCustomized;
  if (typeof stored.bridgeToken === "string" && stored.bridgeToken.trim()) runtimeState.bridgeToken = stored.bridgeToken.trim();
  if (typeof stored.autoUpdateEnabled === "boolean") runtimeState.autoUpdateEnabled = stored.autoUpdateEnabled;
  if (typeof stored.paused === "boolean") runtimeState.paused = stored.paused;
  if (typeof stored.hudVisible === "boolean") runtimeState.hudVisible = stored.hudVisible;
  if (["bottom", "top", "right"].includes(stored.hudDock)) runtimeState.hudDock = stored.hudDock;
  if (typeof stored.hudTheme === "string") runtimeState.hudTheme = resolveThemePreset(stored.hudTheme).id;
  if (typeof stored.hudAccent === "string") runtimeState.hudAccent = normalizeHexColor(stored.hudAccent, runtimeState.hudAccent);
  if (stored.hudFontScale !== undefined) runtimeState.hudFontScale = normalizeFontScale(stored.hudFontScale);
  if (["compact", "comfortable", "spacious"].includes(stored.hudDensity)) runtimeState.hudDensity = stored.hudDensity;
  if (stored.hudRadius !== undefined) runtimeState.hudRadius = normalizeRadius(stored.hudRadius);
  if (Array.isArray(stored.actionLog)) runtimeState.actionLog = stored.actionLog.slice(0, MAX_ACTION_LOGS);
  if (typeof stored.lastControlledTabId === "number") runtimeState.lastControlledTabId = stored.lastControlledTabId;
  if (Array.isArray(stored.protectedDomains)) {
    runtimeState.protectedDomains = stored.protectedDomains.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof stored.guardSensitiveActions === "boolean") runtimeState.guardSensitiveActions = stored.guardSensitiveActions;
  if (typeof stored.allowedTabsOnly === "boolean") runtimeState.allowedTabsOnly = stored.allowedTabsOnly;

  if (Array.isArray(stored.authorizedTabIds)) {
    try {
      const openTabs = await chrome.tabs.query({});
      const openIds = new Set(openTabs.map((t) => t.id).filter((id) => typeof id === "number"));
      for (const id of stored.authorizedTabIds) {
        if (typeof id === "number" && openIds.has(id)) authorizedTabIds.add(id);
      }
    } catch {
      // 忽略异常
    }
  }
  await syncExtensionBadge();
}

/**
 * 立即落盘状态至 `chrome.storage.local` 并同步徽标与页面 HUD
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
    hudFontScale: runtimeState.hudFontScale,
    hudDensity: runtimeState.hudDensity,
    hudRadius: runtimeState.hudRadius,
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
 * 非阻塞防抖落盘状态（用于高频动作热路径）
 * @param {number} [delayMs=80] 防抖毫秒数
 */
export function schedulePersistAndBroadcast(delayMs = 80) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistAndBroadcastState().catch(() => {});
  }, delayMs);
}
