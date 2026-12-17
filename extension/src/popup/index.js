import { compareSemver, isLoopbackUrl } from "../../../shared/semver.js";

/**
 * Chrome 扩展弹窗前端控制器模块（极简自发现视图 + 折叠高级设置）
 */
class PopupController {
  constructor() {
    this.dotEl = document.getElementById("dot");
    this.badgeTextEl = document.getElementById("badgeText");
    this.hubStateTextEl = document.getElementById("hubStateText");
    this.pairingStateTextEl = document.getElementById("pairingStateText");
    this.statusMsgEl = document.getElementById("statusMsg");
    this.wsUrlInput = document.getElementById("wsUrlInput");
    this.saveWsBtn = document.getElementById("saveWsBtn");
    this.tokenInput = document.getElementById("tokenInput");
    this.saveTokenBtn = document.getElementById("saveTokenBtn");
    this.pauseBtn = document.getElementById("pauseBtn");
    this.hudBtn = document.getElementById("hudBtn");
    this.testHudBtn = document.getElementById("testHudBtn");
    this.reconnectBtn = document.getElementById("reconnectBtn");
    this.reloadExtensionBtn = document.getElementById("reloadExtensionBtn");
    this.clearLogsBtn = document.getElementById("clearLogsBtn");
    this.customAccentInput = document.getElementById("customAccentInput");
    this.protectedDomainsInput = document.getElementById("protectedDomainsInput");
    this.guardToggleBtn = document.getElementById("guardToggleBtn");
    this.saveProtectionBtn = document.getElementById("saveProtectionBtn");
    this.isolationToggleBtn = document.getElementById("isolationToggleBtn");
    this.authTabBtn = document.getElementById("authTabBtn");
    this.updateStatusTextEl = document.getElementById("updateStatusText");
    this.autoUpdateToggleBtn = document.getElementById("autoUpdateToggleBtn");
    this.checkUpdateBtn = document.getElementById("checkUpdateBtn");
    this.applyUpdateBtn = document.getElementById("applyUpdateBtn");
    this.dismissUpdateBtn = document.getElementById("dismissUpdateBtn");
    this.dockButtons = Array.from(document.querySelectorAll("[data-dock]"));
    this.themeButtons = Array.from(document.querySelectorAll("[data-theme-choice]"));
    this.accentSwatches = Array.from(document.querySelectorAll("[data-accent]"));

    this.guardEnabled = true;
    this.allowedTabsOnly = false;
    this.autoUpdateEnabled = true;
    this.latestUpdateInfo = null;
    this.bridgeToken = "";

    this.bindEvents();
  }

  sendMessage(payload, cb) {
    try {
      chrome.runtime.sendMessage(payload, (res) => {
        if (chrome.runtime.lastError) return;
        if (typeof cb === "function") cb(res);
      });
    } catch {
      // 忽略异常
    }
  }

