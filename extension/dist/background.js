// extension/src/storage/state-store.js
var DEFAULT_WS_URL = "ws://127.0.0.1:18923";
var MAX_ACTION_LOGS = 15;
var runtimeState = {
  wsUrl: DEFAULT_WS_URL,
  connected: false,
  paused: false,
  hudVisible: true,
  hudDock: "bottom",
  hudTheme: "dark",
  hudAccent: "#2563eb",
  hudState: "idle",
  hudMessage: "\u7B49\u5F85\u8FDE\u63A5\u672C\u5730 MCP \u670D\u52A1...",
  lastControlledTabId: null,
  actionLog: []
};
var persistTimer = null;
function isInjectableUrl(url) {
  if (!url) return false;
  return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("file://");
}
function nowTimeStr() {
  return (/* @__PURE__ */ new Date()).toTimeString().slice(0, 8);
}
function pushActionLog(state, text) {
  runtimeState.hudState = state;
  runtimeState.hudMessage = text;
  runtimeState.actionLog.unshift({
    ts: nowTimeStr(),
    state,
    text
  });
  if (runtimeState.actionLog.length > MAX_ACTION_LOGS) {
    runtimeState.actionLog = runtimeState.actionLog.slice(0, MAX_ACTION_LOGS);
  }
}
function getHudSnapshot() {
  return {
    connected: runtimeState.connected,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    actionLog: runtimeState.actionLog
  };
}
async function syncExtensionBadge() {
  if (runtimeState.paused) {
    await chrome.action.setBadgeText({ text: "||" });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (runtimeState.connected) {
    await chrome.action.setBadgeText({ text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    await chrome.action.setBadgeText({ text: "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
  }
}
async function broadcastHudToActiveTabs() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    const snapshot = getHudSnapshot();
    for (const tab of tabs) {
      if (tab.id && isInjectableUrl(tab.url)) {
        chrome.tabs.sendMessage(tab.id, {
          type: "hud_state",
          payload: snapshot
        }).catch(() => {
        });
      }
    }
  } catch {
  }
}
async function loadInitialState() {
  const stored = await chrome.storage.local.get([
    "wsUrl",
    "paused",
    "hudVisible",
    "hudDock",
    "hudTheme",
    "hudAccent",
    "actionLog",
    "lastControlledTabId"
  ]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) {
    runtimeState.wsUrl = stored.wsUrl.trim();
  }
  if (typeof stored.paused === "boolean") {
    runtimeState.paused = stored.paused;
  }
  if (typeof stored.hudVisible === "boolean") {
    runtimeState.hudVisible = stored.hudVisible;
  }
  if (stored.hudDock === "bottom" || stored.hudDock === "top" || stored.hudDock === "right") {
    runtimeState.hudDock = stored.hudDock;
  }
  if (stored.hudTheme === "dark" || stored.hudTheme === "light") {
    runtimeState.hudTheme = stored.hudTheme;
  }
  if (typeof stored.hudAccent === "string" && /^#[0-9a-fA-F]{6}$/.test(stored.hudAccent)) {
    runtimeState.hudAccent = stored.hudAccent;
  }
  if (Array.isArray(stored.actionLog)) {
    runtimeState.actionLog = stored.actionLog.slice(0, MAX_ACTION_LOGS);
  }
  if (typeof stored.lastControlledTabId === "number") {
    runtimeState.lastControlledTabId = stored.lastControlledTabId;
  }
  await syncExtensionBadge();
}
async function persistAndBroadcastState() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await chrome.storage.local.set({
    wsUrl: runtimeState.wsUrl,
    connected: runtimeState.connected,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudTheme: runtimeState.hudTheme,
    hudAccent: runtimeState.hudAccent,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    lastControlledTabId: runtimeState.lastControlledTabId,
    actionLog: runtimeState.actionLog
  });
  await syncExtensionBadge();
  await broadcastHudToActiveTabs();
}
function schedulePersistAndBroadcast(delayMs = 80) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistAndBroadcastState().catch(() => {
    });
  }, delayMs);
}

