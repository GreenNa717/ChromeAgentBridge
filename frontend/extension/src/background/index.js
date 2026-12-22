/**
 * 浏览器扩展 Service Worker 后台主入口模块
 *
 * 职责说明：
 * 1. 引导恢复持久化状态、注册 CDP 生命周期监听与标签追踪，并保持 WebSocket 长连接保活。
 * 2. 通过可扩展消息映射表响应页面 HUD 与弹窗的控制指令（外观自定义、安全护栏、热重载等）。
 */

import {
  normalizeFontScale,
  normalizeHexColor,
  normalizeRadius,
  resolveThemePreset,
} from "../../../../shared/themes.js";
import {
  runtimeState,
  isInjectableUrl,
  loadInitialState,
  pushActionLog,
  getHudSnapshot,
  persistAndBroadcastState,
  parseDomainRules,
  approveCurrentTabAfterResume,
  clearApprovedProtectedTabs,
  authorizeTab,
  revokeTabAuthorization,
  isTabAuthorized,
} from "../storage/state-store.js";
import { initDebuggerLifecycleListeners } from "./cdp-core.js";
import { BridgeWsClient } from "./ws-client.js";
import { handleAction } from "./action-router.js";
import {
  initTabTrackingListeners,
  resolveTab,
  sendToTabContent,
  assignTabToBridgeGroup,
} from "./tab-guard.js";

/** 全局 WebSocket 客户端实例 */
const wsClient = new BridgeWsClient(handleAction);

initDebuggerLifecycleListeners();
initTabTrackingListeners();

/**
 * 扩展内部消息处理映射表（按 msg.type 派发，便于新增前端功能）
 */
