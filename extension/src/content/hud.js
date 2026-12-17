/**
 * 页面 HUD 浮层、持久虚拟光标与元素高亮控制器模块
 *
 * 职责说明：
 * 1. 创建并维护 Shadow DOM 隔离宿主，向页面注入无遮挡停靠边距。
 * 2. 渲染停靠状态栏、操作日志面板、虚拟光标与元素定位框。
 * 3. 通过 `storage.onChanged` 增量同步状态，消除多余扩展消息往返。
 */

import {
  BAR_HEIGHT,
  SIDEBAR_WIDTH,
  HUD_THEME_PRESETS,
  buildHudStylesheet,
} from "./theme.js";

/** 持久光标在 sessionStorage 中的存储键 */
const CURSOR_POS_KEY = "__cab_bridge_cursor_pos__";

/**
 * 页面可视化 HUD 控制器类
 */
export class HudOverlayController {
  /**
   * 初始化宿主 DOM 与 Shadow DOM 节点结构
   */
  constructor() {
    /** 当前元素高亮自动隐藏定时器 */
    this.highlightTimer = null;
    /** 日志抽屉是否展开 */
    this.logsDrawerOpen = false;
    /** 当前停靠方位 */
    this.currentDock = "bottom";
    /** 本地缓存的最新 HUD 状态 */
    this.lastHudState = null;
    /** 上一次注入到页面的偏移 CSS 规则，避免重复触发样式重算 */
    this.lastOffsetCss = null;
    /** 上一次渲染的操作日志指纹，避免未变化时重建 DOM */
    this.lastLogsSignature = null;
    /** 绑定的存储变更与可见性回调引用（供销毁清理使用） */
    this.onStorageChanged = null;
    this.onVisibilityChange = null;
    this.domGuardObserver = null;
    this.domGuardTimer = null;

    this.host = document.createElement("div");
    this.host.id = "cab-bridge-host";
    this.host.style.cssText =
      "position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;border:0;";

    this.pageOffsetStyle = document.createElement("style");
    this.pageOffsetStyle.id = "cab-bridge-offset-style";

    this.shadow = this.host.attachShadow({ mode: "open" });
    this.shadow.innerHTML = `
      <style>${buildHudStylesheet()}</style>

      <div id="cab-som-layer"></div>

      <div id="cab-highlight">
        <div id="cab-highlight-badge">BRIDGE</div>
      </div>

      <div id="cab-cursor">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none">
          <path d="M4 2L20 11.5L12.6 13.7L9.5 21L4 2Z" fill="#2563eb" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>
        </svg>
        <div id="cab-cursor-tag">待命</div>
      </div>

      <div id="cab-hud" class="dock-bottom">
        <div id="cab-hud-main">
          <div class="cab-title-wrap">
            <span id="cab-dot" class="cab-dot offline"></span>
            <span id="cab-title-text">ChromeBridge · 未连接</span>
          </div>
          <div id="cab-current-msg">等待连接本地 MCP 服务...</div>
        </div>

        <div class="cab-actions">
          <button id="cab-auth-btn" class="cab-btn" style="display:none;" title="在标签页隔离模式下授权/撤销当前页">授权</button>
          <button id="cab-dock-btn" class="cab-btn" title="切换停靠位置（底部 / 顶部 / 右侧）">底部</button>
          <button id="cab-logs-btn" class="cab-btn" title="展开/收起操作日志">日志</button>
          <button id="cab-pause-btn" class="cab-btn pause" title="暂停/恢复 AI 操控">暂停</button>
          <button id="cab-hide-btn" class="cab-btn" title="隐藏状态栏（可在扩展图标重新打开）">隐藏</button>
        </div>

        <div id="cab-log-panel">
          <div class="cab-log-header">
            <span>操作时间线</span>
            <button id="cab-clear-btn" class="cab-btn" style="padding:2px 8px;font-size:10px;">清空</button>
          </div>
          <div id="cab-log-list"></div>
        </div>
      </div>
    `;

    this.somLayerEl = this.shadow.getElementById("cab-som-layer");
    this.highlightEl = this.shadow.getElementById("cab-highlight");
    this.highlightBadgeEl = this.shadow.getElementById("cab-highlight-badge");
    this.cursorEl = this.shadow.getElementById("cab-cursor");
    this.cursorTagEl = this.shadow.getElementById("cab-cursor-tag");
    this.cursorPathEl = this.shadow.querySelector("#cab-cursor path");
    this.hudEl = this.shadow.getElementById("cab-hud");
    this.dotEl = this.shadow.getElementById("cab-dot");
    this.titleTextEl = this.shadow.getElementById("cab-title-text");
    this.currentMsgEl = this.shadow.getElementById("cab-current-msg");
    this.authBtnEl = this.shadow.getElementById("cab-auth-btn");
    this.dockBtnEl = this.shadow.getElementById("cab-dock-btn");
    this.logsBtnEl = this.shadow.getElementById("cab-logs-btn");
    this.pauseBtnEl = this.shadow.getElementById("cab-pause-btn");
    this.hideBtnEl = this.shadow.getElementById("cab-hide-btn");
    this.logPanelEl = this.shadow.getElementById("cab-log-panel");
    this.logListEl = this.shadow.getElementById("cab-log-list");
    this.clearBtnEl = this.shadow.getElementById("cab-clear-btn");

    this.mountHost();
    this.restoreCursorPosition();
    this.bindUiEvents();
    this.startDomGuard();
  }