// extension/src/background/cdp-input.js
var attachedTabs = /* @__PURE__ */ new Set();
function initDebuggerLifecycleListeners() {
  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === "number") {
      attachedTabs.delete(source.tabId);
    }
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    attachedTabs.delete(tabId);
  });
}
function getAttachedTabIds() {
  return Array.from(attachedTabs);
}
async function ensureDebugger(tabId) {
  if (attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    attachedTabs.add(tabId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Already attached") || msg.includes("Another debugger")) {
      attachedTabs.add(tabId);
      return;
    }
    throw err;
  }
}
async function detachDebugger(tabId) {
  if (!attachedTabs.has(tabId)) return false;
  try {
    await chrome.debugger.detach({ tabId });
  } finally {
    attachedTabs.delete(tabId);
  }
  return true;
}
function modifiersToBitmask(modifiers = []) {
  let mask = 0;
  for (const mod of modifiers || []) {
    const m = String(mod).toLowerCase();
    if (m === "alt" || m === "option") mask |= 1;
    else if (m === "ctrl" || m === "control") mask |= 2;
    else if (m === "meta" || m === "cmd" || m === "command") mask |= 4;
    else if (m === "shift") mask |= 8;
  }
  return mask;
}
function mapCdpKey(key) {
  const specials = {
    Enter: { key: "Enter", code: "Enter", vk: 13 },
    Tab: { key: "Tab", code: "Tab", vk: 9 },
    Escape: { key: "Escape", code: "Escape", vk: 27 },
    Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
    Delete: { key: "Delete", code: "Delete", vk: 46 },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
    Home: { key: "Home", code: "Home", vk: 36 },
    End: { key: "End", code: "End", vk: 35 },
    PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
    PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
    Space: { key: " ", code: "Space", vk: 32, text: " " },
    " ": { key: " ", code: "Space", vk: 32, text: " " }
  };
  if (specials[key]) return specials[key];
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const isAlpha = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(key);
    return {
      key,
      code: isAlpha ? `Key${upper}` : isDigit ? `Digit${key}` : key,
      vk: upper.charCodeAt(0),
      text: key
    };
  }
  return { key, code: key, vk: 0 };
}
async function handleTrustedMouseClick(tabId, params, isDbl, sendToTab, getHudSnapshot2) {
  const prep = await sendToTab(tabId, {
    type: "dom_action",
    action: "prepare_click",
    params: { ...params, doubleClick: isDbl },
    hudSnapshot: getHudSnapshot2()
  });
  if (prep && prep.__error) throw new Error(prep.__error);
  const count = isDbl ? 2 : Math.max(1, Math.min(3, params.clickCount || 1));
  const button = params.button || "left";
  const modifiers = modifiersToBitmask(params.modifiers);
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: prep.cx,
    y: prep.cy,
    modifiers
  });
  for (let i = 1; i <= count; i += 1) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: prep.cx,
      y: prep.cy,
      button,
      clickCount: i,
      modifiers
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: prep.cx,
      y: prep.cy,
      button,
      clickCount: i,
      modifiers
    });
  }
  return {
    clicked: true,
    trusted: true,
    doubleClick: isDbl,
    clickCount: count,
    button,
    label: prep.label,
    tag: prep.tag,
    clientX: Math.round(prep.cx * 100) / 100,
    clientY: Math.round(prep.cy * 100) / 100
  };
}
async function handleTrustedDrag(tabId, params, sendToTab, getHudSnapshot2) {
  const prep = await sendToTab(tabId, {
    type: "dom_action",
    action: "prepare_drag",
    params,
    hudSnapshot: getHudSnapshot2()
  });
  if (prep && prep.__error) throw new Error(prep.__error);
  const steps = Math.max(2, Math.min(60, params.steps ?? 10));
  const durationMs = Math.max(40, Math.min(3e3, params.durationMs ?? 140));
  const stepDelay = Math.max(6, Math.round(durationMs / steps));
  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: prep.sx,
    y: prep.sy
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: prep.sx,
    y: prep.sy,
    button: "left",
    buttons: 1,
    clickCount: 1
  });
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const ix = prep.sx + (prep.tx - prep.sx) * t;
    const iy = prep.sy + (prep.ty - prep.sy) * t;
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: ix,
      y: iy,
      button: "left",
      buttons: 1
    });
    await new Promise((r) => setTimeout(r, stepDelay));
  }
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: prep.tx,
    y: prep.ty,
    button: "left",
    buttons: 0,
    clickCount: 1
  });
  return {
    dragged: true,
    trusted: true,
    from: { x: Math.round(prep.sx * 100) / 100, y: Math.round(prep.sy * 100) / 100, label: prep.sourceLabel },
    to: { x: Math.round(prep.tx * 100) / 100, y: Math.round(prep.ty * 100) / 100, label: prep.targetLabel },
    steps
  };
}
async function handleTrustedPressKey(tabId, params, sendToTab, getHudSnapshot2) {
  if (params.uid || params.selector) {
    await sendToTab(tabId, {
      type: "dom_action",
      action: "set_status",
      params: { uid: params.uid, selector: params.selector, message: `KEY \xB7 ${params.key}` },
      hudSnapshot: getHudSnapshot2()
    });
  }
  await ensureDebugger(tabId);
  const modMask = modifiersToBitmask(params.modifiers);
  const mapped = mapCdpKey(params.key);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: mapped.text && modMask === 0 ? "keyDown" : "rawKeyDown",
    key: mapped.key,
    code: mapped.code,
    windowsVirtualKeyCode: mapped.vk,
    nativeVirtualKeyCode: mapped.vk,
    modifiers: modMask,
    text: modMask === 0 ? mapped.text : void 0
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: mapped.key,
    code: mapped.code,
    windowsVirtualKeyCode: mapped.vk,
    nativeVirtualKeyCode: mapped.vk,
    modifiers: modMask
  });
  const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
  return { pressed: `${modPrefix}${params.key}`, trusted: true };
}

