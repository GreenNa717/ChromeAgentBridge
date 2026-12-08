/**
 * 扩展动作路由、跨 iframe 调度、安全保护与批处理模块
 *
 * 职责说明：
 * 1. 解析目标标签页与跨 iframe `f<frameId>_e1` 引用，合并所有可访问子 frame 快照。
 * 2. 监听由点击/回车新开的子标签页并自动切换追踪，返回值中附带 `openedTab`。
 * 3. 在受保护域名或高风险操作前自动触发人工暂停保护。
 * 4. 路由原生弹窗 (`dialog`)、文件直传 (`set_input_files`)、截图与同标签页同 frame 批处理。
 */

import {
  runtimeState,
  HIGH_RISK_KEYWORDS,
  isInjectableUrl,
  pushActionLog,
  getHudSnapshot,
  persistAndBroadcastState,
  schedulePersistAndBroadcast,
  findMatchedProtectedDomain,
  findSensitiveActionKeyword,
  isProtectedTabApproved,
  approveCurrentTabAfterResume,
  clearApprovedProtectedTabs,
  authorizeTab,
  revokeTabAuthorization,
  isTabAuthorized,
  getAuthorizedTabIds,
} from "../storage/state-store.js";
import {
  detachDebugger,
  getAttachedTabIds,
  getPendingDialog,
  handleDialogAction,
  handleSetInputFiles,
  handleTrustedMouseClick,
  handleTrustedHover,
  handleTrustedDrag,
  handleTrustedPressKey,
  handleConsoleTool,
  handleNetworkTool,
  handleEvaluateTool,
} from "./cdp-input.js";
import { getBrowserProfile } from "./browser-info.js";
import { captureTabScreenshot } from "./screenshot.js";

/** 可直接下沉到内容脚本执行的纯 DOM 动作集合 */
const DOM_ACTIONS = new Set([
  "snapshot",
  "click",
  "double_click",
  "hover",
  "drag",
  "fill",
  "select_option",
  "check",
  "press_key",
  "scroll",
  "wait",
  "get_text",
  "set_status",
]);

