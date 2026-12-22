/**
 * 标签页追踪、白名单隔离授权、跨 iframe 偏移与安全护栏守卫模块
 *
 * 职责说明：
 * 1. 维护新开子标签关联、`BrowserBridge` 分组与标签页隔离模式检查。
 * 2. 提供标签页解析、`waitForTabLoad`、内容脚本补注入与多层嵌套 iframe 坐标偏移计算。
 * 3. 在受保护域名和高风险点击/脚本求值前强制暂停等待人工确认。
 */

import { APP_META } from "../../../../shared/constants.js";
import {
  runtimeState,
  isInjectableUrl,
  pushActionLog,
  persistAndBroadcastState,
  findMatchedProtectedDomain,
  findSensitiveActionKeyword,
  findSensitiveEvalPattern,
  isProtectedTabApproved,
  authorizeTab,
  revokeTabAuthorization,
  isTabAuthorized,
} from "../storage/state-store.js";
import { getPendingDialog } from "./cdp-core.js";

/** 暂停接管时禁止执行的变更类动作集合 */
export const MUTATING_ACTIONS = new Set([
  "open_tab",
  "navigate",
  "reload_tab",
  "history",
  "select_tab",
  "close_tab",
  "click",
  "double_click",
  "hover",
  "drag",
  "fill",
  "set_input_files",
  "dialog",
  "select_option",
  "check",
  "press_key",
  "scroll",
  "wait",
  "evaluate",
  "batch",
]);

/** 最近由现有标签页打开的子标签记录 */
const recentOpenedByOpener = new Map();
/** 标签页子 frame 元数据映射 */
export const tabFrameMetaMap = new Map();
/** 标签页最近快照元素文本缓存 */
export const tabSnapshotLabels = new Map();

/** 注册标签页创建与销毁追踪监听器 */
export function initTabTrackingListeners() {
  chrome.tabs.onCreated.addListener((tab) => {
    if (typeof tab?.openerTabId === "number" && typeof tab?.id === "number") {
      const list = recentOpenedByOpener.get(tab.openerTabId) || [];
      list.push({
        tabId: tab.id,
        url: tab.pendingUrl || tab.url || "",
        title: tab.title || "",
        active: Boolean(tab.active),
        createdAt: Date.now(),
      });
      if (list.length > 5) list.shift();
      recentOpenedByOpener.set(tab.openerTabId, list);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    recentOpenedByOpener.delete(tabId);
    tabFrameMetaMap.delete(tabId);
    tabSnapshotLabels.delete(tabId);
    revokeTabAuthorization(tabId);
  });
}

/**
 * 将已授权标签页归入 `BrowserBridge` 浏览器标签分组（支持 `chrome.tabGroups` 时生效）
 * @param {number} tabId 标签页 ID
 * @returns {Promise<void>}
 */
export async function assignTabToBridgeGroup(tabId) {
  if (!chrome.tabs?.group || !chrome.tabGroups?.query) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.id) return;
    const existing = await chrome.tabGroups.query({ windowId: tab.windowId, title: APP_META.tabGroupTitle });
    if (existing.length > 0) {
      await chrome.tabs.group({ tabIds: [tab.id], groupId: existing[0].id });
    } else {
      const groupId = await chrome.tabs.group({
        tabIds: [tab.id],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, { title: APP_META.tabGroupTitle, color: "blue" });
    }
  } catch {
    // 忽略低版本或不支持分组的窗口异常
  }
}

/**
 * 在开启标签页隔离模式时验证目标标签页是否已授权
 * @param {chrome.tabs.Tab | { id: number, title?: string }} tab 目标标签页
 */
export function enforceTabIsolation(tab) {
  if (!runtimeState.allowedTabsOnly) return;
  if (!tab || !isTabAuthorized(tab.id)) {
    throw new Error(
      `当前已开启「标签页隔离模式」，标签页 #${tab?.id ?? "?"}（${tab?.title || "未命名"}）尚未授权 AI 操控。请先通过 browser_open_tab 新建标签页，或在扩展弹窗点击「授权当前页」。`
    );
  }
}