// extension/src/background/ws-client.js
var HEARTBEAT_MS = 2e4;
var RECONNECT_MS = 2e3;
var BridgeWsClient = class {
  /**
   * 创建 WebSocket 客户端管理器
   * @param {(action: string, params: Record<string, any>) => Promise<any>} actionHandler 动作执行器回调
   */
  constructor(actionHandler) {
    this.actionHandler = actionHandler;
    this.ws = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.connecting = false;
  }
  /**
   * 释放当前 Socket 与心跳定时器
   */
  cleanupSocket() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
      }
      this.ws = null;
    }
  }
  /**
   * 调度一次延迟重连
   */
  scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, RECONNECT_MS);
  }
  /**
   * 确保连接处于活跃状态（供 alarm 保活唤醒调用）
   */
  ensureConnected() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.connect();
    }
  }
  /**
   * 主动断开并重新连接
   */
  reconnectNow() {
    this.cleanupSocket();
    this.connect();
  }
  /**
   * 建立到底层本地 WebSocket Hub 的长连接
   */
  connect() {
    if (this.connecting) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.connecting = true;
    this.cleanupSocket();
    try {
      const socket = new WebSocket(runtimeState.wsUrl);
      this.ws = socket;
      socket.onopen = async () => {
        this.connecting = false;
        runtimeState.connected = true;
        if (!runtimeState.paused) {
          runtimeState.hudState = "idle";
          runtimeState.hudMessage = "\u5DF2\u8FDE\u63A5\u672C\u5730 MCP \u670D\u52A1\uFF0C\u5F85\u547D";
        }
        await persistAndBroadcastState();
        this.heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, HEARTBEAT_MS);
      };
      socket.onmessage = async (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === "pong") return;
        if (msg.type === "request" && msg.requestId) {
          try {
            const result = await this.actionHandler(msg.action, msg.params || {});
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: "response",
                  requestId: msg.requestId,
                  ok: true,
                  result
                })
              );
            }
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            pushActionLog("error", `\u9519\u8BEF: ${errorMessage.slice(0, 80)}`);
            await persistAndBroadcastState();
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(
                JSON.stringify({
                  type: "response",
                  requestId: msg.requestId,
                  ok: false,
                  error: errorMessage
                })
              );
            }
          }
        }
      };
      socket.onclose = async () => {
        this.connecting = false;
        const wasConnected = runtimeState.connected;
        runtimeState.connected = false;
        if (wasConnected) {
          runtimeState.hudState = "offline";
          runtimeState.hudMessage = "\u4E0E\u672C\u5730 MCP \u65AD\u5F00\uFF0C\u6B63\u5728\u91CD\u8FDE...";
          await persistAndBroadcastState();
        }
        this.cleanupSocket();
        this.scheduleReconnect();
      };
      socket.onerror = () => {
        this.connecting = false;
      };
    } catch {
      this.connecting = false;
      this.scheduleReconnect();
    }
  }
};