/** 人工暂停接管时需要被拦截的变更类动作集合 */
const MUTATING_ACTIONS = new Set([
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

/** 记录最近由现有受控标签页打开的子标签页（openerTabId -> Array<{ tabId, url, title, active, createdAt }>） */
const recentOpenedByOpener = new Map();

/** 记录每个 tab 中子 frame 的元数据映射（frameId -> { url, parentFrameId }），用于嵌套跨 frame 坐标偏移累加 */
const tabFrameMetaMap = new Map();

/** 缓存每个 tab 最近一次快照的元素文本标签（uid -> labelText），用于仅传 uid 时的高风险动作拦截 */
const tabSnapshotLabels = new Map();

/**
 * 注册新标签页创建监听器，用于追踪点击 `target="_blank"` 或 `window.open` 打开的新标签
 */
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
 * 在支持 `chrome.tabGroups` 的环境中将已授权标签页归入统一的 `ChromeBridge` 蓝色分组
 * @param {number} tabId 标签页 ID
 * @returns {Promise<void>}
 */
export async function assignTabToBridgeGroup(tabId) {
  if (!chrome.tabs?.group || !chrome.tabGroups?.query) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.id) return;
    const existing = await chrome.tabGroups.query({ windowId: tab.windowId, title: "ChromeBridge" });
    if (existing.length > 0) {
      await chrome.tabs.group({ tabIds: [tab.id], groupId: existing[0].id });
    } else {
      const groupId = await chrome.tabs.group({
        tabIds: [tab.id],
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, { title: "ChromeBridge", color: "blue" });
    }
  } catch {
    // 忽略低版本 Chrome 或特殊窗口不支持标签页分组的异常
  }
}

/**
 * 在开启标签页白名单隔离模式时校验目标标签页是否已获得 AI 操作授权
 * @param {chrome.tabs.Tab | { id: number, title?: string }} tab 目标标签页
 */
function enforceTabIsolation(tab) {
  if (!runtimeState.allowedTabsOnly) return;
  if (!tab || !isTabAuthorized(tab.id)) {
    throw new Error(
      `当前已开启「标签页隔离模式」，标签页 #${tab?.id ?? "?"}（${tab?.title || "未命名"}）尚未授权 AI 操控。请先通过 chrome_open_tab 新建标签页，或在扩展弹窗点击「授权当前页」。`
    );
  }
}

/**
 * 从 `uid` 中解析出所在 frameId 与局部 uid（如 `f12_e3` -> `{ frameId: 12, localUid: "e3" }`）
 * @param {string | undefined} uid 原始 uid 字符串
 * @returns {{ frameId: number, localUid: string | undefined }}
 */
function parseFrameUid(uid) {
  if (typeof uid !== "string") return { frameId: 0, localUid: uid };
  const match = /^f(\d+)_(.+)$/.exec(uid);
  if (!match) return { frameId: 0, localUid: uid };
  return { frameId: Number(match[1]), localUid: match[2] };
}

/**
 * 解析动作参数中指向的目标 frameId，并将 `uid`/`fromUid`/`toUid` 归一化为对应 frame 内部的局部 uid
 * @param {Record<string, any>} params 原始参数
 * @returns {{ frameId: number, localParams: Record<string, any> }}
 */
function normalizeFrameParams(params) {
  const localParams = { ...params };
  let frameId = typeof params.frameId === "number" ? params.frameId : 0;

  if (params.uid) {
    const parsed = parseFrameUid(params.uid);
    if (parsed.frameId > 0) frameId = parsed.frameId;
    localParams.uid = parsed.localUid;
  }
  if (params.containerUid) {
    const parsed = parseFrameUid(params.containerUid);
    if (parsed.frameId > 0) frameId = parsed.frameId;
    localParams.containerUid = parsed.localUid;
  }
  if (params.fromUid) {
    const parsed = parseFrameUid(params.fromUid);
    if (parsed.frameId > 0) frameId = parsed.frameId;
    localParams.fromUid = parsed.localUid;
  }
  if (params.toUid) {
    const parsed = parseFrameUid(params.toUid);
    if (parsed.frameId > 0 && frameId === 0) frameId = parsed.frameId;
    localParams.toUid = parsed.localUid;
  }

  localParams.frameId = frameId;
  return { frameId, localParams };
}

/**
 * 向指定标签页指定 frame 的内容脚本发送消息；若尚未注入则自动按需注入 `dist/content.js`
 * @param {number} tabId 目标标签页 ID
 * @param {any} message 消息载荷
 * @param {boolean} [allowInject=true] 是否允许自动补注入
 * @param {number} [frameId=0] 目标 Frame ID（0 代表顶层页面）
 * @returns {Promise<any>} 内容脚本返回值
 */
export async function sendToTabContent(tabId, message, allowInject = true, frameId = 0) {
  const msgOpts = typeof frameId === "number" ? { frameId } : { frameId: 0 };
  try {
    return await chrome.tabs.sendMessage(tabId, message, msgOpts);
  } catch (err) {
    const openDialog = getPendingDialog(tabId);
    if (openDialog) {
      throw new Error(
        `页面存在未处理的原生弹窗 (${openDialog.type}: "${openDialog.message}")，请先调用 chrome_dialog 处理。`
      );
    }
    if (!allowInject) throw err;
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableUrl(tab.url)) {
      throw new Error(`Cannot inspect or control restricted browser page: ${tab.url || "(no url)"}`);
    }
    const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
    await chrome.scripting.executeScript({
      target,
      files: ["dist/content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message, msgOpts);
  }
}

/**
 * 查询子 frame 相对顶层标签页视口的坐标偏移量（沿 parentFrameId 链逐层累加，兼容多层嵌套 iframe）
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @returns {Promise<{ x: number, y: number }>} 视口坐标偏移
 */
async function resolveFrameViewportOffset(tabId, frameId) {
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
        {
          type: "dom_action",
          action: "get_iframe_offset",
          params: { frameUrl: meta.url },
        },
        true,
        parentId
      );
      if (res && typeof res.x === "number" && typeof res.y === "number") {
        totalX += res.x;
        totalY += res.y;
      }
    } catch {
      // 忽略跨域或不可达父级 frame 查询失败
    }
    curId = parentId;
  }

  return { x: totalX, y: totalY };
}

/**
 * 解析并缓存本次操作对应的 Chrome 标签页
 * @param {number} [tabId] 可选显式标签页 ID
 * @returns {Promise<chrome.tabs.Tab>} 目标标签页对象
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
  const fallback = allTabs.find((t) => t.id && isInjectableUrl(t.url)) || allTabs[0];
  if (!fallback || !fallback.id) {
    throw new Error("No open Chrome tabs found.");
  }
  runtimeState.lastControlledTabId = fallback.id;
  return fallback;
}

/**
 * 等待标签页加载完成（支持 `load` 或更快的 `domcontentloaded`，带最大超时保护）
 * @param {number} tabId 标签页 ID
 * @param {number} [timeoutMs=15000] 超时时间
 * @param {"load" | "domcontentloaded"} [waitUntil="load"] 等待就绪阶段
 * @returns {Promise<chrome.tabs.Tab | { id: number }>}
 */