  /**
   * 监听根元素子节点变更，防止 SPA 水合渲染冲掉 HUD 宿主或占位样式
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
        if (typeof onSuccess === "function" && res !== undefined) {
          onSuccess(res);
        }
      });
    } catch {
      // 忽略扩展上下文失效后的孤儿点击异常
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
    if (this.domGuardTimer) {
      clearTimeout(this.domGuardTimer);
      this.domGuardTimer = null;
    }
    if (this.domGuardObserver) {
      this.domGuardObserver.disconnect();
      this.domGuardObserver = null;
    }
    if (this.onStorageChanged) {
      try {
        chrome.storage.onChanged.removeListener(this.onStorageChanged);
      } catch {
        // 忽略失效上下文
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
      this.safeSendMessage({ type: "hud_set_visibility", visible: false }, (s) =>
        this.renderState(s)
      );
    });

    this.clearBtnEl.addEventListener("click", () => {
      this.safeSendMessage({ type: "hud_clear_logs" }, (s) => this.renderState(s));
    });

    this.safeSendMessage({ type: "hud_get_state" }, (state) => {
      this.renderState(state);
    });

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
        const keys = [
          "connected",
          "paused",
          "hudVisible",
          "hudDock",
          "hudTheme",
          "hudAccent",
          "hudState",
          "hudMessage",
          "actionLog",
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
    const safeAccent = typeof accent === "string" && /^#[0-9a-fA-F]{6}$/.test(accent)
      ? accent
      : "#2563eb";
    this.host.style.setProperty("--cab-bg", preset.bg);
    this.host.style.setProperty("--cab-surface", preset.surface);
    this.host.style.setProperty("--cab-border", preset.border);
    this.host.style.setProperty("--cab-text", preset.text);
    this.host.style.setProperty("--cab-muted", preset.muted);
    this.host.style.setProperty("--cab-btn-bg", preset.btnBg);
    this.host.style.setProperty("--cab-btn-hover", preset.btnHover);
    this.host.style.setProperty("--cab-accent", safeAccent);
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
      // 忽略存储读取异常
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
      // 忽略存储写入异常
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
    this.currentDock =
      state.hudDock === "top" || state.hudDock === "right" ? state.hudDock : "bottom";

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
        this.authBtnEl.className = isAuth ? "cab-btn resume" : "cab-btn pause";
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

    this.dotEl.className = `cab-dot ${dotClass}`;
    this.titleTextEl.textContent = `ChromeBridge · ${statusLabel}`;

    const showCursor = Boolean(state.connected) && visible;
    this.cursorEl.classList.toggle("visible", showCursor);
    this.cursorEl.classList.toggle("paused", Boolean(state.paused));
    if (state.paused) {
      this.cursorTagEl.textContent = "已暂停";
    } else if (state.hudState === "working" || state.hudState === "thinking") {
      this.cursorTagEl.textContent = (state.hudMessage || "操控中").slice(0, 24);
    } else {
      this.cursorTagEl.textContent = "待命";
    }

    if (state.paused) {
      this.pauseBtnEl.textContent = "继续";
      this.pauseBtnEl.className = "cab-btn resume";
    } else {
      this.pauseBtnEl.textContent = "暂停";
      this.pauseBtnEl.className = "cab-btn pause";
    }

    this.currentMsgEl.textContent = state.hudMessage || "待命中";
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
    const signature =
      logs.length === 0
        ? "empty"
        : `${logs.length}:${logs[0]?.ts || ""}:${logs[0]?.text || ""}:${logs[logs.length - 1]?.ts || ""}`;
    if (signature === this.lastLogsSignature) return;
    this.lastLogsSignature = signature;

    this.logListEl.innerHTML = "";
    if (logs.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cab-log-item";
      empty.textContent = "暂无操作记录";
      this.logListEl.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const item of logs) {
      const row = document.createElement("div");
      row.className = "cab-log-item";
      const tsSpan = document.createElement("span");
      tsSpan.className = "cab-log-ts";
      tsSpan.textContent = item.ts || "";
      const textSpan = document.createElement("span");
      textSpan.className = "cab-log-text";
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
      box.className = "cab-som-box";
      box.style.left = `${Math.max(0, Math.round(item.rect.left))}px`;
      box.style.top = `${Math.max(0, Math.round(item.rect.top))}px`;
      box.style.width = `${Math.max(10, Math.round(item.rect.width))}px`;
      box.style.height = `${Math.max(10, Math.round(item.rect.height))}px`;

      const tag = document.createElement("span");
      tag.className = "cab-som-tag";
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
}