// extension/src/background/screenshot.js
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 32768;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
async function cropAndScaleDataUrl(dataUrl, clip, dpr, scale, format, quality) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(clip.x * dpr)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(clip.y * dpr)));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(clip.width * dpr)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(clip.height * dpr)));
    const outW = Math.max(1, Math.min(4096, Math.round(sw * scale)));
    const outH = Math.max(1, Math.min(4096, Math.round(sh * scale)));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const outBlob = await canvas.convertToBlob({
      type: mimeType,
      quality: format === "png" ? void 0 : Math.max(0.2, Math.min(1, quality / 100))
    });
    const buffer = await outBlob.arrayBuffer();
    return {
      base64: arrayBufferToBase64(buffer),
      mimeType,
      width: outW,
      height: outH
    };
  } finally {
    bitmap.close();
  }
}
async function captureTabScreenshot(tab, params, sendToTab, getHudSnapshot2) {
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await new Promise((r) => setTimeout(r, 50));
  }
  const hasClip = Boolean(params.uid || params.selector || params.clip);
  const format = params.format || (hasClip ? "png" : "jpeg");
  const quality = params.quality ?? 85;
  const scale = params.scale ?? (hasClip ? 2 : 1);
  let clipInfo = null;
  if (hasClip) {
    const rectRes = await sendToTab(tab.id, {
      type: "dom_action",
      action: "get_rect",
      params: {
        uid: params.uid,
        selector: params.selector,
        clip: params.clip,
        padding: params.padding ?? 8
      },
      hudSnapshot: getHudSnapshot2()
    });
    if (rectRes && rectRes.__error) throw new Error(rectRes.__error);
    clipInfo = rectRes;
  }
  const shouldHideOverlay = params.hideOverlay ?? hasClip;
  if (shouldHideOverlay) {
    await sendToTab(tab.id, {
      type: "dom_action",
      action: "set_overlay_hidden",
      params: { hidden: true }
    }).catch(() => {
    });
  }
  let rawDataUrl;
  try {
    const captureFormat = hasClip || format === "png" ? "png" : "jpeg";
    const captureOpts = captureFormat === "jpeg" ? { format: "jpeg", quality } : { format: "png" };
    rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
  } finally {
    if (shouldHideOverlay) {
      sendToTab(tab.id, {
        type: "dom_action",
        action: "set_overlay_hidden",
        params: { hidden: false }
      }).catch(() => {
      });
    }
  }
  if (hasClip && clipInfo) {
    const cropped = await cropAndScaleDataUrl(
      rawDataUrl,
      clipInfo,
      clipInfo.dpr || 1,
      Math.max(1, Math.min(4, scale)),
      format,
      quality
    );
    return {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      cropped: true,
      clip: clipInfo,
      scale,
      width: cropped.width,
      height: cropped.height,
      mimeType: cropped.mimeType,
      base64: cropped.base64
    };
  }
  const commaIdx = rawDataUrl.indexOf(",");
  const base64 = commaIdx !== -1 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl;
  return {
    tabId: tab.id,
    title: tab.title,
    url: tab.url,
    cropped: false,
    mimeType: format === "png" ? "image/png" : "image/jpeg",
    base64
  };
}