function waitForTabLoad(tabId, timeoutMs = 15000, waitUntil = "load") {
  return new Promise((resolve) => {
    let finished = false;
    const fastDomMode = waitUntil === "domcontentloaded";

    const done = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      if (chrome.webNavigation?.onDOMContentLoaded) {
        chrome.webNavigation.onDOMContentLoaded.removeListener(onDomLoaded);
      }
      try {
        const tab = await chrome.tabs.get(tabId);
        resolve(tab);
      } catch {
        resolve({ id: tabId });
      }
    };

    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === "complete") {
        setTimeout(done, 35);
      }
    };

    const onDomLoaded = (details) => {
      if (fastDomMode && details?.tabId === tabId && details?.frameId === 0) {
        setTimeout(done, 40);
      }
    };

    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    if (fastDomMode && chrome.webNavigation?.onDOMContentLoaded) {
      chrome.webNavigation.onDOMContentLoaded.addListener(onDomLoaded);
    }

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab?.status === "complete" && tab?.url && tab.url !== "about:blank") {
          setTimeout(done, 35);
        }
      })
      .catch(() => {});
  });
}

/**
 * 触发高风险操作保护拦截：将状态置为暂停、写入日志并抛出明确中文提示
 * @param {string} riskKeyword 命中的高风险关键词
 * @returns {Promise<never>}
 */
async function triggerSensitivePause(riskKeyword) {
  runtimeState.paused = true;
  pushActionLog("waiting_user", `检测到高风险操作 (${riskKeyword})，等待人工确认`);
  await persistAndBroadcastState();
  throw new Error(
    `检测到高风险敏感操作关键词 "${riskKeyword}"，已自动暂停等待人工确认。请由用户在页面状态栏或托盘点击「继续」后再执行。`
  );
}

/**
 * 检查受保护域名与高风险敏感操作，命中时自动暂停并通知用户确认
 * @param {chrome.tabs.Tab} tab 目标标签页
 * @param {string} action 动作名
 * @param {Record<string, any>} params 动作参数
 * @returns {Promise<void>}
 */
async function enforceProtectionGuard(tab, action, params) {
  if (!MUTATING_ACTIONS.has(action) || action === "wait" || action === "scroll" || action === "hover") {
    return;
  }

  const matchedDomain = findMatchedProtectedDomain(tab?.url);
  if (matchedDomain && !isProtectedTabApproved(tab.id, tab.url)) {
    runtimeState.paused = true;
    pushActionLog("waiting_user", `受保护站点 (${matchedDomain})，已暂停等待人工确认`);
    await persistAndBroadcastState();
    throw new Error(
      `当前页面命中受保护域名规则 "${matchedDomain}"，已自动暂停操控。请先确认无误后在状态栏或托盘点击「继续」。`
    );
  }

  const cachedLabel = params?.uid ? tabSnapshotLabels.get(tab.id)?.get(params.uid) || "" : "";
  const riskKeyword = findSensitiveActionKeyword(action, params, cachedLabel);
  if (riskKeyword) {
    await triggerSensitivePause(riskKeyword);
  }
}

/**
 * 带单帧超时保护的子 frame 快照请求，防止无响应广告 frame 拖慢整体快照
 * @param {number} tabId 标签页 ID
 * @param {number} frameId Frame ID
 * @param {number} maxElements 最大元素数
 * @param {boolean} viewportOnly 是否仅采集视口内元素
 * @returns {Promise<Record<string, any> | null>}
 */
function fetchChildFrameSnapshot(tabId, frameId, maxElements, viewportOnly) {
  return Promise.race([
    sendToTabContent(
      tabId,
      {
        type: "dom_action",
        action: "snapshot",
        params: {
          maxElements,
          includeText: false,
          viewportOnly,
          prefix: `f${frameId}_`,
        },
      },
      true,
      frameId
    ).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 800)),
  ]);
}

/**
 * 采集顶层页面以及所有可访问子 iframe 的交互快照并并发合并返回
 * @param {chrome.tabs.Tab} tab 目标标签页
 * @param {Record<string, any>} params 快照参数
 * @returns {Promise<Record<string, any>>} 合并后的跨 frame 快照结果
 */
