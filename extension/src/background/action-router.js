/**
 * 扩展后台指令主路由器模块
 *
 * 职责说明：
 * 1. 统一分发来自 MCP 后端与桌面托盘的状态查询、联动控制、快照合并与批处理请求。
 * 2. 委托 `tab-guard.js` 执行标签隔离、跨 iframe 偏移与高风险人工确认；委托 `tab-tools-handler.js` 处理标签页工具。
 */

import {
  runtimeState,
  HIGH_RISK_KEYWORDS,
  isInjectableUrl,
  pushActionLog,
  getHudSnapshot,
  persistAndBroadcastState,
  schedulePersistAndBroadcast,
  approveCurrentTabAfterResume,
  clearApprovedProtectedTabs,
  consumeProtectedTabApproval,
  getAuthorizedTabIds,
} from "../storage/state-store.js";
import { detachDebugger, getAttachedTabIds, handleDialogAction } from "./cdp-core.js";
import {
  handleSetInputFiles,
  handleTrustedMouseClick,
  handleTrustedHover,
  handleTrustedDrag,
  handleTrustedPressKey,
} from "./cdp-actions.js";
import { handleConsoleTool, handleNetworkTool, handleEvaluateTool } from "./cdp-inspect.js";
import { getBrowserProfile } from "./browser-info.js";
import { captureTabScreenshot } from "./screenshot.js";
import {
  MUTATING_ACTIONS,
  tabFrameMetaMap,
  tabSnapshotLabels,
  enforceTabIsolation,
  normalizeFrameParams,
  sendToTabContent,
  resolveFrameViewportOffset,
  resolveTab,
  triggerSensitivePause,
  enforceProtectionGuard,
  detectOpenedChildTab,
} from "./tab-guard.js";
import { handleTabToolAction } from "./tab-tools-handler.js";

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

/**
 * 带单帧超时保护的子 frame 快照请求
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
 * @returns {Promise<Record<string, any>>}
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
 * 生成动作开始前的状态栏描述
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
 * 记录动作完成后的简短操作日志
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
 * 处理本地托盘发来的状态查询与联动控制动作
 */
async function handleStatusOrControlAction(action, params) {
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
    setTimeout(() => chrome.runtime.reload(), 60);
    return {
      reloading: true,
      refreshTabs,
      targetTabId: runtimeState.lastControlledTabId,
    };
  }

  return undefined;
}

/**
 * 执行同标签同 frame 的连续 DOM 批量步骤
 */
async function handleBatchAction(params) {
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

    if (DOM_ACTIONS.has(step.action) && step.action !== "snapshot" && !stepParams.trusted) {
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
            results.push({ index: src.index, action: src.action, ok: true, result: payload });
          } else {
            const rawErr = String(item.error || "");
            if (rawErr.startsWith("__SENSITIVE_MATCH__:")) {
              await triggerSensitivePause(rawErr.slice("__SENSITIVE_MATCH__:".length));
            }
            if (stopOnError) {
              schedulePersistAndBroadcast();
              throw new Error(`Batch failed at step ${src.index} (${src.action}): ${item.error}`);
            }
            results.push({ index: src.index, action: src.action, ok: false, error: item.error });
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

/**
 * 统一动作调度主入口
 * @param {string} action 动作名称
 * @param {Record<string, any>} params 动作参数
 * @returns {Promise<Record<string, any>>} 执行结果
 */
export async function handleAction(action, params) {
  const controlRes = await handleStatusOrControlAction(action, params);
  if (controlRes !== undefined) {
    return controlRes;
  }

  if (runtimeState.paused && MUTATING_ACTIONS.has(action)) {
    throw new Error(
      "Chrome 控制已被暂停（人工接管或保护确认中）。请提示用户在状态栏、扩展弹窗或托盘点击「继续」后再试。"
    );
  }

  const tabToolRes = await handleTabToolAction(action, params);
  if (tabToolRes !== undefined) {
    return tabToolRes;
  }

  switch (action) {
    case "detach_debugger": {
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      return { tabId: tab.id, detached: await detachDebugger(tab.id) };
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
      const res = await handleSetInputFiles(tab.id, frameId, localParams, sendToTabContent, getHudSnapshot);
      consumeProtectedTabApproval(tab.id);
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
      const evalRes = await handleEvaluateTool(tab.id, frameId, params);
      consumeProtectedTabApproval(tab.id);
      return evalRes;
    }

    case "batch":
      return handleBatchAction(params);

    default: {
      if (!DOM_ACTIONS.has(action)) {
        throw new Error(`Unknown action: ${action}`);
      }
      const tab = await resolveTab(params.tabId);
      enforceTabIsolation(tab);
      await enforceProtectionGuard(tab, action, params);

      const { frameId, localParams } = normalizeFrameParams(params);
      if (runtimeState.guardSensitiveActions && (action === "click" || action === "double_click")) {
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
          result = await handleTrustedHover(tab.id, frameId, offset, localParams, sendToTabContent, getHudSnapshot);
        } else if (localParams.trusted && action === "drag") {
          const offset = await resolveFrameViewportOffset(tab.id, frameId);
          result = await handleTrustedDrag(tab.id, frameId, offset, localParams, sendToTabContent, getHudSnapshot);
        } else if (localParams.trusted && action === "press_key") {
          result = await handleTrustedPressKey(tab.id, frameId, localParams, sendToTabContent, getHudSnapshot);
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
          await triggerSensitivePause(msg.slice("__SENSITIVE_MATCH__:".length));
        }
        throw err;
      }

      const openedTab =
        action === "click" || action === "double_click" || action === "press_key"
          ? await detectOpenedChildTab(tab.id, actionStartTs)
          : null;

      recordDomCompletionLog(action, params, result);
      if (MUTATING_ACTIONS.has(action) && action !== "wait" && action !== "scroll" && action !== "hover") {
        consumeProtectedTabApproval(tab.id);
      }
      if (action !== "get_text") {
        schedulePersistAndBroadcast();
      }

      const finalResult = { tabId: tab.id, ...result };
      if (frameId > 0) finalResult.frameId = frameId;
      if (openedTab) finalResult.openedTab = openedTab;
      return finalResult;
    }
  }
}
