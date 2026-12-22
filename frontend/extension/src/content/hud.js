/**
 * 页面 HUD 停靠栏、持久虚拟光标与元素定位框控制器模块
 *
 * 职责说明：
 * 1. 创建并守护 Shadow DOM 隔离宿主（`#bab-bridge-host`），向页面注入不遮挡按钮的停靠留白。
 * 2. 实时应用共享主题预设、自定义强调色、字号缩放与间距密度。
 * 3. 通过 `chrome.storage.onChanged` 增量同步状态，减少跨上下文消息开销。
 */

import { BAR_HEIGHT, SIDEBAR_WIDTH, buildHudStylesheet, resolveAppearanceTokens } from "./theme.js";

/** 持久虚拟光标坐标在 sessionStorage 中的键名 */
const CURSOR_POS_KEY = "__bab_bridge_cursor_pos__";

/**
 * 页面可视化 HUD 控制器类
 */
export class HudOverlayController {
  /**
   * 初始化宿主 DOM、Shadow DOM 节点并绑定事件
   */
  constructor() {
    /** 元素定位框自动隐藏定时器 */
    this.highlightTimer = null;
    /** 日志面板是否展开 */
    this.logsDrawerOpen = false;
    /** 当前停靠方位 */
    this.currentDock = "bottom";
    /** 本地状态缓存 */
    this.lastHudState = null;
    /** 上次注入的页面边距 CSS，避免重复重算 */
    this.lastOffsetCss = null;
    /** 上次日志渲染指纹 */
    this.lastLogsSignature = null;
    /** 监听器清理引用 */
    this.onStorageChanged = null;
    this.onVisibilityChange = null;
    this.domGuardObserver = null;
    this.domGuardTimer = null;

    this.host = document.createElement("div");
    this.host.id = "bab-bridge-host";
    this.host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";

    this.pageOffsetStyle = document.createElement("style");
    this.pageOffsetStyle.id = "bab-bridge-offset-style";

    this.shadow = this.host.attachShadow({ mode: "open" });
    this.shadow.innerHTML = `
      <style>${buildHudStylesheet()}</style>

      <div id="bab-som-layer"></div>

      <div id="bab-highlight">
        <div id="bab-highlight-badge">BRIDGE</div>
      </div>

      <div id="bab-cursor">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path d="M4 2L20 11.5L12.6 13.7L9.5 21L4 2Z" fill="#2563eb" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
        <div id="bab-cursor-tag">待命</div>
      </div>

      <div id="bab-hud" class="dock-bottom">
        <div id="bab-hud-main">
          <div class="bab-title-wrap">
            <span id="bab-dot" class="bab-dot offline"></span>
            <span id="bab-title-text">BrowserBridge · 未连接</span>
          </div>
          <div id="bab-current-msg">等待连接本地 MCP 服务...</div>
        </div>

        <div class="bab-actions">
          <button id="bab-auth-btn" class="bab-btn" style="display:none;" title="在标签页隔离模式下授权/撤销当前页">授权</button>
          <button id="bab-dock-btn" class="bab-btn" title="切换停靠位置（底部 / 顶部 / 右侧）">底部</button>
          <button id="bab-logs-btn" class="bab-btn" title="展开/收起操作日志">日志</button>
          <button id="bab-pause-btn" class="bab-btn pause" title="暂停/恢复 AI 操控">暂停</button>
          <button id="bab-hide-btn" class="bab-btn" title="隐藏状态栏（可在扩展图标重新打开）">隐藏</button>
        </div>

        <div id="bab-log-panel">
          <div class="bab-log-header">
            <span>操作时间线</span>
            <button id="bab-clear-btn" class="bab-btn" style="padding:3px 8px;font-size:10px;">清空</button>
          </div>
          <div id="bab-log-list"></div>
        </div>
      </div>
    `;

    this.somLayerEl = this.shadow.getElementById("bab-som-layer");
    this.highlightEl = this.shadow.getElementById("bab-highlight");
    this.highlightBadgeEl = this.shadow.getElementById("bab-highlight-badge");
    this.cursorEl = this.shadow.getElementById("bab-cursor");
    this.cursorTagEl = this.shadow.getElementById("bab-cursor-tag");
    this.cursorPathEl = this.shadow.querySelector("#bab-cursor path");
    this.hudEl = this.shadow.getElementById("bab-hud");
    this.dotEl = this.shadow.getElementById("bab-dot");
    this.titleTextEl = this.shadow.getElementById("bab-title-text");
    this.currentMsgEl = this.shadow.getElementById("bab-current-msg");
    this.authBtnEl = this.shadow.getElementById("bab-auth-btn");
    this.dockBtnEl = this.shadow.getElementById("bab-dock-btn");
    this.logsBtnEl = this.shadow.getElementById("bab-logs-btn");
    this.pauseBtnEl = this.shadow.getElementById("bab-pause-btn");
    this.hideBtnEl = this.shadow.getElementById("bab-hide-btn");
    this.logPanelEl = this.shadow.getElementById("bab-log-panel");
    this.logListEl = this.shadow.getElementById("bab-log-list");
    this.clearBtnEl = this.shadow.getElementById("bab-clear-btn");

    this.mountHost();
    this.restoreCursorPosition();
    this.bindUiEvents();
    this.startDomGuard();
  }

