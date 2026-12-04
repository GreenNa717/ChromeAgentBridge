const DEFAULT_WS_URL = "ws://127.0.0.1:18923";
const HEARTBEAT_MS = 20000;
const RECONNECT_MS = 2000;
const MAX_LOGS = 15;

let ws = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let connecting = false;

const attachedTabs = new Set();

const runtimeState = {
  wsUrl: DEFAULT_WS_URL,
  connected: false,
  paused: false,
  hudVisible: true,
  hudDock: "bottom",
  hudState: "idle",
  hudMessage: "等待连接本地 MCP 服务...",
  lastControlledTabId: null,
  actionLog: [],
};

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source?.tabId === "number") {
    attachedTabs.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attachedTabs.delete(tabId);
});

async function loadInitialState() {
  const stored = await chrome.storage.local.get([
    "wsUrl",
    "paused",
    "hudVisible",
    "hudDock",
    "actionLog",
    "lastControlledTabId",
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
  if (Array.isArray(stored.actionLog)) {
    runtimeState.actionLog = stored.actionLog.slice(0, MAX_LOGS);
  }
  if (typeof stored.lastControlledTabId === "number") {
    runtimeState.lastControlledTabId = stored.lastControlledTabId;
  }
  await syncBadge();
}

function nowTimeStr() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

let persistTimer = null;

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
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    lastControlledTabId: runtimeState.lastControlledTabId,
    actionLog: runtimeState.actionLog,
  });
  await syncBadge();
  await broadcastHudToActiveTabs();
}

function schedulePersistAndBroadcast(delayMs = 80) {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistAndBroadcastState().catch(() => {});
  }, delayMs);
}

async function syncBadge() {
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

function pushLog(state, text) {
  runtimeState.hudState = state;
  runtimeState.hudMessage = text;
  runtimeState.actionLog.unshift({
    ts: nowTimeStr(),
    state,
    text,
  });
  if (runtimeState.actionLog.length > MAX_LOGS) {
    runtimeState.actionLog = runtimeState.actionLog.slice(0, MAX_LOGS);
  }
}

function isInjectableUrl(url) {
  if (!url) return false;
  return (
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url.startsWith("file://")
  );
}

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
      files: ["content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function broadcastHudToActiveTabs() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    for (const tab of tabs) {
      if (tab.id && isInjectableUrl(tab.url)) {
        chrome.tabs
          .sendMessage(tab.id, {
            type: "hud_state",
            payload: getHudSnapshot(),
          })
          .catch(() => {});
      }
    }
  } catch {
    // ignore broadcast failures
  }
}

function getHudSnapshot() {
  return {
    connected: runtimeState.connected,
    paused: runtimeState.paused,
    hudVisible: runtimeState.hudVisible,
    hudDock: runtimeState.hudDock,
    hudState: runtimeState.hudState,
    hudMessage: runtimeState.hudMessage,
    actionLog: runtimeState.actionLog,
  };
}

function cleanupSocket() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {
      // ignore
    }
    ws = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, RECONNECT_MS);
}

async function connectWebSocket() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  connecting = true;
  cleanupSocket();

  try {
    const socket = new WebSocket(runtimeState.wsUrl);
    ws = socket;

    socket.onopen = async () => {
      connecting = false;
      runtimeState.connected = true;
      if (!runtimeState.paused) {
        runtimeState.hudState = "idle";
        runtimeState.hudMessage = "已连接 Gemini MCP，待命";
      }
      await persistAndBroadcastState();

      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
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

      if (msg.type === "pong") {
        return;
      }

      if (msg.type === "request" && msg.requestId) {
        try {
          const result = await handleAction(msg.action, msg.params || {});
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(
              JSON.stringify({
                type: "response",
                requestId: msg.requestId,
                ok: true,
                result,
              })
            );
          }
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          pushLog("error", `错误: ${errorMessage.slice(0, 80)}`);
          await persistAndBroadcastState();
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(
              JSON.stringify({
                type: "response",
                requestId: msg.requestId,
                ok: false,
                error: errorMessage,
              })
            );
          }
        }
      }
    };

    socket.onclose = async () => {
      connecting = false;
      const wasConnected = runtimeState.connected;
      runtimeState.connected = false;
      if (wasConnected) {
        runtimeState.hudState = "offline";
        runtimeState.hudMessage = "与本地 MCP 断开，正在重连...";
        await persistAndBroadcastState();
      }
      cleanupSocket();
      scheduleReconnect();
    };

    socket.onerror = () => {
      connecting = false;
    };
  } catch {
    connecting = false;
    scheduleReconnect();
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

function waitForTabLoad(tabId, timeoutMs = 15000) {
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
    }).catch(() => {});
  });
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
    " ": { key: " ", code: "Space", vk: 32, text: " " },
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
      text: key,
    };
  }
  return { key, code: key, vk: 0 };
}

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
      quality: format === "png" ? undefined : Math.max(0.2, Math.min(1, quality / 100)),
    });
    const buffer = await outBlob.arrayBuffer();
    return {
      base64: arrayBufferToBase64(buffer),
      mimeType,
      width: outW,
      height: outH,
    };
  } finally {
    bitmap.close();
  }
}

