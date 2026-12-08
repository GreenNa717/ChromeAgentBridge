/**
 * 标签页生命周期与多标签全文搜索动作处理模块
 *
 * 包含：`list_tabs`、`search_tabs`、`open_tab`、`navigate`、`reload_tab`、`history`、`select_tab`、`close_tab`。
 */

import {
  runtimeState,
  isInjectableUrl,
  pushActionLog,
  schedulePersistAndBroadcast,
  authorizeTab,
  isTabAuthorized,
  consumeProtectedTabApproval,
} from "../storage/state-store.js";
import { detachDebugger } from "./cdp-core.js";
import {
  assignTabToBridgeGroup,
  enforceNavigationUrlProtection,
  enforceTabIsolation,
  resolveTab,
  sendToTabContent,
  waitForTabLoad,
} from "./tab-guard.js";

/**
 * 执行标签页生命周期或检索类指令
 * @param {string} action 动作名
 * @param {Record<string, any>} params 参数
 * @returns {Promise<Record<string, any> | undefined>} 若匹配到标签页动作则返回结果，否则返回 undefined
 */
export async function handleTabToolAction(action, params) {
  switch (action) {
    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      const visibleTabs = runtimeState.allowedTabsOnly
        ? tabs.filter((t) => isTabAuthorized(t.id))
        : tabs;
      return {
        lastControlledTabId: runtimeState.lastControlledTabId,
        allowedTabsOnly: runtimeState.allowedTabsOnly,
        tabs: visibleTabs.map((t) => ({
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

      const rawTabs = await chrome.tabs.query({});
      const allTabs = runtimeState.allowedTabsOnly
        ? rawTabs.filter((t) => isTabAuthorized(t.id))
        : rawTabs;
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
      await enforceNavigationUrlProtection(params.url);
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
      const loaded = await waitForTabLoad(created.id, 15000, params.waitUntil || "load", {
        expectNavigation: false,
      });
      consumeProtectedTabApproval(created.id);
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
      await enforceNavigationUrlProtection(params.url, tab.id);
      pushActionLog("working", `正在跳转: ${params.url}`);
      schedulePersistAndBroadcast(0);
      const previousUrl = tab.url || "";
      await chrome.tabs.update(tab.id, { url: params.url });
      const loaded = await waitForTabLoad(tab.id, 15000, params.waitUntil || "load", {
        expectNavigation: true,
        previousUrl,
      });
      consumeProtectedTabApproval(tab.id);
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
      const loaded = await waitForTabLoad(tab.id, 15000, params.waitUntil || "load", {
        expectNavigation: true,
        previousUrl: tab.url || "",
      });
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
      const previousUrl = tab.url || "";
      if (dir === "forward") {
        await chrome.tabs.goForward(tab.id);
      } else {
        await chrome.tabs.goBack(tab.id);
      }
      const loaded = await waitForTabLoad(tab.id, 8000, "load", {
        expectNavigation: true,
        previousUrl,
      });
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

    default:
      return undefined;
  }
}
