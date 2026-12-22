/**
 * BrowserAgentBridge 扩展弹窗前端控制器模块
 *
 * 职责说明：
 * 1. 基于 `shared/themes.js` 统一样式 Token 驱动弹窗实时外观（4 套主题预设、自定义强调色、字号缩放、留白密度）。
 * 2. 提供连接状态展示、核心快捷开关、自动更新检测与折叠式高级设置，并同步设置回本机后端 SQLite。
 */

import { APP_META } from "../../../../shared/constants.js";
import { compareSemver, isLoopbackUrl } from "../../../../shared/semver.js";
import { resolveAppearanceTokens } from "../../../../shared/themes.js";

/**
 * 扩展弹窗视图控制器类
 */
class PopupController {
  /**
   * 绑定全部界面元素引用并初始化事件监听
   */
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
    this.fontScaleDownBtn = document.getElementById("fontScaleDownBtn");
    this.fontScaleUpBtn = document.getElementById("fontScaleUpBtn");
    this.fontScaleTextEl = document.getElementById("fontScaleText");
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
    this.densityButtons = Array.from(document.querySelectorAll("[data-density]"));
    this.accentSwatches = Array.from(document.querySelectorAll("[data-accent]"));

    this.guardEnabled = true;
    this.allowedTabsOnly = false;
    this.autoUpdateEnabled = true;
    this.currentFontScale = 1.0;
    this.latestUpdateInfo = null;
    this.bridgeToken = "";