  render(state) {
    if (!state) return;

    const theme = state.hudTheme === "light" ? "light" : "dark";
    const accent =
      typeof state.hudAccent === "string" && /^#[0-9a-fA-F]{6}$/.test(state.hudAccent)
        ? state.hudAccent
        : "#2563eb";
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

    // 暂停/恢复开关与网络连接无关；出现握手错误时优先展示传输层状态。
    const tlsFailure = !state.connected && state.connectionStatus === "tls_error";
    if (this.reloadExtensionBtn) {
      this.reloadExtensionBtn.hidden = state.connected || (!tlsFailure && !state.hubReachable);
    }
    if (state.paused) {
      this.dotEl.className = "dot paused";
      this.badgeTextEl.textContent = "已暂停操控";
      this.pauseBtn.textContent = "恢复操控";
      this.pauseBtn.className = "good";
    } else if (state.connected) {
      this.dotEl.className = "dot on";
      this.badgeTextEl.textContent = "已自动连接";
      this.pauseBtn.textContent = "暂停操控";
      this.pauseBtn.className = "warn";
    } else {
      this.dotEl.className = "dot";
      this.badgeTextEl.textContent = state.connectionStatus === "waiting_hub" ? "等待本地服务" : "自动连接中";
      this.pauseBtn.textContent = "暂停操控";
      this.pauseBtn.className = "warn";
    }

    if (this.hubStateTextEl) {
      if (state.connected || state.hubReachable) {
        this.hubStateTextEl.textContent = "在线";
        this.hubStateTextEl.className = "pill-v ok";
      } else {
        this.hubStateTextEl.textContent = "未启动 / 等待";
        this.hubStateTextEl.className = "pill-v warn";
      }
    }

    if (this.pairingStateTextEl) {
      if (state.nativeHostAvailable === true && state.hasBridgeToken) {
        this.pairingStateTextEl.textContent = "免密自动";
        this.pairingStateTextEl.className = "pill-v ok";
      } else if (state.hasBridgeToken) {
        this.pairingStateTextEl.textContent = "密钥已配对";
        this.pairingStateTextEl.className = "pill-v ok";
      } else {
        this.pairingStateTextEl.textContent = "待初始化";
        this.pairingStateTextEl.className = "pill-v warn";
      }
    }

    if (tlsFailure) this.badgeTextEl.textContent = "TLS 握手失败 · 1015";
    this.statusMsgEl.textContent = !state.connected && state.hubReachable && state.connectionStatus === "connecting"
      ? "本地服务在线，正在建立浏览器连接…"
      : state.hudMessage || "待命";
    this.hudBtn.textContent = state.hudVisible === false ? "显示状态栏" : "隐藏状态栏";

    this.autoUpdateEnabled = state.autoUpdateEnabled !== false;
    if (this.autoUpdateToggleBtn) {
      this.autoUpdateToggleBtn.textContent = this.autoUpdateEnabled ? "自动更新：开" : "自动更新：关";
      this.autoUpdateToggleBtn.className = this.autoUpdateEnabled ? "good" : "";
    }

    const activeDock = state.hudDock || "bottom";
    for (const btn of this.dockButtons) {
      btn.classList.toggle("active-choice", btn.dataset.dock === activeDock);
    }

    if (document.activeElement !== this.protectedDomainsInput && Array.isArray(state.protectedDomains)) {
      this.protectedDomainsInput.value = state.protectedDomains.join(", ");
    }

    this.guardEnabled = state.guardSensitiveActions !== false;
    this.guardToggleBtn.textContent = this.guardEnabled ? "高风险确认：已开启" : "高风险确认：已关闭";
    this.guardToggleBtn.className = this.guardEnabled ? "good" : "";

    this.allowedTabsOnly = Boolean(state.allowedTabsOnly);
    if (this.isolationToggleBtn) {
      this.isolationToggleBtn.textContent = this.allowedTabsOnly ? "标签页隔离：已开启" : "标签页隔离：已关闭";
      this.isolationToggleBtn.className = this.allowedTabsOnly ? "good" : "";
    }
    if (this.authTabBtn) {
      this.authTabBtn.disabled = !this.allowedTabsOnly;
      chrome.tabs?.query({ active: true, lastFocusedWindow: true }, (tabs) => {
        if (chrome.runtime.lastError || !tabs?.[0]) return;
        const authorizedList = Array.isArray(state.authorizedTabIds) ? state.authorizedTabIds : [];
        const isAuth = authorizedList.includes(tabs[0].id);
        this.authTabBtn.textContent = !this.allowedTabsOnly
          ? "授权当前页"
          : isAuth
            ? "撤销当前页授权"
            : "授权当前页";
        this.authTabBtn.className = this.allowedTabsOnly && !isAuth ? "primary" : "";
      });
    }
  }

