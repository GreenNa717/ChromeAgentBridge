/**
 * 扩展动作路由与批处理调度模块
 *
 * 职责说明：
 * 1. 解析目标标签页（显式 tabId -> 上次受控标签页 -> 当前活跃标签页）。
 * 2. 处理标签页生命周期、截图、调试器卸载与批处理（将同标签页连续 DOM 动作合并为单次 IPC）。
 * 3. 在人工暂停接管状态下拦截所有变更型动作。
 */

import {
  runtimeState,
  isInjectableUrl,
  pushActionLog,
  getHudSnapshot,
  schedulePersistAndBroadcast,
} from "../storage/state-store.js";
import {
  detachDebugger,
  getAttachedTabIds,
  handleTrustedMouseClick,
  handleTrustedDrag,
  handleTrustedPressKey,
} from "./cdp-input.js";
import { captureTabScreenshot } from "./screenshot.js";

/** 可直接下沉到内容脚本执行的纯 DOM 动作集合 */
const DOM_ACTIONS = new Set([
  "snapshot",
  "click",
  "double_click",
  "drag",
  "fill",
  "select_option",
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
  "select_tab",
  "close_tab",
  "click",
  "double_click",
  "drag",
  "fill",
  "select_option",
  "press_key",
  "scroll",
  "wait",
  "batch",
]);

/**
 * 向指定标签页内容脚本发送消息；若尚未注入则自动按需注入 `dist/content.js`
 * @param {number} tabId 目标标签页 ID
 * @param {any} message 消息载荷
 * @param {boolean} [allowInject=true] 是否允许自动补注入
 * @returns {Promise<any>} 内容脚本返回值
 */
export async function sendToTabContent(tabId, message, allowInject = true) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    if (!allowInject) throw err;
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableUrl(tab.url)) {
      throw new Error(`Cannot inspect or control restricted browser page: ${tab.url || "(no url)"}`);
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["dist/content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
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
 * 等待标签页初次加载完成（带最大超时保护）
 * @param {number} tabId 标签页 ID
 * @param {number} [timeoutMs=15000] 超时时间
 * @returns {Promise<chrome.tabs.Tab | { id: number }>}
 */
function waitForTabLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let finished = false;

    const done = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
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

    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);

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
    case "drag":
      return `正在拖拽: ${params.label || params.fromUid || params.fromSelector || "起点"} → ${params.toUid || params.toSelector || "终点"}`;
    case "fill":
      return `正在输入: ${targetDesc}`;
    case "select_option":
      return `正在选择下拉项: ${params.text || params.value}`;
    case "press_key":
      return `正在按键: ${params.modifiers?.length ? `${params.modifiers.join("+")}+` : ""}${params.key}`;
    case "scroll":
      return `正在滚动 (${params.containerUid || params.containerSelector ? "局部容器" : params.direction || "element"})`;
    case "wait":
      return params.text ? `等待文本: ${params.text}` : params.selector ? `等待元素: ${params.selector}` : `等待 ${params.ms}ms`;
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
  } else if (action === "drag") {
    pushActionLog("done", `已完成拖拽: ${result?.from?.label || ""} → ${result?.to?.label || ""}`);
  } else if (action === "fill") {
    pushActionLog("done", `已输入: ${result?.label || targetDesc}`);
  } else if (action === "select_option") {
    pushActionLog("done", `已选择: ${result?.label || params.text || params.value}`);
  } else if (action === "snapshot") {
    pushActionLog("idle", `已扫描页面 (${result?.elements?.length ?? 0} 个元素)`);
  }
}

/**
 * 执行从 MCP 服务端发来的单条扩展指令
 * @param {string} action 指令名称
 * @param {Record<string, any>} params 指令参数
 * @returns {Promise<Record<string, any>>} 执行结果
 */