async function collectMultiFrameSnapshot(tab, params) {
  const topRes = await sendToTabContent(
    tab.id,
    {
      type: "dom_action",
      action: "snapshot",
      params: { ...params, prefix: "" },
      hudSnapshot: getHudSnapshot(),
    },
    true,
    0
  );
  if (topRes && topRes.__error) {
    throw new Error(topRes.__error);
  }

  let frames = [];
  if (chrome.webNavigation?.getAllFrames) {
    try {
      frames = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || [];
    } catch {
      frames = [];
    }
  }

  const metaMap = new Map();
  const injectableFrames = [];
  for (const frame of frames) {
    if (!frame || frame.frameId === 0) continue;
    metaMap.set(frame.frameId, {
      url: frame.url || "",
      parentFrameId: typeof frame.parentFrameId === "number" ? frame.parentFrameId : 0,
    });
    if (isInjectableUrl(frame.url)) {
      injectableFrames.push(frame);
    }
  }
  tabFrameMetaMap.set(tab.id, metaMap);

  const childSummaries = [];
  const mergedElements = [...(topRes.elements || [])];
  const mergedScrollables = [...(topRes.scrollableContainers || [])];
  const maxTotal = params.maxElements ?? 180;
  const remainingBudget = Math.max(0, maxTotal - mergedElements.length);

  if (injectableFrames.length > 0 && remainingBudget > 0) {
    const perFrameLimit = Math.max(20, Math.min(80, remainingBudget));
    const settled = await Promise.allSettled(
      injectableFrames.map((frame) =>
        fetchChildFrameSnapshot(tab.id, frame.frameId, perFrameLimit, Boolean(params.viewportOnly))
      )
    );

    for (let idx = 0; idx < injectableFrames.length; idx += 1) {
      if (mergedElements.length >= maxTotal) break;
      const frame = injectableFrames[idx];
      const item = settled[idx];
      const childRes = item.status === "fulfilled" ? item.value : null;
      if (!childRes || childRes.__error) continue;

      const childEls = (childRes.elements || []).map((el) => ({
        ...el,
        frameId: frame.frameId,
        frameUrl: frame.url,
      }));
      const childScrolls = (childRes.scrollableContainers || []).map((sc) => ({
        ...sc,
        frameId: frame.frameId,
        frameUrl: frame.url,
      }));

      mergedElements.push(...childEls);
      mergedScrollables.push(...childScrolls);
      childSummaries.push({
        frameId: frame.frameId,
        url: frame.url,
        elementCount: childEls.length,
      });
    }
  }

  const finalElements = mergedElements.slice(0, maxTotal);
  const labelMap = new Map();
  for (const el of finalElements) {
    if (el?.uid) {
      labelMap.set(el.uid, `${el.ariaLabel || ""} ${el.text || ""}`.trim());
    }
  }
  tabSnapshotLabels.set(tab.id, labelMap);

  const output = {
    ...topRes,
    elements: finalElements,
    scrollableContainers: mergedScrollables,
  };
  if (childSummaries.length > 0) {
    output.frames = childSummaries;
  }
  return output;
}

/**
 * 检查某个交互动作执行期间是否从 `tabId` 打开了新的子标签页；若为前台新标签则自动切过去追踪
 * @param {number} openerTabId 发起操作的标签页 ID
 * @param {number} actionStartTime 动作开始时间戳
 * @returns {Promise<Record<string, any> | null>} 新打开的标签页摘要
 */