/**
 * 解析 uid 中的 frame 前缀（如 `f2_e5` -> `{ frameId: 2, localUid: "e5" }`）
 * @param {string | undefined} uid 原始 uid
 * @returns {{ frameId: number, localUid: string | undefined }}
 */
export function parseFrameUid(uid) {
  if (typeof uid !== "string") return { frameId: 0, localUid: uid };
  const match = /^f(\d+)_(.+)$/.exec(uid);
  if (!match) return { frameId: 0, localUid: uid };
  return { frameId: Number(match[1]), localUid: match[2] };
}

/**
 * 归一化动作参数中的 frameId 与局部 uid
 * @param {Record<string, any>} params 原始参数
 * @returns {{ frameId: number, localParams: Record<string, any> }}
 */
export function normalizeFrameParams(params) {
  const localParams = { ...params };
  let frameId = typeof params.frameId === "number" ? params.frameId : 0;

  for (const field of ["uid", "containerUid", "fromUid", "toUid"]) {
    if (params[field]) {
      const parsed = parseFrameUid(params[field]);
      if (parsed.frameId > 0 && (field !== "toUid" || frameId === 0)) frameId = parsed.frameId;
      localParams[field] = parsed.localUid;
    }
  }

  localParams.frameId = frameId;
  return { frameId, localParams };
}

/**
 * 向指定标签页指定 frame 发送消息；尚未注入内容脚本时自动补注入
 * @param {number} tabId 标签页 ID
 * @param {any} message 消息体
 * @param {boolean} [allowInject=true] 是否允许自动补注入
 * @param {number} [frameId=0] Frame ID
 * @returns {Promise<any>}
 */
export async function sendToTabContent(tabId, message, allowInject = true, frameId = 0) {
  const msgOpts = typeof frameId === "number" ? { frameId } : { frameId: 0 };
  try {
    return await chrome.tabs.sendMessage(tabId, message, msgOpts);
  } catch (err) {
    const openDialog = getPendingDialog(tabId);
    if (openDialog) {
      throw new Error(
        `页面存在未处理的原生弹窗 (${openDialog.type}: "${openDialog.message}")，请先调用 browser_dialog 处理。`
      );
    }
    if (!allowInject) throw err;
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableUrl(tab.url)) {
      throw new Error(`Cannot inspect or control restricted browser page: ${tab.url || "(no url)"}`);
    }
    const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
    await chrome.scripting.executeScript({ target, files: ["dist/content.js"] });
    return await chrome.tabs.sendMessage(tabId, message, msgOpts);
  }
}

/**
 * 沿父级 frame 链累加计算子 iframe 相对顶层视口的坐标偏移
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @returns {Promise<{ x: number, y: number }>}
 */
export async function resolveFrameViewportOffset(tabId, frameId) {
  if (!frameId || frameId === 0) return { x: 0, y: 0 };
  const frameMap = tabFrameMetaMap.get(tabId);
  if (!frameMap) return { x: 0, y: 0 };

  let totalX = 0;
  let totalY = 0;
  let curId = frameId;
  const visited = new Set();

  while (curId && curId !== 0 && !visited.has(curId)) {
    visited.add(curId);
    const meta = frameMap.get(curId);
    if (!meta || !meta.url) break;
    const parentId = typeof meta.parentFrameId === "number" && meta.parentFrameId >= 0 ? meta.parentFrameId : 0;
    try {
      const res = await sendToTabContent(
        tabId,
        { type: "dom_action", action: "get_iframe_offset", params: { frameUrl: meta.url } },
        true,
        parentId
      );
      if (res && typeof res.x === "number" && typeof res.y === "number") {
        totalX += res.x;
        totalY += res.y;
      }
    } catch {
      // 忽略跨域或不可达父帧偏移异常
    }
    curId = parentId;
  }
  return { x: totalX, y: totalY };
}

/**
 * 解析并记录本次动作的目标标签页
 * @param {number} [tabId] 显式标签页 ID
 * @returns {Promise<chrome.tabs.Tab>}
 */