  /**
   * 监听根元素变化，防止单页应用重绘移除 HUD 宿主节点
   */
  startDomGuard() {
    if (typeof MutationObserver === "undefined" || !document.documentElement) return;
    this.domGuardObserver = new MutationObserver(() => {
      if (this.host.isConnected && this.pageOffsetStyle.isConnected) return;
      if (this.domGuardTimer) return;
      this.domGuardTimer = setTimeout(() => {
        this.domGuardTimer = null;
        this.mountHost();
      }, 60);
    });
    this.domGuardObserver.observe(document.documentElement, { childList: true });
  }

  /**
   * 挂载页面占位样式节点与 Shadow DOM 宿主
   */
  mountHost() {
    const head = document.head || document.documentElement;
    if (head && !this.pageOffsetStyle.isConnected) head.appendChild(this.pageOffsetStyle);
    const parent = document.documentElement || document.body;
    if (parent && !this.host.isConnected) parent.appendChild(this.host);
  }

  /**
   * 安全发送扩展内部消息（静默处理扩展重载后的上下文失效）
   * @param {Record<string, any>} message 消息体
   * @param {(response: any) => void} [onSuccess] 成功回调
   */
  safeSendMessage(message, onSuccess) {
    try {
      if (!chrome.runtime?.id) return;
      chrome.runtime.sendMessage(message, (res) => {
        if (chrome.runtime.lastError) return;
        if (typeof onSuccess === "function" && res !== undefined) onSuccess(res);
      });
    } catch {
      // 忽略孤儿脚本异常
    }
  }