const MESSAGE_HANDLERS = {
  /** 获取完整 HUD 与连接状态快照 */
  hud_get_state(_msg, sendResponse, sender) {
    ensureBootstrapped()
      .then(() => {
        const snap = getHudSnapshot();
        if (typeof sender?.tab?.id === "number") {
          snap.currentTabAuthorized = isTabAuthorized(sender.tab.id);
        }
        sendResponse(snap);
      })
      .catch(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 页内 HUD 一键授权或撤销当前页 */
  hud_toggle_tab_auth(_msg, sendResponse, sender) {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== "number") {
      sendResponse(getHudSnapshot());
      return false;
    }
    (async () => {
      if (isTabAuthorized(tabId) && runtimeState.allowedTabsOnly) {
        revokeTabAuthorization(tabId);
        pushActionLog("idle", `已撤销标签页 #${tabId} 授权`);
      } else {
        authorizeTab(tabId);
        if (runtimeState.allowedTabsOnly) await assignTabToBridgeGroup(tabId);
        pushActionLog("idle", `已授权 AI 操控标签页 #${tabId}`);
      }
      await persistAndBroadcastState();
      sendResponse({ ...getHudSnapshot(), currentTabAuthorized: isTabAuthorized(tabId) });
    })();
    return true;
  },

  /** 切换暂停 / 恢复 AI 操控 */
  hud_toggle_pause(_msg, sendResponse) {
    runtimeState.paused = !runtimeState.paused;
    (async () => {
      if (runtimeState.paused) clearApprovedProtectedTabs();
      else await approveCurrentTabAfterResume();
      pushActionLog(
        runtimeState.paused ? "paused" : "idle",
        runtimeState.paused ? "已由用户暂停（人工接管中）" : "已恢复 AI 操控"
      );
      await persistAndBroadcastState();
      sendResponse(getHudSnapshot());
    })();
    return true;
  },

  /** 显示或隐藏页面状态栏 */
  hud_set_visibility(msg, sendResponse) {
    runtimeState.hudVisible = Boolean(msg.visible);
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 设置页面状态栏停靠位置 */
  hud_set_dock(msg, sendResponse) {
    if (["bottom", "top", "right"].includes(msg.dock)) {
      runtimeState.hudDock = msg.dock;
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },

  /** 设置前端外观自定义参数（主题预设、强调色、字号缩放、间距密度、圆角） */
  hud_set_theme(msg, sendResponse) {
    let changed = false;
    if (typeof msg.theme === "string") {
      runtimeState.hudTheme = resolveThemePreset(msg.theme).id;
      changed = true;
    }
    if (typeof msg.accent === "string") {
      runtimeState.hudAccent = normalizeHexColor(msg.accent, runtimeState.hudAccent);
      changed = true;
    }
    if (msg.fontScale !== undefined) {
      runtimeState.hudFontScale = normalizeFontScale(msg.fontScale);
      changed = true;
    }
    if (["compact", "comfortable", "spacious"].includes(msg.density)) {
      runtimeState.hudDensity = msg.density;
      changed = true;
    }
    if (msg.radius !== undefined) {
      runtimeState.hudRadius = normalizeRadius(msg.radius);
      changed = true;
    }
    if (changed) {
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },

  /** 更新受保护域名与高风险确认开关 */
  popup_update_protection(msg, sendResponse) {
    if (typeof msg.domainsText === "string") {
      runtimeState.protectedDomains = parseDomainRules(msg.domainsText);
    }
    if (typeof msg.guardSensitiveActions === "boolean") {
      runtimeState.guardSensitiveActions = msg.guardSensitiveActions;
    }
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 切换标签页白名单隔离模式 */
  popup_set_tab_isolation(msg, sendResponse) {
    runtimeState.allowedTabsOnly = Boolean(msg.allowedTabsOnly);
    pushActionLog("idle", runtimeState.allowedTabsOnly ? "已开启标签页隔离（仅控已授权页）" : "已关闭标签页隔离");
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 授权或撤销当前活跃标签页 */
  popup_toggle_active_tab_auth(_msg, sendResponse) {
    (async () => {
      try {
        const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = activeTabs[0] || (await resolveTab());
        if (tab?.id) {
          if (isTabAuthorized(tab.id) && runtimeState.allowedTabsOnly) {
            revokeTabAuthorization(tab.id);
            pushActionLog("idle", `已取消标签页 #${tab.id} 的 AI 授权`);
          } else {
            authorizeTab(tab.id);
            if (runtimeState.allowedTabsOnly) await assignTabToBridgeGroup(tab.id);
            pushActionLog("idle", `已授权 AI 操控标签页: ${tab.title || tab.id}`);
          }
          await persistAndBroadcastState();
        }
        sendResponse({ ok: true, state: getHudSnapshot(), activeTabId: tab?.id ?? null });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  },

  /** 清空页内操作日志 */
  hud_clear_logs(_msg, sendResponse) {
    runtimeState.actionLog = [];
    runtimeState.hudMessage = runtimeState.connected ? "已清空日志，待命" : "未连接本地 MCP";
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 保存自定义本地 WebSocket 地址并重连 */
  popup_update_ws_url(msg, sendResponse) {
    const nextUrl = String(msg.wsUrl || "").trim();
    if (nextUrl) {
      runtimeState.wsUrl = nextUrl;
      runtimeState.wsUrlCustomized = true;
      persistAndBroadcastState().then(() => {
        wsClient.reconnectNow();
        sendResponse({ ok: true, wsUrl: runtimeState.wsUrl });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  },

  /** 保存手动配对密钥并重连 */
  popup_update_bridge_token(msg, sendResponse) {
    const nextToken = String(msg.token || "").trim();
    runtimeState.bridgeToken = nextToken;
    persistAndBroadcastState().then(() => {
      wsClient.reconnectNow();
      sendResponse({ ok: true, hasBridgeToken: Boolean(nextToken) });
    });
    return true;
  },

  /** 切换自动更新开关 */
  popup_set_auto_update(msg, sendResponse) {
    runtimeState.autoUpdateEnabled = Boolean(msg.enabled);
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 触发扩展温和重载 */
  popup_reload_extension(msg, sendResponse) {
    chrome.storage.local
      .set({
        pendingReloadState: {
          refreshTabs: Boolean(msg?.refreshTabs),
          targetTabId: runtimeState.lastControlledTabId,
          requestedAt: Date.now(),
        },
      })
      .then(() => {
        sendResponse({ ok: true });
        setTimeout(() => chrome.runtime.reload(), 80);
      });
    return true;
  },

  /** 手动立即重连 */
  popup_reconnect(_msg, sendResponse) {
    wsClient.reconnectNow();
    sendResponse({ ok: true });
    return false;
  },

  /** 在当前页演示高亮框与虚拟光标 */
  popup_test_hud(_msg, sendResponse) {
    (async () => {
      try {
        const tab = await resolveTab();
        pushActionLog("working", "测试提示：状态栏、高亮框与虚拟光标工作正常");
        await persistAndBroadcastState();
        const res = await sendToTabContent(
          tab.id,
          { type: "dom_action", action: "test_hud", params: {}, hudSnapshot: getHudSnapshot() },
          true,
          0
        );
        sendResponse(res && res.__error ? { ok: false, error: res.__error } : { ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  const handler = MESSAGE_HANDLERS[msg.type];
  return handler ? handler(msg, sendResponse, sender) : false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepalive") wsClient.ensureConnected();
});

/**
 * 向所有已打开的可注入标签页温和重注最新内容脚本
 * @returns {Promise<number>} 成功注入数量
 */
async function reinjectOpenTabsContentScript() {
  let count = 0;
  try {
    const tabs = await chrome.tabs.query({});
    const snapshot = getHudSnapshot();
    for (const tab of tabs) {
      if (!tab?.id || !isInjectableUrl(tab.url)) continue;
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["dist/content.js"] });
        chrome.tabs
          .sendMessage(
            tab.id,
            { type: "hud_state", payload: { ...snapshot, currentTabAuthorized: isTabAuthorized(tab.id) } },
            { frameId: 0 }
          )
          .catch(() => {});
        count += 1;
      } catch {
        // 忽略受限页面
      }
    }
  } catch {
    // 忽略异常
  }
  return count;
}

/**
 * 重载后恢复标签页状态栏或按需刷新页面
 * @param {{ refreshTabs?: boolean, targetTabId?: number | null, requestedAt?: number }} pending 重载状态
 * @returns {Promise<void>}
 */
async function applyPostReloadTabRefresh(pending) {
  if (!pending || typeof pending.requestedAt !== "number" || Date.now() - pending.requestedAt > 15000) return;
  try {
    if (pending.refreshTabs) {
      const tabIds = new Set();
      for (const t of await chrome.tabs.query({ active: true })) {
        if (t.id && isInjectableUrl(t.url)) tabIds.add(t.id);
      }
      if (typeof pending.targetTabId === "number") {
        const controlled = await chrome.tabs.get(pending.targetTabId).catch(() => null);
        if (controlled?.id && isInjectableUrl(controlled.url)) tabIds.add(controlled.id);
      }
      for (const tabId of tabIds) await chrome.tabs.reload(tabId).catch(() => {});
      pushActionLog("idle", `扩展已自动重载并刷新 ${tabIds.size} 个页面`);
    } else {
      const injected = await reinjectOpenTabsContentScript();
      pushActionLog("idle", `扩展已更新并热恢复 ${injected} 个标签页状态栏`);
    }
    await persistAndBroadcastState();
  } catch {
    // 忽略异常
  }
}

let bootstrapPromise = null;

/**
 * 引导初始化后台状态、保活闹钟并建立连接
 * @returns {Promise<void>}
 */
function ensureBootstrapped() {
  if (bootstrapPromise) return bootstrapPromise;
  bootstrapPromise = (async () => {
    await loadInitialState();
    chrome.alarms.create("keepalive", { periodInMinutes: 1 });
    wsClient.connect();

    const stored = await chrome.storage.local.get(["pendingReloadState"]);
    if (stored.pendingReloadState) {
      await chrome.storage.local.remove("pendingReloadState");
      await applyPostReloadTabRefresh(stored.pendingReloadState);
    } else {
      await reinjectOpenTabsContentScript();
    }
  })();
  return bootstrapPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  bootstrapPromise = null;
  ensureBootstrapped();
});
chrome.runtime.onStartup.addListener(() => {
  bootstrapPromise = null;
  ensureBootstrapped();
});
ensureBootstrapped();
