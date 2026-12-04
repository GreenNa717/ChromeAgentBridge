/**
 * 扩展持久化存储与状态管理模块
 *
 * 职责说明：
 * 1. 集中维护运行期状态对象 `runtimeState`（连接状态、暂停控制、HUD 配置、主题、动作日志）。
 * 2. 封装 `chrome.storage.local` 的加载与防抖写入，避免动作热路径阻塞磁盘 I/O。
 * 3. 同步更新扩展图标徽标与当前活跃标签页的 HUD 状态快照。
 */

/** 默认本地 WebSocket 服务地址 */
export const DEFAULT_WS_URL = "ws://127.0.0.1:18923";
/** 保留的最大动作日志条数 */
export const MAX_ACTION_LOGS = 15;

/** 扩展运行期内存状态对象 */
export const runtimeState = {
  wsUrl: DEFAULT_WS_URL,
  connected: false,
  paused: false,
  hudVisible: true,
  hudDock: "bottom",
  hudTheme: "dark",
  hudAccent: "#2563eb",
  hudState: "idle",
  hudMessage: "等待连接本地 MCP 服务...",
  lastControlledTabId: null,
  actionLog: [],
};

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
    connected: runtimeState.connected,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    actionLog: runtimeState.actionLog,
  };
}

/**
 * 将当前连接/暂停状态同步到 Chrome 工具栏扩展图标徽标
 * @returns {Promise<void>}
 */
export async function syncExtensionBadge() {
  if (runtimeState.paused) {
    await chrome.action.setBadgeText({ text: "||" });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (runtimeState.connected) {
    await chrome.action.setBadgeText({ text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    await chrome.action.setBadgeText({ text: "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  }
}

/**
 * 将最新 HUD 状态推送到所有活跃可注入标签页
 * @returns {Promise<void>}
 */
export async function broadcastHudToActiveTabs() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    const snapshot = getHudSnapshot();
    for (const tab of tabs) {
      if (tab.id && isInjectableUrl(tab.url)) {
        chrome.tabs
          .sendMessage(tab.id, {
            type: "hud_state",
            payload: snapshot,
          })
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
    "paused",
    "hudVisible",
    "hudDock",
    "hudTheme",
    "hudAccent",
    "actionLog",
    "lastControlledTabId",
  ]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) {
    runtimeState.wsUrl = stored.wsUrl.trim();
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
    connected: runtimeState.connected,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    lastControlledTabId: runtimeState.lastControlledTabId,
    actionLog: runtimeState.actionLog,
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
