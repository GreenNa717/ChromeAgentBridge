(() => {
  // extension/src/content/theme.js
  var BAR_HEIGHT = 40;
  var SIDEBAR_WIDTH = 280;
  var HUD_THEME_PRESETS = {
    dark: {
      bg: "#0f172a",
      surface: "#1e293b",
      border: "#334155",
      text: "#f8fafc",
      muted: "#94a3b8",
      btnBg: "#1e293b",
      btnHover: "#334155"
    },
    light: {
      bg: "#ffffff",
      surface: "#f8fafc",
      border: "#cbd5e1",
      text: "#0f172a",
      muted: "#475569",
      btnBg: "#f1f5f9",
      btnHover: "#e2e8f0"
    }
  };
  function buildHudStylesheet() {
    return `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      --agy-bg: ${HUD_THEME_PRESETS.dark.bg};
      --agy-surface: ${HUD_THEME_PRESETS.dark.surface};
      --agy-border: ${HUD_THEME_PRESETS.dark.border};
      --agy-text: ${HUD_THEME_PRESETS.dark.text};
      --agy-muted: ${HUD_THEME_PRESETS.dark.muted};
      --agy-btn-bg: ${HUD_THEME_PRESETS.dark.btnBg};
      --agy-btn-hover: ${HUD_THEME_PRESETS.dark.btnHover};
      --agy-accent: #2563eb;
    }
    * { box-sizing: border-box; }

    /* \u57FA\u7840\u5143\u7D20\u5B9A\u4F4D\u6846\uFF08\u7B80\u6D01\u5B9E\u7EBF\u8FB9\u6846\uFF0C\u65E0\u9713\u8679\u70AB\u5149\u7279\u6548\uFF09 */
    #agy-highlight {
      position: fixed;
      pointer-events: none;
      border: 2px solid var(--agy-accent);
      border-radius: 6px;
      background: rgba(37, 99, 235, 0.08);
      opacity: 0;
      transition: opacity 100ms ease;
    }
    #agy-highlight.visible { opacity: 1; }

    /* Set-of-Mark \u622A\u56FE\u4E34\u65F6\u89C6\u89C9\u7F16\u53F7\u5C42 */
    #agy-som-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      display: none;
    }
    #agy-som-layer.visible { display: block; }
    .agy-som-box {
      position: fixed;
      border: 1.5px solid #ef4444;
      background: rgba(239, 68, 68, 0.06);
      border-radius: 3px;
    }
    .agy-som-tag {
      position: absolute;
      top: -15px;
      left: -1px;
      background: #dc2626;
      color: #ffffff;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      font-weight: 700;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 3px;
      white-space: nowrap;
    }

    #agy-highlight-badge {
      position: absolute;
      left: 0;
      top: -24px;
      background: var(--agy-accent);
      color: #ffffff;
      font-size: 11px;
      font-weight: 600;
      line-height: 1;
      padding: 4px 8px;
      border-radius: 4px;
      white-space: nowrap;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }

    /* \u6301\u4E45\u865A\u62DF\u5149\u6807\uFF08\u7B80\u6D01\u63D0\u793A\uFF0C\u65E0\u6295\u5F71\u70AB\u5149\uFF09 */
    #agy-cursor {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      opacity: 0;
      transform: translate3d(120px, 120px, 0);
      transition: transform 140ms ease-out, opacity 120ms ease;
      display: flex;
      align-items: flex-start;
      gap: 4px;
    }
    #agy-cursor.dragging { transition: none; }
    #agy-cursor.visible { opacity: 1; }
    #agy-cursor.paused { opacity: 0.72; }

    #agy-cursor-tag {
      margin-top: 14px;
      padding: 3px 8px;
      border-radius: 4px;
      background: var(--agy-bg);
      border: 1px solid var(--agy-border);
      color: var(--agy-text);
      font-size: 10px;
      font-weight: 600;
      white-space: nowrap;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }
    #agy-cursor.paused #agy-cursor-tag {
      border-color: #d97706;
      color: #d97706;
    }

    /* \u505C\u9760\u72B6\u6001\u680F / \u4FA7\u680F */
    #agy-hud {
      position: fixed;
      pointer-events: auto;
      background: var(--agy-bg);
      color: var(--agy-text);
      font-size: 12px;
      display: flex;
      z-index: 2147483647;
    }
    #agy-hud.hidden { display: none; }

    #agy-hud.dock-bottom {
      left: 0;
      right: 0;
      bottom: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      gap: 12px;
      border-top: 1px solid var(--agy-border);
    }

    #agy-hud.dock-top {
      left: 0;
      right: 0;
      top: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      gap: 12px;
      border-bottom: 1px solid var(--agy-border);
    }

    #agy-hud.dock-right {
      top: 0;
      right: 0;
      bottom: 0;
      width: ${SIDEBAR_WIDTH}px;
      flex-direction: column;
      align-items: stretch;
      border-left: 1px solid var(--agy-border);
    }

    #agy-hud-main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
      flex: 1;
    }
    #agy-hud.dock-right #agy-hud-main {
      flex-direction: column;
      align-items: center;
      text-align: center;
      flex: 0 0 auto;
      padding: 14px;
      border-bottom: 1px solid var(--agy-border);
      gap: 8px;
    }

    .agy-title-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      font-weight: 600;
      font-size: 12px;
      color: var(--agy-text);
      flex-shrink: 0;
    }

    .agy-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #64748b;
      flex-shrink: 0;
    }
    .agy-dot.idle { background: #16a34a; }
    .agy-dot.working, .agy-dot.thinking { background: var(--agy-accent); }
    .agy-dot.done { background: #0284c7; }
    .agy-dot.paused { background: #d97706; }
    .agy-dot.error { background: #dc2626; }
    .agy-dot.offline { background: #64748b; }

    #agy-current-msg {
      font-size: 12px;
      color: var(--agy-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    #agy-hud.dock-right #agy-current-msg {
      white-space: normal;
      word-break: break-word;
      line-height: 1.5;
      text-align: center;
    }

    .agy-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      flex-shrink: 0;
    }
    #agy-hud.dock-right .agy-actions {
      padding: 12px;
      border-bottom: 1px solid var(--agy-border);
      flex-wrap: wrap;
    }

    .agy-btn {
      border: 1px solid var(--agy-border);
      background: var(--agy-btn-bg);
      color: var(--agy-text);
      font-size: 11px;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      line-height: 1.2;
      white-space: nowrap;
      text-align: center;
    }
    .agy-btn:hover { background: var(--agy-btn-hover); }
    .agy-btn.pause { border-color: #d97706; color: #d97706; }
    .agy-btn.resume { border-color: #16a34a; color: #16a34a; }

    #agy-log-panel {
      display: none;
      flex-direction: column;
      gap: 6px;
      padding: 12px 14px;
      overflow-y: auto;
    }
    #agy-hud.dock-right #agy-log-panel {
      display: flex;
      flex: 1;
    }
    #agy-hud.dock-bottom #agy-log-panel.open {
      display: flex;
      position: fixed;
      right: 14px;
      bottom: ${BAR_HEIGHT + 8}px;
      width: 360px;
      max-height: 240px;
      background: var(--agy-bg);
      border: 1px solid var(--agy-border);
      border-radius: 8px;
    }
    #agy-hud.dock-top #agy-log-panel.open {
      display: flex;
      position: fixed;
      right: 14px;
      top: ${BAR_HEIGHT + 8}px;
      width: 360px;
      max-height: 240px;
      background: var(--agy-bg);
      border: 1px solid var(--agy-border);
      border-radius: 8px;
    }

    .agy-log-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: var(--agy-muted);
      margin-bottom: 4px;
    }

    .agy-log-item {
      display: flex;
      gap: 8px;
      font-size: 11px;
      line-height: 1.4;
      color: var(--agy-text);
    }
    .agy-log-ts {
      color: var(--agy-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      flex-shrink: 0;
    }
    .agy-log-text { word-break: break-word; }
  `;
  }

  // extension/src/content/hud.js
  var CURSOR_POS_KEY = "__agy_bridge_cursor_pos__";
  var HudOverlayController = class {
    /**
     * 初始化宿主 DOM 与 Shadow DOM 节点结构
     */
    constructor() {
      this.highlightTimer = null;
      this.logsDrawerOpen = false;
      this.currentDock = "bottom";
      this.lastHudState = null;
      this.lastOffsetCss = null;
      this.lastLogsSignature = null;
      this.onStorageChanged = null;
      this.onVisibilityChange = null;
      this.host = document.createElement("div");
      this.host.id = "agy-chrome-bridge-host";
      this.host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";
      this.pageOffsetStyle = document.createElement("style");
      this.pageOffsetStyle.id = "agy-chrome-bridge-offset-style";
      this.shadow = this.host.attachShadow({ mode: "open" });
      this.shadow.innerHTML = `
      <style>${buildHudStylesheet()}</style>

      <div id="agy-som-layer"></div>

      <div id="agy-highlight">
        <div id="agy-highlight-badge">BRIDGE</div>
      </div>

      <div id="agy-cursor">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path d="M4 2L20 11.5L12.6 13.7L9.5 21L4 2Z" fill="#2563eb" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
        <div id="agy-cursor-tag">\u5F85\u547D</div>
      </div>

      <div id="agy-hud" class="dock-bottom">
        <div id="agy-hud-main">
          <div class="agy-title-wrap">
            <span id="agy-dot" class="agy-dot offline"></span>
            <span id="agy-title-text">ChromeBridge \xB7 \u672A\u8FDE\u63A5</span>
          </div>
          <div id="agy-current-msg">\u7B49\u5F85\u8FDE\u63A5\u672C\u5730 MCP \u670D\u52A1...</div>
        </div>

        <div class="agy-actions">
          <button id="agy-auth-btn" class="agy-btn" style="display:none;" title="\u5728\u6807\u7B7E\u9875\u9694\u79BB\u6A21\u5F0F\u4E0B\u6388\u6743/\u64A4\u9500\u5F53\u524D\u9875">\u6388\u6743</button>
          <button id="agy-dock-btn" class="agy-btn" title="\u5207\u6362\u505C\u9760\u4F4D\u7F6E\uFF08\u5E95\u90E8 / \u9876\u90E8 / \u53F3\u4FA7\uFF09">\u5E95\u90E8</button>
          <button id="agy-logs-btn" class="agy-btn" title="\u5C55\u5F00/\u6536\u8D77\u64CD\u4F5C\u65E5\u5FD7">\u65E5\u5FD7</button>
          <button id="agy-pause-btn" class="agy-btn pause" title="\u6682\u505C/\u6062\u590D AI \u64CD\u63A7">\u6682\u505C</button>
          <button id="agy-hide-btn" class="agy-btn" title="\u9690\u85CF\u72B6\u6001\u680F\uFF08\u53EF\u5728\u6269\u5C55\u56FE\u6807\u91CD\u65B0\u6253\u5F00\uFF09">\u9690\u85CF</button>
        </div>

        <div id="agy-log-panel">
          <div class="agy-log-header">
            <span>\u64CD\u4F5C\u65F6\u95F4\u7EBF</span>
            <button id="agy-clear-btn" class="agy-btn" style="padding:2px 8px;font-size:10px;">\u6E05\u7A7A</button>
          </div>
          <div id="agy-log-list"></div>
        </div>
      </div>
    `;
      this.somLayerEl = this.shadow.getElementById("agy-som-layer");
      this.highlightEl = this.shadow.getElementById("agy-highlight");
      this.highlightBadgeEl = this.shadow.getElementById("agy-highlight-badge");
      this.cursorEl = this.shadow.getElementById("agy-cursor");
      this.cursorTagEl = this.shadow.getElementById("agy-cursor-tag");
      this.cursorPathEl = this.shadow.querySelector("#agy-cursor path");
      this.hudEl = this.shadow.getElementById("agy-hud");
      this.dotEl = this.shadow.getElementById("agy-dot");
      this.titleTextEl = this.shadow.getElementById("agy-title-text");
      this.currentMsgEl = this.shadow.getElementById("agy-current-msg");
      this.authBtnEl = this.shadow.getElementById("agy-auth-btn");
      this.dockBtnEl = this.shadow.getElementById("agy-dock-btn");
      this.logsBtnEl = this.shadow.getElementById("agy-logs-btn");
      this.pauseBtnEl = this.shadow.getElementById("agy-pause-btn");
      this.hideBtnEl = this.shadow.getElementById("agy-hide-btn");
      this.logPanelEl = this.shadow.getElementById("agy-log-panel");
      this.logListEl = this.shadow.getElementById("agy-log-list");
      this.clearBtnEl = this.shadow.getElementById("agy-clear-btn");
      this.mountHost();
      this.restoreCursorPosition();
      this.bindUiEvents();
    }
    /**
     * 将样式占位节点与 Shadow DOM 宿主挂载到当前页面
     */
    mountHost() {
      const head = document.head || document.documentElement;
      if (head && !this.pageOffsetStyle.isConnected) {
        head.appendChild(this.pageOffsetStyle);
      }
      const parent = document.documentElement || document.body;
      if (parent && !this.host.isConnected) {
        parent.appendChild(this.host);
      }
    }
    /**
     * 安全发送扩展内部消息（检查上下文有效性并忽略 lastError）
     * @param {Record<string, any>} message 消息体
     * @param {(response: any) => void} [onSuccess] 成功回调
     */
    safeSendMessage(message, onSuccess) {
      try {
        if (!chrome.runtime?.id) return;
        chrome.runtime.sendMessage(message, (res) => {
          if (chrome.runtime.lastError) return;
          if (typeof onSuccess === "function" && res !== void 0) {
            onSuccess(res);
          }
        });
      } catch {
      }
    }
    /**
     * 销毁当前 HUD 控制器并移除所有全局事件监听器与定时器
     */
    destroy() {
      if (this.highlightTimer) {
        clearTimeout(this.highlightTimer);
        this.highlightTimer = null;
      }
      if (this.onStorageChanged) {
        try {
          chrome.storage.onChanged.removeListener(this.onStorageChanged);
        } catch {
        }
        this.onStorageChanged = null;
      }
      if (this.onVisibilityChange) {
        document.removeEventListener("visibilitychange", this.onVisibilityChange);
        this.onVisibilityChange = null;
      }
      this.host?.remove();
      this.pageOffsetStyle?.remove();
    }
    /**
     * 绑定 HUD 按钮交互与存储增量同步事件
     */
    bindUiEvents() {
      this.authBtnEl.addEventListener("click", () => {
        this.safeSendMessage({ type: "hud_toggle_tab_auth" }, (s) => this.renderState(s));
      });
      this.dockBtnEl.addEventListener("click", () => {
        const order = ["bottom", "top", "right"];
        const nextDock = order[(order.indexOf(this.currentDock) + 1) % order.length];
        this.logsDrawerOpen = false;
        this.logPanelEl.classList.remove("open");
        this.safeSendMessage({ type: "hud_set_dock", dock: nextDock }, (s) => this.renderState(s));
      });
      this.logsBtnEl.addEventListener("click", () => {
        this.logsDrawerOpen = !this.logsDrawerOpen;
        this.logPanelEl.classList.toggle("open", this.logsDrawerOpen);
        if (this.logsDrawerOpen && this.lastHudState) {
          this.renderLogsIfDirty(this.lastHudState.actionLog);
        }
      });
      this.pauseBtnEl.addEventListener("click", () => {
        this.safeSendMessage({ type: "hud_toggle_pause" }, (s) => this.renderState(s));
      });
      this.hideBtnEl.addEventListener("click", () => {
        this.logsDrawerOpen = false;
        this.logPanelEl.classList.remove("open");
        this.safeSendMessage(
          { type: "hud_set_visibility", visible: false },
          (s) => this.renderState(s)
        );
      });
      this.clearBtnEl.addEventListener("click", () => {
        this.safeSendMessage({ type: "hud_clear_logs" }, (s) => this.renderState(s));
      });
      this.safeSendMessage({ type: "hud_get_state" }, (state) => {
        this.renderState(state);
      });
      this.onStorageChanged = (changes, area) => {
        if (area !== "local") return;
        if (!this.lastHudState) {
          this.safeSendMessage({ type: "hud_get_state" }, (state) => this.renderState(state));
          return;
        }
        const keys = [
          "connected",
          "paused",
          "hudVisible",
          "hudDock",
          "hudTheme",
          "hudAccent",
          "hudState",
          "hudMessage",
          "actionLog"
        ];
        let dirty = false;
        const next = { ...this.lastHudState };
        for (const k of keys) {
          if (changes[k] && "newValue" in changes[k]) {
            next[k] = changes[k].newValue;
            dirty = true;
          }
        }
        if (dirty) this.renderState(next);
      };
      chrome.storage.onChanged.addListener(this.onStorageChanged);
      this.onVisibilityChange = () => {
        if (document.visibilityState === "visible") {
          this.safeSendMessage({ type: "hud_get_state" }, (state) => this.renderState(state));
        }
      };
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
    /**
     * 为页面根元素注入内边距，避免停靠栏遮挡网页本身按钮（带规则缓存避免重复重算）
     * @param {boolean} visible HUD 是否显示
     * @param {"bottom" | "top" | "right"} dock 停靠方向
     */
    applyPageOffset(visible, dock) {
      let nextCss = "";
      if (visible) {
        if (dock === "top") {
          nextCss = `html { padding-top: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
        } else if (dock === "right") {
          nextCss = `html { padding-right: ${SIDEBAR_WIDTH}px !important; box-sizing: border-box !important; }`;
        } else {
          nextCss = `html { padding-bottom: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
        }
      }
      if (nextCss === this.lastOffsetCss) return;
      this.lastOffsetCss = nextCss;
      this.pageOffsetStyle.textContent = nextCss;
    }
    /**
     * 应用自定义主题配色到 Shadow DOM CSS 变量
     * @param {"dark" | "light"} theme 主题模式
     * @param {string} accent 强调色 HEX
     */
    applyTheme(theme, accent) {
      const preset = HUD_THEME_PRESETS[theme === "light" ? "light" : "dark"];
      const safeAccent = typeof accent === "string" && /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : "#2563eb";
      this.host.style.setProperty("--agy-bg", preset.bg);
      this.host.style.setProperty("--agy-surface", preset.surface);
      this.host.style.setProperty("--agy-border", preset.border);
      this.host.style.setProperty("--agy-text", preset.text);
      this.host.style.setProperty("--agy-muted", preset.muted);
      this.host.style.setProperty("--agy-btn-bg", preset.btnBg);
      this.host.style.setProperty("--agy-btn-hover", preset.btnHover);
      this.host.style.setProperty("--agy-accent", safeAccent);
      if (this.cursorPathEl) {
        this.cursorPathEl.setAttribute("fill", safeAccent);
      }
    }
    /**
     * 从 sessionStorage 恢复虚拟光标上次坐标
     */
    restoreCursorPosition() {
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
      }
      this.cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    }
    /**
     * 保存虚拟光标当前视口坐标到 sessionStorage
     * @param {number} x 横坐标
     * @param {number} y 纵坐标
     */
    saveCursorPosition(x, y) {
      try {
        sessionStorage.setItem(CURSOR_POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
      } catch {
      }
    }
    /**
     * 根据最新状态快照重新渲染 HUD 状态栏与日志列表
     * @param {Record<string, any>} state 状态对象
     */
    renderState(state) {
      if (!state) return;
      this.lastHudState = { ...state };
      this.mountHost();
      this.applyTheme(state.hudTheme, state.hudAccent);
      const visible = state.hudVisible !== false;
      this.currentDock = state.hudDock === "top" || state.hudDock === "right" ? state.hudDock : "bottom";
      this.hudEl.classList.toggle("hidden", !visible);
      this.hudEl.classList.remove("dock-bottom", "dock-top", "dock-right");
      this.hudEl.classList.add(`dock-${this.currentDock}`);
      this.applyPageOffset(visible, this.currentDock);
      const dockLabels = { bottom: "\u5E95\u90E8", top: "\u9876\u90E8", right: "\u53F3\u4FA7" };
      this.dockBtnEl.textContent = dockLabels[this.currentDock];
      this.logsBtnEl.style.display = this.currentDock === "right" ? "none" : "inline-block";
      if (this.authBtnEl) {
        if (state.allowedTabsOnly) {
          this.authBtnEl.style.display = "inline-block";
          const isAuth = state.currentTabAuthorized !== false;
          this.authBtnEl.textContent = isAuth ? "\u5DF2\u6388\u6743" : "\u6388\u6743\u6B64\u9875";
          this.authBtnEl.className = isAuth ? "agy-btn resume" : "agy-btn pause";
        } else {
          this.authBtnEl.style.display = "none";
        }
      }
      let dotClass = "offline";
      let statusLabel = "\u672A\u8FDE\u63A5";
      if (state.paused) {
        dotClass = "paused";
        statusLabel = "\u5DF2\u6682\u505C";
      } else if (!state.connected) {
        dotClass = "offline";
        statusLabel = "\u672A\u8FDE\u63A5";
      } else if (state.hudState === "working" || state.hudState === "thinking") {
        dotClass = state.hudState;
        statusLabel = "\u64CD\u63A7\u4E2D";
      } else if (state.hudState === "waiting_user") {
        dotClass = "paused";
        statusLabel = "\u7B49\u5F85\u4EBA\u5DE5";
      } else if (state.hudState === "error") {
        dotClass = "error";
        statusLabel = "\u5F02\u5E38";
      } else {
        dotClass = "idle";
        statusLabel = "\u5DF2\u8FDE\u63A5";
      }
      this.dotEl.className = `agy-dot ${dotClass}`;
      this.titleTextEl.textContent = `ChromeBridge \xB7 ${statusLabel}`;
      const showCursor = Boolean(state.connected) && visible;
      this.cursorEl.classList.toggle("visible", showCursor);
      this.cursorEl.classList.toggle("paused", Boolean(state.paused));
      if (state.paused) {
        this.cursorTagEl.textContent = "\u5DF2\u6682\u505C";
      } else if (state.hudState === "working" || state.hudState === "thinking") {
        this.cursorTagEl.textContent = (state.hudMessage || "\u64CD\u63A7\u4E2D").slice(0, 24);
      } else {
        this.cursorTagEl.textContent = "\u5F85\u547D";
      }
      if (state.paused) {
        this.pauseBtnEl.textContent = "\u7EE7\u7EED";
        this.pauseBtnEl.className = "agy-btn resume";
      } else {
        this.pauseBtnEl.textContent = "\u6682\u505C";
        this.pauseBtnEl.className = "agy-btn pause";
      }
      this.currentMsgEl.textContent = state.hudMessage || "\u5F85\u547D\u4E2D";
      this.currentMsgEl.title = state.hudMessage || "";
      if (this.logsDrawerOpen) {
        this.renderLogsIfDirty(state.actionLog);
      }
    }
    /**
     * 仅当日志内容指纹发生变化时才重建时间线 DOM 列表
     * @param {Array<{ ts?: string, text?: string }>} actionLog 日志数组
     */
    renderLogsIfDirty(actionLog) {
      const logs = Array.isArray(actionLog) ? actionLog.slice(0, 12) : [];
      const signature = logs.length === 0 ? "empty" : `${logs.length}:${logs[0]?.ts || ""}:${logs[0]?.text || ""}:${logs[logs.length - 1]?.ts || ""}`;
      if (signature === this.lastLogsSignature) return;
      this.lastLogsSignature = signature;
      this.logListEl.innerHTML = "";
      if (logs.length === 0) {
        const empty = document.createElement("div");
        empty.className = "agy-log-item";
        empty.textContent = "\u6682\u65E0\u64CD\u4F5C\u8BB0\u5F55";
        this.logListEl.appendChild(empty);
        return;
      }
      const frag = document.createDocumentFragment();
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
        frag.appendChild(row);
      }
      this.logListEl.appendChild(frag);
    }
    /**
     * 移动页面内持久虚拟光标到指定视口坐标
     * @param {number} x 视口 X 坐标
     * @param {number} y 视口 Y 坐标
     * @param {string} [tagText] 光标旁状态标签文本
     * @param {boolean} [immediate=false] 是否关闭过渡动画立即定位（拖拽插值时使用）
     */
    moveCursorTo(x, y, tagText, immediate = false) {
      this.mountHost();
      this.cursorEl.classList.toggle("dragging", immediate);
      this.cursorEl.classList.add("visible");
      this.cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      if (tagText) {
        this.cursorTagEl.textContent = tagText.slice(0, 26);
      }
      this.saveCursorPosition(x, y);
    }
    /**
     * 在目标元素周围展示简洁定位框与操作标签
     * @param {Element} el 目标 DOM 元素
     * @param {string} badgeText 标签文字
     * @param {number} [durationMs=1800] 显示持续时间
     * @returns {DOMRect | null} 元素矩形框
     */
    highlightElement(el, badgeText, durationMs = 1800) {
      if (!el || !el.getBoundingClientRect) return null;
      this.mountHost();
      const rect = el.getBoundingClientRect();
      const pad = 3;
      this.highlightEl.style.left = `${Math.max(0, rect.left - pad)}px`;
      this.highlightEl.style.top = `${Math.max(0, rect.top - pad)}px`;
      this.highlightEl.style.width = `${Math.max(12, rect.width + pad * 2)}px`;
      this.highlightEl.style.height = `${Math.max(12, rect.height + pad * 2)}px`;
      this.highlightBadgeEl.textContent = badgeText || el.tagName.toLowerCase();
      if (rect.top < 36) {
        this.highlightBadgeEl.style.top = `${rect.height + pad * 2 + 4}px`;
      } else {
        this.highlightBadgeEl.style.top = "-24px";
      }
      this.highlightEl.classList.add("visible");
      if (this.highlightTimer) clearTimeout(this.highlightTimer);
      this.highlightTimer = setTimeout(() => {
        this.highlightEl.classList.remove("visible");
      }, durationMs);
      return rect;
    }
    /**
     * 临时在页面叠加 Set-of-Mark 视觉编号标注（供截图识别使用）
     * @param {Array<{ uid: string, rect: { left: number, top: number, width: number, height: number } }>} items 标注条目
     * @returns {Promise<void>}
     */
    async showAnnotations(items) {
      if (!this.somLayerEl) return;
      this.mountHost();
      this.somLayerEl.innerHTML = "";
      const frag = document.createDocumentFragment();
      for (const item of items) {
        const box = document.createElement("div");
        box.className = "agy-som-box";
        box.style.left = `${Math.max(0, Math.round(item.rect.left))}px`;
        box.style.top = `${Math.max(0, Math.round(item.rect.top))}px`;
        box.style.width = `${Math.max(10, Math.round(item.rect.width))}px`;
        box.style.height = `${Math.max(10, Math.round(item.rect.height))}px`;
        const tag = document.createElement("span");
        tag.className = "agy-som-tag";
        tag.textContent = item.uid;
        if (item.rect.top < 18) {
          tag.style.top = "0px";
        }
        box.appendChild(tag);
        frag.appendChild(box);
      }
      this.somLayerEl.appendChild(frag);
      this.somLayerEl.classList.add("visible");
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    }
    /**
     * 清除临时 Set-of-Mark 视觉编号标注层
     */
    clearAnnotations() {
      if (!this.somLayerEl) return;
      this.somLayerEl.classList.remove("visible");
      this.somLayerEl.innerHTML = "";
    }
    /**
     * 隐藏或恢复 HUD 栏与虚拟光标（截图时调用，支持保留标注层）
     * @param {boolean} hidden 是否隐藏
     * @param {boolean} [keepAnnotations=false] 是否保留 Set-of-Mark 标注层可见
     * @returns {Promise<void>}
     */
    async setOverlayHidden(hidden, keepAnnotations = false) {
      if (keepAnnotations) {
        const val = hidden ? "none" : "";
        this.hudEl.style.display = val;
        this.cursorEl.style.display = val;
        this.highlightEl.style.display = val;
        if (!hidden) {
          this.host.style.display = "block";
        }
      } else {
        this.host.style.display = hidden ? "none" : "block";
      }
      if (hidden) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      }
    }
  };

  // extension/src/content/snapshot.js
  var STANDARD_INTERACTIVE_SELECTOR = [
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
    "[role='checkbox']",
    "[role='radio']",
    "[role='switch']",
    "[role='option']",
    "[role='slider']",
    "[draggable='true']",
    "[contenteditable='true']",
    "[tabindex]:not([tabindex='-1'])",
    "canvas"
  ].join(",");
  var DROP_TARGET_SELECTOR = "[class*='drop-target'],[class*='dropzone'],[aria-dropeffect]";
  function intersectsViewport(rect) {
    return rect.bottom >= 0 && rect.right >= 0 && rect.top <= window.innerHeight && rect.left <= window.innerWidth;
  }
  function querySelectorAllDeep(root, selector, ignoreHost = null, out = []) {
    if (!root || typeof root.querySelectorAll !== "function") return out;
    try {
      const direct = root.querySelectorAll(selector);
      for (const el of direct) {
        if (ignoreHost && (el === ignoreHost || ignoreHost.contains(el))) continue;
        out.push(el);
      }
    } catch {
    }
    const walkerRoot = root instanceof Document ? root.documentElement : root;
    if (!walkerRoot) return out;
    const children = walkerRoot.querySelectorAll("*");
    for (const host of children) {
      if (ignoreHost && (host === ignoreHost || ignoreHost.contains(host))) continue;
      if (host.shadowRoot) {
        querySelectorAllDeep(host.shadowRoot, selector, ignoreHost, out);
      }
    }
    return out;
  }
  function querySelectorDeep(selector, ignoreHost = null) {
    if (!selector || typeof selector !== "string") return null;
    if (selector.includes(">>>")) {
      const parts = selector.split(">>>").map((s) => s.trim()).filter(Boolean);
      let currentRoot = document;
      let currentEl = null;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        const searchRoot = currentEl?.shadowRoot || currentRoot;
        currentEl = searchRoot?.querySelector(part) || null;
        if (!currentEl) return null;
        if (ignoreHost && (currentEl === ignoreHost || ignoreHost.contains(currentEl))) return null;
        if (i < parts.length - 1) {
          currentRoot = currentEl.shadowRoot || currentEl;
        }
      }
      return currentEl;
    }
    const direct = document.querySelector(selector);
    if (direct && (!ignoreHost || direct !== ignoreHost && !ignoreHost.contains(direct))) {
      return direct;
    }
    const deepMatches = querySelectorAllDeep(document, selector, ignoreHost, []);
    return deepMatches[0] || null;
  }
  var SnapshotCollector = class {
    /**
     * 创建快照采集器实例
     * @param {Element | null} overlayHost HUD 宿主根节点（子 iframe 下可为 null）
     */
    constructor(overlayHost) {
      this.overlayHost = overlayHost || null;
      this.uidRegistry = /* @__PURE__ */ new Map();
    }
    /**
     * 检测元素在页面上是否可见，同时返回其布局矩形与计算样式避免重复计算
     * @param {Element} el 待检测元素
     * @returns {{ rect: DOMRect, style: CSSStyleDeclaration } | null} 不可见时返回 null
     */
    getVisibleRect(el) {
      if (!el || !(el instanceof Element)) return null;
      if (this.overlayHost && (this.overlayHost.contains(el) || el === this.overlayHost)) {
        return null;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return null;
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return null;
      }
      return { rect, style };
    }
    /**
     * 提取元素最易读的标签描述，用于日志和提示气泡
     * @param {Element | null} el DOM 元素
     * @returns {string} 截断后的可读名称
     */
    getElementLabel(el) {
      if (!el) return "element";
      const aria = el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "";
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const placeholder = el.getAttribute?.("placeholder") || "";
      const value = typeof el.value === "string" ? el.value : "";
      return (aria || text || placeholder || value || el.tagName?.toLowerCase() || "element").slice(
        0,
        80
      );
    }
    /**
     * 根据 uid 或 CSS 选择器解析页面上的存活 DOM 元素（自动穿透开放 Shadow DOM）
     * @param {{ uid?: string, selector?: string }} target 定位参数
     * @returns {Element} 解析到的 DOM 元素
     */
    resolveTarget({ uid, selector }) {
      if (uid) {
        const el = this.uidRegistry.get(uid);
        if (el && el.isConnected) return el;
        throw new Error(`Element uid "${uid}" is no longer on the page. Run chrome_snapshot again.`);
      }
      if (selector) {
        const el = querySelectorDeep(selector, this.overlayHost);
        if (el) return el;
        throw new Error(`No element matched selector: ${selector}`);
      }
      throw new Error("Missing uid or selector.");
    }
    /**
     * 查找页面内具备局部滚动能力且尺寸有效的容器（兼容开放 Shadow DOM）
     * @param {number} [limit=12] 最大返回数量
     * @param {string} [prefix=""] 跨 iframe UID 前缀
     * @returns {Array<Record<string, any>>} 滚动容器描述列表
     */
    findScrollableContainers(limit = 12, prefix = "") {
      const containers = [];
      const all = querySelectorAllDeep(
        document,
        "div, main, section, aside, ul, ol, table, tbody",
        this.overlayHost
      );
      let idx = 0;
      for (const el of all) {
        if (containers.length >= limit) break;
        if (el.clientHeight <= 0 && el.clientWidth <= 0) continue;
        const mayScrollY = el.scrollHeight > el.clientHeight + 4;
        const mayScrollX = el.scrollWidth > el.clientWidth + 4;
        if (!mayScrollY && !mayScrollX) continue;
        const vis = this.getVisibleRect(el);
        if (!vis) continue;
        const { rect, style } = vis;
        const oy = style.overflowY;
        const ox = style.overflowX;
        const canScrollY = mayScrollY && (oy === "auto" || oy === "scroll" || oy === "overlay");
        const canScrollX = mayScrollX && (ox === "auto" || ox === "scroll" || ox === "overlay");
        if (!canScrollY && !canScrollX) continue;
        idx += 1;
        const localUid = `s${idx}`;
        this.uidRegistry.set(localUid, el);
        containers.push({
          uid: `${prefix}${localUid}`,
          tag: el.tagName.toLowerCase(),
          id: el.id || void 0,
          className: typeof el.className === "string" ? el.className.trim().slice(0, 80) || void 0 : void 0,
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
            h: Math.round(rect.height)
          }
        });
      }
      return containers;
    }
    /**
     * 补充采集非语义化但明显可点击的元素（`onclick` 或 `cursor: pointer` 独立控件/卡片），避免漏掉前端自定义假按钮
     * @param {Set<Element>} seen 已收录元素集合
     * @param {number} remaining 剩余可收录额度
     * @param {boolean} [viewportOnly=false] 是否仅保留视口交集内元素
     * @returns {Array<{ el: Element, rect: DOMRect, clickable: boolean }>}
     */
    collectPointerClickableCandidates(seen, remaining, viewportOnly = false) {
      if (remaining <= 0) return [];
      const results = [];
      const nodes = querySelectorAllDeep(
        document,
        "[onclick], div, span, li, td, img, svg",
        this.overlayHost
      );
      for (const el of nodes) {
        if (results.length >= remaining) break;
        if (seen.has(el)) continue;
        if (el.closest("a[href],button,[role='button'],[role='link'],[role='menuitem'],[role='tab']")) {
          continue;
        }
        const vis = this.getVisibleRect(el);
        if (!vis) continue;
        const { rect, style } = vis;
        if (viewportOnly && !intersectsViewport(rect)) continue;
        const hasOnClick = el.hasAttribute("onclick");
        if (!hasOnClick) {
          if (rect.width < 10 || rect.height < 10 || rect.width > 560 || rect.height > 220) {
            continue;
          }
          if (style.cursor !== "pointer") continue;
        }
        if (!hasOnClick && el.parentElement) {
          const parentStyle = window.getComputedStyle(el.parentElement);
          if (parentStyle.cursor === "pointer") continue;
        }
        const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
        const aria = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "";
        const isGraphic = el.tagName === "IMG" || el.tagName === "svg";
        if (!hasOnClick && !isGraphic && !aria && (!text || text.length > 80)) {
          continue;
        }
        seen.add(el);
        results.push({ el, rect, clickable: true });
      }
      return results;
    }
    /**
     * 推断元素在无障碍语义视角下的紧凑角色名（供 `compact: true` 模式压缩输出）
     * @param {Element} el DOM 元素
     * @returns {string} 语义角色名
     */
    inferSemanticRole(el) {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === "a") return "link";
      if (tag === "button") return "button";
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox" || t === "radio" || t === "button" || t === "submit" || t === "reset") {
          return t;
        }
        if (t === "range") return "slider";
        return "textbox";
      }
      if (el.isContentEditable) return "textbox";
      return tag;
    }
    /**
     * 将 DOM 元素转换为标准或紧凑语义快照输出条目
     * @param {Element} el 目标元素
     * @param {DOMRect} rect 边界矩形
     * @param {string} uid 输出 uid
     * @param {Record<string, boolean>} [flags={}] 附加标记（draggable / dropTarget / clickable / compact）
     * @returns {Record<string, any>}
     */
    buildElementItem(el, rect, uid, flags = {}) {
      const ariaLabel = el.getAttribute("aria-label") || el.getAttribute("alt") || "";
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
      const placeholder = el.getAttribute("placeholder") || "";
      if (flags.compact) {
        const compactItem = {
          uid,
          role: this.inferSemanticRole(el)
        };
        const name2 = (ariaLabel || text || placeholder || el.getAttribute("name") || "").slice(0, 80);
        if (name2) compactItem.name = name2;
        if ("value" in el && typeof el.value === "string" && el.value) {
          compactItem.value = el.type === "password" ? "***" : el.value.slice(0, 60);
        }
        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
          compactItem.checked = Boolean(el.checked);
        } else if (el.hasAttribute("aria-checked")) {
          compactItem.checked = el.getAttribute("aria-checked") === "true";
        }
        if (el.hasAttribute("aria-expanded")) {
          compactItem.expanded = el.getAttribute("aria-expanded") === "true";
        }
        if (el.hasAttribute("aria-selected")) {
          compactItem.selected = el.getAttribute("aria-selected") === "true";
        }
        if (el.disabled) compactItem.disabled = true;
        if (el.getRootNode() instanceof ShadowRoot) compactItem.inShadowDom = true;
        return compactItem;
      }
      const item = {
        uid,
        tag: el.tagName.toLowerCase(),
        text
      };
      const role = el.getAttribute("role");
      if (role) item.role = role;
      if (ariaLabel) item.ariaLabel = ariaLabel.slice(0, 80);
      if (placeholder) item.placeholder = placeholder.slice(0, 60);
      const type = el.getAttribute("type");
      if (type) item.type = type;
      const name = el.getAttribute("name");
      if (name) item.name = name;
      if (flags.draggable) item.draggable = true;
      if (flags.dropTarget) item.dropTarget = true;
      if (flags.clickable) item.clickable = true;
      if (el.tagName === "A" && el.getAttribute("href")) {
        item.href = el.getAttribute("href").slice(0, 120);
      }
      if ("value" in el && typeof el.value === "string" && el.value) {
        item.value = el.type === "password" ? "***" : el.value.slice(0, 60);
      }
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
        item.checked = Boolean(el.checked);
      } else if (el.hasAttribute("aria-checked")) {
        item.checked = el.getAttribute("aria-checked") === "true";
      }
      if (el.hasAttribute("aria-expanded")) {
        item.expanded = el.getAttribute("aria-expanded") === "true";
      }
      if (el.hasAttribute("aria-selected")) {
        item.selected = el.getAttribute("aria-selected") === "true";
      }
      if (el.multiple) item.multiple = true;
      if (el.readOnly) item.readOnly = true;
      if (el.disabled) item.disabled = true;
      item.rect = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height)
      };
      return item;
    }
    /**
     * 采集当前页面/frame 完整交互快照（支持穿透开放 Shadow DOM、视口裁剪与精简无障碍语义输出）
     * @param {{ maxElements?: number, includeText?: boolean, viewportOnly?: boolean, compact?: boolean, prefix?: string }} [options] 采集配置
     * @returns {Record<string, any>} 页面元数据、元素表、滚动容器表与文本摘要
     */
    takeSnapshot({
      maxElements = 180,
      includeText = true,
      viewportOnly = false,
      compact = false,
      prefix = ""
    } = {}) {
      this.uidRegistry.clear();
      const combinedSelector = `${STANDARD_INTERACTIVE_SELECTOR},[class*='drag']:not([class*='dragon']),${DROP_TARGET_SELECTOR}`;
      const candidates = querySelectorAllDeep(document, combinedSelector, this.overlayHost);
      const elements = [];
      const seen = /* @__PURE__ */ new Set();
      let counter = 0;
      for (const el of candidates) {
        if (elements.length >= maxElements) break;
        const vis = this.getVisibleRect(el);
        if (!vis) continue;
        const { rect, style } = vis;
        if (viewportOnly && !intersectsViewport(rect)) continue;
        const isStandardInteractive = el.matches(STANDARD_INTERACTIVE_SELECTOR);
        const isGrabCursor = style.cursor === "grab" || style.cursor === "grabbing" || style.cursor === "move";
        const isDropTarget = el.matches(DROP_TARGET_SELECTOR);
        if (!isStandardInteractive && !isGrabCursor && !isDropTarget) continue;
        seen.add(el);
        counter += 1;
        const localUid = `e${counter}`;
        this.uidRegistry.set(localUid, el);
        const item = this.buildElementItem(el, rect, `${prefix}${localUid}`, {
          draggable: el.getAttribute("draggable") === "true" || isGrabCursor,
          dropTarget: isDropTarget,
          compact
        });
        if (!compact && el.getRootNode() instanceof ShadowRoot) {
          item.inShadowDom = true;
        }
        elements.push(item);
      }
      const pointerExtras = this.collectPointerClickableCandidates(
        seen,
        Math.min(40, Math.max(0, maxElements - elements.length)),
        viewportOnly
      );
      for (const extra of pointerExtras) {
        counter += 1;
        const localUid = `e${counter}`;
        this.uidRegistry.set(localUid, extra.el);
        const item = this.buildElementItem(extra.el, extra.rect, `${prefix}${localUid}`, {
          clickable: true,
          compact
        });
        if (!compact && extra.el.getRootNode() instanceof ShadowRoot) {
          item.inShadowDom = true;
        }
        elements.push(item);
      }
      const rawScrollables = this.findScrollableContainers(12, prefix);
      const scrollableContainers = compact ? rawScrollables.map(({ uid, tag, id, scrollTop, scrollHeight, clientHeight }) => ({
        uid,
        tag,
        id,
        scrollTop,
        scrollHeight,
        clientHeight
      })) : rawScrollables;
      const result = {
        title: document.title,
        url: location.href,
        compact: Boolean(compact),
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio || 1,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          scrollHeight: document.documentElement.scrollHeight
        },
        elements,
        scrollableContainers
      };
      if (includeText) {
        result.textExcerpt = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 4e3);
      }
      return result;
    }
  };

  // extension/src/content/dom-actions.js
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function isInViewport(rect) {
    return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.left >= 0 && rect.bottom <= window.innerHeight && rect.right <= window.innerWidth;
  }
  function ensureInViewport(el) {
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
      metaKey: set.has("meta") || set.has("cmd") || set.has("command")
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
      metaKey: Boolean(extra.metaKey)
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
      pressure: extra.buttons ? 0.5 : 0
    };
  }
  function buttonNameToCode(button = "left") {
    if (button === "right") return { code: 2, mask: 2 };
    if (button === "middle") return { code: 1, mask: 4 };
    return { code: 0, mask: 1 };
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
      Space: 32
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
      ...modFlags
    };
  }
  function setNativeValue(el, value) {
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function dispatchClickSequence(el, cx, cy, detail, buttonInfo, modFlags) {
    el.dispatchEvent(
      new PointerEvent(
        "pointerdown",
        makePointerEventInit(cx, cy, {
          button: buttonInfo.code,
          buttons: buttonInfo.mask,
          detail,
          ...modFlags
        })
      )
    );
    el.dispatchEvent(
      new MouseEvent(
        "mousedown",
        makeMouseEventInit(cx, cy, {
          button: buttonInfo.code,
          buttons: buttonInfo.mask,
          detail,
          ...modFlags
        })
      )
    );
    if (detail === 1 && typeof el.focus === "function") {
      el.focus({ preventScroll: true });
    }
    el.dispatchEvent(
      new PointerEvent(
        "pointerup",
        makePointerEventInit(cx, cy, {
          button: buttonInfo.code,
          buttons: 0,
          detail,
          ...modFlags
        })
      )
    );
    el.dispatchEvent(
      new MouseEvent(
        "mouseup",
        makeMouseEventInit(cx, cy, {
          button: buttonInfo.code,
          buttons: 0,
          detail,
          ...modFlags
        })
      )
    );
    if (buttonInfo.code === 2) {
      const ctxEv = new MouseEvent(
        "contextmenu",
        makeMouseEventInit(cx, cy, {
          button: 2,
          buttons: 0,
          detail,
          ...modFlags
        })
      );
      el.dispatchEvent(ctxEv);
      return { defaultPrevented: ctxEv.defaultPrevented };
    }
    const clickEv = new MouseEvent(
      "click",
      makeMouseEventInit(cx, cy, {
        button: buttonInfo.code,
        buttons: 0,
        detail,
        ...modFlags
      })
    );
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
  var DomActionExecutor = class {
    /**
     * 构造执行器实例并注册内置动作处理器
     * @param {import("./hud.js").HudOverlayController} hud HUD 控制器
     * @param {import("./snapshot.js").SnapshotCollector} snapshot 快照采集器
     */
    constructor(hud, snapshot) {
      this.hud = hud;
      this.snapshot = snapshot;
      this.inBatchMode = false;
      this.handlers = {};
      this.registerBuiltinHandlers();
    }
    /**
     * 切换批处理静默加速标志
     * @param {boolean} active 是否处于 batch 中
     */
    setBatchMode(active) {
      this.inBatchMode = Boolean(active);
    }
    /**
     * 注册自定义或内置 DOM 动作处理器
     * @param {string} name 动作名称
     * @param {(params: Record<string, any>) => Promise<any> | any} fn 动作处理函数
     */
    registerAction(name, fn) {
      this.handlers[name] = fn;
    }
    /**
     * 执行指定 DOM 动作
     * @param {string} action 动作名称
     * @param {Record<string, any>} [params={}] 动作参数
     * @returns {Promise<any>}
     */
    async execute(action, params = {}) {
      const handler = this.handlers[action];
      if (!handler) {
        throw new Error(`Unsupported DOM action: ${action}`);
      }
      return handler(params);
    }
    /**
     * 将目标滚动到视口内、展示高亮框并移动虚拟光标
     * @param {Element} el 目标元素
     * @param {string} badge 提示标签
     * @param {number} [offsetX=0] 横向偏移
     * @param {number} [offsetY=0] 纵向偏移
     * @returns {Promise<{ cx: number, cy: number, rect: DOMRect | null }>}
     */
    async focusAndHighlight(el, badge, offsetX = 0, offsetY = 0) {
      ensureInViewport(el);
      const rect = this.hud.highlightElement(el, badge);
      if (rect) {
        const cx = rect.left + rect.width / 2 + offsetX;
        const cy = rect.top + rect.height / 2 + offsetY;
        this.hud.moveCursorTo(cx, cy, badge);
        if (!this.inBatchMode) await sleep(12);
        return { cx, cy, rect };
      }
      return { cx: 0, cy: 0, rect: null };
    }
    /**
     * 校验目标元素文本是否命中高风险敏感关键词（在页面侧做最后一道兜底保护）
     * @param {Element} el 目标元素
     * @param {string[]} [keywords] 高风险关键词列表
     */
    assertNotSensitiveElement(el, keywords) {
      if (!Array.isArray(keywords) || keywords.length === 0) return;
      const text = (this.snapshot.getElementLabel(el) || "").toLowerCase();
      if (!text) return;
      for (const kw of keywords) {
        if (text.includes(kw)) {
          const err = new Error(`__SENSITIVE_MATCH__:${kw}`);
          throw err;
        }
      }
    }
    /**
     * 解析点击/悬停目标并定位最终视口坐标
     * @param {Record<string, any>} params 目标参数
     * @returns {Promise<{ el: Element, cx: number, cy: number, label: string }>}
     */
    async resolveClickPoint(params) {
      if (params.uid || params.selector) {
        const el = this.snapshot.resolveTarget(params);
        if (Array.isArray(params.__sensitiveKeywords)) {
          this.assertNotSensitiveElement(el, params.__sensitiveKeywords);
        }
        const label = params.label || this.snapshot.getElementLabel(el);
        const badgePrefix = params.hover ? "HOVER" : params.doubleClick || params.clickCount === 2 ? "DBLCLICK" : "CLICK";
        const badge = `${badgePrefix} \xB7 ${label}`;
        const { cx, cy } = await this.focusAndHighlight(
          el,
          badge,
          params.offsetX || 0,
          params.offsetY || 0
        );
        return { el, cx, cy, label };
      }
      if (typeof params.x === "number" && typeof params.y === "number") {
        const cx = params.x;
        const cy = params.y;
        const el = document.elementFromPoint(cx, cy) || document.body;
        if (el && Array.isArray(params.__sensitiveKeywords)) {
          this.assertNotSensitiveElement(el, params.__sensitiveKeywords);
        }
        const label = params.label || `${this.snapshot.getElementLabel(el)} (${Math.round(cx)},${Math.round(cy)})`;
        const badgePrefix = params.hover ? "HOVER" : "CLICK";
        if (el && el !== document.body) {
          this.hud.highlightElement(el, `${badgePrefix} \xB7 ${label}`);
        }
        this.hud.moveCursorTo(cx, cy, `${badgePrefix} \xB7 ${label}`);
        if (!this.inBatchMode) await sleep(12);
        return { el, cx, cy, label };
      }
      throw new Error("Provide uid, selector, or (x, y) coordinates.");
    }
    /**
     * 解析拖拽起点与终点坐标及对应元素
     * @param {Record<string, any>} params 拖拽参数
     * @returns {{ sourceEl: Element, targetEl: Element, sx: number, sy: number, tx: number, ty: number }}
     */
    resolveDragEndpoints(params) {
      let sourceEl;
      let sx;
      let sy;
      if (params.fromUid || params.fromSelector) {
        sourceEl = this.snapshot.resolveTarget({ uid: params.fromUid, selector: params.fromSelector });
        const sRect = ensureInViewport(sourceEl);
        sx = sRect.left + sRect.width / 2 + (params.fromOffsetX || 0);
        sy = sRect.top + sRect.height / 2 + (params.fromOffsetY || 0);
        this.hud.highlightElement(
          sourceEl,
          `DRAG \xB7 ${params.label || this.snapshot.getElementLabel(sourceEl)}`
        );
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
        targetEl = this.snapshot.resolveTarget({ uid: params.toUid, selector: params.toSelector });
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
      return { sourceEl, targetEl, sx, sy, tx, ty };
    }
    /**
     * 统一注册全部内置 DOM 动作处理器
     */
    registerBuiltinHandlers() {
      this.registerAction("snapshot", (params) => this.snapshot.takeSnapshot(params));
      this.registerAction("get_rect", (params) => {
        let rect;
        if (params.uid || params.selector) {
          const el = this.snapshot.resolveTarget(params);
          rect = ensureInViewport(el);
        } else if (params.clip) {
          rect = params.clip;
        } else {
          throw new Error("Provide uid, selector, or clip.");
        }
        const pad = typeof params.padding === "number" ? params.padding : 8;
        const left = Math.max(0, Math.floor((rect.left ?? rect.x) - pad));
        const top = Math.max(0, Math.floor((rect.top ?? rect.y) - pad));
        const right = Math.min(
          window.innerWidth,
          Math.ceil((rect.left ?? rect.x) + rect.width + pad)
        );
        const bottom = Math.min(
          window.innerHeight,
          Math.ceil((rect.top ?? rect.y) + rect.height + pad)
        );
        return {
          x: left,
          y: top,
          width: Math.max(1, right - left),
          height: Math.max(1, bottom - top),
          dpr: window.devicePixelRatio || 1
        };
      });
      this.registerAction("set_overlay_hidden", async (params) => {
        await this.hud.setOverlayHidden(Boolean(params.hidden), Boolean(params.keepAnnotations));
        return { hidden: Boolean(params.hidden) };
      });
      this.registerAction("set_annotation_badges", async (params) => {
        if (!params.enabled) {
          this.hud.clearAnnotations();
          return { annotated: false, count: 0 };
        }
        if (this.snapshot.uidRegistry.size === 0) {
          this.snapshot.takeSnapshot({ maxElements: 100, includeText: false, viewportOnly: true });
        }
        const maxBadges = Math.max(10, Math.min(120, params.maxBadges ?? 80));
        const items = [];
        for (const [uid, el] of this.snapshot.uidRegistry.entries()) {
          if (items.length >= maxBadges) break;
          if (!uid.startsWith("e") || !el || !el.isConnected) continue;
          const vis = this.snapshot.getVisibleRect(el);
          if (!vis) continue;
          const { rect } = vis;
          if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
            continue;
          }
          items.push({ uid, rect });
        }
        await this.hud.showAnnotations(items);
        return { annotated: true, count: items.length };
      });
      this.registerAction("prepare_click", async (params) => {
        const { el, cx, cy, label } = await this.resolveClickPoint(params);
        return { cx, cy, label, tag: el.tagName.toLowerCase() };
      });
      const clickHandler = async (params, forceDouble = false) => {
        const isDbl = forceDouble || Boolean(params.doubleClick) || params.clickCount === 2;
        const count = isDbl ? 2 : Math.max(1, Math.min(3, params.clickCount || 1));
        const buttonInfo = buttonNameToCode(params.button || "left");
        const modFlags = parseModifiers(params.modifiers);
        const { el, cx, cy, label } = await this.resolveClickPoint({ ...params, doubleClick: isDbl });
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
            new MouseEvent(
              "dblclick",
              makeMouseEventInit(cx, cy, {
                button: 0,
                buttons: 0,
                detail: 2,
                ...modFlags
              })
            )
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
          url: location.href
        };
      };
      this.registerAction("click", (params) => clickHandler(params, false));
      this.registerAction("double_click", (params) => clickHandler(params, true));
      this.registerAction("hover", async (params) => {
        const { el, cx, cy, label } = await this.resolveClickPoint({ ...params, hover: true });
        el.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(cx, cy)));
        el.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(cx, cy)));
        el.dispatchEvent(
          new PointerEvent("pointerenter", { ...makePointerEventInit(cx, cy), bubbles: false })
        );
        el.dispatchEvent(
          new MouseEvent("mouseenter", { ...makeMouseEventInit(cx, cy), bubbles: false })
        );
        el.dispatchEvent(new PointerEvent("pointermove", makePointerEventInit(cx, cy)));
        el.dispatchEvent(new MouseEvent("mousemove", makeMouseEventInit(cx, cy)));
        return {
          hovered: true,
          label,
          tag: el.tagName.toLowerCase(),
          clientX: Math.round(cx * 100) / 100,
          clientY: Math.round(cy * 100) / 100
        };
      });
      this.registerAction("prepare_drag", (params) => {
        const { sourceEl, targetEl, sx, sy, tx, ty } = this.resolveDragEndpoints(params);
        this.hud.moveCursorTo(
          sx,
          sy,
          `DRAG \xB7 ${params.label || this.snapshot.getElementLabel(sourceEl)}`
        );
        return {
          sx,
          sy,
          tx,
          ty,
          sourceLabel: this.snapshot.getElementLabel(sourceEl),
          targetLabel: this.snapshot.getElementLabel(targetEl)
        };
      });
      this.registerAction("drag", async (params) => {
        const steps = Math.max(2, Math.min(60, params.steps ?? 10));
        const durationMs = Math.max(40, Math.min(3e3, params.durationMs ?? 140));
        const { sourceEl, targetEl, sx, sy, tx, ty } = this.resolveDragEndpoints(params);
        this.hud.moveCursorTo(
          sx,
          sy,
          `DRAG \xB7 ${params.label || this.snapshot.getElementLabel(sourceEl)}`,
          true
        );
        sourceEl.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(sx, sy)));
        sourceEl.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(sx, sy)));
        sourceEl.dispatchEvent(
          new PointerEvent("pointerdown", makePointerEventInit(sx, sy, { button: 0, buttons: 1 }))
        );
        sourceEl.dispatchEvent(
          new MouseEvent("mousedown", makeMouseEventInit(sx, sy, { button: 0, buttons: 1 }))
        );
        const isHtml5Drag = sourceEl.getAttribute?.("draggable") === "true" || sourceEl.draggable === true;
        let dataTransfer = null;
        if (isHtml5Drag && typeof DataTransfer === "function") {
          try {
            dataTransfer = new DataTransfer();
            sourceEl.dispatchEvent(
              new DragEvent("dragstart", {
                bubbles: true,
                cancelable: true,
                clientX: sx,
                clientY: sy,
                dataTransfer
              })
            );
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
          this.hud.moveCursorTo(ix, iy, `DRAG \u2192 (${Math.round(ix)}, ${Math.round(iy)})`, true);
          const overEl = document.elementFromPoint(ix, iy) || document.documentElement;
          overEl.dispatchEvent(
            new PointerEvent("pointermove", makePointerEventInit(ix, iy, { button: 0, buttons: 1 }))
          );
          overEl.dispatchEvent(
            new MouseEvent("mousemove", makeMouseEventInit(ix, iy, { button: 0, buttons: 1 }))
          );
          if (dataTransfer) {
            if (overEl !== lastDragOverEl) {
              lastDragOverEl?.dispatchEvent(
                new DragEvent("dragleave", { bubbles: true, clientX: ix, clientY: iy, dataTransfer })
              );
              overEl.dispatchEvent(
                new DragEvent("dragenter", {
                  bubbles: true,
                  cancelable: true,
                  clientX: ix,
                  clientY: iy,
                  dataTransfer
                })
              );
              lastDragOverEl = overEl;
            }
            overEl.dispatchEvent(
              new DragEvent("dragover", {
                bubbles: true,
                cancelable: true,
                clientX: ix,
                clientY: iy,
                dataTransfer
              })
            );
          }
          await sleep(stepDelay);
        }
        const dropEl = document.elementFromPoint(tx, ty) || targetEl || document.documentElement;
        if (dropEl && dropEl !== document.body && dropEl !== document.documentElement) {
          this.hud.highlightElement(dropEl, `DROP \xB7 ${this.snapshot.getElementLabel(dropEl)}`);
        }
        this.hud.moveCursorTo(tx, ty, `DROP \xB7 ${this.snapshot.getElementLabel(dropEl)}`, false);
        if (dataTransfer) {
          dropEl.dispatchEvent(
            new DragEvent("drop", {
              bubbles: true,
              cancelable: true,
              clientX: tx,
              clientY: ty,
              dataTransfer
            })
          );
          sourceEl.dispatchEvent(
            new DragEvent("dragend", { bubbles: true, clientX: tx, clientY: ty, dataTransfer })
          );
        }
        dropEl.dispatchEvent(
          new PointerEvent("pointerup", makePointerEventInit(tx, ty, { button: 0, buttons: 0 }))
        );
        dropEl.dispatchEvent(
          new MouseEvent("mouseup", makeMouseEventInit(tx, ty, { button: 0, buttons: 0 }))
        );
        return {
          dragged: true,
          from: {
            x: Math.round(sx * 100) / 100,
            y: Math.round(sy * 100) / 100,
            label: this.snapshot.getElementLabel(sourceEl)
          },
          to: {
            x: Math.round(tx * 100) / 100,
            y: Math.round(ty * 100) / 100,
            label: this.snapshot.getElementLabel(dropEl)
          },
          steps
        };
      });
      this.registerAction("fill", async (params) => {
        const el = this.snapshot.resolveTarget(params);
        const label = params.label || this.snapshot.getElementLabel(el);
        await this.focusAndHighlight(el, `FILL \xB7 ${label}`);
        if (typeof el.focus === "function") {
          el.focus({ preventScroll: true });
        }
        const existing = el.isContentEditable ? el.textContent || "" : el.value || "";
        const nextVal = params.clear === false ? `${existing}${params.text}` : params.text;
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
      });
      this.registerAction("select_option", async (params) => {
        const el = this.snapshot.resolveTarget(params);
        if (!(el instanceof HTMLSelectElement)) {
          throw new Error(`Target element is <${el.tagName.toLowerCase()}>, expected <select>.`);
        }
        const label = this.snapshot.getElementLabel(el);
        const targetList = Array.isArray(params.values) ? params.values.map((v) => ({ type: "value", v: String(v) })) : Array.isArray(params.texts) ? params.texts.map((v) => ({ type: "text", v: String(v) })) : params.value !== void 0 ? [{ type: "value", v: String(params.value) }] : [{ type: "text", v: String(params.text ?? "") }];
        await this.focusAndHighlight(el, `SELECT \xB7 ${targetList.map((t) => t.v).join(", ")}`);
        const options = Array.from(el.options);
        if (el.multiple && (Array.isArray(params.values) || Array.isArray(params.texts))) {
          for (const opt of options) {
            opt.selected = false;
          }
        }
        const selectedItems = [];
        for (const target of targetList) {
          const match = options.find(
            (opt) => target.type === "value" ? opt.value === target.v : opt.text.trim() === target.v || opt.text.includes(target.v)
          );
          if (!match) {
            throw new Error(`Option not found (${target.v}).`);
          }
          match.selected = true;
          if (!el.multiple) {
            el.value = match.value;
          }
          selectedItems.push({ value: match.value, text: match.text.trim() });
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return {
          selected: true,
          multiple: Boolean(el.multiple),
          label,
          value: selectedItems[0]?.value,
          text: selectedItems[0]?.text,
          selectedOptions: selectedItems
        };
      });
      this.registerAction("check", async (params) => {
        const el = this.snapshot.resolveTarget(params);
        const targetChecked = Boolean(params.checked);
        const label = params.label || this.snapshot.getElementLabel(el);
        const getCurrentChecked = () => {
          if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
            return Boolean(el.checked);
          }
          if (el.hasAttribute("aria-checked")) {
            return el.getAttribute("aria-checked") === "true";
          }
          throw new Error(
            `Element <${el.tagName.toLowerCase()}> is not a checkbox, radio, or ARIA checkable control.`
          );
        };
        const current = getCurrentChecked();
        const { cx, cy } = await this.focusAndHighlight(
          el,
          `${targetChecked ? "CHECK" : "UNCHECK"} \xB7 ${label}`
        );
        if (current === targetChecked) {
          return { checked: current, changed: false, label };
        }
        if (el instanceof HTMLInputElement && el.type === "radio" && !targetChecked) {
          throw new Error("Radio buttons cannot be unchecked directly; select another radio option instead.");
        }
        const modFlags = {};
        dispatchClickSequence(el, cx, cy, 1, buttonNameToCode("left"), modFlags);
        let after = getCurrentChecked();
        if (after === current && el instanceof HTMLInputElement) {
          el.checked = targetChecked;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          after = Boolean(el.checked);
        }
        return { checked: after, changed: after !== current, label };
      });
      this.registerAction("press_key", (params) => {
        const el = params.uid || params.selector ? this.snapshot.resolveTarget(params) : document.activeElement || document.body;
        if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
        const modFlags = parseModifiers(params.modifiers);
        const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
        this.hud.highlightElement(el, `KEY \xB7 ${modPrefix}${params.key}`, 1200);
        const keyInit = buildKeyInit(params.key, modFlags);
        const kd = new KeyboardEvent("keydown", keyInit);
        el.dispatchEvent(kd);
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
      });
      this.registerAction("scroll", async (params) => {
        const direction = params.direction ?? "down";
        const amount = params.amount ?? 600;
        if (params.containerUid || params.containerSelector) {
          const containerEl = this.snapshot.resolveTarget({
            uid: params.containerUid,
            selector: params.containerSelector
          });
          ensureInViewport(containerEl);
          this.hud.highlightElement(containerEl, `SCROLL \xB7 ${direction} ${amount}px`, 1200);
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
            container: this.snapshot.getElementLabel(containerEl),
            scrollTop: Math.round(containerEl.scrollTop),
            scrollLeft: Math.round(containerEl.scrollLeft),
            scrollHeight: Math.round(containerEl.scrollHeight),
            scrollWidth: Math.round(containerEl.scrollWidth),
            clientHeight: Math.round(containerEl.clientHeight),
            clientWidth: Math.round(containerEl.clientWidth)
          };
        }
        if (params.uid || params.selector) {
          const el = this.snapshot.resolveTarget(params);
          await this.focusAndHighlight(el, `SCROLL \xB7 ${this.snapshot.getElementLabel(el)}`);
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
          scrollHeight: document.documentElement.scrollHeight
        };
      });
      this.registerAction("wait", async (params) => {
        const timeoutMs = params.ms ?? 8e3;
        const hasCondition = Boolean(params.text || params.selector || params.urlIncludes);
        if (!hasCondition) {
          await sleep(timeoutMs);
          return { waitedMs: timeoutMs, url: location.href };
        }
        const waitHidden = Boolean(params.hidden);
        const checkMatch = () => {
          if (params.urlIncludes) {
            const hitUrl = location.href.includes(params.urlIncludes);
            if (waitHidden ? !hitUrl : hitUrl) {
              return { matched: "urlIncludes", urlIncludes: params.urlIncludes, hidden: waitHidden, url: location.href };
            }
            return null;
          }
          if (params.selector) {
            const matchedEl = querySelectorDeep(params.selector, this.snapshot.overlayHost);
            const visibleExists = Boolean(matchedEl && this.snapshot.getVisibleRect(matchedEl));
            if (waitHidden ? !visibleExists : Boolean(matchedEl)) {
              return { matched: "selector", selector: params.selector, hidden: waitHidden, url: location.href };
            }
            return null;
          }
          if (params.text) {
            const hasText = (document.body?.innerText || "").includes(params.text);
            if (waitHidden ? !hasText : hasText) {
              return { matched: "text", text: params.text, hidden: waitHidden, url: location.href };
            }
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
          let throttleTimer = null;
          const cleanup = () => {
            if (throttleTimer) {
              clearTimeout(throttleTimer);
              throttleTimer = null;
            }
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
          const scheduleCheck = () => {
            if (settled || throttleTimer) return;
            throttleTimer = setTimeout(() => {
              throttleTimer = null;
              tryResolve();
            }, 30);
          };
          if (!params.urlIncludes) {
            const root = document.documentElement || document.body;
            if (root) {
              observer = new MutationObserver(scheduleCheck);
              observer.observe(root, {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true
              });
            }
          }
          fallbackTimer = setInterval(tryResolve, 60);
          deadlineTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            const condName = params.selector || params.text || params.urlIncludes;
            reject(
              new Error(
                `Timed out waiting for ${waitHidden ? "disappearance of " : ""}${condName}`
              )
            );
          }, timeoutMs);
        });
      });
      this.registerAction("get_text", (params) => {
        const target = params.selector ? querySelectorDeep(params.selector, this.snapshot.overlayHost) : document.body;
        if (!target) {
          throw new Error(`No element matched selector: ${params.selector}`);
        }
        const maxLength = params.maxLength ?? 12e3;
        const text = (target.innerText || target.textContent || "").trim().slice(0, maxLength);
        return { title: document.title, url: location.href, text };
      });
      this.registerAction("search_text", (params) => {
        const query = String(params.query || "");
        if (!query) return { matched: false };
        const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
        const hay = params.caseSensitive ? bodyText : bodyText.toLowerCase();
        const needle = params.caseSensitive ? query : query.toLowerCase();
        const idx = hay.indexOf(needle);
        if (idx === -1) return { matched: false };
        const start = Math.max(0, idx - 60);
        const end = Math.min(bodyText.length, idx + query.length + 100);
        return {
          matched: true,
          snippet: bodyText.slice(start, end)
        };
      });
      this.registerAction("set_status", async (params) => {
        if (this.hud.lastHudState) {
          this.hud.renderState({
            ...this.hud.lastHudState,
            hudState: params.state || this.hud.lastHudState.hudState,
            hudMessage: params.message || this.hud.lastHudState.hudMessage
          });
        }
        if (params.uid || params.selector) {
          const el = this.snapshot.resolveTarget(params);
          await this.focusAndHighlight(el, params.message || "TARGET");
        }
        return { ok: true, state: params.state, message: params.message };
      });
      this.registerAction("test_hud", () => {
        const target = document.querySelector("a, button, input") || document.body;
        if (target) {
          const rect = this.hud.highlightElement(target, "TEST \xB7 \u505C\u9760\u680F\u4E0E\u865A\u62DF\u5149\u6807\u6B63\u5E38", 2e3);
          if (rect) {
            this.hud.moveCursorTo(
              rect.left + rect.width / 2,
              rect.top + rect.height / 2,
              "TEST \xB7 \u5B9A\u4F4D\u6B63\u5E38"
            );
          }
        }
        return { ok: true };
      });
      this.registerAction("tag_file_input", (params) => {
        const el = this.snapshot.resolveTarget(params);
        if (!(el instanceof HTMLInputElement) || el.type !== "file") {
          throw new Error(`Target element is not <input type="file">.`);
        }
        const label = params.label || this.snapshot.getElementLabel(el);
        ensureInViewport(el);
        this.hud.highlightElement(el, `UPLOAD \xB7 ${label}`, 1500);
        const token = `agy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        el.setAttribute("data-agy-file-id", token);
        return {
          token,
          label,
          multiple: Boolean(el.multiple),
          accept: el.accept || ""
        };
      });
      this.registerAction("clear_file_input_tag", (params) => {
        if (!params.token) return { ok: true };
        const el = document.querySelector(`[data-agy-file-id="${params.token}"]`);
        if (el) {
          el.removeAttribute("data-agy-file-id");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return { ok: true };
      });
      this.registerAction("get_iframe_offset", (params) => {
        const targetUrl = String(params.frameUrl || "");
        const stripHash = (u) => {
          const idx = u.indexOf("#");
          return idx === -1 ? u : u.slice(0, idx);
        };
        const normTarget = stripHash(targetUrl);
        const iframes = document.querySelectorAll("iframe, frame");
        for (const frame of iframes) {
          try {
            const cwHref = frame.contentWindow?.location?.href;
            if (cwHref && normTarget && stripHash(cwHref) === normTarget) {
              const rect = frame.getBoundingClientRect();
              return { x: Math.round(rect.left), y: Math.round(rect.top) };
            }
          } catch {
          }
          const rawSrc = frame.getAttribute("src") || frame.src || "";
          let resolvedSrc = rawSrc;
          try {
            if (rawSrc) resolvedSrc = new URL(rawSrc, location.href).href;
          } catch {
          }
          const normSrc = stripHash(resolvedSrc);
          if (normTarget && normSrc && (normSrc === normTarget || normTarget.startsWith(normSrc) || normSrc.startsWith(normTarget))) {
            const rect = frame.getBoundingClientRect();
            return { x: Math.round(rect.left), y: Math.round(rect.top) };
          }
        }
        return { x: 0, y: 0 };
      });
    }
  };

  // extension/src/content/index.js
  function createChildFrameHudStub() {
    return {
      host: null,
      lastHudState: null,
      renderState() {
      },
      moveCursorTo() {
      },
      highlightElement(el) {
        return el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      },
      async showAnnotations() {
      },
      clearAnnotations() {
      },
      async setOverlayHidden() {
      }
    };
  }
  (() => {
    if (window.__AGY_CHROME_BRIDGE_LOADED__) {
      let stillAlive = false;
      try {
        stillAlive = typeof window.__AGY_CHROME_BRIDGE_PING__ === "function" && window.__AGY_CHROME_BRIDGE_PING__();
      } catch {
        stillAlive = false;
      }
      if (stillAlive) return;
      if (typeof window.__AGY_CHROME_BRIDGE_CLEANUP__ === "function") {
        try {
          window.__AGY_CHROME_BRIDGE_CLEANUP__();
        } catch {
        }
      }
    }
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
        executor.execute(msg.action, msg.params || {}).then((result) => sendResponse(result)).catch((err) => {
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
        })().then((res) => sendResponse(res)).catch((err) => {
          sendResponse({ __error: err instanceof Error ? err.message : String(err) });
        });
        return true;
      }
      return false;
    };
    chrome.runtime.onMessage.addListener(onMessage);
    window.__AGY_CHROME_BRIDGE_CLEANUP__ = () => {
      try {
        chrome.runtime.onMessage.removeListener(onMessage);
      } catch {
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
})();