  bindEvents() {
    for (const btn of this.dockButtons) {
      btn.addEventListener("click", () => {
        this.sendMessage({ type: "hud_set_dock", dock: btn.dataset.dock }, (s) => this.render(s));
      });
    }

    for (const btn of this.themeButtons) {
      btn.addEventListener("click", () => {
        this.sendMessage({ type: "hud_set_theme", theme: btn.dataset.themeChoice }, (s) => this.render(s));
      });
    }

    for (const swatch of this.accentSwatches) {
      swatch.addEventListener("click", () => {
        this.sendMessage({ type: "hud_set_theme", accent: swatch.dataset.accent }, (s) => this.render(s));
      });
    }

    this.customAccentInput.addEventListener("change", () => {
      this.sendMessage({ type: "hud_set_theme", accent: this.customAccentInput.value }, (s) => this.render(s));
    });

    this.guardToggleBtn.addEventListener("click", () => {
      this.sendMessage(
        { type: "popup_update_protection", guardSensitiveActions: !this.guardEnabled },
        (s) => this.render(s)
      );
    });

    this.saveProtectionBtn.addEventListener("click", () => {
      this.sendMessage(
        {
          type: "popup_update_protection",
          domainsText: this.protectedDomainsInput.value,
          guardSensitiveActions: this.guardEnabled,
        },
        (s) => {
          this.render(s);
          this.statusMsgEl.textContent = "已保存保护域名规则";
        }
      );
    });

    if (this.isolationToggleBtn) {
      this.isolationToggleBtn.addEventListener("click", () => {
        this.sendMessage(
          { type: "popup_set_tab_isolation", allowedTabsOnly: !this.allowedTabsOnly },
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
      this.sendMessage({ type: "popup_update_ws_url", wsUrl: this.wsUrlInput.value }, () => {
        setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 350);
      });
    });

    if (this.saveTokenBtn && this.tokenInput) {
      this.saveTokenBtn.addEventListener("click", () => {
        const token = String(this.tokenInput.value || "").trim();
        this.bridgeToken = token;
        this.sendMessage({ type: "popup_update_bridge_token", token }, () => {
          this.statusMsgEl.textContent = token ? "密钥已保存，正在连接..." : "已清空手动密钥";
          setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 350);
        });
      });
    }

    this.pauseBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_toggle_pause" }, (s) => this.render(s));
    });

    this.hudBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_get_state" }, (state) => {
        const nextVisible = state?.hudVisible === false;
        this.sendMessage({ type: "hud_set_visibility", visible: nextVisible }, (s) => this.render(s));
      });
    });

    this.testHudBtn.addEventListener("click", () => {
      this.sendMessage({ type: "popup_test_hud" }, (res) => {
        if (res && !res.ok && res.error) {
          this.statusMsgEl.textContent = `测试失败: ${res.error}`;
        } else {
          this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
        }
      });
    });

    if (this.reconnectBtn) {
      this.reconnectBtn.addEventListener("click", () => {
        this.statusMsgEl.textContent = "正在重新检测本地服务并连接...";
        this.sendMessage({ type: "popup_reconnect" }, () => {
          setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 400);
        });
      });
    }

    // 重连只重建 Socket；更新 Firefox 清单则需要真正重载扩展。此操作不依赖 Hub 通道。
    this.reloadExtensionBtn?.addEventListener("click", () => {
      this.sendMessage({ type: "popup_reload_extension", refreshTabs: false }, (res) => {
        this.statusMsgEl.textContent = res?.ok ? "正在重新加载扩展…" : "请在浏览器的扩展管理页重新加载。";
      });
    });

    this.clearLogsBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_clear_logs" }, (s) => this.render(s));
    });

    if (this.autoUpdateToggleBtn) {
      this.autoUpdateToggleBtn.addEventListener("click", () => {
        this.sendMessage({ type: "popup_set_auto_update", enabled: !this.autoUpdateEnabled }, (s) => {
          this.render(s);
          if (this.autoUpdateEnabled) this.checkForUpdates(false);
        });
      });
    }

    if (this.checkUpdateBtn) {
      this.checkUpdateBtn.addEventListener("click", () => this.checkForUpdates(true));
    }

    if (this.applyUpdateBtn) {
      this.applyUpdateBtn.addEventListener("click", () => this.applyUpdate());
    }

    if (this.dismissUpdateBtn) {
      this.dismissUpdateBtn.addEventListener("click", () => {
        this.applyUpdateBtn.hidden = true;
        this.dismissUpdateBtn.hidden = true;
        const ver = chrome.runtime.getManifest?.().version || "1.4.1";
        this.updateStatusTextEl.textContent = `已跳过提示（当前 v${ver}）`;
      });
    }

    let debounceTimer = null;
    chrome.storage.onChanged.addListener((_changes, area) => {
      if (area !== "local") return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
      }, 60);
    });
  }

  getBridgeHttpBase() {
    const raw = String(this.wsUrlInput?.value || "ws://127.0.0.1:18923").trim();
    try {
      const parsed = new URL(raw);
      const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
      const baseUrl = `${protocol}//${parsed.host}`;
      return { baseUrl, isLoopback: isLoopbackUrl(baseUrl) };
    } catch {
      return { baseUrl: "http://127.0.0.1:18923", isLoopback: true };
    }
  }

  async checkForUpdates(force = false) {
    if (!this.updateStatusTextEl) return;
    const localVer = chrome.runtime.getManifest?.().version || "1.4.1";
    if (force) {
      this.updateStatusTextEl.textContent = `当前 v${localVer} · 正在检查更新...`;
    }
    if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = true;

    let info = null;
    const bridgeTarget = this.getBridgeHttpBase();
    if (bridgeTarget.isLoopback && this.bridgeToken) {
      try {
        const resp = await fetch(`${bridgeTarget.baseUrl}/update-check${force ? "?force=1" : ""}`, {
          cache: "no-store",
          headers: { Authorization: `Bearer ${this.bridgeToken}` },
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data && typeof data === "object") info = { ...data, viaLocalHub: true };
        }
      } catch {
        // 本地 Hub 未运行回退直连 GitHub
      }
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
        const hasUpdate = compareSemver(latestVer, localVer) > 0;
        info = {
          ok: true,
          viaLocalHub: false,
          canAutoUpdate: false,
          hasUpdate,
          currentVersion: localVer,
          latestVersion: latestVer,
          repoUrl: "https://github.com/GreenNa717/ChromeAgentBridge",
          reason: hasUpdate ? `发现新版本 v${latestVer}（当前 v${localVer}）` : `已是最新版本 (v${localVer})`,
        };
      } catch (err) {
        info = {
          ok: false,
          hasUpdate: false,
          currentVersion: localVer,
          reason: `当前 v${localVer} · 离线或检测受限`,
        };
      }
    }

    this.latestUpdateInfo = info;
    if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = false;
    this.renderUpdateStatus(info);

    if (this.autoUpdateEnabled && info?.ok && info.hasUpdate && info.viaLocalHub && info.canAutoUpdate) {
      await this.applyUpdate();
    }
  }

  renderUpdateStatus(info) {
    if (!this.updateStatusTextEl || !info) return;
    if (info.hasUpdate) {
      const label = info.latestCommit
        ? `v${info.latestVersion || info.currentVersion} (${info.latestCommit})`
        : `v${info.latestVersion || info.currentVersion}`;
      this.updateStatusTextEl.textContent =
        this.autoUpdateEnabled && info.viaLocalHub && info.canAutoUpdate
          ? `发现新版本 ${label}，准备自动更新...`
          : `发现新版本 ${label}`;
      if (this.applyUpdateBtn) {
        this.applyUpdateBtn.hidden = false;
        this.applyUpdateBtn.textContent = info.viaLocalHub && info.canAutoUpdate ? "立即更新" : "前往 GitHub";
      }
      if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = false;
    } else {
      this.updateStatusTextEl.textContent = info.reason || `已是最新版本 (v${info.currentVersion || "1.4.1"})`;
      if (this.applyUpdateBtn) this.applyUpdateBtn.hidden = true;
      if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = true;
    }
  }

  async applyUpdate() {
    const info = this.latestUpdateInfo;
    if (!info) return;

    if (!info.viaLocalHub || !info.canAutoUpdate) {
      const url = info.repoUrl || "https://github.com/GreenNa717/ChromeAgentBridge";
      if (chrome.tabs?.create) chrome.tabs.create({ url });
      else window.open(url, "_blank");
      return;
    }

    if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = true;
    if (this.applyUpdateBtn) this.applyUpdateBtn.disabled = true;
    if (this.dismissUpdateBtn) this.dismissUpdateBtn.disabled = true;
    this.updateStatusTextEl.textContent = "正在自动拉取更新并重构建...";

    const bridgeTarget = this.getBridgeHttpBase();
    if (!bridgeTarget.isLoopback) {
      this.updateStatusTextEl.textContent = "非本机回环地址，已禁止自动更新";
      return;
    }

    try {
      const resp = await fetch(`${bridgeTarget.baseUrl}/update-apply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.bridgeToken ? { Authorization: `Bearer ${this.bridgeToken}` } : {}),
        },
        body: JSON.stringify({ skipExe: true }),
      });
      const result = await resp.json();
      if (result.ok) {
        this.updateStatusTextEl.textContent = result.message || "自动更新完成！";
        if (this.applyUpdateBtn) this.applyUpdateBtn.hidden = true;
        if (this.dismissUpdateBtn) this.dismissUpdateBtn.hidden = true;
      } else {
        this.updateStatusTextEl.textContent = result.error || "更新失败，请检查工作区状态";
      }
    } catch (err) {
      this.updateStatusTextEl.textContent = `更新异常: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (this.checkUpdateBtn) this.checkUpdateBtn.disabled = false;
      if (this.applyUpdateBtn) this.applyUpdateBtn.disabled = false;
      if (this.dismissUpdateBtn) this.dismissUpdateBtn.disabled = false;
    }
  }

  async init() {
    const stored = await chrome.storage.local.get(["wsUrl", "bridgeToken"]);
    if (stored.wsUrl) this.wsUrlInput.value = stored.wsUrl;
    if (typeof stored.bridgeToken === "string" && stored.bridgeToken.trim()) {
      this.bridgeToken = stored.bridgeToken.trim();
      if (this.tokenInput) this.tokenInput.value = this.bridgeToken;
    }
    this.sendMessage({ type: "hud_get_state" }, (s) => {
      if (s) {
        this.render(s);
        if (s.wsUrl) this.wsUrlInput.value = s.wsUrl;
      }
      this.checkForUpdates(false);
    });
  }
}

new PopupController().init();