  /**
   * 销毁 HUD 控制器并解绑全部监听器与定时器
   */
  destroy() {
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    if (this.domGuardTimer) clearTimeout(this.domGuardTimer);
    this.domGuardObserver?.disconnect();
    if (this.onStorageChanged) {
      try {
        chrome.storage.onChanged.removeListener(this.onStorageChanged);
      } catch {
        // 忽略异常
      }
    }
    if (this.onVisibilityChange) {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.host?.remove();
    this.pageOffsetStyle?.remove();
  }

  /**
   * 绑定 HUD 内部控制按钮与存储增量同步事件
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
      this.safeSendMessage({ type: "hud_set_visibility", visible: false }, (s) => this.renderState(s));
    });

    this.clearBtnEl.addEventListener("click", () => {
      this.safeSendMessage({ type: "hud_clear_logs" }, (s) => this.renderState(s));
    });

    this.safeSendMessage({ type: "hud_get_state" }, (state) => this.renderState(state));

    this.onStorageChanged = (changes, area) => {
      try {
        if (!chrome.runtime?.id) {
          this.destroy();
          return;
        }
        if (area !== "local") return;
        if (!this.lastHudState) {
          this.safeSendMessage({ type: "hud_get_state" }, (state) => this.renderState(state));
          return;
        }
        const watchedKeys = [
          "connected",
          "paused",
          "hudVisible",
          "hudDock",
          "hudTheme",
          "hudAccent",
          "hudFontScale",
          "hudDensity",
          "hudRadius",
          "hudState",
          "hudMessage",
          "actionLog",
        ];
        let dirty = false;
        const next = { ...this.lastHudState };
        for (const key of watchedKeys) {
          if (changes[key] && "newValue" in changes[key]) {
            next[key] = changes[key].newValue;
            dirty = true;
          }
        }
        if (dirty) this.renderState(next);
      } catch {
        this.destroy();
      }
    };
    try {
      chrome.storage.onChanged.addListener(this.onStorageChanged);
    } catch {
      this.onStorageChanged = null;
    }

    this.onVisibilityChange = () => {
      try {
        if (!chrome.runtime?.id) {
          this.destroy();
          return;
        }
        if (document.visibilityState === "visible") {
          this.safeSendMessage({ type: "hud_get_state" }, (state) => this.renderState(state));
        }
      } catch {
        this.destroy();
      }
    };
    document.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  /**
   * 为网页根元素注入与停靠方向匹配的留白，防止遮挡页面原有内容
   * @param {boolean} visible HUD 是否可见
   * @param {"bottom" | "top" | "right"} dock 停靠方向
   */
  applyPageOffset(visible, dock) {
    let nextCss = "";
    if (visible) {
      if (dock === "top") nextCss = `html { padding-top: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
      else if (dock === "right") nextCss = `html { padding-right: ${SIDEBAR_WIDTH}px !important; box-sizing: border-box !important; }`;
      else nextCss = `html { padding-bottom: ${BAR_HEIGHT}px !important; box-sizing: border-box !important; }`;
    }
    if (nextCss === this.lastOffsetCss) return;
    this.lastOffsetCss = nextCss;
    this.pageOffsetStyle.textContent = nextCss;
  }

  /**
   * 将统一外观 Token 写入 Shadow DOM CSS 变量
   * @param {Record<string, any>} state HUD 状态快照
   */
  applyAppearance(state) {
    const tokens = resolveAppearanceTokens({
      themeId: state.hudTheme,
      accent: state.hudAccent,
      fontScale: state.hudFontScale,
      density: state.hudDensity,
      radius: state.hudRadius,
      hudDock: state.hudDock,
    });
    this.host.style.setProperty("--bab-bg", tokens.colors.bg);
    this.host.style.setProperty("--bab-surface", tokens.colors.surface);
    this.host.style.setProperty("--bab-surface-hover", tokens.colors.surfaceHover);
    this.host.style.setProperty("--bab-border", tokens.colors.border);
    this.host.style.setProperty("--bab-text", tokens.colors.text);
    this.host.style.setProperty("--bab-muted", tokens.colors.muted);
    this.host.style.setProperty("--bab-accent", tokens.colors.accent);
    this.host.style.setProperty("--bab-scale", String(tokens.fontScale));
    this.host.style.setProperty("--bab-radius", `${tokens.radius}px`);
    this.host.style.setProperty("--bab-gap", `${tokens.spacing.spaceSm}px`);
    if (this.cursorPathEl) this.cursorPathEl.setAttribute("fill", tokens.colors.accent);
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
      // 忽略异常
    }
    this.cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
  }

  /**
   * 持久化虚拟光标当前视口坐标
   * @param {number} x 横坐标
   * @param {number} y 纵坐标
   */
  saveCursorPosition(x, y) {
    try {
      sessionStorage.setItem(CURSOR_POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
    } catch {
      // 忽略异常
    }
  }

  /**
   * 依据最新状态快照刷新 HUD 界面与时间线
   * @param {Record<string, any>} state 状态对象
   */
  renderState(state) {
    if (!state) return;
    this.lastHudState = { ...state };
    this.mountHost();
    this.applyAppearance(state);

    const visible = state.hudVisible !== false;
    this.currentDock = state.hudDock === "top" || state.hudDock === "right" ? state.hudDock : "bottom";

    this.hudEl.classList.toggle("hidden", !visible);
    this.hudEl.classList.remove("dock-bottom", "dock-top", "dock-right");
    this.hudEl.classList.add(`dock-${this.currentDock}`);
    this.applyPageOffset(visible, this.currentDock);

    const dockLabels = { bottom: "底部", top: "顶部", right: "右侧" };
    this.dockBtnEl.textContent = dockLabels[this.currentDock];
    this.logsBtnEl.style.display = this.currentDock === "right" ? "none" : "inline-block";

    if (this.authBtnEl) {
      if (state.allowedTabsOnly) {
        this.authBtnEl.style.display = "inline-block";
        const isAuth = state.currentTabAuthorized !== false;
        this.authBtnEl.textContent = isAuth ? "已授权" : "授权此页";
        this.authBtnEl.className = isAuth ? "bab-btn resume" : "bab-btn pause";
      } else {
        this.authBtnEl.style.display = "none";
      }
    }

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

    this.dotEl.className = `bab-dot ${dotClass}`;
    this.titleTextEl.textContent = `BrowserBridge · ${statusLabel}`;

    const showCursor = Boolean(state.connected) && visible;
    this.cursorEl.classList.toggle("visible", showCursor);
    this.cursorEl.classList.toggle("paused", Boolean(state.paused));
    if (state.paused) this.cursorTagEl.textContent = "已暂停";
    else if (state.hudState === "working" || state.hudState === "thinking") {
      this.cursorTagEl.textContent = (state.hudMessage || "操控中").slice(0, 24);
    } else {
      this.cursorTagEl.textContent = "待命";
    }

    if (state.paused) {
      this.pauseBtnEl.textContent = "继续";
      this.pauseBtnEl.className = "bab-btn resume";
    } else {
      this.pauseBtnEl.textContent = "暂停";
      this.pauseBtnEl.className = "bab-btn pause";
    }

    this.currentMsgEl.textContent = state.hudMessage || "待命中";
    this.currentMsgEl.title = state.hudMessage || "";

    if (this.logsDrawerOpen) this.renderLogsIfDirty(state.actionLog);
  }

  /**
   * 仅在日志摘要变化时重绘操作时间线列表
   * @param {Array<{ ts?: string, text?: string }>} actionLog 操作日志
   */
  renderLogsIfDirty(actionLog) {
    const logs = Array.isArray(actionLog) ? actionLog.slice(0, 12) : [];
    const signature =
      logs.length === 0
        ? "empty"
        : `${logs.length}:${logs[0]?.ts || ""}:${logs[0]?.text || ""}:${logs[logs.length - 1]?.ts || ""}`;
    if (signature === this.lastLogsSignature) return;
    this.lastLogsSignature = signature;

    this.logListEl.innerHTML = "";
    if (logs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "bab-log-item";
      empty.textContent = "暂无操作记录";
      this.logListEl.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of logs) {
      const row = document.createElement("div");
      row.className = "bab-log-item";
      const tsSpan = document.createElement("span");
      tsSpan.className = "bab-log-ts";
      tsSpan.textContent = item.ts || "";
      const textSpan = document.createElement("span");
      textSpan.className = "bab-log-text";
      textSpan.textContent = item.text || "";
      row.appendChild(tsSpan);
      row.appendChild(textSpan);
      frag.appendChild(row);
    }
    this.logListEl.appendChild(frag);
  }

  /**
   * 移动虚拟光标至目标视口坐标
   * @param {number} x X 坐标
   * @param {number} y Y 坐标
   * @param {string} [tagText] 光标标签文案
   * @param {boolean} [immediate=false] 是否关闭过渡立即到位
   */
  moveCursorTo(x, y, tagText, immediate = false) {
    this.mountHost();
    this.cursorEl.classList.toggle("dragging", immediate);
    this.cursorEl.classList.add("visible");
    this.cursorEl.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
    if (tagText) this.cursorTagEl.textContent = tagText.slice(0, 26);
    this.saveCursorPosition(x, y);
  }

  /**
   * 为目标 DOM 元素展示简洁实线定位框
   * @param {Element} el 目标元素
   * @param {string} badgeText 标签文案
   * @param {number} [durationMs=1800] 展示时长
   * @returns {DOMRect | null}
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
    this.highlightBadgeEl.style.top = rect.top < 36 ? `${rect.height + pad * 2 + 4}px` : "-24px";

    this.highlightEl.classList.add("visible");
    if (this.highlightTimer) clearTimeout(this.highlightTimer);
    this.highlightTimer = setTimeout(() => {
      this.highlightEl.classList.remove("visible");
    }, durationMs);
    return rect;
  }

  /**
   * 临时绘制 Set-of-Mark 元素视觉编号标注（供截图使用）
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
      box.className = "bab-som-box";
      box.style.left = `${Math.max(0, Math.round(item.rect.left))}px`;
      box.style.top = `${Math.max(0, Math.round(item.rect.top))}px`;
      box.style.width = `${Math.max(10, Math.round(item.rect.width))}px`;
      box.style.height = `${Math.max(10, Math.round(item.rect.height))}px`;

      const tag = document.createElement("span");
      tag.className = "bab-som-tag";
      tag.textContent = item.uid;
      if (item.rect.top < 18) tag.style.top = "0px";
      box.appendChild(tag);
      frag.appendChild(box);
    }
    this.somLayerEl.appendChild(frag);
    this.somLayerEl.classList.add("visible");
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  /**
   * 清除 Set-of-Mark 视觉编号层
   */
  clearAnnotations() {
    if (!this.somLayerEl) return;
    this.somLayerEl.classList.remove("visible");
    this.somLayerEl.innerHTML = "";
  }

  /**
   * 截图期间临时隐藏或恢复 HUD 覆盖层
   * @param {boolean} hidden 是否隐藏
   * @param {boolean} [keepAnnotations=false] 是否保留标注层可见
   * @returns {Promise<void>}
   */
  async setOverlayHidden(hidden, keepAnnotations = false) {
    if (keepAnnotations) {
      const val = hidden ? "none" : "";
      this.hudEl.style.display = val;
      this.cursorEl.style.display = val;
      this.highlightEl.style.display = val;
      if (!hidden) this.host.style.display = "block";
    } else {
      this.host.style.display = hidden ? "none" : "block";
    }
    if (hidden) await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
}