export async function resolveTab(tabId) {
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId);
    runtimeState.lastControlledTabId = tab.id;
    return tab;
  }

  if (typeof runtimeState.lastControlledTabId === "number") {
    try {
      const tab = await chrome.tabs.get(runtimeState.lastControlledTabId);
      if (tab && tab.id) return tab;
    } catch {
      runtimeState.lastControlledTabId = null;
    }
  }

  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTabs.length > 0 && activeTabs[0].id) {
    runtimeState.lastControlledTabId = activeTabs[0].id;
    return activeTabs[0];
  }

  const allTabs = await chrome.tabs.query({});
  const candidateTabs = runtimeState.allowedTabsOnly ? allTabs.filter((t) => isTabAuthorized(t.id)) : allTabs;
  const fallback = candidateTabs.find((t) => t.id && isInjectableUrl(t.url)) || candidateTabs[0];
  if (!fallback || !fallback.id) {
    throw new Error(
      runtimeState.allowedTabsOnly
        ? "当前已开启「标签页隔离模式」，尚无已授权的标签页。"
        : "No open browser tabs found."
    );
  }
  runtimeState.lastControlledTabId = fallback.id;
  return fallback;
}

/**
 * 等待标签页加载完成（支持 `load` 与 `domcontentloaded`）
 * @param {number} tabId 标签页 ID
 * @param {number} [timeoutMs=15000] 超时毫秒数
 * @param {"load" | "domcontentloaded"} [waitUntil="load"] 等待阶段
 * @param {{ expectNavigation?: boolean, previousUrl?: string }} [options={}] 导航预期
 * @returns {Promise<chrome.tabs.Tab | { id: number }>}
 */
export function waitForTabLoad(tabId, timeoutMs = 15000, waitUntil = "load", options = {}) {
  return new Promise((resolve) => {
    let finished = false;
    const fastDomMode = waitUntil === "domcontentloaded";
    const expectNavigation = Boolean(options?.expectNavigation);
    const previousUrl = String(options?.previousUrl || "");
    let hasObservedNavigationStart = !expectNavigation;

    const done = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.webNavigation?.onCommitted?.removeListener(onCommitted);
      chrome.webNavigation?.onDOMContentLoaded?.removeListener(onDomLoaded);
      try {
        resolve(await chrome.tabs.get(tabId));
      } catch {
        resolve({ id: tabId });
      }
    };

    const onCommitted = (details) => {
      if (details?.tabId === tabId && details?.frameId === 0) hasObservedNavigationStart = true;
    };

    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId !== tabId) return;
      if (changeInfo.status === "loading" || (changeInfo.url && changeInfo.url !== previousUrl)) {
        hasObservedNavigationStart = true;
      }
      if (changeInfo.status === "complete" && hasObservedNavigationStart) setTimeout(done, 35);
    };

    const onDomLoaded = (details) => {
      if (fastDomMode && details?.tabId === tabId && details?.frameId === 0 && hasObservedNavigationStart) {
        setTimeout(done, 40);
      }
    };

    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.webNavigation?.onCommitted?.addListener(onCommitted);
    if (fastDomMode) chrome.webNavigation?.onDOMContentLoaded?.addListener(onDomLoaded);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (expectNavigation) {
          if (tab?.status === "loading" || (previousUrl && tab?.url && tab.url !== previousUrl)) {
            hasObservedNavigationStart = true;
          }
          return;
        }
        if (tab?.status === "complete" && tab?.url && tab.url !== "about:blank") setTimeout(done, 35);
      })
      .catch(() => {});
  });
}

/**
 * 校验导航目标 URL 是否命中受保护域名规则
 * @param {string} targetUrl 目标地址
 * @param {number | null} [tabId=null] 当前标签页 ID
 * @returns {Promise<void>}
 */