// extension/src/background/action-router.js
var DOM_ACTIONS = /* @__PURE__ */ new Set([
  "snapshot",
  "click",
  "double_click",
  "drag",
  "fill",
  "select_option",
  "press_key",
  "scroll",
  "wait",
  "get_text",
  "set_status"
]);
var MUTATING_ACTIONS = /* @__PURE__ */ new Set([
  "open_tab",
  "navigate",
  "select_tab",
  "close_tab",
  "click",
  "double_click",
  "drag",
  "fill",
  "select_option",
  "press_key",
  "scroll",
  "wait",
  "batch"
]);
async function sendToTabContent(tabId, message, allowInject = true) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    if (!allowInject) throw err;
    const tab = await chrome.tabs.get(tabId);
    if (!isInjectableUrl(tab.url)) {
      throw new Error(`Cannot inspect or control restricted browser page: ${tab.url || "(no url)"}`);
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["dist/content.js"]
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}
async function resolveTab(tabId) {
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId);
    runtimeState.lastControlledTabId = tab.id;
    return tab;
  }
  if (typeof runtimeState.lastControlledTabId === "number") {
    try {
      const tab = await chrome.tabs.get(runtimeState.lastControlledTabId);
      if (tab && tab.id) return tab;
    } catch {
      runtimeState.lastControlledTabId = null;
    }
  }
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTabs.length > 0 && activeTabs[0].id) {
    runtimeState.lastControlledTabId = activeTabs[0].id;
    return activeTabs[0];
  }
  const allTabs = await chrome.tabs.query({});
  const fallback = allTabs.find((t) => t.id && isInjectableUrl(t.url)) || allTabs[0];
  if (!fallback || !fallback.id) {
    throw new Error("No open Chrome tabs found.");
  }
  runtimeState.lastControlledTabId = fallback.id;
  return fallback;
}
function waitForTabLoad(tabId, timeoutMs = 15e3) {
  return new Promise((resolve) => {
    let finished = false;
    const done = async () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      try {
        const tab = await chrome.tabs.get(tabId);
        resolve(tab);
      } catch {
        resolve({ id: tabId });
      }
    };
    const onUpdated = (updatedId, changeInfo) => {
      if (updatedId === tabId && changeInfo.status === "complete") {
        setTimeout(done, 35);
      }
    };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === "complete" && tab?.url && tab.url !== "about:blank") {
        setTimeout(done, 35);
      }
    }).catch(() => {
    });
  });
}
function summarizeDomAction(action, params) {
  const targetDesc = params.label || params.uid || params.selector || (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  switch (action) {
    case "snapshot":
      return "\u6B63\u5728\u8BFB\u53D6\u9875\u9762\u5143\u7D20...";
    case "click":
      return `\u6B63\u5728\u70B9\u51FB: ${targetDesc}`;
    case "double_click":
      return `\u6B63\u5728\u53CC\u51FB: ${targetDesc}`;
    case "drag":
      return `\u6B63\u5728\u62D6\u62FD: ${params.label || params.fromUid || params.fromSelector || "\u8D77\u70B9"} \u2192 ${params.toUid || params.toSelector || "\u7EC8\u70B9"}`;
    case "fill":
      return `\u6B63\u5728\u8F93\u5165: ${targetDesc}`;
    case "select_option":
      return `\u6B63\u5728\u9009\u62E9\u4E0B\u62C9\u9879: ${params.text || params.value}`;
    case "press_key":
      return `\u6B63\u5728\u6309\u952E: ${params.modifiers?.length ? `${params.modifiers.join("+")}+` : ""}${params.key}`;
    case "scroll":
      return `\u6B63\u5728\u6EDA\u52A8 (${params.containerUid || params.containerSelector ? "\u5C40\u90E8\u5BB9\u5668" : params.direction || "element"})`;
    case "wait":
      return params.text ? `\u7B49\u5F85\u6587\u672C: ${params.text}` : params.selector ? `\u7B49\u5F85\u5143\u7D20: ${params.selector}` : `\u7B49\u5F85 ${params.ms}ms`;
    case "get_text":
      return "\u6B63\u5728\u8BFB\u53D6\u9875\u9762\u6587\u672C...";
    case "set_status":
      return params.message || "\u66F4\u65B0\u72B6\u6001";
    default:
      return action;
  }
}
function recordDomCompletionLog(action, params, result) {
  const targetDesc = params.label || params.uid || params.selector || (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  if (action === "click") {
    pushActionLog("done", `\u5DF2\u70B9\u51FB: ${result?.label || targetDesc}`);
  } else if (action === "double_click") {
    pushActionLog("done", `\u5DF2\u53CC\u51FB: ${result?.label || targetDesc}`);
  } else if (action === "drag") {
    pushActionLog("done", `\u5DF2\u5B8C\u6210\u62D6\u62FD: ${result?.from?.label || ""} \u2192 ${result?.to?.label || ""}`);
  } else if (action === "fill") {
    pushActionLog("done", `\u5DF2\u8F93\u5165: ${result?.label || targetDesc}`);
  } else if (action === "select_option") {
    pushActionLog("done", `\u5DF2\u9009\u62E9: ${result?.label || params.text || params.value}`);
  } else if (action === "snapshot") {
    pushActionLog("idle", `\u5DF2\u626B\u63CF\u9875\u9762 (${result?.elements?.length ?? 0} \u4E2A\u5143\u7D20)`);
  }
}
async function handleAction(action, params) {
  if (action === "status") {
    const tabs = await chrome.tabs.query({});
    const activeTab = tabs.find((t) => t.active) || null;
    return {
      paused: runtimeState.paused,
      hudVisible: runtimeState.hudVisible,
      hudDock: runtimeState.hudDock,
      hudTheme: runtimeState.hudTheme,
      hudAccent: runtimeState.hudAccent,
      hudState: runtimeState.hudState,
      hudMessage: runtimeState.hudMessage,
      lastControlledTabId: runtimeState.lastControlledTabId,
      debuggerAttachedTabs: getAttachedTabIds(),
      tabCount: tabs.length,
      activeTab: activeTab ? { tabId: activeTab.id, title: activeTab.title, url: activeTab.url } : null
    };
  }
  if (runtimeState.paused && MUTATING_ACTIONS.has(action)) {
    throw new Error(
      "Chrome \u63A7\u5236\u5DF2\u88AB\u7528\u6237\u5728\u72B6\u6001\u680F\u6682\u505C\uFF08\u4EBA\u5DE5\u63A5\u7BA1\u4E2D\uFF09\u3002\u8BF7\u63D0\u793A\u7528\u6237\u5728\u72B6\u6001\u680F\u6216\u6269\u5C55\u5F39\u7A97\u70B9\u51FB\u300C\u7EE7\u7EED\u300D\u540E\u518D\u8BD5\u3002"
    );
  }
  switch (action) {
    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      return {
        lastControlledTabId: runtimeState.lastControlledTabId,
        tabs: tabs.map((t) => ({
          tabId: t.id,
          windowId: t.windowId,
          active: t.active,
          title: t.title,
          url: t.url
        }))
      };
    }
    case "open_tab": {
      pushActionLog("working", `\u6B63\u5728\u6253\u5F00\u65B0\u6807\u7B7E\u9875: ${params.url}`);
      schedulePersistAndBroadcast(0);
      const created = await chrome.tabs.create({
        url: params.url,
        active: params.active ?? true
      });
      runtimeState.lastControlledTabId = created.id;
      const loaded = await waitForTabLoad(created.id);
      pushActionLog("done", `\u5DF2\u6253\u5F00: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url
      };
    }
    case "navigate": {
      const tab = await resolveTab(params.tabId);
      pushActionLog("working", `\u6B63\u5728\u8DF3\u8F6C: ${params.url}`);
      schedulePersistAndBroadcast(0);
      await chrome.tabs.update(tab.id, { url: params.url });
      const loaded = await waitForTabLoad(tab.id);
      pushActionLog("done", `\u5DF2\u52A0\u8F7D: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url
      };
    }
    case "select_tab": {
      const tab = await chrome.tabs.get(params.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      runtimeState.lastControlledTabId = tab.id;
      pushActionLog("working", `\u5207\u6362\u5230\u6807\u7B7E\u9875: ${tab.title || tab.url}`);
      schedulePersistAndBroadcast();
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }
    case "close_tab": {
      await detachDebugger(params.tabId).catch(() => {
      });
      await chrome.tabs.remove(params.tabId);
      if (runtimeState.lastControlledTabId === params.tabId) {
        runtimeState.lastControlledTabId = null;
      }
      pushActionLog("done", `\u5DF2\u5173\u95ED\u6807\u7B7E\u9875 #${params.tabId}`);
      schedulePersistAndBroadcast();
      return { closedTabId: params.tabId };
    }
    case "detach_debugger": {
      const tab = await resolveTab(params.tabId);
      const detached = await detachDebugger(tab.id);
      return { tabId: tab.id, detached };
    }
    case "screenshot": {
      const tab = await resolveTab(params.tabId);
      return captureTabScreenshot(tab, params, sendToTabContent, getHudSnapshot);
    }
    case "batch": {
      const steps = Array.isArray(params.actions) ? params.actions : [];
      if (steps.length === 0) throw new Error("batch actions list cannot be empty.");
      const stopOnError = params.stopOnError ?? true;
      const defaultTabId = params.tabId;
      const results = [];
      let i = 0;
      while (i < steps.length) {
        const step = steps[i];
        if (!step || !step.action || step.action === "batch") {
          const errMsg = `Invalid batch step at index ${i}`;
          if (stopOnError) throw new Error(errMsg);
          results.push({ index: i, ok: false, error: errMsg });
          i += 1;
          continue;
        }
        const stepParams = { ...step.params || {} };
        if (defaultTabId !== void 0 && stepParams.tabId === void 0) {
          stepParams.tabId = defaultTabId;
        }
        if (DOM_ACTIONS.has(step.action) && !stepParams.trusted) {
          const tab = await resolveTab(stepParams.tabId);
          const chunk = [];
          while (i < steps.length) {
            const cur = steps[i];
            if (!cur || !cur.action || !DOM_ACTIONS.has(cur.action)) break;
            const curParams = { ...cur.params || {} };
            if (defaultTabId !== void 0 && curParams.tabId === void 0) {
              curParams.tabId = defaultTabId;
            }
            if (curParams.trusted) break;
            if (curParams.tabId !== void 0 && curParams.tabId !== tab.id) break;
            chunk.push({ index: i, action: cur.action, params: curParams });
            i += 1;
          }
          const firstChunk = chunk[0];
          if (firstChunk.action !== "get_text") {
            pushActionLog(
              chunk.length > 1 ? "working" : firstChunk.action === "set_status" ? firstChunk.params.state || "working" : "working",
              chunk.length > 1 ? `\u6279\u91CF\u6267\u884C ${chunk.length} \u6B65\u64CD\u4F5C...` : summarizeDomAction(firstChunk.action, firstChunk.params)
            );
          }
          const batchRes = await sendToTabContent(tab.id, {
            type: "dom_batch",
            steps: chunk,
            stopOnError,
            hudSnapshot: getHudSnapshot()
          });
          if (batchRes && batchRes.__error) {
            throw new Error(batchRes.__error);
          }
          const chunkResults = Array.isArray(batchRes?.results) ? batchRes.results : [];
          for (let j = 0; j < chunkResults.length; j += 1) {
            const item = chunkResults[j];
            const src = chunk[j];
            if (item.ok) {
              recordDomCompletionLog(src.action, src.params, item.result);
              results.push({
                index: src.index,
                action: src.action,
                ok: true,
                result: { tabId: tab.id, ...item.result }
              });
            } else {
              if (stopOnError) {
                schedulePersistAndBroadcast();
                throw new Error(`Batch failed at step ${src.index} (${src.action}): ${item.error}`);
              }
              results.push({
                index: src.index,
                action: src.action,
                ok: false,
                error: item.error
              });
            }
          }
          continue;
        }
        try {
          const res = await handleAction(step.action, stepParams);
          results.push({ index: i, action: step.action, ok: true, result: res });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          if (stopOnError) {
            schedulePersistAndBroadcast();
            throw new Error(`Batch failed at step ${i} (${step.action}): ${errMsg}`);
          }
          results.push({ index: i, action: step.action, ok: false, error: errMsg });
        }
        i += 1;
      }
      schedulePersistAndBroadcast();
      return { count: results.length, results };
    }
    case "snapshot":
    case "click":
    case "double_click":
    case "drag":
    case "fill":
    case "select_option":
    case "press_key":
    case "scroll":
    case "wait":
    case "get_text":
    case "set_status": {
      const tab = await resolveTab(params.tabId);
      const logState = action === "set_status" ? params.state || "working" : "working";
      if (action !== "get_text") {
        pushActionLog(logState, summarizeDomAction(action, params));
      }
      let result;
      if (params.trusted && (action === "click" || action === "double_click")) {
        result = await handleTrustedMouseClick(
          tab.id,
          params,
          action === "double_click" || Boolean(params.doubleClick) || params.clickCount === 2,
          sendToTabContent,
          getHudSnapshot
        );
      } else if (params.trusted && action === "drag") {
        result = await handleTrustedDrag(tab.id, params, sendToTabContent, getHudSnapshot);
      } else if (params.trusted && action === "press_key") {
        result = await handleTrustedPressKey(tab.id, params, sendToTabContent, getHudSnapshot);
      } else {
        result = await sendToTabContent(tab.id, {
          type: "dom_action",
          action,
          params,
          hudSnapshot: getHudSnapshot()
        });
        if (result && result.__error) {
          throw new Error(result.__error);
        }
      }
      recordDomCompletionLog(action, params, result);
      if (action !== "get_text") {
        schedulePersistAndBroadcast();
      }
      return {
        tabId: tab.id,
        ...result
      };
    }
    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

// extension/src/background/index.js
var wsClient = new BridgeWsClient(handleAction);
initDebuggerLifecycleListeners();
var MESSAGE_HANDLERS = {
  /** 获取当前 HUD 与连接状态快照 */
  hud_get_state(_msg, sendResponse) {
    sendResponse(getHudSnapshot());
    return false;
  },
  /** 切换人工暂停 / 恢复接管状态 */
  hud_toggle_pause(_msg, sendResponse) {
    runtimeState.paused = !runtimeState.paused;
    pushActionLog(
      runtimeState.paused ? "paused" : "idle",
      runtimeState.paused ? "\u5DF2\u7531\u7528\u6237\u6682\u505C\uFF08\u4EBA\u5DE5\u63A5\u7BA1\u4E2D\uFF09" : "\u5DF2\u6062\u590D AI \u64CD\u63A7"
    );
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },
  /** 显示或隐藏页面状态栏 */
  hud_set_visibility(msg, sendResponse) {
    runtimeState.hudVisible = Boolean(msg.visible);
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },
  /** 设置页面状态栏停靠方位（bottom / top / right） */
  hud_set_dock(msg, sendResponse) {
    const dock = msg.dock;
    if (dock === "bottom" || dock === "top" || dock === "right") {
      runtimeState.hudDock = dock;
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },
  /** 设置前端主题（dark / light）与自定义强调色 */
  hud_set_theme(msg, sendResponse) {
    let changed = false;
    if (msg.theme === "dark" || msg.theme === "light") {
      runtimeState.hudTheme = msg.theme;
      changed = true;
    }
    if (typeof msg.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(msg.accent)) {
      runtimeState.hudAccent = msg.accent;
      changed = true;
    }
    if (changed) {
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  },
  /** 清空历史操作时间线日志 */
  hud_clear_logs(_msg, sendResponse) {
    runtimeState.actionLog = [];
    runtimeState.hudMessage = runtimeState.connected ? "\u5DF2\u6E05\u7A7A\u65E5\u5FD7\uFF0C\u5F85\u547D" : "\u672A\u8FDE\u63A5\u672C\u5730 MCP";
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  },
  /** 更新 WebSocket 地址并立即重连 */
  popup_update_ws_url(msg, sendResponse) {
    const nextUrl = String(msg.wsUrl || "").trim();
    if (nextUrl) {
      runtimeState.wsUrl = nextUrl;
      persistAndBroadcastState().then(() => {
        wsClient.reconnectNow();
        sendResponse({ ok: true, wsUrl: runtimeState.wsUrl });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  },
  /** 手动触发重连 */
  popup_reconnect(_msg, sendResponse) {
    wsClient.reconnectNow();
    sendResponse({ ok: true });
    return false;
  },
  /** 在当前活跃页面触发一次高亮框与虚拟光标测试 */
  popup_test_hud(_msg, sendResponse) {
    (async () => {
      try {
        const tab = await resolveTab();
        pushActionLog("working", "\u6D4B\u8BD5\u63D0\u793A\uFF1A\u72B6\u6001\u680F\u3001\u9AD8\u4EAE\u6846\u4E0E\u865A\u62DF\u5149\u6807\u5DE5\u4F5C\u6B63\u5E38");
        await persistAndBroadcastState();
        const res = await sendToTabContent(tab.id, {
          type: "dom_action",
          action: "test_hud",
          params: {},
          hudSnapshot: getHudSnapshot()
        });
        if (res && res.__error) {
          sendResponse({ ok: false, error: res.__error });
        } else {
          sendResponse({ ok: true });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }
};
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;
  const handler = MESSAGE_HANDLERS[msg.type];
  return handler ? handler(msg, sendResponse) : false;
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepalive") {
    wsClient.ensureConnected();
  }
});
async function bootstrapBackground() {
  await loadInitialState();
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  wsClient.connect();
}
chrome.runtime.onInstalled.addListener(bootstrapBackground);
chrome.runtime.onStartup.addListener(bootstrapBackground);
bootstrapBackground();
