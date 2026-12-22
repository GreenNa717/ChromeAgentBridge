/**
 * 页面内容脚本主入口模块
 *
 * 职责说明：
 * 1. 仅在顶层窗口挂载可视化 HUD 与虚拟光标；子 iframe 使用静默空壳控制器。
 * 2. 扩展热重载导致旧注入上下文失效时，自动清理新旧历史 HUD DOM 并无感接管。
 * 3. 实例化快照采集器与 DOM 动作执行器，响应 `hud_state`、`dom_action` 与 `dom_batch`。
 */

import { HudOverlayController } from "./hud.js";
import { SnapshotCollector } from "./snapshot.js";
import { DomActionExecutor } from "./dom-actions.js";

/**
 * 为子 iframe 创建无界面的轻量 HUD 空壳，保持与动作执行器接口一致
 * @returns {Record<string, any>}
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
  if (window.__BAB_BRIDGE_LOADED__) {
    let stillAlive = false;
    try {
      stillAlive = typeof window.__BAB_BRIDGE_PING__ === "function" && window.__BAB_BRIDGE_PING__();
    } catch {
      stillAlive = false;
    }
    if (stillAlive) return;
    if (typeof window.__BAB_BRIDGE_CLEANUP__ === "function") {
      try {
        window.__BAB_BRIDGE_CLEANUP__();
      } catch {
        // 忽略旧上下文清理异常
      }
    }
  }

  // 兜底移除新版与历史旧版残留的 HUD 宿主和页面边距样式节点
  for (const id of ["bab-bridge-host", "bab-bridge-offset-style", "cab-bridge-host", "cab-bridge-offset-style"]) {
    document.getElementById(id)?.remove();
  }

  window.__BAB_BRIDGE_LOADED__ = true;
  window.__BAB_BRIDGE_PING__ = () => {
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

  /**
   * 处理后台下发的 HUD 更新、单步 DOM 动作与批量 DOM 动作消息
   */
  const onMessage = (msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "hud_state") {
      if (isTopFrame) hud.renderState(msg.payload);
      return false;
    }

    if (msg.type === "dom_action") {
      if (isTopFrame && msg.hudSnapshot) hud.renderState(msg.hudSnapshot);
      executor
        .execute(msg.action, msg.params || {})
        .then((result) => sendResponse(result))
        .catch((err) => {
          sendResponse({ __error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    }

    if (msg.type === "dom_batch") {
      if (isTopFrame && msg.hudSnapshot) hud.renderState(msg.hudSnapshot);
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

  /** 释放注入脚本的消息监听与 HUD DOM 资源 */
  window.__BAB_BRIDGE_CLEANUP__ = () => {
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // 忽略异常
    }
    if (typeof hud.destroy === "function") {
      hud.destroy();
    } else {
      hud.host?.remove();
      hud.pageOffsetStyle?.remove();
    }
    window.__BAB_BRIDGE_LOADED__ = false;
  };
})();
