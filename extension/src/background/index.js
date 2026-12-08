/**
 * Chrome 扩展 Service Worker 后台入口模块
 *
 * 负责初始化存储状态、调试器生命周期、新标签追踪、WebSocket 长连接保活，
 * 并统一响应来自页面 HUD 与扩展弹窗的控制消息（含域名保护与敏感操作拦截配置）。
 */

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
 * 扩展内部消息处理映射表（按消息 type 路由，方便扩展新控制指令）
 * @type {Record<string, (msg: any, sendResponse: (res: any) => void) => boolean>}
 */
const MESSAGE_HANDLERS = {
  /** 获取当前 HUD 与连接状态快照 */
  hud_get_state(_msg, sendResponse, sender) {
    const snap = getHudSnapshot();
    if (typeof sender?.tab?.id === "number") {
      snap.currentTabAuthorized = isTabAuthorized(sender.tab.id);
    }
    sendResponse(snap);
    return false;
  },

  /** 在页内 HUD 一键授权或撤销当前标签页 */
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
        if (runtimeState.allowedTabsOnly) {
          await assignTabToBridgeGroup(tabId);
        }
        pushActionLog("idle", `已授权 AI 操控标签页 #${tabId}`);
      }
      await persistAndBroadcastState();
      sendResponse({ ...getHudSnapshot(), currentTabAuthorized: isTabAuthorized(tabId) });
    })();
    return true;
  },

  /** 切换人工暂停 / 恢复接管状态（恢复时自动放行当前标签页域名） */
  hud_toggle_pause(_msg, sendResponse) {
    runtimeState.paused = !runtimeState.paused;
    (async () => {
      if (runtimeState.paused) {
        clearApprovedProtectedTabs();
      } else {
        await approveCurrentTabAfterResume();
      }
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

  /** 设置页面状态栏停靠方位（bottom / top / right） */
  hud_set_dock(msg, sendResponse) {
    const dock = msg.dock;
    if (dock === "bottom" || dock === "top" || dock === "right") {
      runtimeState.hudDock = dock;
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },

  /** 设置前端主题（dark / light）与自定义强调色 */
  hud_set_theme(msg, sendResponse) {
    let changed = false;
    if (msg.theme === "dark" || msg.theme === "light") {
      runtimeState.hudTheme = msg.theme;
      changed = true;
    }
    if (typeof msg.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(msg.accent)) {
      runtimeState.hudAccent = msg.accent;
      changed = true;
    }
    if (changed) {
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },

  /** 更新受保护域名规则与高风险操作确认开关 */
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

  /** 切换标签页白名单隔离模式（开启后仅控 AI 新建或用户显式授权的标签页） */
  popup_set_tab_isolation(msg, sendResponse) {
    runtimeState.allowedTabsOnly = Boolean(msg.allowedTabsOnly);
    pushActionLog(
      "idle",
      runtimeState.allowedTabsOnly ? "已开启标签页隔离（仅控已授权页）" : "已关闭标签页隔离"
    );
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 授权或撤销当前活跃标签页的 AI 控制权限，并归入 ChromeBridge 分组 */
  popup_toggle_active_tab_auth(_msg, sendResponse) {
    (async () => {
      try {
        const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        const tab = activeTabs[0] || (await resolveTab());
        if (tab?.id) {
          const already = isTabAuthorized(tab.id);
          if (already && runtimeState.allowedTabsOnly) {
            revokeTabAuthorization(tab.id);
            pushActionLog("idle", `已取消标签页 #${tab.id} 的 AI 授权`);
          } else {
            authorizeTab(tab.id);
            if (runtimeState.allowedTabsOnly) {
              await assignTabToBridgeGroup(tab.id);
            }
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

  /** 清空历史操作时间线日志 */
  hud_clear_logs(_msg, sendResponse) {
    runtimeState.actionLog = [];
    runtimeState.hudMessage = runtimeState.connected ? "已清空日志，待命" : "未连接本地 MCP";
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },

  /** 更新 WebSocket 地址并立即重连 */
  popup_update_ws_url(msg, sendResponse) {
    const nextUrl = String(msg.wsUrl || "").trim();
    if (nextUrl) {
      runtimeState.wsUrl = nextUrl;
      persistAndBroadcastState().then(() => {
        wsClient.reconnectNow();
        sendResponse({ ok: true, wsUrl: runtimeState.wsUrl });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  },

  /** 保存本机配对鉴权 Token 到扩展运行时存储并重连 */
  popup_update_bridge_token(msg, sendResponse) {
    const nextToken = String(msg.token || "").trim();
    runtimeState.bridgeToken = nextToken;
    persistAndBroadcastState().then(() => {
      wsClient.reconnectNow();
      sendResponse({ ok: true, hasBridgeToken: Boolean(nextToken) });
    });
    return true;
  },

  /** 触发当前扩展热重载（用于更新构建完成后的平滑切换） */
  popup_reload_extension(_msg, sendResponse) {
    chrome.storage.local
      .set({
        pendingReloadState: {
          refreshTabs: true,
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

  /** 手动触发重连 */
  popup_reconnect(_msg, sendResponse) {
    wsClient.reconnectNow();
    sendResponse({ ok: true });
    return false;
  },

  /** 在当前活跃页面触发一次高亮框与虚拟光标测试 */
  popup_test_hud(_msg, sendResponse) {
    (async () => {
      try {
        const tab = await resolveTab();
        pushActionLog("working", "测试提示：状态栏、高亮框与虚拟光标工作正常");
        await persistAndBroadcastState();
        const res = await sendToTabContent(
          tab.id,
          {
            type: "dom_action",
            action: "test_hud",
            params: {},
            hudSnapshot: getHudSnapshot(),
          },
          true,
          0
        );
        if (res && res.__error) {
          sendResponse({ ok: false, error: res.__error });
        } else {
          sendResponse({ ok: true });
        }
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
  if (alarm.name === "keepalive") {
    wsClient.ensureConnected();
  }
});

/**
 * 扩展重载后自动刷新当前活跃或最近受控的标签页，并热替换注入最新内容脚本
 * @param {{ refreshTabs?: boolean, targetTabId?: number | null, requestedAt?: number }} pending 重载标记对象
 * @returns {Promise<void>}
 */
async function applyPostReloadTabRefresh(pending) {
  if (!pending || typeof pending.requestedAt !== "number") return;
  if (Date.now() - pending.requestedAt > 15000) return;
  if (!pending.refreshTabs) return;

  try {
    const tabIdsToReload = new Set();
    const activeTabs = await chrome.tabs.query({ active: true });
    for (const t of activeTabs) {
      if (t.id && isInjectableUrl(t.url)) {
        tabIdsToReload.add(t.id);
      }
    }
    if (typeof pending.targetTabId === "number") {
      try {
        const controlled = await chrome.tabs.get(pending.targetTabId);
        if (controlled?.id && isInjectableUrl(controlled.url)) {
          tabIdsToReload.add(controlled.id);
        }
      } catch {
        // 忽略已关闭标签页
      }
    }

    for (const tabId of tabIdsToReload) {
      await chrome.tabs.reload(tabId).catch(() => {});
    }

    pushActionLog("idle", `扩展已自动重载并刷新 ${tabIdsToReload.size} 个页面`);
    await persistAndBroadcastState();
  } catch {
    // 忽略标签刷新异常
  }
}

/**
 * 引导初始化后台状态并启动保活定时器和 WebSocket 连接
 * @returns {Promise<void>}
 */
async function bootstrapBackground() {
  await loadInitialState();
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  wsClient.connect();

  const stored = await chrome.storage.local.get(["pendingReloadState"]);
  if (stored.pendingReloadState) {
    await chrome.storage.local.remove("pendingReloadState");
    await applyPostReloadTabRefresh(stored.pendingReloadState);
  }
}

chrome.runtime.onInstalled.addListener(bootstrapBackground);
chrome.runtime.onStartup.addListener(bootstrapBackground);
bootstrapBackground();
