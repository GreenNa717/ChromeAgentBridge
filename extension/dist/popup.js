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
      this.updateStatusTextEl = document.getElementById("updateStatusText");
      this.checkUpdateBtn = document.getElementById("checkUpdateBtn");
      this.applyUpdateBtn = document.getElementById("applyUpdateBtn");
      this.dismissUpdateBtn = document.getElementById("dismissUpdateBtn");
      this.dockButtons = Array.from(document.querySelectorAll("[data-dock]"));
      this.themeButtons = Array.from(document.querySelectorAll("[data-theme-choice]"));
      this.accentSwatches = Array.from(document.querySelectorAll("[data-accent]"));
      this.guardEnabled = true;
      this.allowedTabsOnly = false;
      this.latestUpdateInfo = null;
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
      if (this.checkUpdateBtn) {
        this.checkUpdateBtn.addEventListener("click", () => {
          this.checkForUpdates(true);
        });
      }
      if (this.applyUpdateBtn) {
        this.applyUpdateBtn.addEventListener("click", () => {
          this.applyUpdate();
        });
      }
      if (this.dismissUpdateBtn) {
        this.dismissUpdateBtn.addEventListener("click", () => {
          this.applyUpdateBtn.hidden = true;
          this.dismissUpdateBtn.hidden = true;
          const ver = chrome.runtime.getManifest?.().version || "1.3.0";
          this.updateStatusTextEl.textContent = `\u5DF2\u8DF3\u8FC7\u672C\u6B21\u66F4\u65B0\u63D0\u793A\uFF08\u5F53\u524D v${ver}\uFF09`;
        });
      }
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
     * 由当前 WebSocket 地址推导本地桥接 HTTP 基地址
     * @returns {string} HTTP 基地址
     */
    getBridgeHttpBase() {
      const raw = String(this.wsUrlInput?.value || "ws://127.0.0.1:18923").trim();
      try {
        const parsed = new URL(raw);
        const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
        return `${protocol}//${parsed.host}`;
      } catch {
        return "http://127.0.0.1:18923";
      }
    }
    /**
     * 比较三段式语义版本号大小
     * @param {string} a 版本 A
     * @param {string} b 版本 B
     * @returns {number} a > b 返回 1，a < b 返回 -1，否则返回 0
     */
    compareSemver(a, b) {
      const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
      const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
      const len = Math.max(pa.length, pb.length, 3);
      for (let i = 0; i < len; i += 1) {
        const va = pa[i] || 0;
        const vb = pb[i] || 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
      }
      return 0;
    }
    /**
     * 自动检测 GitHub 更新（优先复用本地 Hub `/update-check` 缓存接口，离线时回退直连 GitHub）
     * @param {boolean} [force] 是否强制跳过缓存立即刷新
     * @returns {Promise<void>}
     */
    async checkForUpdates(force = false) {
      if (!this.updateStatusTextEl) return;
      const localVer = chrome.runtime.getManifest?.().version || "1.3.0";
      if (force) {
        this.updateStatusTextEl.textContent = `\u5F53\u524D v${localVer} \xB7 \u6B63\u5728\u68C0\u67E5\u66F4\u65B0...`;
      }
      if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = true;
      let info = null;
      try {
        const resp = await fetch(
          `${this.getBridgeHttpBase()}/update-check${force ? "?force=1" : ""}`,
          { cache: "no-store" }
        );
        if (resp.ok) {
          const data = await resp.json();
          if (data && typeof data === "object") {
            info = { ...data, viaLocalHub: true };
          }
        }
      } catch {
      }
      if (!info) {
        try {
          const pkgResp = await fetch(
            "https://raw.githubusercontent.com/GreenNa717/ChromeAgentBridge/main/package.json",
            { cache: "no-store" }
          );
          if (!pkgResp.ok) throw new Error(`HTTP ${pkgResp.status}`);
          const remotePkg = await pkgResp.json();
          const latestVer = String(remotePkg?.version || localVer).trim();
          const hasUpdate = this.compareSemver(latestVer, localVer) > 0;
          info = {
            ok: true,
            viaLocalHub: false,
            canAutoUpdate: false,
            hasUpdate,
            currentVersion: localVer,
            latestVersion: latestVer,
            repoUrl: "https://github.com/GreenNa717/ChromeAgentBridge",
            reason: hasUpdate ? `\u53D1\u73B0\u65B0\u7248\u672C v${latestVer}\uFF08\u5F53\u524D v${localVer}\uFF09` : `\u5DF2\u662F\u6700\u65B0\u7248\u672C (v${localVer})`
          };
        } catch (err) {
          info = {
            ok: false,
            hasUpdate: false,
            currentVersion: localVer,
            reason: `\u5F53\u524D v${localVer} \xB7 \u66F4\u65B0\u68C0\u6D4B\u5931\u8D25: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      }
      this.latestUpdateInfo = info;
      if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = false;
      this.renderUpdateStatus(info);
    }
    /**
     * 渲染更新检测结果并控制「立即更新 / 暂不更新」询问按钮显隐
     * @param {Record<string, any>} info 更新检测结果对象
     */
    renderUpdateStatus(info) {
      if (!this.updateStatusTextEl || !info) return;
      if (info.hasUpdate) {
        const label = info.latestCommit ? `v${info.latestVersion || info.currentVersion} (${info.latestCommit})` : `v${info.latestVersion || info.currentVersion}`;
        this.updateStatusTextEl.textContent = `\u53D1\u73B0\u53EF\u7528\u66F4\u65B0 ${label}\uFF0C\u662F\u5426\u7ACB\u5373\u66F4\u65B0\uFF1F`;
        if (this.applyUpdateBtn) {
          this.applyUpdateBtn.hidden = false;
          this.applyUpdateBtn.textContent = info.viaLocalHub && info.canAutoUpdate ? "\u7ACB\u5373\u66F4\u65B0" : "\u524D\u5F80 GitHub";
        }
        if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = false;
      } else {
        this.updateStatusTextEl.textContent = info.reason || `\u5DF2\u662F\u6700\u65B0\u7248\u672C (v${info.currentVersion || "1.3.0"})`;
        if (this.applyUpdateBtn) this.applyUpdateBtn.hidden = true;
        if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = true;
      }
    }
    /**
     * 响应用户确认执行一键拉取构建更新，或打开 GitHub 发布页
     * @returns {Promise<void>}
     */
    async applyUpdate() {
      const info = this.latestUpdateInfo;
      if (!info) return;
      if (!info.viaLocalHub || !info.canAutoUpdate) {
        const url = info.repoUrl || "https://github.com/GreenNa717/ChromeAgentBridge";
        if (chrome.tabs?.create) {
          chrome.tabs.create({ url });
        } else {
          window.open(url, "_blank");
        }
        return;
      }
      if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = true;
      if (this.applyUpdateBtn) this.applyUpdateBtn.disabled = true;
      if (this.dismissUpdateBtn) this.dismissUpdateBtn.disabled = true;
      this.updateStatusTextEl.textContent = "\u6B63\u5728\u4ECE GitHub \u62C9\u53D6\u66F4\u65B0\u5E76\u91CD\u65B0\u6784\u5EFA\uFF0C\u8BF7\u7A0D\u5019...";
      try {
        const resp = await fetch(`${this.getBridgeHttpBase()}/update-apply`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}"
        });
        const result = await resp.json();
        if (result.ok) {
          this.updateStatusTextEl.textContent = result.message || "\u66F4\u65B0\u5DF2\u5B8C\u6210\uFF01";
          if (this.applyUpdateBtn) this.applyUpdateBtn.hidden = true;
          if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = true;
        } else {
          this.updateStatusTextEl.textContent = result.error || "\u66F4\u65B0\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u5DE5\u4F5C\u533A\u72B6\u6001";
        }
      } catch (err) {
        this.updateStatusTextEl.textContent = `\u66F4\u65B0\u8BF7\u6C42\u5F02\u5E38: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = false;
        if (this.applyUpdateBtn) this.applyUpdateBtn.disabled = false;
        if (this.dismissUpdateBtn) this.dismissUpdateBtn.disabled = false;
      }
    }
    /**
     * 初始化弹窗：加载本地保存的 WS 地址并拉取初始状态与更新检测
     * @returns {Promise<void>}
     */
    async init() {
      const stored = await chrome.storage.local.get(["wsUrl"]);
      if (stored.wsUrl) this.wsUrlInput.value = stored.wsUrl;
      chrome.runtime.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
      this.checkForUpdates(false);
    }
  };
  new PopupController().init();
})();
