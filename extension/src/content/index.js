/**
 * 页面内容脚本主入口模块
 *
 * 负责实例化 HUD 控制器、快照采集器与 DOM 动作执行器，
 * 并监听来自后台 Service Worker 的 `hud_state`、`dom_action` 和 `dom_batch` 消息。
 */

import { HudOverlayController } from "./hud.js";
import { SnapshotCollector } from "./snapshot.js";
import { DomActionExecutor } from "./dom-actions.js";

(() => {
  if (window.__AGY_CHROME_BRIDGE_LOADED__) return;
  window.__AGY_CHROME_BRIDGE_LOADED__ = true;

  const hud = new HudOverlayController();
  const snapshot = new SnapshotCollector(hud.host);
  const executor = new DomActionExecutor(hud, snapshot);

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "hud_state") {
      hud.renderState(msg.payload);
      return false;
    }

    if (msg.type === "dom_action") {
      if (msg.hudSnapshot) {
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
      if (msg.hudSnapshot) {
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
  });
})();