async function detectOpenedChildTab(openerTabId, actionStartTime) {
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
    if (tab.active) {
      runtimeState.lastControlledTabId = tab.id;
    }
    authorizeTab(tab.id);
    if (runtimeState.allowedTabsOnly) {
      await assignTabToBridgeGroup(tab.id);
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * 生成动作开始前的简短状态栏描述文案
 * @param {string} action 动作名
 * @param {Record<string, any>} params 动作参数
 * @returns {string} 描述文本
 */
function summarizeDomAction(action, params) {
  const targetDesc =
    params.label ||
    params.uid ||
    params.selector ||
    (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  switch (action) {
    case "snapshot":
      return "正在读取页面元素...";
    case "click":
      return `正在点击: ${targetDesc}`;
    case "double_click":
      return `正在双击: ${targetDesc}`;
    case "hover":
      return `正在悬停: ${targetDesc}`;
    case "drag":
      return `正在拖拽: ${params.label || params.fromUid || params.fromSelector || "起点"} → ${params.toUid || params.toSelector || "终点"}`;
    case "fill":
      return `正在输入: ${targetDesc}`;
    case "set_input_files":
      return `正在挂载文件: ${targetDesc}`;
    case "dialog":
      return `正在处理弹窗: ${params.action || "status"}`;
    case "select_option":
      return `正在选择下拉项: ${params.text || params.value || (params.texts || params.values || []).join(", ")}`;
    case "check":
      return `${params.checked ? "正在勾选" : "正在取消勾选"}: ${targetDesc}`;
    case "press_key":
      return `正在按键: ${params.modifiers?.length ? `${params.modifiers.join("+")}+` : ""}${params.key}`;
    case "scroll":
      return `正在滚动 (${params.containerUid || params.containerSelector ? "局部容器" : params.direction || "element"})`;
    case "wait":
      return params.urlIncludes
        ? `等待路由: ${params.urlIncludes}`
        : params.text
          ? `等待文本: ${params.text}`
          : params.selector
            ? `等待元素: ${params.selector}`
            : `等待 ${params.ms}ms`;
    case "get_text":
      return "正在读取页面文本...";
    case "set_status":
      return params.message || "更新状态";
    default:
      return action;
  }
}

/**
 * 在动作完成后记录简洁的结果日志
 * @param {string} action 动作名
 * @param {Record<string, any>} params 动作参数
 * @param {Record<string, any>} result 动作返回结果
 */
function recordDomCompletionLog(action, params, result) {
  const targetDesc =
    params.label ||
    params.uid ||
    params.selector ||
    (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  if (action === "click") {
    pushActionLog("done", `已点击: ${result?.label || targetDesc}`);
  } else if (action === "double_click") {
    pushActionLog("done", `已双击: ${result?.label || targetDesc}`);
  } else if (action === "hover") {
    pushActionLog("done", `已悬停: ${result?.label || targetDesc}`);
  } else if (action === "drag") {
    pushActionLog("done", `已完成拖拽: ${result?.from?.label || ""} → ${result?.to?.label || ""}`);
  } else if (action === "fill") {
    pushActionLog("done", `已输入: ${result?.label || targetDesc}`);
  } else if (action === "set_input_files") {
    pushActionLog("done", `已挂载 ${result?.fileCount || 1} 个文件`);
  } else if (action === "dialog") {
    pushActionLog("done", `已处理原生弹窗: ${params.action || "status"}`);
  } else if (action === "select_option") {
    pushActionLog("done", `已选择: ${result?.label || params.text || params.value}`);
  } else if (action === "check") {
    pushActionLog("done", `${result?.checked ? "已勾选" : "已取消勾选"}: ${result?.label || targetDesc}`);
  } else if (action === "snapshot") {
    pushActionLog("idle", `已扫描页面 (${result?.elements?.length ?? 0} 个元素)`);
  }
}

/**
 * 执行从 MCP 服务端或桌面托盘发来的扩展指令
 * @param {string} action 指令名称
 * @param {Record<string, any>} params 指令参数
 * @returns {Promise<Record<string, any>>} 执行结果
 */
export async function handleAction(action, params) {
  if (action === "status") {
    const [tabs, profile] = await Promise.all([
      chrome.tabs.query({}),
      getBrowserProfile().catch(() => null),
    ]);
    const activeTab = tabs.find((t) => t.active) || null;
    return {
      browser: profile?.browser || "unknown",
      browserName: profile?.browserName || "Browser",
      version: profile?.version || "",
      capabilities: profile?.capabilities || {},
      paused: runtimeState.paused,
      hudVisible: runtimeState.hudVisible,
      hudDock: runtimeState.hudDock,
      hudTheme: runtimeState.hudTheme,
      hudAccent: runtimeState.hudAccent,
      hudState: runtimeState.hudState,
      hudMessage: runtimeState.hudMessage,
      protectedDomains: runtimeState.protectedDomains,
      guardSensitiveActions: runtimeState.guardSensitiveActions,
      allowedTabsOnly: runtimeState.allowedTabsOnly,
      authorizedTabIds: getAuthorizedTabIds(),
      lastControlledTabId: runtimeState.lastControlledTabId,
      debuggerAttachedTabs: getAttachedTabIds(),
      tabCount: tabs.length,
      activeTab: activeTab
        ? { tabId: activeTab.id, title: activeTab.title, url: activeTab.url }
        : null,
    };
  }

  // 来自桌面托盘程序的联动控制动作
  if (action === "toggle_pause") {
    runtimeState.paused = !runtimeState.paused;
    if (runtimeState.paused) {
      clearApprovedProtectedTabs();
    } else {
      await approveCurrentTabAfterResume();
    }
    pushActionLog(
      runtimeState.paused ? "paused" : "idle",
      runtimeState.paused ? "已由托盘暂停（人工接管中）" : "已由托盘恢复 AI 操控"
    );
    await persistAndBroadcastState();
    return getHudSnapshot();
  }
  if (action === "set_theme") {
    if (params.theme === "dark" || params.theme === "light") {
      runtimeState.hudTheme = params.theme;
    }
    if (typeof params.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(params.accent)) {
      runtimeState.hudAccent = params.accent;
    }
    await persistAndBroadcastState();
    return getHudSnapshot();
  }
  if (action === "set_dock" && (params.dock === "bottom" || params.dock === "top" || params.dock === "right")) {
    runtimeState.hudDock = params.dock;
    await persistAndBroadcastState();
    return getHudSnapshot();
  }
  if (action === "set_visibility") {
    runtimeState.hudVisible = Boolean(params.visible);
    await persistAndBroadcastState();
    return getHudSnapshot();
  }
  if (action === "reload_extension") {
    const refreshTabs = params.refreshTabs !== false;
    await chrome.storage.local.set({
      pendingReloadState: {
        refreshTabs,
        targetTabId: runtimeState.lastControlledTabId,
        requestedAt: Date.now(),
      },
    });
    setTimeout(() => {
      chrome.runtime.reload();
    }, 60);
    return {
      reloading: true,
      refreshTabs,
      targetTabId: runtimeState.lastControlledTabId,
    };
  }

  if (runtimeState.paused && MUTATING_ACTIONS.has(action)) {
    throw new Error(
      "Chrome 控制已被暂停（人工接管或保护确认中）。请提示用户在状态栏、扩展弹窗或托盘点击「继续」后再试。"
    );
  }

  switch (action) {
    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      return {
        lastControlledTabId: runtimeState.lastControlledTabId,
        allowedTabsOnly: runtimeState.allowedTabsOnly,
        tabs: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          active: t.active,
          authorized: isTabAuthorized(t.id),
          title: t.title,
          url: t.url,
        })),
      };
    }

    case "search_tabs": {
      const query = String(params.query || "").trim();
      if (!query) throw new Error("query cannot be empty.");
      const caseSensitive = Boolean(params.caseSensitive);
      const searchContent = Boolean(params.searchContent);
      const maxResults = Math.max(1, Math.min(50, params.maxResults ?? 15));
      const needle = caseSensitive ? query : query.toLowerCase();

      const allTabs = await chrome.tabs.query({});
      const matches = [];
      const needContentCheck = [];

      for (const t of allTabs) {
        if (!t.id) continue;
        const title = t.title || "";
        const url = t.url || "";
        const titleHay = caseSensitive ? title : title.toLowerCase();
        const urlHay = caseSensitive ? url : url.toLowerCase();
        const hitTitle = titleHay.includes(needle);
        const hitUrl = urlHay.includes(needle);
        if (hitTitle || hitUrl) {
          matches.push({
            tabId: t.id,
            windowId: t.windowId,
            active: Boolean(t.active),
            authorized: isTabAuthorized(t.id),
            matchedBy: hitTitle && hitUrl ? "title+url" : hitTitle ? "title" : "url",
            title,
            url,
          });
        } else if (searchContent && isInjectableUrl(url) && isTabAuthorized(t.id)) {
          needContentCheck.push(t);
        }
      }

      if (searchContent && needContentCheck.length > 0 && matches.length < maxResults) {
        const settled = await Promise.allSettled(
          needContentCheck.map((t) =>
            Promise.race([
              sendToTabContent(
                t.id,
                {
                  type: "dom_action",
                  action: "search_text",
                  params: { query, caseSensitive },
                },
                true,
                0
              )
                .then((res) => ({ tab: t, res }))
                .catch(() => null),
              new Promise((resolve) => setTimeout(() => resolve(null), 600)),
            ])
          )
        );
        for (const item of settled) {
          if (matches.length >= maxResults) break;
          if (item.status !== "fulfilled" || !item.value) continue;
          const { tab: t, res } = item.value;
          if (res?.matched) {
            matches.push({
              tabId: t.id,
              windowId: t.windowId,
              active: Boolean(t.active),
              authorized: true,
              matchedBy: "content",
              snippet: res.snippet,
              title: t.title || "",
              url: t.url || "",
            });
          }
        }
      }

      return {
        query,
        totalOpenTabs: allTabs.length,
        matchCount: Math.min(maxResults, matches.length),
        results: matches.slice(0, maxResults),
      };
    }

    case "open_tab": {
      pushActionLog("working", `正在打开新标签页: ${params.url}`);
      schedulePersistAndBroadcast(0);
      const created = await chrome.tabs.create({
        url: params.url,
        active: params.active ?? true,
      });
      authorizeTab(created.id);
      if (runtimeState.allowedTabsOnly) {
        await assignTabToBridgeGroup(created.id);
      }
      runtimeState.lastControlledTabId = created.id;
      const loaded = await waitForTabLoad(created.id, 15000, params.waitUntil || "load");
      pushActionLog("done", `已打开: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "navigate": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      pushActionLog("working", `正在跳转: ${params.url}`);
      schedulePersistAndBroadcast(0);
      await chrome.tabs.update(tab.id, { url: params.url });
      const loaded = await waitForTabLoad(tab.id, 15000, params.waitUntil || "load");
      pushActionLog("done", `已加载: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "reload_tab": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      pushActionLog("working", `正在刷新页面: ${tab.title || tab.url}`);
      schedulePersistAndBroadcast(0);
      await chrome.tabs.reload(tab.id, { bypassCache: Boolean(params.bypassCache) });
      const loaded = await waitForTabLoad(tab.id, 15000, params.waitUntil || "load");
      pushActionLog("done", `已刷新: ${loaded.title || loaded.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
        bypassCache: Boolean(params.bypassCache),
      };
    }

    case "history": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      const dir = params.direction === "forward" ? "forward" : "back";
      pushActionLog("working", dir === "forward" ? "正在前进历史页..." : "正在后退历史页...");
      schedulePersistAndBroadcast(0);
      if (dir === "forward") {
        await chrome.tabs.goForward(tab.id);
      } else {
        await chrome.tabs.goBack(tab.id);
      }
      const loaded = await waitForTabLoad(tab.id, 8000);
      pushActionLog("done", `已导航到: ${loaded.title || loaded.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        direction: dir,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "select_tab": {
      const tab = await chrome.tabs.get(params.tabId);
      enforceTabIsolation(tab);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      runtimeState.lastControlledTabId = tab.id;
      pushActionLog("working", `切换到标签页: ${tab.title || tab.url}`);
      schedulePersistAndBroadcast();
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }

    case "close_tab": {
      const tab = await chrome.tabs.get(params.tabId);
      enforceTabIsolation(tab);
      await detachDebugger(params.tabId).catch(() => {});
      await chrome.tabs.remove(params.tabId);
      if (runtimeState.lastControlledTabId === params.tabId) {
        runtimeState.lastControlledTabId = null;
      }
      pushActionLog("done", `已关闭标签页 #${params.tabId}`);
      schedulePersistAndBroadcast();
      return { closedTabId: params.tabId };
    }

    case "detach_debugger": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      const detached = await detachDebugger(tab.id);
      return { tabId: tab.id, detached };
    }

    case "dialog": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      pushActionLog("working", summarizeDomAction("dialog", params));
      const res = await handleDialogAction(tab.id, params);
      recordDomCompletionLog("dialog", params, res);
      schedulePersistAndBroadcast();
      return res;
    }

    case "set_input_files": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      await enforceProtectionGuard(tab, "set_input_files", params);
      const { frameId, localParams } = normalizeFrameParams(params);
      pushActionLog("working", summarizeDomAction("set_input_files", params));
      const res = await handleSetInputFiles(
        tab.id,
        frameId,
        localParams,
        sendToTabContent,
        getHudSnapshot
      );
      recordDomCompletionLog("set_input_files", params, res);
      schedulePersistAndBroadcast();
      return res;
    }

    case "screenshot": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      const { frameId, localParams } = normalizeFrameParams(params);
      const frameOffset = await resolveFrameViewportOffset(tab.id, frameId);
      return captureTabScreenshot(tab, localParams, frameOffset, sendToTabContent, getHudSnapshot);
    }

    case "snapshot": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      pushActionLog("working", summarizeDomAction("snapshot", params));
      const res = await collectMultiFrameSnapshot(tab, params);
      recordDomCompletionLog("snapshot", params, res);
      schedulePersistAndBroadcast();
      return { tabId: tab.id, ...res };
    }

    case "console": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      return handleConsoleTool(tab.id, params);
    }

    case "network": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      return handleNetworkTool(tab.id, params);
    }

    case "evaluate": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      await enforceProtectionGuard(tab, "evaluate", params);
      const { frameId } = normalizeFrameParams(params);
      return handleEvaluateTool(tab.id, frameId, params);
    }

    case "batch": {
      const steps = Array.isArray(params.actions) ? params.actions : [];
      if (steps.length === 0) throw new Error("batch actions list cannot be empty.");
      const stopOnError = params.stopOnError ?? true;
      const defaultTabId = params.tabId;
      const results = [];

      let i = 0;
      while (i < steps.length) {
        const step = steps[i];
        if (!step || !step.action || step.action === "batch") {
          const errMsg = `Invalid batch step at index ${i}`;
          if (stopOnError) throw new Error(errMsg);
          results.push({ index: i, ok: false, error: errMsg });
          i += 1;
          continue;
        }

        const stepParams = { ...(step.params || {}) };
        if (defaultTabId !== undefined && stepParams.tabId === undefined) {
          stepParams.tabId = defaultTabId;
        }

        const { frameId: firstFrameId } = normalizeFrameParams(stepParams);

        // 仅当连续步骤均位于同一 tab 与同一 frameId、非 snapshot 且未开启 trusted 时合并为 dom_batch
        if (
          DOM_ACTIONS.has(step.action) &&
          step.action !== "snapshot" &&
          !stepParams.trusted
        ) {
          const tab = await resolveTab(stepParams.tabId);
          enforceTabIsolation(tab);
          const chunk = [];
          while (i < steps.length) {
            const cur = steps[i];
            if (!cur || !cur.action || !DOM_ACTIONS.has(cur.action) || cur.action === "snapshot") {
              break;
            }
            const curParams = { ...(cur.params || {}) };
            if (defaultTabId !== undefined && curParams.tabId === undefined) {
              curParams.tabId = defaultTabId;
            }
            if (curParams.trusted) break;
            if (curParams.tabId !== undefined && curParams.tabId !== tab.id) break;

            const normalized = normalizeFrameParams(curParams);
            if (normalized.frameId !== firstFrameId) break;

            await enforceProtectionGuard(tab, cur.action, curParams);
            if (
              runtimeState.guardSensitiveActions &&
              (cur.action === "click" || cur.action === "double_click")
            ) {
              normalized.localParams.__sensitiveKeywords = HIGH_RISK_KEYWORDS;
            }
            chunk.push({ index: i, action: cur.action, params: normalized.localParams });
            i += 1;
          }

          if (chunk.length > 0) {
            const firstChunk = chunk[0];
            if (firstChunk.action !== "get_text") {
              pushActionLog(
                chunk.length > 1
                  ? "working"
                  : firstChunk.action === "set_status"
                    ? firstChunk.params.state || "working"
                    : "working",
                chunk.length > 1
                  ? `批量执行 ${chunk.length} 步操作...`
                  : summarizeDomAction(firstChunk.action, firstChunk.params)
              );
            }

            const batchStartTs = Date.now();
            const batchRes = await sendToTabContent(
              tab.id,
              {
                type: "dom_batch",
                steps: chunk,
                stopOnError,
                hudSnapshot: firstFrameId === 0 ? getHudSnapshot() : undefined,
              },
              true,
              firstFrameId
            );

            if (batchRes && batchRes.__error) {
              throw new Error(batchRes.__error);
            }

            const openedTab = await detectOpenedChildTab(tab.id, batchStartTs);
            const chunkResults = Array.isArray(batchRes?.results) ? batchRes.results : [];
            for (let j = 0; j < chunkResults.length; j += 1) {
              const item = chunkResults[j];
              const src = chunk[j];
              if (item.ok) {
                recordDomCompletionLog(src.action, src.params, item.result);
                const payload = { tabId: tab.id, ...item.result };
                if (j === chunkResults.length - 1 && openedTab) {
                  payload.openedTab = openedTab;
                }
                results.push({
                  index: src.index,
                  action: src.action,
                  ok: true,
                  result: payload,
                });
              } else {
                const rawErr = String(item.error || "");
                if (rawErr.startsWith("__SENSITIVE_MATCH__:")) {
                  const kw = rawErr.slice("__SENSITIVE_MATCH__:".length);
                  await triggerSensitivePause(kw);
                }
                if (stopOnError) {
                  schedulePersistAndBroadcast();
                  throw new Error(`Batch failed at step ${src.index} (${src.action}): ${item.error}`);
                }
                results.push({
                  index: src.index,
                  action: src.action,
                  ok: false,
                  error: item.error,
                });
              }
            }
            continue;
          }
        }

        try {
          const res = await handleAction(step.action, stepParams);
          results.push({ index: i, action: step.action, ok: true, result: res });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (stopOnError) {
            schedulePersistAndBroadcast();
            throw new Error(`Batch failed at step ${i} (${step.action}): ${errMsg}`);
          }
          results.push({ index: i, action: step.action, ok: false, error: errMsg });
        }
        i += 1;
      }

      schedulePersistAndBroadcast();
      return { count: results.length, results };
    }

    case "click":
    case "double_click":
    case "hover":
    case "drag":
    case "fill":
    case "select_option":
    case "check":
    case "press_key":
    case "scroll":
    case "wait":
    case "get_text":
    case "set_status": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      await enforceProtectionGuard(tab, action, params);

      const { frameId, localParams } = normalizeFrameParams(params);
      if (
        runtimeState.guardSensitiveActions &&
        (action === "click" || action === "double_click")
      ) {
        localParams.__sensitiveKeywords = HIGH_RISK_KEYWORDS;
      }

      const logState = action === "set_status" ? params.state || "working" : "working";
      if (action !== "get_text") {
        pushActionLog(logState, summarizeDomAction(action, params));
      }

      const actionStartTs = Date.now();
      let result;
      try {
        if (localParams.trusted && (action === "click" || action === "double_click")) {
          const offset = await resolveFrameViewportOffset(tab.id, frameId);
          result = await handleTrustedMouseClick(
            tab.id,
            frameId,
            offset,
            localParams,
            action === "double_click" || Boolean(localParams.doubleClick) || localParams.clickCount === 2,
            sendToTabContent,
            getHudSnapshot
          );
        } else if (localParams.trusted && action === "hover") {
          const offset = await resolveFrameViewportOffset(tab.id, frameId);
          result = await handleTrustedHover(
            tab.id,
            frameId,
            offset,
            localParams,
            sendToTabContent,
            getHudSnapshot
          );
        } else if (localParams.trusted && action === "drag") {
          const offset = await resolveFrameViewportOffset(tab.id, frameId);
          result = await handleTrustedDrag(
            tab.id,
            frameId,
            offset,
            localParams,
            sendToTabContent,
            getHudSnapshot
          );
        } else if (localParams.trusted && action === "press_key") {
          result = await handleTrustedPressKey(
            tab.id,
            frameId,
            localParams,
            sendToTabContent,
            getHudSnapshot
          );
        } else {
          result = await sendToTabContent(
            tab.id,
            {
              type: "dom_action",
              action,
              params: localParams,
              hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
            },
            true,
            frameId
          );
          if (result && result.__error) {
            throw new Error(result.__error);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("__SENSITIVE_MATCH__:")) {
          const kw = msg.slice("__SENSITIVE_MATCH__:".length);
          await triggerSensitivePause(kw);
        }
        throw err;
      }

      const openedTab =
        action === "click" || action === "double_click" || action === "press_key"
          ? await detectOpenedChildTab(tab.id, actionStartTs)
          : null;

      recordDomCompletionLog(action, params, result);
      if (action !== "get_text") {
        schedulePersistAndBroadcast();
      }

      const finalResult = {
        tabId: tab.id,
        ...result,
      };
      if (frameId > 0) finalResult.frameId = frameId;
      if (openedTab) finalResult.openedTab = openedTab;
      return finalResult;
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}