const DOM_ACTIONS = new Set([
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
  "set_status",
]);

function summarizeDomAction(action, params) {
  const targetDesc =
    params.label ||
    params.uid ||
    params.selector ||
    (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  switch (action) {
    case "snapshot":
      return "正在读取页面元素...";
    case "click":
      return `正在点击: ${targetDesc}`;
    case "double_click":
      return `正在双击: ${targetDesc}`;
    case "drag":
      return `正在拖拽: ${params.label || params.fromUid || params.fromSelector || "起点"} → ${params.toUid || params.toSelector || "终点"}`;
    case "fill":
      return `正在输入: ${targetDesc}`;
    case "select_option":
      return `正在选择下拉项: ${params.text || params.value}`;
    case "press_key":
      return `正在按键: ${params.modifiers?.length ? `${params.modifiers.join("+")}+` : ""}${params.key}`;
    case "scroll":
      return `正在滚动 (${params.containerUid || params.containerSelector ? "局部容器" : params.direction || "element"})`;
    case "wait":
      return params.text ? `等待文本: ${params.text}` : params.selector ? `等待元素: ${params.selector}` : `等待 ${params.ms}ms`;
    case "get_text":
      return "正在读取页面文本...";
    case "set_status":
      return params.message || "更新状态";
    default:
      return action;
  }
}

function recordDomCompletionLog(action, params, result) {
  const targetDesc =
    params.label ||
    params.uid ||
    params.selector ||
    (typeof params.x === "number" ? `(${params.x},${params.y})` : "");
  if (action === "click") {
    pushLog("done", `已点击: ${result?.label || targetDesc}`);
  } else if (action === "double_click") {
    pushLog("done", `已双击: ${result?.label || targetDesc}`);
  } else if (action === "drag") {
    pushLog("done", `已完成拖拽: ${result?.from?.label || ""} → ${result?.to?.label || ""}`);
  } else if (action === "fill") {
    pushLog("done", `已输入: ${result?.label || targetDesc}`);
  } else if (action === "select_option") {
    pushLog("done", `已选择: ${result?.label || params.text || params.value}`);
  } else if (action === "snapshot") {
    pushLog("idle", `已扫描页面 (${result?.elements?.length ?? 0} 个元素)`);
  }
}

const MUTATING_ACTIONS = new Set([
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
  "batch",
]);

async function handleTrustedMouseClick(tabId, params, isDbl) {
  const prep = await sendToTabContent(tabId, {
    type: "dom_action",
    action: "prepare_click",
    params: { ...params, doubleClick: isDbl },
    hudSnapshot: getHudSnapshot(),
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
    modifiers,
  });

  for (let i = 1; i <= count; i += 1) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: prep.cx,
      y: prep.cy,
      button,
      clickCount: i,
      modifiers,
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: prep.cx,
      y: prep.cy,
      button,
      clickCount: i,
      modifiers,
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
    clientY: Math.round(prep.cy * 100) / 100,
  };
}

async function handleTrustedDrag(tabId, params) {
  const prep = await sendToTabContent(tabId, {
    type: "dom_action",
    action: "prepare_drag",
    params,
    hudSnapshot: getHudSnapshot(),
  });
  if (prep && prep.__error) throw new Error(prep.__error);

  const steps = Math.max(2, Math.min(60, params.steps ?? 10));
  const durationMs = Math.max(40, Math.min(3000, params.durationMs ?? 140));
  const stepDelay = Math.max(6, Math.round(durationMs / steps));

  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: prep.sx,
    y: prep.sy,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: prep.sx,
    y: prep.sy,
    button: "left",
    buttons: 1,
    clickCount: 1,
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
      buttons: 1,
    });
    await new Promise((r) => setTimeout(r, stepDelay));
  }

  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: prep.tx,
    y: prep.ty,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });

  return {
    dragged: true,
    trusted: true,
    from: { x: Math.round(prep.sx * 100) / 100, y: Math.round(prep.sy * 100) / 100, label: prep.sourceLabel },
    to: { x: Math.round(prep.tx * 100) / 100, y: Math.round(prep.ty * 100) / 100, label: prep.targetLabel },
    steps,
  };
}