export async function enforceNavigationUrlProtection(targetUrl, tabId = null) {
  const matchedDomain = findMatchedProtectedDomain(targetUrl);
  if (!matchedDomain) return;
  if (typeof tabId === "number" && isProtectedTabApproved(tabId, targetUrl)) return;
  runtimeState.paused = true;
  runtimeState.lastPauseCategory = "protected_domain";
  pushActionLog("waiting_user", `受保护站点导航 (${matchedDomain})，已暂停等待人工确认`);
  await persistAndBroadcastState();
  throw new Error(
    `目标地址命中受保护域名规则 "${matchedDomain}"，已自动暂停。请由用户在状态栏或托盘点击「继续」后再重试导航。`
  );
}

/**
 * 触发高风险敏感操作暂停并提示人工确认
 * @param {string} riskKeyword 命中规则标识
 * @returns {Promise<never>}
 */
export async function triggerSensitivePause(riskKeyword) {
  runtimeState.paused = true;
  runtimeState.lastPauseCategory = String(riskKeyword || "").startsWith("evaluate:")
    ? "sensitive_eval"
    : "sensitive_action";
  pushActionLog("waiting_user", `检测到高风险操作 (${riskKeyword})，等待人工确认`);
  await persistAndBroadcastState();
  throw new Error(
    `检测到高风险敏感操作关键词 "${riskKeyword}"，已自动暂停等待人工确认。请由用户在状态栏或托盘点击「继续」后再执行。`
  );
}

/**
 * 统一检查受保护域名及高风险操作（含 evaluate 高危模式检测）
 * @param {chrome.tabs.Tab} tab 目标标签页
 * @param {string} action 动作名
 * @param {Record<string, any>} params 参数
 * @returns {Promise<void>}
 */
export async function enforceProtectionGuard(tab, action, params) {
  if (!MUTATING_ACTIONS.has(action) || action === "wait" || action === "scroll" || action === "hover") {
    return;
  }

  const matchedDomain = findMatchedProtectedDomain(tab?.url);
  if (matchedDomain && !isProtectedTabApproved(tab.id, tab.url)) {
    runtimeState.paused = true;
    runtimeState.lastPauseCategory = "protected_domain";
    pushActionLog("waiting_user", `受保护站点 (${matchedDomain})，已暂停等待人工确认`);
    await persistAndBroadcastState();
    throw new Error(
      `当前页面命中受保护域名规则 "${matchedDomain}"，已自动暂停操控。请先确认无误后在状态栏或托盘点击「继续」。`
    );
  }

  if (action === "evaluate" && runtimeState.guardSensitiveActions) {
    const evalRisk = findSensitiveEvalPattern(params?.expression || "");
    if (evalRisk && !isProtectedTabApproved(tab.id, tab.url, "sensitive_eval")) {
      await triggerSensitivePause(`evaluate:${evalRisk}`);
    }
    return;
  }

  const cachedLabel = params?.uid ? tabSnapshotLabels.get(tab.id)?.get(params.uid) || "" : "";
  const riskKeyword = findSensitiveActionKeyword(action, params, cachedLabel);
  if (riskKeyword) await triggerSensitivePause(riskKeyword);
}

/**
 * 检测点击或按键期间新打开的子标签页并自动追踪授权
 * @param {number} openerTabId 源标签页 ID
 * @param {number} actionStartTime 动作开始时间戳
 * @returns {Promise<Record<string, any> | null>}
 */
export async function detectOpenedChildTab(openerTabId, actionStartTime) {
  const candidates = recentOpenedByOpener.get(openerTabId);
  if (!candidates || candidates.length === 0) return null;
  const latest = candidates.filter((item) => item.createdAt >= actionStartTime - 50).pop();
  if (!latest) return null;

  try {
    const tab = await chrome.tabs.get(latest.tabId);
    const info = {
      tabId: tab.id,
      title: tab.title || latest.title || "",
      url: tab.pendingUrl || tab.url || latest.url || "",
      active: Boolean(tab.active),
    };
    if (tab.active) runtimeState.lastControlledTabId = tab.id;
    authorizeTab(tab.id);
    if (runtimeState.allowedTabsOnly) await assignTabToBridgeGroup(tab.id);
    return info;
  } catch {
    return null;
  }
}
