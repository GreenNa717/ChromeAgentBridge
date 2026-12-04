(() => {
  if (window.__AGY_CHROME_BRIDGE_LOADED__) return;
  window.__AGY_CHROME_BRIDGE_LOADED__ = true;

  const uidRegistry = new Map();
  const BAR_HEIGHT = 38;
  const SIDEBAR_WIDTH = 280;
  const CURSOR_POS_KEY = "__agy_bridge_cursor_pos__";

  let highlightTimer = null;
  let logsDrawerOpen = false;
  let currentDock = "bottom";
  let lastHudState = null;
  let inBatchMode = false;

  const host = document.createElement("div");
  host.id = "agy-chrome-bridge-host";
  host.style.cssText =
    "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";

  const pageOffsetStyle = document.createElement("style");
  pageOffsetStyle.id = "agy-chrome-bridge-offset-style";

  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      }
      * { box-sizing: border-box; }

      #agy-highlight {
        position: fixed;
        pointer-events: none;
        border: 2px solid #8b5cf6;
        border-radius: 8px;
        background: rgba(139, 92, 246, 0.14);
        box-shadow: 0 0 0 4px rgba(139, 92, 246, 0.22), 0 0 22px rgba(139, 92, 246, 0.45);
        opacity: 0;
        transition: opacity 150ms ease, top 100ms ease, left 100ms ease, width 100ms ease, height 100ms ease;
      }
      #agy-highlight.visible { opacity: 1; }

      #agy-highlight-badge {
        position: absolute;
        left: 0;
        top: -26px;
        background: linear-gradient(135deg, #6d28d9, #2563eb);
        color: #ffffff;
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        padding: 5px 8px;
        border-radius: 6px;
        white-space: nowrap;
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
      }

      /* Persistent virtual cursor */
      #agy-cursor {
        position: fixed;
        top: 0;
        left: 0;
        pointer-events: none;
        opacity: 0;
        transform: translate3d(120px, 120px, 0);
        transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
        filter: drop-shadow(0 3px 8px rgba(37, 99, 235, 0.55));
        display: flex;
        align-items: flex-start;
        gap: 4px;
      }
      #agy-cursor.dragging {
        transition: none;
      }
      #agy-cursor.visible { opacity: 1; }
      #agy-cursor.paused { opacity: 0.72; filter: drop-shadow(0 2px 6px rgba(245, 158, 11, 0.6)); }

      #agy-cursor-tag {
        margin-top: 14px;
        padding: 2px 6px;
        border-radius: 5px;
        background: rgba(15, 23, 42, 0.88);
        border: 1px solid rgba(139, 92, 246, 0.55);
        color: #e2e8f0;
        font-size: 10px;
        font-weight: 600;
        white-space: nowrap;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #agy-cursor.paused #agy-cursor-tag {
        border-color: rgba(245, 158, 11, 0.75);
        color: #fde68a;
      }

      #agy-ripple {
        position: fixed;
        width: 14px;
        height: 14px;
        margin-left: -7px;
        margin-top: -7px;
        border-radius: 999px;
        border: 2px solid #a78bfa;
        background: rgba(139, 92, 246, 0.25);
        pointer-events: none;
        opacity: 0;
        transform: scale(0.4);
      }
      #agy-ripple.animate {
        animation: agyRipple 420ms ease-out forwards;
      }
      @keyframes agyRipple {
        0% { opacity: 0.95; transform: scale(0.4); }
        100% { opacity: 0; transform: scale(2.8); }
      }

      /* Docked Status Bar / Sidebar */
      #agy-hud {
        position: fixed;
        pointer-events: auto;
        background: rgba(15, 23, 42, 0.95);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        color: #f8fafc;
        font-size: 12px;
        display: flex;
        z-index: 2147483647;
        box-shadow: 0 0 20px rgba(2, 6, 23, 0.45);
      }
      #agy-hud.hidden {
        display: none;
      }

      #agy-hud.dock-bottom {
        left: 0;
        right: 0;
        bottom: 0;
        height: ${BAR_HEIGHT}px;
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        padding: 0 12px;
        border-top: 1px solid rgba(148, 163, 184, 0.28);
      }

      #agy-hud.dock-top {
        left: 0;
        right: 0;
        top: 0;
        height: ${BAR_HEIGHT}px;
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        padding: 0 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.28);
      }

      #agy-hud.dock-right {
        top: 0;
        right: 0;
        bottom: 0;
        width: ${SIDEBAR_WIDTH}px;
        flex-direction: column;
        align-items: stretch;
        border-left: 1px solid rgba(148, 163, 184, 0.28);
      }

      #agy-hud-main {
        display: flex;
        align-items: center;
        gap: 10px;
        min-width: 0;
        flex: 1;
      }
      #agy-hud.dock-right #agy-hud-main {
        flex-direction: column;
        align-items: stretch;
        flex: 0 0 auto;
        padding: 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.18);
        gap: 8px;
      }

      .agy-title-wrap {
        display: flex;
        align-items: center;
        gap: 7px;
        font-weight: 600;
        font-size: 12px;
        color: #f1f5f9;
        flex-shrink: 0;
      }

      .agy-dot {
        width: 9px;
        height: 9px;
        border-radius: 999px;
        background: #64748b;
        flex-shrink: 0;
      }
      .agy-dot.idle { background: #22c55e; box-shadow: 0 0 8px rgba(34, 197, 94, 0.65); }
      .agy-dot.working, .agy-dot.thinking { background: #8b5cf6; box-shadow: 0 0 10px rgba(139, 92, 246, 0.8); animation: agyPulse 1.1s infinite; }
      .agy-dot.done { background: #38bdf8; }
      .agy-dot.paused { background: #f59e0b; box-shadow: 0 0 8px rgba(245, 158, 11, 0.7); }
      .agy-dot.error { background: #ef4444; }
      .agy-dot.offline { background: #64748b; }

      @keyframes agyPulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.25); opacity: 0.7; }
      }

      #agy-current-msg {
        font-size: 12px;
        color: #cbd5e1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        min-width: 0;
      }
      #agy-hud.dock-right #agy-current-msg {
        white-space: normal;
        word-break: break-word;
        line-height: 1.45;
      }

      .agy-actions {
        display: flex;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
      }
      #agy-hud.dock-right .agy-actions {
        padding: 8px 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        flex-wrap: wrap;
      }

      .agy-btn {
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(51, 65, 85, 0.7);
        color: #e2e8f0;
        font-size: 11px;
        padding: 4px 8px;
        border-radius: 6px;
        cursor: pointer;
        line-height: 1.2;
        white-space: nowrap;
      }
      .agy-btn:hover { background: rgba(71, 85, 105, 0.95); }
      .agy-btn.pause { background: rgba(217, 119, 6, 0.25); border-color: rgba(245, 158, 11, 0.5); color: #fde68a; }
      .agy-btn.resume { background: rgba(22, 163, 74, 0.28); border-color: rgba(34, 197, 94, 0.55); color: #bbf7d0; }

      #agy-log-panel {
        display: none;
        flex-direction: column;
        gap: 5px;
        padding: 10px 12px;
        overflow-y: auto;
      }
      #agy-hud.dock-right #agy-log-panel {
        display: flex;
        flex: 1;
      }
      #agy-hud.dock-bottom #agy-log-panel.open {
        display: flex;
        position: fixed;
        right: 12px;
        bottom: ${BAR_HEIGHT + 6}px;
        width: 380px;
        max-height: 240px;
        background: rgba(15, 23, 42, 0.96);
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 10px;
        box-shadow: 0 12px 30px rgba(2, 6, 23, 0.55);
      }
      #agy-hud.dock-top #agy-log-panel.open {
        display: flex;
        position: fixed;
        right: 12px;
        top: ${BAR_HEIGHT + 6}px;
        width: 380px;
        max-height: 240px;
        background: rgba(15, 23, 42, 0.96);
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 10px;
        box-shadow: 0 12px 30px rgba(2, 6, 23, 0.55);
      }

      .agy-log-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-size: 11px;
        color: #94a3b8;
        margin-bottom: 4px;
      }

      .agy-log-item {
        display: flex;
        gap: 7px;
        font-size: 11px;
        line-height: 1.4;
        color: #cbd5e1;
      }
      .agy-log-ts {
        color: #64748b;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        flex-shrink: 0;
      }
      .agy-log-text {
        word-break: break-word;
      }
    </style>

    <div id="agy-highlight">
      <div id="agy-highlight-badge">AGY</div>
    </div>

    <div id="agy-cursor">
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none">
        <path d="M4 2L20 11.5L12.6 13.7L9.5 21L4 2Z" fill="#7c3aed" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <div id="agy-cursor-tag">Gemini</div>
    </div>

    <div id="agy-ripple"></div>

    <div id="agy-hud" class="dock-bottom">
      <div id="agy-hud-main">
        <div class="agy-title-wrap">
          <span id="agy-dot" class="agy-dot offline"></span>
          <span id="agy-title-text">Gemini · 未连接</span>
        </div>
        <div id="agy-current-msg">等待连接本地 MCP 服务...</div>
      </div>

      <div class="agy-actions">
        <button id="agy-dock-btn" class="agy-btn" title="切换停靠位置（底部 / 顶部 / 右侧）">⬇ 底部</button>
        <button id="agy-logs-btn" class="agy-btn" title="展开/收起操作日志">📜 日志</button>
        <button id="agy-pause-btn" class="agy-btn pause" title="暂停/恢复 Gemini 操控">⏸ 暂停</button>
        <button id="agy-hide-btn" class="agy-btn" title="隐藏状态栏（可在扩展图标重新打开）">✕</button>
      </div>

      <div id="agy-log-panel">
        <div class="agy-log-header">
          <span>操作时间线</span>
          <button id="agy-clear-btn" class="agy-btn" style="padding:2px 6px;font-size:10px;">清空</button>
        </div>
        <div id="agy-log-list"></div>
      </div>
    </div>
  `;

  function mountHost() {
    const head = document.head || document.documentElement;
    if (head && !pageOffsetStyle.isConnected) {
      head.appendChild(pageOffsetStyle);
    }
    const parent = document.documentElement || document.body;
    if (parent && !host.isConnected) {
      parent.appendChild(host);
    }
  }
  mountHost();

  const highlightEl = shadow.getElementById("agy-highlight");
  const highlightBadgeEl = shadow.getElementById("agy-highlight-badge");
  const cursorEl = shadow.getElementById("agy-cursor");
  const cursorTagEl = shadow.getElementById("agy-cursor-tag");
  const rippleEl = shadow.getElementById("agy-ripple");
  const hudEl = shadow.getElementById("agy-hud");
  const dotEl = shadow.getElementById("agy-dot");
  const titleTextEl = shadow.getElementById("agy-title-text");
  const currentMsgEl = shadow.getElementById("agy-current-msg");
  const dockBtnEl = shadow.getElementById("agy-dock-btn");
  const logsBtnEl = shadow.getElementById("agy-logs-btn");
  const pauseBtnEl = shadow.getElementById("agy-pause-btn");
  const hideBtnEl = shadow.getElementById("agy-hide-btn");
  const logPanelEl = shadow.getElementById("agy-log-panel");
  const logListEl = shadow.getElementById("agy-log-list");
  const clearBtnEl = shadow.getElementById("agy-clear-btn");

  function applyPageOffset(visible, dock) {
    if (!visible) {
      pageOffsetStyle.textContent = "";
      return;
    }
    if (dock === "top") {
      pageOffsetStyle.textContent = `html { padding-top: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
    } else if (dock === "right") {
      pageOffsetStyle.textContent = `html { padding-right: ${SIDEBAR_WIDTH}px !important; box-sizing: border-box !important; }`;
    } else {
      pageOffsetStyle.textContent = `html { padding-bottom: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
    }
  }

  function restoreCursorPosition() {
    let x = 120;
    let y = 120;
    try {
      const saved = sessionStorage.getItem(CURSOR_POS_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (typeof parsed.x === "number" && typeof parsed.y === "number") {
          x = Math.max(8, Math.min(window.innerWidth - 40, parsed.x));
          y = Math.max(8, Math.min(window.innerHeight - 40, parsed.y));
        }
      }
    } catch {
      // ignore storage errors
    }
    cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  function saveCursorPosition(x, y) {
    try {
      sessionStorage.setItem(CURSOR_POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
    } catch {
      // ignore
    }
  }

  restoreCursorPosition();

  function renderHudState(state) {
    if (!state) return;
    lastHudState = { ...state };
    mountHost();

    const visible = state.hudVisible !== false;
    currentDock = state.hudDock === "top" || state.hudDock === "right" ? state.hudDock : "bottom";

    hudEl.classList.toggle("hidden", !visible);
    hudEl.classList.remove("dock-bottom", "dock-top", "dock-right");
    hudEl.classList.add(`dock-${currentDock}`);
    applyPageOffset(visible, currentDock);

    const dockLabels = { bottom: "⬇ 底部", top: "⬆ 顶部", right: "➡ 右侧" };
    dockBtnEl.textContent = dockLabels[currentDock];
    logsBtnEl.style.display = currentDock === "right" ? "none" : "inline-block";

    let dotClass = "offline";
    let statusLabel = "未连接";
    if (state.paused) {
      dotClass = "paused";
      statusLabel = "已暂停";
    } else if (!state.connected) {
      dotClass = "offline";
      statusLabel = "未连接";
    } else if (state.hudState === "working" || state.hudState === "thinking") {
      dotClass = state.hudState;
      statusLabel = "操控中";
    } else if (state.hudState === "waiting_user") {
      dotClass = "paused";
      statusLabel = "等待人工";
    } else if (state.hudState === "error") {
      dotClass = "error";
      statusLabel = "异常";
    } else {
      dotClass = "idle";
      statusLabel = "已连接";
    }

    dotEl.className = `agy-dot ${dotClass}`;
    titleTextEl.textContent = `Gemini · ${statusLabel}`;

    const showCursor = Boolean(state.connected) && visible;
    cursorEl.classList.toggle("visible", showCursor);
    cursorEl.classList.toggle("paused", Boolean(state.paused));
    if (state.paused) {
      cursorTagEl.textContent = "已暂停";
    } else if (state.hudState === "working" || state.hudState === "thinking") {
      cursorTagEl.textContent = (state.hudMessage || "操控中").slice(0, 24);
    } else {
      cursorTagEl.textContent = "Gemini 待命";
    }

    if (state.paused) {
      pauseBtnEl.textContent = "▶ 继续";
      pauseBtnEl.className = "agy-btn resume";
    } else {
      pauseBtnEl.textContent = "⏸ 暂停";
      pauseBtnEl.className = "agy-btn pause";
    }

    currentMsgEl.textContent = state.hudMessage || "待命中";
    currentMsgEl.title = state.hudMessage || "";

    const logs = Array.isArray(state.actionLog) ? state.actionLog.slice(0, 12) : [];
    logListEl.innerHTML = "";
    if (logs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "agy-log-item";
      empty.textContent = "暂无操作记录";
      logListEl.appendChild(empty);
      return;
    }
    for (const item of logs) {
      const row = document.createElement("div");
      row.className = "agy-log-item";
      const tsSpan = document.createElement("span");
      tsSpan.className = "agy-log-ts";
      tsSpan.textContent = item.ts || "";
      const textSpan = document.createElement("span");
      textSpan.className = "agy-log-text";
      textSpan.textContent = item.text || "";
      row.appendChild(tsSpan);
      row.appendChild(textSpan);
      logListEl.appendChild(row);
    }
  }

  dockBtnEl.addEventListener("click", () => {
    const order = ["bottom", "top", "right"];
    const nextDock = order[(order.indexOf(currentDock) + 1) % order.length];
    logsDrawerOpen = false;
    logPanelEl.classList.remove("open");
    chrome.runtime.sendMessage({ type: "hud_set_dock", dock: nextDock }, renderHudState);
  });

  logsBtnEl.addEventListener("click", () => {
    logsDrawerOpen = !logsDrawerOpen;
    logPanelEl.classList.toggle("open", logsDrawerOpen);
  });

  pauseBtnEl.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "hud_toggle_pause" }, renderHudState);
  });

  hideBtnEl.addEventListener("click", () => {
    logsDrawerOpen = false;
    logPanelEl.classList.remove("open");
    chrome.runtime.sendMessage({ type: "hud_set_visibility", visible: false }, renderHudState);
  });

  clearBtnEl.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "hud_clear_logs" }, renderHudState);
  });

  chrome.runtime.sendMessage({ type: "hud_get_state" }, (state) => {
    if (!chrome.runtime.lastError && state) {
      renderHudState(state);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!lastHudState) {
      chrome.runtime.sendMessage({ type: "hud_get_state" }, (state) => {
        if (!chrome.runtime.lastError && state) renderHudState(state);
      });
      return;
    }
    const keys = ["connected", "paused", "hudVisible", "hudDock", "hudState", "hudMessage", "actionLog"];
    let dirty = false;
    const next = { ...lastHudState };
    for (const k of keys) {
      if (changes[k] && "newValue" in changes[k]) {
        next[k] = changes[k].newValue;
        dirty = true;
      }
    }
    if (dirty) renderHudState(next);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      chrome.runtime.sendMessage({ type: "hud_get_state" }, (state) => {
        if (!chrome.runtime.lastError && state) renderHudState(state);
      });
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function moveCursorTo(x, y, tagText, immediate = false) {
    mountHost();
    cursorEl.classList.toggle("dragging", immediate);
    cursorEl.classList.add("visible");
    cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    if (tagText) {
      cursorTagEl.textContent = tagText.slice(0, 26);
    }
    saveCursorPosition(x, y);
  }

  function playRippleAt(x, y) {
    rippleEl.style.left = `${Math.round(x)}px`;
    rippleEl.style.top = `${Math.round(y)}px`;
    rippleEl.classList.remove("animate");
    void rippleEl.offsetWidth;
    rippleEl.classList.add("animate");
  }

  function highlightElement(el, badgeText, durationMs = 2000) {
    if (!el || !el.getBoundingClientRect) return null;
    mountHost();
    const rect = el.getBoundingClientRect();
    const pad = 3;
    highlightEl.style.left = `${Math.max(0, rect.left - pad)}px`;
    highlightEl.style.top = `${Math.max(0, rect.top - pad)}px`;
    highlightEl.style.width = `${Math.max(12, rect.width + pad * 2)}px`;
    highlightEl.style.height = `${Math.max(12, rect.height + pad * 2)}px`;

    highlightBadgeEl.textContent = badgeText || el.tagName.toLowerCase();
    if (rect.top < 36) {
      highlightBadgeEl.style.top = `${rect.height + pad * 2 + 4}px`;
    } else {
      highlightBadgeEl.style.top = "-26px";
    }

    highlightEl.classList.add("visible");
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightEl.classList.remove("visible");
    }, durationMs);

    return rect;
  }

  function getVisibleRect(el) {
    if (!el || !(el instanceof Element)) return null;
    if (host.contains(el) || el === host) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return null;
    }
    return { rect, style };
  }

  function isElementVisible(el) {
    return Boolean(getVisibleRect(el));
  }

  function getElementLabel(el) {
    if (!el) return "element";
    const aria = el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "";
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const placeholder = el.getAttribute?.("placeholder") || "";
    const value = typeof el.value === "string" ? el.value : "";
    return (aria || text || placeholder || value || el.tagName?.toLowerCase() || "element").slice(0, 80);
  }

  function resolveTarget({ uid, selector }) {
    if (uid) {
      const el = uidRegistry.get(uid);
      if (el && el.isConnected) return el;
      throw new Error(`Element uid "${uid}" is no longer on the page. Run chrome_snapshot again.`);
    }
    if (selector) {
      const el = document.querySelector(selector);
      if (el) return el;
      throw new Error(`No element matched selector: ${selector}`);
    }
    throw new Error("Missing uid or selector.");
  }

  function isInViewport(rect) {
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.top >= 0 &&
      rect.left >= 0 &&
      rect.bottom <= window.innerHeight &&
      rect.right <= window.innerWidth
    );
  }

  async function ensureInViewport(el) {
    const rect = el.getBoundingClientRect();
    if (!isInViewport(rect)) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return el.getBoundingClientRect();
    }
    return rect;
  }

  function parseModifiers(modifiers = []) {
    const set = new Set((modifiers || []).map((m) => String(m).toLowerCase()));
    return {
      ctrlKey: set.has("ctrl") || set.has("control"),
      shiftKey: set.has("shift"),
      altKey: set.has("alt") || set.has("option"),
      metaKey: set.has("meta") || set.has("cmd") || set.has("command"),
    };
  }

  function makeMouseEventInit(cx, cy, extra = {}) {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: cx,
      clientY: cy,
      screenX: Math.round(window.screenX + cx),
      screenY: Math.round(window.screenY + cy),
      button: extra.button ?? 0,
      buttons: extra.buttons ?? 0,
      detail: extra.detail ?? 1,
      ctrlKey: Boolean(extra.ctrlKey),
      shiftKey: Boolean(extra.shiftKey),
      altKey: Boolean(extra.altKey),
      metaKey: Boolean(extra.metaKey),
    };
  }

  function makePointerEventInit(cx, cy, extra = {}) {
    return {
      ...makeMouseEventInit(cx, cy, extra),
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: extra.buttons ? 0.5 : 0,
    };
  }

  function buttonNameToCode(button = "left") {
    if (button === "right") return { code: 2, mask: 2 };
    if (button === "middle") return { code: 1, mask: 4 };
    return { code: 0, mask: 1 };
  }

  function findScrollableContainers(limit = 12) {
    const containers = [];
    const all = document.querySelectorAll("div, main, section, aside, ul, ol, table, tbody");
    let idx = 0;
    for (const el of all) {
      if (containers.length >= limit) break;
      if (el.clientHeight <= 0 && el.clientWidth <= 0) continue;
      const mayScrollY = el.scrollHeight > el.clientHeight + 4;
      const mayScrollX = el.scrollWidth > el.clientWidth + 4;
      if (!mayScrollY && !mayScrollX) continue;
      const vis = getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;
      const oy = style.overflowY;
      const ox = style.overflowX;
      const canScrollY = mayScrollY && (oy === "auto" || oy === "scroll" || oy === "overlay");
      const canScrollX = mayScrollX && (ox === "auto" || ox === "scroll" || ox === "overlay");
      if (!canScrollY && !canScrollX) continue;

      idx += 1;
      const uid = `s${idx}`;
      uidRegistry.set(uid, el);
      containers.push({
        uid,
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        className: typeof el.className === "string" ? el.className.trim().slice(0, 80) || undefined : undefined,
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
        scrollLeft: Math.round(el.scrollLeft),
        scrollWidth: Math.round(el.scrollWidth),
        clientWidth: Math.round(el.clientWidth),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        },
      });
    }
    return containers;
  }

  function takeSnapshot({ maxElements = 180, includeText = true }) {
    uidRegistry.clear();
    const selectorList = [
      "a[href]",
      "button",
      "input:not([type='hidden'])",
      "textarea",
      "select",
      "[role='button']",
      "[role='link']",
      "[role='textbox']",
      "[role='combobox']",
      "[role='tab']",
      "[role='menuitem']",
      "[role='slider']",
      "[draggable='true']",
      "[contenteditable='true']",
      "[tabindex]:not([tabindex='-1'])",
      "[class*='drag']:not([class*='dragon'])",
      "[class*='drop-target']",
      "[class*='dropzone']",
      "[aria-dropeffect]",
      "canvas",
    ].join(",");

    const candidates = document.querySelectorAll(selectorList);
    const elements = [];
    let counter = 0;

    for (const el of candidates) {
      if (elements.length >= maxElements) break;
      const vis = getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;

      const isStandardInteractive =
        el.matches("a[href],button,input,textarea,select,[role='button'],[role='link'],[role='textbox'],[role='combobox'],[role='tab'],[role='menuitem'],[role='slider'],[draggable='true'],[contenteditable='true'],[tabindex]:not([tabindex='-1']),canvas");
      const isGrabCursor = style.cursor === "grab" || style.cursor === "grabbing" || style.cursor === "move";
      const isDropTarget = el.matches("[class*='drop-target'],[class*='dropzone'],[aria-dropeffect]");
      if (!isStandardInteractive && !isGrabCursor && !isDropTarget) continue;

      counter += 1;
      const uid = `e${counter}`;
      uidRegistry.set(uid, el);

      const item = {
        uid,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
      };

      const role = el.getAttribute("role");
      if (role) item.role = role;
      const ariaLabel = el.getAttribute("aria-label");
      if (ariaLabel) item.ariaLabel = ariaLabel.slice(0, 80);
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) item.placeholder = placeholder.slice(0, 60);
      const type = el.getAttribute("type");
      if (type) item.type = type;
      const name = el.getAttribute("name");
      if (name) item.name = name;
      if (el.getAttribute("draggable") === "true" || isGrabCursor) item.draggable = true;
      if (isDropTarget) item.dropTarget = true;
      if (el.tagName === "A" && el.getAttribute("href")) {
        item.href = el.getAttribute("href").slice(0, 120);
      }
      if ("value" in el && typeof el.value === "string" && el.value) {
        item.value = el.type === "password" ? "***" : el.value.slice(0, 60);
      }
      if (el.disabled) item.disabled = true;
      item.rect = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
      elements.push(item);
    }

    const scrollableContainers = findScrollableContainers(12);

    const result = {
      title: document.title,
      url: location.href,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      },
      elements,
      scrollableContainers,
    };

    if (includeText) {
      result.textExcerpt = (document.body?.innerText || "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 4000);
    }

    return result;
  }

  async function focusAndHighlight(el, badge, offsetX = 0, offsetY = 0) {
    await ensureInViewport(el);
    const rect = highlightElement(el, badge);
    if (rect) {
      const cx = rect.left + rect.width / 2 + offsetX;
      const cy = rect.top + rect.height / 2 + offsetY;
      moveCursorTo(cx, cy, badge);
      if (!inBatchMode) await sleep(12);
      return { cx, cy, rect };
    }
    return { cx: 0, cy: 0, rect: null };
  }

  async function resolveClickPoint(params) {
    if (params.uid || params.selector) {
      const el = resolveTarget(params);
      const label = params.label || getElementLabel(el);
      const badge = `${params.doubleClick || params.clickCount === 2 ? "DBLCLICK" : "CLICK"} · ${label}`;
      const { cx, cy } = await focusAndHighlight(el, badge, params.offsetX || 0, params.offsetY || 0);
      return { el, cx, cy, label };
    }
    if (typeof params.x === "number" && typeof params.y === "number") {
      const cx = params.x;
      const cy = params.y;
      const el = document.elementFromPoint(cx, cy) || document.body;
      const label = params.label || `${getElementLabel(el)} (${Math.round(cx)},${Math.round(cy)})`;
      if (el && el !== document.body) {
        highlightElement(el, `CLICK · ${label}`);
      }
      moveCursorTo(cx, cy, `CLICK · ${label}`);
      if (!inBatchMode) await sleep(12);
      return { el, cx, cy, label };
    }
    throw new Error("Provide uid, selector, or (x, y) coordinates.");
  }

  function dispatchClickSequence(el, cx, cy, detail, buttonInfo, modFlags) {
    const downPointer = new PointerEvent("pointerdown", makePointerEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: buttonInfo.mask,
      detail,
      ...modFlags,
    }));
    const downMouse = new MouseEvent("mousedown", makeMouseEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: buttonInfo.mask,
      detail,
      ...modFlags,
    }));
    el.dispatchEvent(downPointer);
    el.dispatchEvent(downMouse);

    if (detail === 1 && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
    }

    const upPointer = new PointerEvent("pointerup", makePointerEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: 0,
      detail,
      ...modFlags,
    }));
    const upMouse = new MouseEvent("mouseup", makeMouseEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: 0,
      detail,
      ...modFlags,
    }));
    el.dispatchEvent(upPointer);
    el.dispatchEvent(upMouse);

    if (buttonInfo.code === 2) {
      const ctxEv = new MouseEvent("contextmenu", makeMouseEventInit(cx, cy, {
        button: 2,
        buttons: 0,
        detail,
        ...modFlags,
      }));
      el.dispatchEvent(ctxEv);
      return { defaultPrevented: ctxEv.defaultPrevented };
    }

    const clickEv = new MouseEvent("click", makeMouseEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: 0,
      detail,
      ...modFlags,
    }));
    el.dispatchEvent(clickEv);
    return { defaultPrevented: clickEv.defaultPrevented };
  }

  async function handleAnchorFallback(el, prevHref, defaultPrevented) {
    if (defaultPrevented) return;
    const anchor = el.closest?.("a[href]");
    if (!anchor) return;
    const rawHref = anchor.getAttribute("href") || "";
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:")) return;
    await Promise.resolve();
    if (location.href !== prevHref) return;
    if (anchor.target === "_blank") {
      window.open(anchor.href, "_blank", "noopener");
    } else {
      location.assign(anchor.href);
    }
  }

  function setNativeValue(el, value) {
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function buildKeyInit(key, modFlags) {
    const keyCodeMap = {
      Enter: 13,
      Tab: 9,
      Escape: 27,
      Backspace: 8,
      Delete: 46,
      ArrowUp: 38,
      ArrowDown: 40,
      ArrowLeft: 37,
      ArrowRight: 39,
      Home: 36,
      End: 35,
      PageUp: 33,
      PageDown: 34,
      " ": 32,
      Space: 32,
    };
    const keyCode = keyCodeMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
    return {
      key: key === "Space" ? " " : key,
      code: key.length === 1 && /[a-zA-Z]/.test(key) ? `Key${key.toUpperCase()}` : key,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ...modFlags,
    };
  }

  async function runDomAction(action, params) {
    switch (action) {
      case "snapshot":
        return takeSnapshot(params);

      case "get_rect": {
        let rect;
        if (params.uid || params.selector) {
          const el = resolveTarget(params);
          rect = await ensureInViewport(el);
        } else if (params.clip) {
          rect = params.clip;
        } else {
          throw new Error("Provide uid, selector, or clip.");
        }
        const pad = typeof params.padding === "number" ? params.padding : 8;
        const left = Math.max(0, Math.floor((rect.left ?? rect.x) - pad));
        const top = Math.max(0, Math.floor((rect.top ?? rect.y) - pad));
        const right = Math.min(window.innerWidth, Math.ceil((rect.left ?? rect.x) + rect.width + pad));
        const bottom = Math.min(window.innerHeight, Math.ceil((rect.top ?? rect.y) + rect.height + pad));
        return {
          x: left,
          y: top,
          width: Math.max(1, right - left),
          height: Math.max(1, bottom - top),
          dpr: window.devicePixelRatio || 1,
        };
      }

      case "set_overlay_hidden": {
        host.style.display = params.hidden ? "none" : "block";
        if (params.hidden) {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        }
        return { hidden: Boolean(params.hidden) };
      }

      case "prepare_click": {
        const { el, cx, cy, label } = await resolveClickPoint(params);
        return { cx, cy, label, tag: el.tagName.toLowerCase() };
      }

      case "click":
      case "double_click": {
        const isDbl = action === "double_click" || Boolean(params.doubleClick) || params.clickCount === 2;
        const count = isDbl ? 2 : Math.max(1, Math.min(3, params.clickCount || 1));
        const buttonInfo = buttonNameToCode(params.button || "left");
        const modFlags = parseModifiers(params.modifiers);
        const { el, cx, cy, label } = await resolveClickPoint({ ...params, doubleClick: isDbl });

        playRippleAt(cx, cy);
        const prevHref = location.href;
        let lastDefaultPrevented = false;

        el.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(cx, cy, modFlags)));
        el.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(cx, cy, modFlags)));

        for (let i = 1; i <= count; i += 1) {
          const res = dispatchClickSequence(el, cx, cy, i, buttonInfo, modFlags);
          lastDefaultPrevented = res.defaultPrevented;
          if (i < count) {
            await sleep(8);
          }
        }

        if (isDbl && buttonInfo.code === 0) {
          el.dispatchEvent(
            new MouseEvent("dblclick", makeMouseEventInit(cx, cy, {
              button: 0,
              buttons: 0,
              detail: 2,
              ...modFlags,
            }))
          );
        }

        if (count === 1 && buttonInfo.code === 0) {
          await handleAnchorFallback(el, prevHref, lastDefaultPrevented);
        }

        return {
          clicked: true,
          doubleClick: isDbl,
          clickCount: count,
          button: params.button || "left",
          label,
          tag: el.tagName.toLowerCase(),
          clientX: Math.round(cx * 100) / 100,
          clientY: Math.round(cy * 100) / 100,
          url: location.href,
        };
      }

      case "prepare_drag": {
        let sourceEl = null;
        let sx;
        let sy;
        if (params.fromUid || params.fromSelector) {
          sourceEl = resolveTarget({ uid: params.fromUid, selector: params.fromSelector });
          const sRect = await ensureInViewport(sourceEl);
          sx = sRect.left + sRect.width / 2 + (params.fromOffsetX || 0);
          sy = sRect.top + sRect.height / 2 + (params.fromOffsetY || 0);
          highlightElement(sourceEl, `DRAG · ${params.label || getElementLabel(sourceEl)}`);
        } else if (typeof params.fromX === "number" && typeof params.fromY === "number") {
          sx = params.fromX;
          sy = params.fromY;
          sourceEl = document.elementFromPoint(sx, sy) || document.body;
        } else {
          throw new Error("Provide fromUid, fromSelector, or (fromX, fromY).");
        }

        let targetEl = null;
        let tx;
        let ty;
        if (params.toUid || params.toSelector) {
          targetEl = resolveTarget({ uid: params.toUid, selector: params.toSelector });
          const tRect = targetEl.getBoundingClientRect();
          tx = tRect.left + tRect.width / 2 + (params.toOffsetX || 0);
          ty = tRect.top + tRect.height / 2 + (params.toOffsetY || 0);
        } else if (typeof params.toX === "number" && typeof params.toY === "number") {
          tx = params.toX;
          ty = params.toY;
          targetEl = document.elementFromPoint(tx, ty) || document.body;
        } else if (typeof params.offsetX === "number" || typeof params.offsetY === "number") {
          tx = sx + (params.offsetX || 0);
          ty = sy + (params.offsetY || 0);
          targetEl = document.elementFromPoint(tx, ty) || document.body;
        } else {
          throw new Error("Provide toUid, toSelector, (toX, toY), or (offsetX, offsetY).");
        }

        moveCursorTo(sx, sy, `DRAG · ${params.label || getElementLabel(sourceEl)}`);
        return {
          sx,
          sy,
          tx,
          ty,
          sourceLabel: getElementLabel(sourceEl),
          targetLabel: getElementLabel(targetEl),
        };
      }

      case "drag": {
        const steps = Math.max(2, Math.min(60, params.steps ?? 10));
        const durationMs = Math.max(40, Math.min(3000, params.durationMs ?? 140));

        let sourceEl;
        let sx;
        let sy;
        if (params.fromUid || params.fromSelector) {
          sourceEl = resolveTarget({ uid: params.fromUid, selector: params.fromSelector });
          const sRect = await ensureInViewport(sourceEl);
          sx = sRect.left + sRect.width / 2 + (params.fromOffsetX || 0);
          sy = sRect.top + sRect.height / 2 + (params.fromOffsetY || 0);
          highlightElement(sourceEl, `DRAG · ${params.label || getElementLabel(sourceEl)}`);
        } else if (typeof params.fromX === "number" && typeof params.fromY === "number") {
          sx = params.fromX;
          sy = params.fromY;
          sourceEl = document.elementFromPoint(sx, sy) || document.body;
        } else {
          throw new Error("Provide fromUid, fromSelector, or (fromX, fromY).");
        }

        let targetEl = null;
        let tx;
        let ty;
        if (params.toUid || params.toSelector) {
          targetEl = resolveTarget({ uid: params.toUid, selector: params.toSelector });
          const tRect = targetEl.getBoundingClientRect();
          tx = tRect.left + tRect.width / 2 + (params.toOffsetX || 0);
          ty = tRect.top + tRect.height / 2 + (params.toOffsetY || 0);
        } else if (typeof params.toX === "number" && typeof params.toY === "number") {
          tx = params.toX;
          ty = params.toY;
          targetEl = document.elementFromPoint(tx, ty) || document.body;
        } else if (typeof params.offsetX === "number" || typeof params.offsetY === "number") {
          tx = sx + (params.offsetX || 0);
          ty = sy + (params.offsetY || 0);
          targetEl = document.elementFromPoint(tx, ty) || document.body;
        } else {
          throw new Error("Provide toUid, toSelector, (toX, toY), or (offsetX, offsetY).");
        }

        moveCursorTo(sx, sy, `DRAG · ${params.label || getElementLabel(sourceEl)}`, true);
        playRippleAt(sx, sy);

        sourceEl.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(sx, sy)));
        sourceEl.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(sx, sy)));
        sourceEl.dispatchEvent(new PointerEvent("pointerdown", makePointerEventInit(sx, sy, { button: 0, buttons: 1 })));
        sourceEl.dispatchEvent(new MouseEvent("mousedown", makeMouseEventInit(sx, sy, { button: 0, buttons: 1 })));

        const isHtml5Drag = sourceEl.getAttribute?.("draggable") === "true" || sourceEl.draggable === true;
        let dataTransfer = null;
        if (isHtml5Drag && typeof DataTransfer === "function") {
          try {
            dataTransfer = new DataTransfer();
            sourceEl.dispatchEvent(new DragEvent("dragstart", {
              bubbles: true,
              cancelable: true,
              clientX: sx,
              clientY: sy,
              dataTransfer,
            }));
          } catch {
            dataTransfer = null;
          }
        }

        const stepDelay = Math.max(5, Math.round(durationMs / steps));
        let lastDragOverEl = sourceEl;

        for (let i = 1; i <= steps; i += 1) {
          const t = i / steps;
          const ix = sx + (tx - sx) * t;
          const iy = sy + (ty - sy) * t;
          moveCursorTo(ix, iy, `DRAG → (${Math.round(ix)}, ${Math.round(iy)})`, true);

          const overEl = document.elementFromPoint(ix, iy) || document.documentElement;
          overEl.dispatchEvent(new PointerEvent("pointermove", makePointerEventInit(ix, iy, { button: 0, buttons: 1 })));
          overEl.dispatchEvent(new MouseEvent("mousemove", makeMouseEventInit(ix, iy, { button: 0, buttons: 1 })));

          if (dataTransfer) {
            if (overEl !== lastDragOverEl) {
              lastDragOverEl?.dispatchEvent(new DragEvent("dragleave", { bubbles: true, clientX: ix, clientY: iy, dataTransfer }));
              overEl.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, clientX: ix, clientY: iy, dataTransfer }));
              lastDragOverEl = overEl;
            }
            overEl.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: ix, clientY: iy, dataTransfer }));
          }

          await sleep(stepDelay);
        }

        const dropEl = document.elementFromPoint(tx, ty) || targetEl || document.documentElement;
        if (dropEl && dropEl !== document.body && dropEl !== document.documentElement) {
          highlightElement(dropEl, `DROP · ${getElementLabel(dropEl)}`);
        }
        playRippleAt(tx, ty);
        moveCursorTo(tx, ty, `DROP · ${getElementLabel(dropEl)}`, false);

        if (dataTransfer) {
          dropEl.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer }));
          sourceEl.dispatchEvent(new DragEvent("dragend", { bubbles: true, clientX: tx, clientY: ty, dataTransfer }));
        }

        dropEl.dispatchEvent(new PointerEvent("pointerup", makePointerEventInit(tx, ty, { button: 0, buttons: 0 })));
        dropEl.dispatchEvent(new MouseEvent("mouseup", makeMouseEventInit(tx, ty, { button: 0, buttons: 0 })));

        return {
          dragged: true,
          from: { x: Math.round(sx * 100) / 100, y: Math.round(sy * 100) / 100, label: getElementLabel(sourceEl) },
          to: { x: Math.round(tx * 100) / 100, y: Math.round(ty * 100) / 100, label: getElementLabel(dropEl) },
          steps,
        };
      }

      case "fill": {
        const el = resolveTarget(params);
        const label = params.label || getElementLabel(el);
        await focusAndHighlight(el, `FILL · ${label}`);
        if (typeof el.focus === "function") {
          el.focus({ preventScroll: true });
        }
        const nextVal = params.clear === false ? `${el.value || ""}${params.text}` : params.text;
        setNativeValue(el, nextVal);

        if (params.pressEnter) {
          const enterInit = buildKeyInit("Enter", {});
          el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
          el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
          el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
          if (el.form && typeof el.form.requestSubmit === "function") {
            el.form.requestSubmit();
          }
        }
        return { filled: true, label, valueLength: nextVal.length };
      }

      case "select_option": {
        const el = resolveTarget(params);
        if (!(el instanceof HTMLSelectElement)) {
          throw new Error(`Target element is <${el.tagName.toLowerCase()}>, expected <select>.`);
        }
        const label = getElementLabel(el);
        await focusAndHighlight(el, `SELECT · ${params.text || params.value}`);
        const options = Array.from(el.options);
        const match = options.find((opt) =>
          params.value !== undefined
            ? opt.value === params.value
            : opt.text.trim() === params.text || opt.text.includes(params.text)
        );
        if (!match) {
          throw new Error(`Option not found (${params.value ?? params.text}).`);
        }
        el.value = match.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { selected: true, label, value: match.value, text: match.text.trim() };
      }

      case "press_key": {
        const el = params.uid || params.selector ? resolveTarget(params) : document.activeElement || document.body;
        if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
        const modFlags = parseModifiers(params.modifiers);
        const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
        highlightElement(el, `KEY · ${modPrefix}${params.key}`, 1200);

        const keyInit = buildKeyInit(params.key, modFlags);
        const kd = new KeyboardEvent("keydown", keyInit);
        el.dispatchEvent(kd);

        // DOM fallback for common Ctrl/Cmd editing shortcuts when not using CDP trusted input
        if (!kd.defaultPrevented && (modFlags.ctrlKey || modFlags.metaKey) && String(params.key).toLowerCase() === "a") {
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            el.select();
          } else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
        }

        if (params.key.length === 1 || params.key === "Enter") {
          el.dispatchEvent(new KeyboardEvent("keypress", keyInit));
        }
        el.dispatchEvent(new KeyboardEvent("keyup", keyInit));

        if (!kd.defaultPrevented && params.key === "Enter" && !modFlags.ctrlKey && !modFlags.shiftKey) {
          if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.form?.requestSubmit) {
            el.form.requestSubmit();
          }
        }
        return { pressed: `${modPrefix}${params.key}` };
      }

      case "scroll": {
        const direction = params.direction ?? "down";
        const amount = params.amount ?? 600;

        if (params.containerUid || params.containerSelector) {
          const containerEl = resolveTarget({
            uid: params.containerUid,
            selector: params.containerSelector,
          });
          await ensureInViewport(containerEl);
          highlightElement(containerEl, `SCROLL · ${direction} ${amount}px`, 1400);

          if (direction === "top") {
            containerEl.scrollTo({ top: 0, behavior: "instant" });
          } else if (direction === "bottom") {
            containerEl.scrollTo({ top: containerEl.scrollHeight, behavior: "instant" });
          } else if (direction === "up") {
            containerEl.scrollBy({ top: -amount, behavior: "instant" });
          } else if (direction === "left") {
            containerEl.scrollBy({ left: -amount, behavior: "instant" });
          } else if (direction === "right") {
            containerEl.scrollBy({ left: amount, behavior: "instant" });
          } else {
            containerEl.scrollBy({ top: amount, behavior: "instant" });
          }
          return {
            container: getElementLabel(containerEl),
            scrollTop: Math.round(containerEl.scrollTop),
            scrollLeft: Math.round(containerEl.scrollLeft),
            scrollHeight: Math.round(containerEl.scrollHeight),
            scrollWidth: Math.round(containerEl.scrollWidth),
            clientHeight: Math.round(containerEl.clientHeight),
            clientWidth: Math.round(containerEl.clientWidth),
          };
        }

        if (params.uid || params.selector) {
          const el = resolveTarget(params);
          await focusAndHighlight(el, `SCROLL · ${getElementLabel(el)}`);
        } else {
          if (direction === "top") {
            window.scrollTo({ top: 0, behavior: "instant" });
          } else if (direction === "bottom") {
            window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
          } else if (direction === "up") {
            window.scrollBy({ top: -amount, behavior: "instant" });
          } else if (direction === "left") {
            window.scrollBy({ left: -amount, behavior: "instant" });
          } else if (direction === "right") {
            window.scrollBy({ left: amount, behavior: "instant" });
          } else {
            window.scrollBy({ top: amount, behavior: "instant" });
          }
        }
        return {
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.documentElement.scrollHeight,
        };
      }

      case "wait": {
        const timeoutMs = params.ms ?? 8000;
        if (!params.text && !params.selector) {
          await sleep(timeoutMs);
          return { waitedMs: timeoutMs, url: location.href };
        }

        const checkMatch = () => {
          if (params.selector && document.querySelector(params.selector)) {
            return { matched: "selector", selector: params.selector, url: location.href };
          }
          if (params.text && (document.body?.innerText || "").includes(params.text)) {
            return { matched: "text", text: params.text, url: location.href };
          }
          return null;
        };

        const immediate = checkMatch();
        if (immediate) return immediate;

        return await new Promise((resolve, reject) => {
          let settled = false;
          let observer = null;
          let fallbackTimer = null;
          let deadlineTimer = null;

          const cleanup = () => {
            if (observer) {
              observer.disconnect();
              observer = null;
            }
            if (fallbackTimer) {
              clearInterval(fallbackTimer);
              fallbackTimer = null;
            }
            if (deadlineTimer) {
              clearTimeout(deadlineTimer);
              deadlineTimer = null;
            }
          };

          const tryResolve = () => {
            if (settled) return;
            const hit = checkMatch();
            if (hit) {
              settled = true;
              cleanup();
              resolve(hit);
            }
          };

          const root = document.documentElement || document.body;
          if (root) {
            observer = new MutationObserver(tryResolve);
            observer.observe(root, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true,
            });
          }

          fallbackTimer = setInterval(tryResolve, 50);
          deadlineTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error(`Timed out waiting for ${params.selector || params.text}`));
          }, timeoutMs);
        });
      }

      case "get_text": {
        const target = params.selector ? document.querySelector(params.selector) : document.body;
        if (!target) {
          throw new Error(`No element matched selector: ${params.selector}`);
        }
        const maxLength = params.maxLength ?? 12000;
        const text = (target.innerText || target.textContent || "").trim().slice(0, maxLength);
        return { title: document.title, url: location.href, text };
      }

      case "set_status": {
        if (lastHudState) {
          renderHudState({
            ...lastHudState,
            hudState: params.state || lastHudState.hudState,
            hudMessage: params.message || lastHudState.hudMessage,
          });
        }
        if (params.uid || params.selector) {
          const el = resolveTarget(params);
          await focusAndHighlight(el, params.message || "TARGET");
        }
        return { ok: true, state: params.state, message: params.message };
      }

      case "test_hud": {
        const target = document.querySelector("a, button, input") || document.body;
        if (target) {
          const rect = highlightElement(target, "TEST · 停靠栏与持久光标正常", 2200);
          if (rect) {
            moveCursorTo(rect.left + rect.width / 2, rect.top + rect.height / 2, "TEST · 光标常驻");
            playRippleAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
          }
        }
        return { ok: true };
      }

      default:
        throw new Error(`Unsupported DOM action: ${action}`);
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;

    if (msg.type === "hud_state") {
      renderHudState(msg.payload);
      return false;
    }

    if (msg.type === "dom_action") {
      if (msg.hudSnapshot) {
        renderHudState(msg.hudSnapshot);
      }
      runDomAction(msg.action, msg.params || {})
        .then((result) => sendResponse(result))
        .catch((err) => {
          sendResponse({ __error: err instanceof Error ? err.message : String(err) });
        });
      return true;
    }

    if (msg.type === "dom_batch") {
      if (msg.hudSnapshot) {
        renderHudState(msg.hudSnapshot);
      }
      (async () => {
        const steps = Array.isArray(msg.steps) ? msg.steps : [];
        const stopOnError = msg.stopOnError !== false;
        const results = [];
        inBatchMode = true;
        try {
          for (const step of steps) {
            try {
              const result = await runDomAction(step.action, step.params || {});
              results.push({ ok: true, result });
            } catch (err) {
              const error = err instanceof Error ? err.message : String(err);
              results.push({ ok: false, error });
              if (stopOnError) break;
            }
          }
        } finally {
          inBatchMode = false;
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
