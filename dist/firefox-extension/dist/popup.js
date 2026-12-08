(() => {
  // extension/src/popup/index.js
  var PopupController = class {
    /**
     * 绑定页面 DOM 引用与事件监听
     */
    constructor() {
      this.dotEl = document.getElementById("dot");
      this.badgeTextEl = document.getElementById("badgeText");
      this.statusMsgEl = document.getElementById("statusMsg");
      this.wsUrlInput = document.getElementById("wsUrlInput");
      this.saveWsBtn = document.getElementById("saveWsBtn");
      this.pauseBtn = document.getElementById("pauseBtn");
      this.hudBtn = document.getElementById("hudBtn");
      this.testHudBtn = document.getElementById("testHudBtn");
      this.clearLogsBtn = document.getElementById("clearLogsBtn");
      this.customAccentInput = document.getElementById("customAccentInput");
      this.protectedDomainsInput = document.getElementById("protectedDomainsInput");
      this.guardToggleBtn = document.getElementById("guardToggleBtn");
      this.saveProtectionBtn = document.getElementById("saveProtectionBtn");
      this.isolationToggleBtn = document.getElementById("isolationToggleBtn");
      this.authTabBtn = document.getElementById("authTabBtn");
      this.dockButtons = Array.from(document.querySelectorAll("[data-dock]"));
      this.themeButtons = Array.from(document.querySelectorAll("[data-theme-choice]"));
      this.accentSwatches = Array.from(document.querySelectorAll("[data-accent]"));
      this.guardEnabled = true;
      this.allowedTabsOnly = false;
      this.storageSyncTimer = null;
      this.bindEvents();
    }
    /**
     * 安全发送扩展消息，忽略 lastError 避免关闭或重载时产生控制台噪音
     * @param {Record<string, any>} payload 消息对象
     * @param {(res: any) => void} [cb] 回调
     */
    sendMessage(payload, cb) {
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          if (chrome.runtime.lastError) return;
          if (typeof cb === "function") cb(res);
        });
      } catch {
      }
    }
    /**
     * 根据状态对象刷新弹窗视图与主题变量
     * @param {Record<string, any>} state 后台返回的状态快照
     */
    render(state) {
      if (!state) return;
      const theme = state.hudTheme === "light" ? "light" : "dark";
      const accent = typeof state.hudAccent === "string" && /^#[0-9a-fA-F]{6}$/.test(state.hudAccent) ? state.hudAccent : "#2563eb";
      document.body.dataset.theme = theme;
      document.documentElement.style.setProperty("--accent", accent);
      this.customAccentInput.value = accent;
      for (const btn of this.themeButtons) {
        btn.classList.toggle("active-choice", btn.dataset.themeChoice === theme);
      }
      for (const swatch of this.accentSwatches) {
        swatch.classList.toggle(
          "active",
          swatch.dataset.accent?.toLowerCase() === accent.toLowerCase()
        );
      }
      if (state.paused) {
        this.dotEl.className = "dot paused";
        this.badgeTextEl.textContent = "\u5DF2\u6682\u505C";
        this.pauseBtn.textContent = "\u6062\u590D\u64CD\u63A7";
        this.pauseBtn.className = "good";
      } else if (state.connected) {
        this.dotEl.className = "dot on";
        this.badgeTextEl.textContent = "\u5DF2\u8FDE\u63A5";
        this.pauseBtn.textContent = "\u6682\u505C\u64CD\u63A7";
        this.pauseBtn.className = "warn";
      } else {
        this.dotEl.className = "dot";
        this.badgeTextEl.textContent = "\u672A\u8FDE\u63A5";
        this.pauseBtn.textContent = "\u6682\u505C\u64CD\u63A7";
        this.pauseBtn.className = "warn";
      }
      this.statusMsgEl.textContent = state.hudMessage || "\u5F85\u547D";
      this.hudBtn.textContent = state.hudVisible === false ? "\u663E\u793A\u72B6\u6001\u680F" : "\u9690\u85CF\u72B6\u6001\u680F";
      const activeDock = state.hudDock || "bottom";
      for (const btn of this.dockButtons) {
        btn.classList.toggle("active-choice", btn.dataset.dock === activeDock);
      }
      if (document.activeElement !== this.protectedDomainsInput && Array.isArray(state.protectedDomains)) {
        this.protectedDomainsInput.value = state.protectedDomains.join(", ");
      }
      this.guardEnabled = state.guardSensitiveActions !== false;
      this.guardToggleBtn.textContent = this.guardEnabled ? "\u9AD8\u98CE\u9669\u786E\u8BA4\uFF1A\u5DF2\u5F00\u542F" : "\u9AD8\u98CE\u9669\u786E\u8BA4\uFF1A\u5DF2\u5173\u95ED";
      this.guardToggleBtn.className = this.guardEnabled ? "good" : "";
      this.allowedTabsOnly = Boolean(state.allowedTabsOnly);
      if (this.isolationToggleBtn) {
        this.isolationToggleBtn.textContent = this.allowedTabsOnly ? "\u6807\u7B7E\u9875\u9694\u79BB\uFF1A\u5DF2\u5F00\u542F" : "\u6807\u7B7E\u9875\u9694\u79BB\uFF1A\u5DF2\u5173\u95ED";
        this.isolationToggleBtn.className = this.allowedTabsOnly ? "good" : "";
      }
      if (this.authTabBtn) {
        this.authTabBtn.disabled = !this.allowedTabsOnly;
        chrome.tabs?.query({ active: true, lastFocusedWindow: true }, (tabs) => {
          if (chrome.runtime.lastError || !tabs?.[0]) return;
          const authorizedList = Array.isArray(state.authorizedTabIds) ? state.authorizedTabIds : [];
          const isAuth = authorizedList.includes(tabs[0].id);
          this.authTabBtn.textContent = !this.allowedTabsOnly ? "\u6388\u6743\u5F53\u524D\u9875" : isAuth ? "\u64A4\u9500\u5F53\u524D\u9875\u6388\u6743" : "\u6388\u6743\u5F53\u524D\u9875";
          this.authTabBtn.className = this.allowedTabsOnly && !isAuth ? "primary" : "";
        });
      }
    }
    /**
     * 注册按钮点击与存储变化监听器
     */
    bindEvents() {
      for (const btn of this.dockButtons) {
        btn.addEventListener("click", () => {
          chrome.runtime.sendMessage(
            { type: "hud_set_dock", dock: btn.dataset.dock },
            (s) => this.render(s)
          );
        });
      }
      for (const btn of this.themeButtons) {
        btn.addEventListener("click", () => {
          chrome.runtime.sendMessage(
            { type: "hud_set_theme", theme: btn.dataset.themeChoice },
            (s) => this.render(s)
          );
        });
      }
      for (const swatch of this.accentSwatches) {
        swatch.addEventListener("click", () => {
          chrome.runtime.sendMessage(
            { type: "hud_set_theme", accent: swatch.dataset.accent },
            (s) => this.render(s)
          );
        });
      }
      this.customAccentInput.addEventListener("change", () => {
        chrome.runtime.sendMessage(
          { type: "hud_set_theme", accent: this.customAccentInput.value },
          (s) => this.render(s)
        );
      });
      this.guardToggleBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage(
          {
            type: "popup_update_protection",
            guardSensitiveActions: !this.guardEnabled
          },
          (s) => this.render(s)
        );
      });
      this.saveProtectionBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage(
          {
            type: "popup_update_protection",
            domainsText: this.protectedDomainsInput.value,
            guardSensitiveActions: this.guardEnabled
          },
          (s) => {
            this.render(s);
            this.statusMsgEl.textContent = "\u5DF2\u4FDD\u5B58\u4FDD\u62A4\u57DF\u540D\u89C4\u5219";
          }
        );
      });
      if (this.isolationToggleBtn) {
        this.isolationToggleBtn.addEventListener("click", () => {
          this.sendMessage(
            {
              type: "popup_set_tab_isolation",
              allowedTabsOnly: !this.allowedTabsOnly
            },
            (s) => this.render(s)
          );
        });
      }
      if (this.authTabBtn) {
        this.authTabBtn.addEventListener("click", () => {
          this.sendMessage({ type: "popup_toggle_active_tab_auth" }, (res) => {
            if (res?.state) this.render(res.state);
          });
        });
      }
      this.saveWsBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage(
          { type: "popup_update_ws_url", wsUrl: this.wsUrlInput.value },
          () => setTimeout(
            () => chrome.runtime.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)),
            350
          )
        );
      });
      this.pauseBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "hud_toggle_pause" }, (s) => this.render(s));
      });
      this.hudBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "hud_get_state" }, (state) => {
          const nextVisible = state?.hudVisible === false;
          chrome.runtime.sendMessage(
            { type: "hud_set_visibility", visible: nextVisible },
            (s) => this.render(s)
          );
        });
      });
      this.testHudBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "popup_test_hud" }, (res) => {
          if (res && !res.ok && res.error) {
            this.statusMsgEl.textContent = `\u6D4B\u8BD5\u5931\u8D25: ${res.error}`;
          } else {
            chrome.runtime.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
          }
        });
      });
      this.clearLogsBtn.addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "hud_clear_logs" }, (s) => this.render(s));
      });
      let debounceTimer = null;
      chrome.storage.onChanged.addListener((_changes, area) => {
        if (area !== "local") return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
        }, 50);
      });
    }
    /**
     * 初始化弹窗：加载本地保存的 WS 地址并拉取初始状态
     * @returns {Promise<void>}
     */
    async init() {
      const stored = await chrome.storage.local.get(["wsUrl"]);
      if (stored.wsUrl) this.wsUrlInput.value = stored.wsUrl;
      chrome.runtime.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
    }
  };
  new PopupController().init();
})();