async function handleTrustedPressKey(tabId, params) {
  if (params.uid || params.selector) {
    await sendToTabContent(tabId, {
      type: "dom_action",
      action: "set_status",
      params: { uid: params.uid, selector: params.selector, message: `KEY · ${params.key}` },
      hudSnapshot: getHudSnapshot(),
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
    text: modMask === 0 ? mapped.text : undefined,
  });

  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: mapped.key,
    code: mapped.code,
    windowsVirtualKeyCode: mapped.vk,
    nativeVirtualKeyCode: mapped.vk,
    modifiers: modMask,
  });

  const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
  return { pressed: `${modPrefix}${params.key}`, trusted: true };
}

async function handleAction(action, params) {
  if (action === "status") {
    const tabs = await chrome.tabs.query({});
    const activeTab = tabs.find((t) => t.active) || null;
    return {
      paused: runtimeState.paused,
      hudVisible: runtimeState.hudVisible,
      hudDock: runtimeState.hudDock,
      hudState: runtimeState.hudState,
      hudMessage: runtimeState.hudMessage,
      lastControlledTabId: runtimeState.lastControlledTabId,
      debuggerAttachedTabs: Array.from(attachedTabs),
      tabCount: tabs.length,
      activeTab: activeTab
        ? { tabId: activeTab.id, title: activeTab.title, url: activeTab.url }
        : null,
    };
  }

  if (runtimeState.paused && MUTATING_ACTIONS.has(action)) {
    throw new Error(
      "Chrome 控制已被用户在状态栏暂停（人工接管中）。请提示用户在状态栏或扩展弹窗点击「继续」后再试。"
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
          url: t.url,
        })),
      };
    }

    case "open_tab": {
      pushLog("working", `正在打开新标签页: ${params.url}`);
      schedulePersistAndBroadcast(0);
      const created = await chrome.tabs.create({
        url: params.url,
        active: params.active ?? true,
      });
      runtimeState.lastControlledTabId = created.id;
      const loaded = await waitForTabLoad(created.id);
      pushLog("done", `已打开: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "navigate": {
      const tab = await resolveTab(params.tabId);
      pushLog("working", `正在跳转: ${params.url}`);
      schedulePersistAndBroadcast(0);
      await chrome.tabs.update(tab.id, { url: params.url });
      const loaded = await waitForTabLoad(tab.id);
      pushLog("done", `已加载: ${loaded.title || loaded.url || params.url}`);
      schedulePersistAndBroadcast();
      return {
        tabId: loaded.id,
        title: loaded.title,
        url: loaded.url,
      };
    }

    case "select_tab": {
      const tab = await chrome.tabs.get(params.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      runtimeState.lastControlledTabId = tab.id;
      pushLog("working", `切换到标签页: ${tab.title || tab.url}`);
      schedulePersistAndBroadcast();
      return { tabId: tab.id, title: tab.title, url: tab.url };
    }

    case "close_tab": {
      await detachDebugger(params.tabId).catch(() => {});
      await chrome.tabs.remove(params.tabId);
      if (runtimeState.lastControlledTabId === params.tabId) {
        runtimeState.lastControlledTabId = null;
      }
      pushLog("done", `已关闭标签页 #${params.tabId}`);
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
        const rectRes = await sendToTabContent(tab.id, {
          type: "dom_action",
          action: "get_rect",
          params: {
            uid: params.uid,
            selector: params.selector,
            clip: params.clip,
            padding: params.padding ?? 8,
          },
          hudSnapshot: getHudSnapshot(),
        });
        if (rectRes && rectRes.__error) throw new Error(rectRes.__error);
        clipInfo = rectRes;
      }

      const shouldHideOverlay = params.hideOverlay ?? hasClip;
      if (shouldHideOverlay) {
        await sendToTabContent(tab.id, {
          type: "dom_action",
          action: "set_overlay_hidden",
          params: { hidden: true },
        }).catch(() => {});
      }

      let rawDataUrl;
      try {
        const captureFormat = hasClip || format === "png" ? "png" : "jpeg";
        const captureOpts =
          captureFormat === "jpeg" ? { format: "jpeg", quality } : { format: "png" };
        rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
      } finally {
        if (shouldHideOverlay) {
          sendToTabContent(tab.id, {
            type: "dom_action",
            action: "set_overlay_hidden",
            params: { hidden: false },
          }).catch(() => {});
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
          base64: cropped.base64,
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
        base64,
      };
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

        const stepParams = { ...(step.params || {}) };
        if (defaultTabId !== undefined && stepParams.tabId === undefined) {
          stepParams.tabId = defaultTabId;
        }

        // Coalesce consecutive same-tab pure DOM steps into one content-script round-trip.
        if (DOM_ACTIONS.has(step.action) && !stepParams.trusted) {
          const tab = await resolveTab(stepParams.tabId);
          const chunk = [];
          while (i < steps.length) {
            const cur = steps[i];
            if (!cur || !cur.action || !DOM_ACTIONS.has(cur.action)) break;
            const curParams = { ...(cur.params || {}) };
            if (defaultTabId !== undefined && curParams.tabId === undefined) {
              curParams.tabId = defaultTabId;
            }
            if (curParams.trusted) break;
            if (curParams.tabId !== undefined && curParams.tabId !== tab.id) break;
            chunk.push({ index: i, action: cur.action, params: curParams });
            i += 1;
          }

          const firstChunk = chunk[0];
          if (firstChunk.action !== "get_text") {
            pushLog(
              chunk.length > 1 ? "working" : (firstChunk.action === "set_status" ? (firstChunk.params.state || "working") : "working"),
              chunk.length > 1 ? `批量执行 ${chunk.length} 步操作...` : summarizeDomAction(firstChunk.action, firstChunk.params)
            );
          }

          const batchRes = await sendToTabContent(tab.id, {
            type: "dom_batch",
            steps: chunk,
            stopOnError,
            hudSnapshot: getHudSnapshot(),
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
                result: { tabId: tab.id, ...item.result },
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
                error: item.error,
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
      const logState = action === "set_status" ? (params.state || "working") : "working";
      if (action !== "get_text") {
        pushLog(logState, summarizeDomAction(action, params));
      }

      let result;
      if (params.trusted && (action === "click" || action === "double_click")) {
        result = await handleTrustedMouseClick(tab.id, params, action === "double_click" || Boolean(params.doubleClick) || params.clickCount === 2);
      } else if (params.trusted && action === "drag") {
        result = await handleTrustedDrag(tab.id, params);
      } else if (params.trusted && action === "press_key") {
        result = await handleTrustedPressKey(tab.id, params);
      } else {
        result = await sendToTabContent(tab.id, {
          type: "dom_action",
          action,
          params,
          hudSnapshot: getHudSnapshot(),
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
        ...result,
      };
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "hud_get_state") {
    sendResponse(getHudSnapshot());
    return false;
  }

  if (msg.type === "hud_toggle_pause") {
    runtimeState.paused = !runtimeState.paused;
    pushLog(
      runtimeState.paused ? "paused" : "idle",
      runtimeState.paused ? "已由用户暂停（人工接管中）" : "已恢复 Gemini 操控"
    );
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  }

  if (msg.type === "hud_set_visibility") {
    runtimeState.hudVisible = Boolean(msg.visible);
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  }

  if (msg.type === "hud_set_dock") {
    const dock = msg.dock;
    if (dock === "bottom" || dock === "top" || dock === "right") {
      runtimeState.hudDock = dock;
      persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
      return true;
    }
    sendResponse(getHudSnapshot());
    return false;
  }

  if (msg.type === "hud_clear_logs") {
    runtimeState.actionLog = [];
    runtimeState.hudMessage = runtimeState.connected ? "已清空日志，待命" : "未连接 MCP";
    persistAndBroadcastState().then(() => sendResponse(getHudSnapshot()));
    return true;
  }

  if (msg.type === "popup_update_ws_url") {
    const nextUrl = String(msg.wsUrl || "").trim();
    if (nextUrl) {
      runtimeState.wsUrl = nextUrl;
      persistAndBroadcastState().then(() => {
        cleanupSocket();
        connectWebSocket();
        sendResponse({ ok: true, wsUrl: runtimeState.wsUrl });
      });
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (msg.type === "popup_reconnect") {
    cleanupSocket();
    connectWebSocket();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "popup_test_hud") {
    (async () => {
      try {
        const tab = await resolveTab();
        pushLog("working", "测试提示：停靠状态栏、持久光标与高亮框工作正常");
        await persistAndBroadcastState();
        const res = await sendToTabContent(tab.id, {
          type: "dom_action",
          action: "test_hud",
          params: {},
          hudSnapshot: getHudSnapshot(),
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

  return false;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "keepalive") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    }
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  await loadInitialState();
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  connectWebSocket();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadInitialState();
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  connectWebSocket();
});

loadInitialState().then(() => {
  chrome.alarms.create("keepalive", { periodInMinutes: 1 });
  connectWebSocket();
});
