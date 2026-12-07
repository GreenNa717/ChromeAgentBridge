/**
 * 页面内容脚本主入口模块
 *
 * 职责说明：
 * 1. 仅在顶层页面 (`window.top === window`) 挂载可视化 HUD 与虚拟光标；子 iframe 使用静默空实现。
 * 2. 若旧版扩展重载导致原注入上下文失效，自动清理旧 HUD DOM 并挂载新版脚本，无需手动刷新。
 * 3. 实例化快照采集器与 DOM 动作执行器，并监听 `hud_state`、`dom_action` 与 `dom_batch` 消息。
 */

import { HudOverlayController } from "./hud.js";
import { SnapshotCollector } from "./snapshot.js";
import { DomActionExecutor } from "./dom-actions.js";

/**
 * 为子 iframe 创建轻量无界面的 HUD 空壳，保持与动作执行器接口一致
 * @returns {Record<string, any>} 空 HUD 控制器对象
 */
function createChildFrameHudStub() {
  return {
    host: null,
    lastHudState: null,
    renderState() {},
    moveCursorTo() {},
    highlightElement(el) {
      return el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    },
    async showAnnotations() {},
    clearAnnotations() {},
    async setOverlayHidden() {},
  };
}

(() => {
  if (window.__AGY_CHROME_BRIDGE_LOADED__) {
    let stillAlive = false;
    try {
      stillAlive =
        typeof window.__AGY_CHROME_BRIDGE_PING__ === "function" &&
        window.__AGY_CHROME_BRIDGE_PING__();
    } catch {
      stillAlive = false;
    }
    if (stillAlive) return;
    if (typeof window.__AGY_CHROME_BRIDGE_CLEANUP__ === "function") {
      try {
        window.__AGY_CHROME_BRIDGE_CLEANUP__();
      } catch {
        // 忽略旧上下文清理异常
      }
    }
  }

  // 兜底移除残留的历史 HUD 宿主节点
  document.getElementById("agy-chrome-bridge-host")?.remove();
  document.getElementById("agy-chrome-bridge-offset-style")?.remove();

  window.__AGY_CHROME_BRIDGE_LOADED__ = true;
  window.__AGY_CHROME_BRIDGE_PING__ = () => {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  };

  const isTopFrame = window.top === window;
  const hud = isTopFrame ? new HudOverlayController() : createChildFrameHudStub();
  const snapshot = new SnapshotCollector(hud.host);
  const executor = new DomActionExecutor(hud, snapshot);

  const onMessage = (msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "hud_state") {
      if (isTopFrame) hud.renderState(msg.payload);
      return false;
    }

    if (msg.type === "dom_action") {
      if (isTopFrame && msg.hudSnapshot) {
        hud.renderState(msg.hudSnapshot);
      }
      executor
        .execute(msg.action, msg.params || {})
        .then((result) => sendResponse(result))
        .catch((err) => {
          sendResponse({ __error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    }

    if (msg.type === "dom_batch") {
      if (isTopFrame && msg.hudSnapshot) {
        hud.renderState(msg.hudSnapshot);
      }
      (async () => {
        const steps = Array.isArray(msg.steps) ? msg.steps : [];
        const stopOnError = msg.stopOnError !== false;
        const results = [];
        executor.setBatchMode(true);
        try {
          for (const step of steps) {
            try {
              const result = await executor.execute(step.action, step.params || {});
              results.push({ ok: true, result });
            } catch (err) {
              const error = err instanceof Error ? err.message : String(err);
              results.push({ ok: false, error });
              if (stopOnError) break;
            }
          }
        } finally {
          executor.setBatchMode(false);
        }
        return { results };
      })()
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({ __error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    }

    return false;
  };

  chrome.runtime.onMessage.addListener(onMessage);

    /** 释放扩展注入内容脚本与 HUD 监听器资源 */
  window.__AGY_CHROME_BRIDGE_CLEANUP__ = () => {
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // ignore
    }
    if (typeof hud.destroy === "function") {
      hud.destroy();
    } else {
      hud.host?.remove();
      hud.pageOffsetStyle?.remove();
    }
    window.__AGY_CHROME_BRIDGE_LOADED__ = false;
  };
})();