    this.bindEvents();
  }

  /**
   * 安全发送扩展内部消息
   * @param {Record<string, any>} payload 消息载荷
   * @param {(res: any) => void} [cb] 回调
   */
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

  /**
   * 解析当前本地 HTTP API 基础地址（仅允许回环地址）
   * @returns {{ baseUrl: string, isLoopback: boolean }}
   */
  getBridgeHttpBase() {
    const raw = String(this.wsUrlInput?.value || `ws://${APP_META.defaultHost}:${APP_META.defaultPort}`).trim();
    try {
      const parsed = new URL(raw);
      const protocol = parsed.protocol === "wss:" ? "https:" : "http:";
      const baseUrl = `${protocol}//${parsed.host}`;
      return { baseUrl, isLoopback: isLoopbackUrl(baseUrl) };
    } catch {
      return { baseUrl: `http://${APP_META.defaultHost}:${APP_META.defaultPort}`, isLoopback: true };
    }
  }

  /**
   * 静默将弹窗中修改的外观或安全配置同步回后端 SQLite（本地在线时生效）
   * @param {"/settings" | "/rules"} endpoint API 路径
   * @param {Record<string, any>} body 请求体
   */
  syncToLocalDatabase(endpoint, body) {
    const target = this.getBridgeHttpBase();
    if (!target.isLoopback || !this.bridgeToken) return;
    fetch(`${target.baseUrl}${endpoint}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.bridgeToken}`,
      },
      body: JSON.stringify(body),
    }).catch(() => {});
  }

  /**
   * 将统一外观 Token 写入弹窗根 CSS 变量
   * @param {Record<string, any>} state 运行态快照
   */
  applyAppearanceTokens(state) {
    const tokens = resolveAppearanceTokens({
      themeId: state.hudTheme,
      accent: state.hudAccent,
      fontScale: state.hudFontScale,
      density: state.hudDensity,
      radius: state.hudRadius,
      hudDock: state.hudDock,
    });
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--bg", tokens.colors.bg);
    rootStyle.setProperty("--surface", tokens.colors.surface);
    rootStyle.setProperty("--surface-hover", tokens.colors.surfaceHover);
    rootStyle.setProperty("--border", tokens.colors.border);
    rootStyle.setProperty("--text", tokens.colors.text);
    rootStyle.setProperty("--muted", tokens.colors.muted);
    rootStyle.setProperty("--accent", tokens.colors.accent);
    rootStyle.setProperty("--accent-text", tokens.colors.accentText);
    rootStyle.setProperty("--ok", tokens.colors.ok);
    rootStyle.setProperty("--warn", tokens.colors.warn);
    rootStyle.setProperty("--radius", `${tokens.radius}px`);
    rootStyle.setProperty("--space-sm", `${tokens.spacing.spaceSm}px`);
    rootStyle.setProperty("--space-md", `${tokens.spacing.spaceMd}px`);
    rootStyle.setProperty("--space-lg", `${tokens.spacing.spaceLg}px`);
    rootStyle.setProperty("--font-scale", String(tokens.fontScale));

    this.currentFontScale = tokens.fontScale;
    this.customAccentInput.value = tokens.colors.accent;
    if (this.fontScaleTextEl) this.fontScaleTextEl.textContent = `${Math.round(tokens.fontScale * 100)}%`;

    for (const btn of this.themeButtons) {
      btn.classList.toggle("active-choice", btn.dataset.themeChoice === tokens.themeId);
    }
    for (const btn of this.densityButtons) {
      btn.classList.toggle("active-choice", btn.dataset.density === tokens.density);
    }
    for (const swatch of this.accentSwatches) {
      swatch.classList.toggle("active", swatch.dataset.accent?.toLowerCase() === tokens.colors.accent.toLowerCase());
    }
  }

  /**
   * 根据最新状态快照重绘弹窗全部控件
   * @param {Record<string, any>} state 状态快照
   */
  render(state) {
    if (!state) return;
    this.applyAppearanceTokens(state);

    const tlsFailure = !state.connected && state.connectionStatus === "tls_error";
    if (this.reloadExtensionBtn) {
      this.reloadExtensionBtn.hidden = state.connected || (!tlsFailure && !state.hubReachable);
    }

    if (state.paused) {
      this.dotEl.className = "status-dot paused";
      this.badgeTextEl.textContent = "已暂停操控";
      this.pauseBtn.textContent = "恢复操控";
      this.pauseBtn.className = "btn-good";
    } else if (state.connected) {
      this.dotEl.className = "status-dot on";
      this.badgeTextEl.textContent = "已自动连接";
      this.pauseBtn.textContent = "暂停操控";
      this.pauseBtn.className = "btn-warn";
    } else {
      this.dotEl.className = "status-dot";
      this.badgeTextEl.textContent = state.connectionStatus === "waiting_hub" ? "等待本地服务" : "自动连接中";
      this.pauseBtn.textContent = "暂停操控";
      this.pauseBtn.className = "btn-warn";
    }

    if (this.hubStateTextEl) {
      const online = Boolean(state.connected || state.hubReachable);
      this.hubStateTextEl.textContent = online ? "在线" : "未启动 / 等待";
      this.hubStateTextEl.className = online ? "pill-value ok" : "pill-value warn";
    }

    if (this.pairingStateTextEl) {
      if (state.nativeHostAvailable === true && state.hasBridgeToken) {
        this.pairingStateTextEl.textContent = "免密自动";
        this.pairingStateTextEl.className = "pill-value ok";
      } else if (state.hasBridgeToken) {
        this.pairingStateTextEl.textContent = "密钥已配对";
        this.pairingStateTextEl.className = "pill-value ok";
      } else {
        this.pairingStateTextEl.textContent = "待初始化";
        this.pairingStateTextEl.className = "pill-value warn";
      }
    }

    if (tlsFailure) this.badgeTextEl.textContent = "TLS 握手失败 · 1015";
    this.statusMsgEl.textContent =
      !state.connected && state.hubReachable && state.connectionStatus === "connecting"
        ? "本地服务在线，正在建立浏览器连接…"
        : state.hudMessage || "待命";

    this.hudBtn.textContent = state.hudVisible === false ? "显示状态栏" : "隐藏状态栏";

    this.autoUpdateEnabled = state.autoUpdateEnabled !== false;
    if (this.autoUpdateToggleBtn) {
      this.autoUpdateToggleBtn.textContent = this.autoUpdateEnabled ? "自动更新：开" : "自动更新：关";
      this.autoUpdateToggleBtn.className = this.autoUpdateEnabled ? "btn-good" : "";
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
    this.guardToggleBtn.className = this.guardEnabled ? "btn-good" : "";

    this.allowedTabsOnly = Boolean(state.allowedTabsOnly);
    this.isolationToggleBtn.textContent = this.allowedTabsOnly ? "标签页隔离：已开启" : "标签页隔离：已关闭";
    this.isolationToggleBtn.className = this.allowedTabsOnly ? "btn-good" : "";

    this.authTabBtn.disabled = !this.allowedTabsOnly;
    chrome.tabs?.query({ active: true, lastFocusedWindow: true }, (tabs) => {
      if (chrome.runtime.lastError || !tabs?.[0]) return;
      const authorizedList = Array.isArray(state.authorizedTabIds) ? state.authorizedTabIds : [];
      const isAuth = authorizedList.includes(tabs[0].id);
      this.authTabBtn.textContent = !this.allowedTabsOnly ? "授权当前页" : isAuth ? "撤销当前页授权" : "授权当前页";
      this.authTabBtn.className = this.allowedTabsOnly && !isAuth ? "btn-primary" : "";
    });
  }

  /** 绑定全部弹窗交互事件 */
  bindEvents() {
    for (const btn of this.dockButtons) {
      btn.addEventListener("click", () => {
        const dock = btn.dataset.dock;
        this.sendMessage({ type: "hud_set_dock", dock }, (s) => this.render(s));
        this.syncToLocalDatabase("/settings", { hudDock: dock });
      });
    }

    for (const btn of this.themeButtons) {
      btn.addEventListener("click", () => {
        const theme = btn.dataset.themeChoice;
        this.sendMessage({ type: "hud_set_theme", theme }, (s) => this.render(s));
        this.syncToLocalDatabase("/settings", { themeId: theme });
      });
    }

    for (const btn of this.densityButtons) {
      btn.addEventListener("click", () => {
        const density = btn.dataset.density;
        this.sendMessage({ type: "hud_set_theme", density }, (s) => this.render(s));
        this.syncToLocalDatabase("/settings", { density });
      });
    }

    for (const swatch of this.accentSwatches) {
      swatch.addEventListener("click", () => {
        const accent = swatch.dataset.accent;
        this.sendMessage({ type: "hud_set_theme", accent }, (s) => this.render(s));
        this.syncToLocalDatabase("/settings", { accent });
      });
    }

    this.customAccentInput.addEventListener("change", () => {
      const accent = this.customAccentInput.value;
      this.sendMessage({ type: "hud_set_theme", accent }, (s) => this.render(s));
      this.syncToLocalDatabase("/settings", { accent });
    });

    const adjustScale = (delta) => {
      const nextScale = Math.round(Math.min(1.25, Math.max(0.85, this.currentFontScale + delta)) * 100) / 100;
      this.sendMessage({ type: "hud_set_theme", fontScale: nextScale }, (s) => this.render(s));
      this.syncToLocalDatabase("/settings", { fontScale: nextScale });
    };
    this.fontScaleDownBtn?.addEventListener("click", () => adjustScale(-0.05));
    this.fontScaleUpBtn?.addEventListener("click", () => adjustScale(0.05));

    this.guardToggleBtn.addEventListener("click", () => {
      const next = !this.guardEnabled;
      this.sendMessage({ type: "popup_update_protection", guardSensitiveActions: next }, (s) => this.render(s));
      this.syncToLocalDatabase("/rules", { guardSensitiveActions: next });
    });

    this.saveProtectionBtn.addEventListener("click", () => {
      const domainsText = this.protectedDomainsInput.value;
      this.sendMessage(
        { type: "popup_update_protection", domainsText, guardSensitiveActions: this.guardEnabled },
        (s) => {
          this.render(s);
          this.statusMsgEl.textContent = "已保存保护域名规则";
          this.syncToLocalDatabase("/rules", {
            protectedDomains: s?.protectedDomains || [],
            guardSensitiveActions: this.guardEnabled,
          });
        }
      );
    });

    this.isolationToggleBtn.addEventListener("click", () => {
      const next = !this.allowedTabsOnly;
      this.sendMessage({ type: "popup_set_tab_isolation", allowedTabsOnly: next }, (s) => this.render(s));
      this.syncToLocalDatabase("/rules", { allowedTabsOnly: next });
    });

    this.authTabBtn.addEventListener("click", () => {
      this.sendMessage({ type: "popup_toggle_active_tab_auth" }, (res) => {
        if (res?.state) this.render(res.state);
      });
    });

    this.saveWsBtn.addEventListener("click", () => {
      this.sendMessage({ type: "popup_update_ws_url", wsUrl: this.wsUrlInput.value }, () => {
        setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 350);
      });
    });

    this.saveTokenBtn.addEventListener("click", () => {
      const token = String(this.tokenInput.value || "").trim();
      this.bridgeToken = token;
      this.sendMessage({ type: "popup_update_bridge_token", token }, () => {
        this.statusMsgEl.textContent = token ? "密钥已保存，正在连接..." : "已清空手动密钥";
        setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 350);
      });
    });

    this.pauseBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_toggle_pause" }, (s) => this.render(s));
    });

    this.hudBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_get_state" }, (state) => {
        this.sendMessage({ type: "hud_set_visibility", visible: state?.hudVisible === false }, (s) => this.render(s));
      });
    });

    this.testHudBtn.addEventListener("click", () => {
      this.sendMessage({ type: "popup_test_hud" }, (res) => {
        if (res && !res.ok && res.error) this.statusMsgEl.textContent = `测试失败: ${res.error}`;
        else this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s));
      });
    });

    this.reconnectBtn.addEventListener("click", () => {
      this.statusMsgEl.textContent = "正在重新检测本地服务并连接...";
      this.sendMessage({ type: "popup_reconnect" }, () => {
        setTimeout(() => this.sendMessage({ type: "hud_get_state" }, (s) => this.render(s)), 400);
      });
    });

    this.reloadExtensionBtn?.addEventListener("click", () => {
      this.sendMessage({ type: "popup_reload_extension", refreshTabs: false }, (res) => {
        this.statusMsgEl.textContent = res?.ok ? "正在重新加载扩展…" : "请在浏览器的扩展管理页重新加载。";
      });
    });

    this.clearLogsBtn.addEventListener("click", () => {
      this.sendMessage({ type: "hud_clear_logs" }, (s) => this.render(s));
    });

    this.autoUpdateToggleBtn.addEventListener("click", () => {
      const next = !this.autoUpdateEnabled;
      this.sendMessage({ type: "popup_set_auto_update", enabled: next }, (s) => {
        this.render(s);
        this.syncToLocalDatabase("/settings", { autoUpdate: next });
        if (this.autoUpdateEnabled) this.checkForUpdates(false);
      });
    });

    this.checkUpdateBtn.addEventListener("click", () => this.checkForUpdates(true));
    this.applyUpdateBtn.addEventListener("click", () => this.applyUpdate());
    this.dismissUpdateBtn.addEventListener("click", () => {
      this.applyUpdateBtn.hidden = true;
      this.dismissUpdateBtn.hidden = true;
      const ver = chrome.runtime.getManifest?.().version || APP_META.version;
      this.updateStatusTextEl.textContent = `已跳过提示（当前 v${ver}）`;
    });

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

  /**
   * 检查本地 Hub 或 GitHub 是否存在可用更新
   * @param {boolean} [force=false] 是否跳过缓存强制联网
   */
  async checkForUpdates(force = false) {
    const localVer = chrome.runtime.getManifest?.().version || APP_META.version;
    if (force) this.updateStatusTextEl.textContent = `当前 v${localVer} · 正在检查更新...`;
    this.checkUpdateBtn.disabled = true;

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
        // 本地未启动回退直连 GitHub
      }
    }

    if (!info) {
      const repoPath = `${APP_META.githubOwner}/${APP_META.githubRepo}`;
      try {
        const pkgResp = await fetch(
          `https://raw.githubusercontent.com/${repoPath}/${APP_META.githubBranch}/package.json`,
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
          repoUrl: `https://github.com/${repoPath}`,
          reason: hasUpdate ? `发现新版本 v${latestVer}（当前 v${localVer}）` : `已是最新版本 (v${localVer})`,
        };
      } catch {
        info = { ok: false, hasUpdate: false, currentVersion: localVer, reason: `当前 v${localVer} · 离线或检测受限` };
      }
    }

    this.latestUpdateInfo = info;
    this.checkUpdateBtn.disabled = false;
    this.renderUpdateStatus(info);

    if (this.autoUpdateEnabled && info?.ok && info.hasUpdate && info.viaLocalHub && info.canAutoUpdate) {
      await this.applyUpdate();
    }
  }

  /**
   * 渲染版本检测文案与按钮可见性
   * @param {Record<string, any>} info 检测结果
   */
  renderUpdateStatus(info) {
    if (!info) return;
    if (info.hasUpdate) {
      const label = info.latestCommit
        ? `v${info.latestVersion || info.currentVersion} (${info.latestCommit})`
        : `v${info.latestVersion || info.currentVersion}`;
      this.updateStatusTextEl.textContent =
        this.autoUpdateEnabled && info.viaLocalHub && info.canAutoUpdate
          ? `发现新版本 ${label}，准备自动更新...`
          : `发现新版本 ${label}`;
      this.applyUpdateBtn.hidden = false;
      this.applyUpdateBtn.textContent = info.viaLocalHub && info.canAutoUpdate ? "立即更新" : "前往 GitHub";
      this.dismissUpdateBtn.hidden = false;
    } else {
      this.updateStatusTextEl.textContent = info.reason || `已是最新版本 (v${info.currentVersion || APP_META.version})`;
      this.applyUpdateBtn.hidden = true;
      this.dismissUpdateBtn.hidden = true;
    }
  }

  /** 触发一键更新或跳转 GitHub */
  async applyUpdate() {
    const info = this.latestUpdateInfo;
    if (!info) return;

    if (!info.viaLocalHub || !info.canAutoUpdate) {
      const url = info.repoUrl || `https://github.com/${APP_META.githubOwner}/${APP_META.githubRepo}`;
      if (chrome.tabs?.create) chrome.tabs.create({ url });
      else window.open(url, "_blank");
      return;
    }

    this.checkUpdateBtn.disabled = true;
    this.applyUpdateBtn.disabled = true;
    this.dismissUpdateBtn.disabled = true;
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
        this.applyUpdateBtn.hidden = true;
        this.dismissUpdateBtn.hidden = true;
      } else {
        this.updateStatusTextEl.textContent = result.error || "更新失败，请检查工作区状态";
      }
    } catch (err) {
      this.updateStatusTextEl.textContent = `更新异常: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.checkUpdateBtn.disabled = false;
      this.applyUpdateBtn.disabled = false;
      this.dismissUpdateBtn.disabled = false;
    }
  }

  /** 初始化弹窗数据并拉取最新状态 */
  async init() {
    const stored = await chrome.storage.local.get(["wsUrl", "bridgeToken"]);
    if (stored.wsUrl) this.wsUrlInput.value = stored.wsUrl;
    if (typeof stored.bridgeToken === "string" && stored.bridgeToken.trim()) {
      this.bridgeToken = stored.bridgeToken.trim();
      this.tokenInput.value = this.bridgeToken;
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