export async function handleAction(action, params) {
  if (action === "status") {
    const tabs = await chrome.tabs.query({});
    const activeTab = tabs.find((t) => t.active) || null;
    return {
      paused: runtimeState.paused,
      hudVisible: runtimeState.hudVisible,
      hudDock: runtimeState.hudDock,
      hudTheme: runtimeState.hudTheme,
      hudAccent: runtimeState.hudAccent,
      hudState: runtimeState.hudState,
      hudMessage: runtimeState.hudMessage,
      lastControlledTabId: runtimeState.lastControlledTabId,
      debuggerAttachedTabs: getAttachedTabIds(),
      tabCount: tabs.length,
      activeTab: activeTab
        ? { tabId: activeTab.id, title: activeTab.title, url: activeTab.url }
        : null,
    };
  }

  if (runtimeState.paused && MUTATING_ACTIONS.has(action)) {
    throw new Error(
      "Chrome 控制已被用户在状态栏暂停（人工接管中）。请提示用户在状态栏或扩展弹窗点击「继续」后再试。"
    );
  }

  switch (action) {
    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      return {
        lastControlledTabId: runtimeState.lastControlledTabId,
        tabs: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          active: t.active,
          title: t.title,
          url: t.url,
        })),
      };
    }

    case "open_tab": {
      pushActionLog("working", `正在打开新标签页: ${params.url}`);
      schedulePersistAndBroadcast(0);
      const created = await chrome.tabs.create({
        url: params.url,
        active: params.active ?? true,
      });
      runtimeState.lastControlledTabId = created.id;
      const loaded = await waitForTabLoad(created.id);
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
      pushActionLog("working", `正在跳转: ${params.url}`);
      schedulePersistAndBroadcast(0);
      await chrome.tabs.update(tab.id, { url: params.url });
      const loaded = await waitForTabLoad(tab.id);
      pushActionLog("done", `已加载: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "select_tab": {
      const tab = await chrome.tabs.get(params.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      runtimeState.lastControlledTabId = tab.id;
      pushActionLog("working", `切换到标签页: ${tab.title || tab.url}`);
      schedulePersistAndBroadcast();
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }

    case "close_tab": {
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
      const detached = await detachDebugger(tab.id);
      return { tabId: tab.id, detached };
    }

    case "screenshot": {
      const tab = await resolveTab(params.tabId);
      return captureTabScreenshot(tab, params, sendToTabContent, getHudSnapshot);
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

        // 将连续同标签页的纯 DOM 动作合并为一次 dom_batch 通信
        if (DOM_ACTIONS.has(step.action) && !stepParams.trusted) {
          const tab = await resolveTab(stepParams.tabId);
          const chunk = [];
          while (i < steps.length) {
            const cur = steps[i];
            if (!cur || !cur.action || !DOM_ACTIONS.has(cur.action)) break;
            const curParams = { ...(cur.params || {}) };
            if (defaultTabId !== undefined && curParams.tabId === undefined) {
              curParams.tabId = defaultTabId;
            }
            if (curParams.trusted) break;
            if (curParams.tabId !== undefined && curParams.tabId !== tab.id) break;
            chunk.push({ index: i, action: cur.action, params: curParams });
            i += 1;
          }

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

          const batchRes = await sendToTabContent(tab.id, {
            type: "dom_batch",
            steps: chunk,
            stopOnError,
            hudSnapshot: getHudSnapshot(),
          });

          if (batchRes && batchRes.__error) {
            throw new Error(batchRes.__error);
          }

          const chunkResults = Array.isArray(batchRes?.results) ? batchRes.results : [];
          for (let j = 0; j < chunkResults.length; j += 1) {
            const item = chunkResults[j];
            const src = chunk[j];
            if (item.ok) {
              recordDomCompletionLog(src.action, src.params, item.result);
              results.push({
                index: src.index,
                action: src.action,
                ok: true,
                result: { tabId: tab.id, ...item.result },
              });
            } else {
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

    case "snapshot":
    case "click":
    case "double_click":
    case "drag":
    case "fill":
    case "select_option":
    case "press_key":
    case "scroll":
    case "wait":
    case "get_text":
    case "set_status": {
      const tab = await resolveTab(params.tabId);
      const logState = action === "set_status" ? params.state || "working" : "working";
      if (action !== "get_text") {
        pushActionLog(logState, summarizeDomAction(action, params));
      }

      let result;
      if (params.trusted && (action === "click" || action === "double_click")) {
        result = await handleTrustedMouseClick(
          tab.id,
          params,
          action === "double_click" || Boolean(params.doubleClick) || params.clickCount === 2,
          sendToTabContent,
          getHudSnapshot
        );
      } else if (params.trusted && action === "drag") {
        result = await handleTrustedDrag(tab.id, params, sendToTabContent, getHudSnapshot);
      } else if (params.trusted && action === "press_key") {
        result = await handleTrustedPressKey(tab.id, params, sendToTabContent, getHudSnapshot);
      } else {
        result = await sendToTabContent(tab.id, {
          type: "dom_action",
          action,
          params,
          hudSnapshot: getHudSnapshot(),
        });
        if (result && result.__error) {
          throw new Error(result.__error);
        }
      }

      recordDomCompletionLog(action, params, result);
      if (action !== "get_text") {
        schedulePersistAndBroadcast();
      }

      return {
        tabId: tab.id,
        ...result,
      };
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}
