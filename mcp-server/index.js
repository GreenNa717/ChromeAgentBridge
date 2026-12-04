import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";

const HOST = "127.0.0.1";
const PORT = Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10);
const DEFAULT_TIMEOUT_MS = 25000;

/** @type {"starting" | "hub" | "peer"} */
let mode = "starting";
/** @type {WebSocketServer | null} */
let wss = null;
/** @type {WebSocket | null} Extension client when running in hub mode */
let activeExtension = null;
/** @type {Set<WebSocket>} Connected MCP peer clients when running in hub mode */
const peerClients = new Set();
/** @type {Map<string, WebSocket>} Route extension responses back to requesting peer */
const peerRouteMap = new Map();

/** @type {WebSocket | null} Client connection to hub when running in peer mode */
let peerSocket = null;
let peerReconnectTimer = null;

let clientConnectedAt = null;
let lastHeartbeatAt = null;
let lastNetworkError = null;

/** @type {Array<() => void>} */
const readyWaiters = [];

/** @type {Map<string, { resolve: (val: any) => void, reject: (err: Error) => void, timer: NodeJS.Timeout }>} */
const pendingRequests = new Map();

function notifyReady() {
  while (readyWaiters.length > 0) {
    const waiter = readyWaiters.shift();
    waiter?.();
  }
}

function rejectAllPending(reason) {
  for (const [reqId, pending] of pendingRequests.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
    pendingRequests.delete(reqId);
  }
}

function startHubOrPeer() {
  if (wss) {
    try {
      wss.close();
    } catch {
      // ignore
    }
    wss = null;
  }

  const server = new WebSocketServer({ host: HOST, port: PORT, perMessageDeflate: false });

  server.once("listening", () => {
    wss = server;
    mode = "hub";
    lastNetworkError = null;
    console.error(`[chrome-agent-bridge] Hub WebSocket listening on ws://${HOST}:${PORT}`);

    server.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
      const role = reqUrl.searchParams.get("role");

      if (role === "mcp-peer") {
        handlePeerConnection(ws);
      } else {
        handleExtensionConnection(ws);
      }
    });
  });

  server.once("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(`[chrome-agent-bridge] Port ${PORT} already in use; connecting as MCP peer relay`);
      try {
        server.close();
      } catch {
        // ignore
      }
      connectAsPeer();
      return;
    }

    lastNetworkError = err?.message || String(err);
    console.error(`[chrome-agent-bridge] WebSocket server error on ${HOST}:${PORT}: ${lastNetworkError}`);
  });
}

function handleExtensionConnection(ws) {
  if (activeExtension && activeExtension !== ws && activeExtension.readyState === WebSocket.OPEN) {
    console.error("[chrome-agent-bridge] Replacing previous extension WebSocket connection");
    try {
      activeExtension.close(1000, "Replaced by newer connection");
    } catch {
      // ignore
    }
  }

  activeExtension = ws;
  clientConnectedAt = new Date().toISOString();
  lastHeartbeatAt = clientConnectedAt;
  console.error(`[chrome-agent-bridge] Chrome extension connected at ${clientConnectedAt}`);
  notifyReady();

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "ping") {
      lastHeartbeatAt = new Date().toISOString();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      }
      return;
    }

    if (msg.type === "response" && msg.requestId) {
      const targetPeer = peerRouteMap.get(msg.requestId);
      if (targetPeer) {
        peerRouteMap.delete(msg.requestId);
        if (targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(JSON.stringify(msg));
        }
        return;
      }

      const pending = pendingRequests.get(msg.requestId);
      if (!pending) return;
      pendingRequests.delete(msg.requestId);
      clearTimeout(pending.timer);

      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || "Extension action failed"));
      }
    }
  });

  ws.on("close", () => {
    if (activeExtension === ws) {
      activeExtension = null;
      console.error("[chrome-agent-bridge] Chrome extension disconnected");
      rejectAllPending("Chrome extension disconnected while executing command.");

      for (const [reqId, targetPeer] of peerRouteMap.entries()) {
        if (targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(
            JSON.stringify({
              type: "response",
              requestId: reqId,
              ok: false,
              error: "Chrome extension disconnected while executing command.",
            })
          );
        }
        peerRouteMap.delete(reqId);
      }
    }
  });

  ws.on("error", (err) => {
    console.error(`[chrome-agent-bridge] Extension socket error: ${err.message}`);
  });
}

function handlePeerConnection(peerWs) {
  peerClients.add(peerWs);
  console.error(`[chrome-agent-bridge] MCP peer connected (total peers: ${peerClients.size})`);

  peerWs.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "peer_status" && msg.requestId) {
      const connected = Boolean(activeExtension && activeExtension.readyState === WebSocket.OPEN);
      peerWs.send(
        JSON.stringify({
          type: "response",
          requestId: msg.requestId,
          ok: true,
          result: {
            hubConnectedToExtension: connected,
            clientConnectedAt,
            lastHeartbeatAt,
          },
        })
      );
      return;
    }

    if (msg.type === "request" && msg.requestId) {
      if (!activeExtension || activeExtension.readyState !== WebSocket.OPEN) {
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: false,
            error: `Chrome extension is not connected to ws://${HOST}:${PORT}. Make sure the Antigravity Chrome Bridge extension is loaded and enabled in your Chrome.`,
          })
        );
        return;
      }

      peerRouteMap.set(msg.requestId, peerWs);
      try {
        activeExtension.send(JSON.stringify(msg));
      } catch (err) {
        peerRouteMap.delete(msg.requestId);
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
  });

  peerWs.on("close", () => {
    peerClients.delete(peerWs);
    for (const [reqId, owner] of peerRouteMap.entries()) {
      if (owner === peerWs) peerRouteMap.delete(reqId);
    }
  });
}

function connectAsPeer() {
  mode = "peer";
  if (peerSocket && (peerSocket.readyState === WebSocket.OPEN || peerSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const ws = new WebSocket(`ws://${HOST}:${PORT}/?role=mcp-peer`, { perMessageDeflate: false });
  peerSocket = ws;

  ws.on("open", () => {
    lastNetworkError = null;
    console.error("[chrome-agent-bridge] Connected to existing Hub as MCP peer");
    notifyReady();
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "response" && msg.requestId) {
      const pending = pendingRequests.get(msg.requestId);
      if (!pending) return;
      pendingRequests.delete(msg.requestId);
      clearTimeout(pending.timer);

      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || "Extension action failed"));
      }
    }
  });

  ws.on("close", () => {
    if (peerSocket === ws) {
      peerSocket = null;
      rejectAllPending("Hub connection closed; reconnecting...");
      if (!peerReconnectTimer) {
        peerReconnectTimer = setTimeout(() => {
          peerReconnectTimer = null;
          startHubOrPeer();
        }, 250);
      }
    }
  });

  ws.on("error", (err) => {
    lastNetworkError = err?.message || String(err);
  });
}

function isBridgeReady() {
  if (mode === "hub") {
    return Boolean(activeExtension && activeExtension.readyState === WebSocket.OPEN);
  }
  if (mode === "peer") {
    return Boolean(peerSocket && peerSocket.readyState === WebSocket.OPEN);
  }
  return false;
}

function ensureBridgeReady(waitMs = 3500) {
  if (isBridgeReady()) {
    return Promise.resolve();
  }
  if (lastNetworkError && mode === "starting") {
    return Promise.reject(new Error(`Local WebSocket port ${PORT} error (${lastNetworkError}).`));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = readyWaiters.indexOf(onReady);
      if (idx !== -1) readyWaiters.splice(idx, 1);
      reject(
        new Error(
          `Chrome extension is not connected to ws://${HOST}:${PORT} (mode=${mode}). Make sure the Antigravity Chrome Bridge extension is loaded and enabled in your Chrome.`
        )
      );
    }, waitMs);

    function onReady() {
      if (!isBridgeReady()) return;
      clearTimeout(timer);
      const idx = readyWaiters.indexOf(onReady);
      if (idx !== -1) readyWaiters.splice(idx, 1);
      resolve();
    }

    readyWaiters.push(onReady);
  });
}

/**
 * Send an action request to the Chrome extension (directly if hub, or via hub if peer).
 * @param {string} action
 * @param {Record<string, any>} params
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function callExtension(action, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  await ensureBridgeReady();
  const targetSocket = mode === "hub" ? activeExtension : peerSocket;
  if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
    throw new Error("Chrome bridge socket is not open.");
  }

  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for Chrome action "${action}".`));
    }, timeoutMs);

    pendingRequests.set(requestId, { resolve, reject, timer });

    try {
      targetSocket.send(
        JSON.stringify({
          type: action === "__peer_status__" ? "peer_status" : "request",
          requestId,
          action,
          params,
        })
      );
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(requestId);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function textResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }],
  };
}

const modifierEnum = z.enum(["ctrl", "shift", "alt", "meta"]);

const server = new McpServer({
  name: "chrome-agent-bridge",
  version: "1.2.0",
});

server.tool(
  "chrome_status",
  "Check whether the companion Chrome extension is connected, plus current pause/HUD/debugger state.",
  {},
  async () => {
    if (mode === "hub") {
      const connected = Boolean(activeExtension && activeExtension.readyState === WebSocket.OPEN);
      if (!connected) {
        return textResult({
          mode,
          connected: false,
          wsUrl: `ws://${HOST}:${PORT}`,
          hint: "Load the extension in chrome://extensions (Developer mode -> Load unpacked) and make sure it points to ws://127.0.0.1:18923.",
        });
      }
      try {
        const status = await callExtension("status", {}, 5000);
        return textResult({
          mode,
          connected: true,
          wsUrl: `ws://${HOST}:${PORT}`,
          clientConnectedAt,
          lastHeartbeatAt,
          ...status,
        });
      } catch (err) {
        return errorResult(err);
      }
    }

    if (mode === "peer" && peerSocket && peerSocket.readyState === WebSocket.OPEN) {
      try {
        const peerStatus = await callExtension("__peer_status__", {}, 3000);
        if (!peerStatus.hubConnectedToExtension) {
          return textResult({
            mode,
            connected: false,
            wsUrl: `ws://${HOST}:${PORT}`,
            hint: "Hub is running, waiting for the Chrome extension to connect.",
          });
        }
        const status = await callExtension("status", {}, 5000);
        return textResult({
          mode,
          connected: true,
          wsUrl: `ws://${HOST}:${PORT}`,
          ...peerStatus,
          ...status,
        });
      } catch (err) {
        return errorResult(err);
      }
    }

    return textResult({
      mode,
      connected: false,
      wsUrl: `ws://${HOST}:${PORT}`,
      lastNetworkError,
    });
  }
);

server.tool(
  "chrome_list_tabs",
  "List all open tabs in your desktop Chrome browser.",
  {},
  async () => {
    try {
      const result = await callExtension("list_tabs");
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_open_tab",
  "Open a new tab in your desktop Chrome browser, load the URL, and wait for initial load.",
  {
    url: z.string().describe("URL to open (e.g. https://modelscope.cn)"),
    active: z.boolean().optional().describe("Bring new tab to foreground (default true)"),
  },
  async ({ url, active }) => {
    try {
      const result = await callExtension("open_tab", { url, active: active ?? true }, 35000);
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_navigate",
  "Navigate an existing Chrome tab (or the current active tab) to a URL and wait for load.",
  {
    url: z.string().describe("Target URL"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
  },
  async ({ url, tabId }) => {
    try {
      const result = await callExtension("navigate", { url, tabId }, 35000);
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_select_tab",
  "Activate/focus a specific Chrome tab by tabId.",
  {
    tabId: z.number().int().describe("Chrome tab ID from chrome_list_tabs"),
  },
  async ({ tabId }) => {
    try {
      const result = await callExtension("select_tab", { tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_close_tab",
  "Close a Chrome tab by tabId.",
  {
    tabId: z.number().int().describe("Chrome tab ID to close"),
  },
  async ({ tabId }) => {
    try {
      const result = await callExtension("close_tab", { tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_snapshot",
  "Capture interactive elements (uid e1, e2...), scrollable containers (uid s1, s2...), page metadata, and visible text excerpt from a Chrome tab.",
  {
    tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
    maxElements: z.number().int().min(10).max(500).optional().describe("Max interactive elements to return (default 180)"),
    includeText: z.boolean().optional().describe("Include visible page text excerpt (default true)"),
  },
  async ({ tabId, maxElements, includeText }) => {
    try {
      const result = await callExtension("snapshot", {
        tabId,
        maxElements: maxElements ?? 180,
        includeText: includeText ?? true,
      });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_click",
  "Move the HUD cursor to an element or (x, y) viewport coordinates, highlight it, and click with real clientX/clientY coordinates. Supports doubleClick, right/middle button, modifiers, and optional trusted CDP mode.",
  {
    uid: z.string().optional().describe("Element uid from chrome_snapshot (e.g. e12)"),
    selector: z.string().optional().describe("CSS selector fallback"),
    x: z.number().optional().describe("Viewport X coordinate (useful for Canvas or exact points)"),
    y: z.number().optional().describe("Viewport Y coordinate (useful for Canvas or exact points)"),
    offsetX: z.number().optional().describe("Horizontal pixel offset from element center"),
    offsetY: z.number().optional().describe("Vertical pixel offset from element center"),
    doubleClick: z.boolean().optional().describe("Dispatch a double click sequence (detail=1 -> detail=2 -> dblclick)"),
    clickCount: z.number().int().min(1).max(3).optional().describe("Number of clicks (1, 2, or 3)"),
    button: z.enum(["left", "middle", "right"]).optional().describe("Mouse button (default left)"),
    modifiers: z.array(modifierEnum).optional().describe("Optional modifier keys held during click"),
    trusted: z.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent for isTrusted=true (shows Chrome debugging bar while attached)"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
  },
  async (params) => {
    try {
      if (!params.uid && !params.selector && (params.x === undefined || params.y === undefined)) {
        throw new Error("Provide uid, selector, or both x and y coordinates.");
      }
      const result = await callExtension("click", params);
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_double_click",
  "Double-click an element or (x, y) viewport coordinates (dispatches detail=1, detail=2, and dblclick).",
  {
    uid: z.string().optional().describe("Element uid from chrome_snapshot"),
    selector: z.string().optional().describe("CSS selector fallback"),
    x: z.number().optional().describe("Viewport X coordinate"),
    y: z.number().optional().describe("Viewport Y coordinate"),
    offsetX: z.number().optional().describe("Horizontal offset from element center"),
    offsetY: z.number().optional().describe("Vertical offset from element center"),
    modifiers: z.array(modifierEnum).optional().describe("Optional modifier keys"),
    trusted: z.boolean().optional().describe("Use chrome.debugger CDP input for isTrusted=true"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
  },
  async (params) => {
    try {
      if (!params.uid && !params.selector && (params.x === undefined || params.y === undefined)) {
        throw new Error("Provide uid, selector, or both x and y coordinates.");
      }
      const result = await callExtension("double_click", { ...params, doubleClick: true, clickCount: 2 });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_drag",
  "Press mouse down at source, smoothly interpolate pointermove/mousemove (and HTML5 drag events) across multiple steps, and release at target.",
  {
    fromUid: z.string().optional().describe("Source element uid from chrome_snapshot"),
    fromSelector: z.string().optional().describe("Source CSS selector"),
    fromX: z.number().optional().describe("Source viewport X coordinate"),
    fromY: z.number().optional().describe("Source viewport Y coordinate"),
    fromOffsetX: z.number().optional().describe("Horizontal offset from source center"),
    fromOffsetY: z.number().optional().describe("Vertical offset from source center"),
    toUid: z.string().optional().describe("Destination element uid from chrome_snapshot"),
    toSelector: z.string().optional().describe("Destination CSS selector"),
    toX: z.number().optional().describe("Destination viewport X coordinate"),
    toY: z.number().optional().describe("Destination viewport Y coordinate"),
    toOffsetX: z.number().optional().describe("Horizontal offset from destination center"),
    toOffsetY: z.number().optional().describe("Vertical offset from destination center"),
    offsetX: z.number().optional().describe("Relative X delta from source point (if toUid/toX omitted)"),
    offsetY: z.number().optional().describe("Relative Y delta from source point (if toUid/toX omitted)"),
    steps: z.number().int().min(2).max(60).optional().describe("Number of interpolated move steps (default 16)"),
    durationMs: z.number().int().min(40).max(3000).optional().describe("Total drag duration in ms (default 280)"),
    trusted: z.boolean().optional().describe("Use chrome.debugger CDP mouse events for isTrusted=true"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
  },
  async (params) => {
    try {
      const result = await callExtension("drag", params);
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_fill",
  "Visually highlight an input/textarea/contenteditable element and type text into it (works with React/Vue inputs).",
  {
    text: z.string().describe("Text value to enter"),
    uid: z.string().optional().describe("Element uid from chrome_snapshot"),
    selector: z.string().optional().describe("CSS selector fallback"),
    clear: z.boolean().optional().describe("Clear existing value before typing (default true)"),
    pressEnter: z.boolean().optional().describe("Dispatch Enter key after typing (default false)"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
  },
  async ({ text, uid, selector, clear, pressEnter, tabId, label }) => {
    try {
      if (!uid && !selector) {
        throw new Error("Provide either uid or selector.");
      }
      const result = await callExtension("fill", {
        text,
        uid,
        selector,
        clear: clear ?? true,
        pressEnter: pressEnter ?? false,
        tabId,
        label,
      });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_select_option",
  "Select an option in a <select> dropdown by value or visible label text.",
  {
    uid: z.string().optional().describe("Select element uid from chrome_snapshot"),
    selector: z.string().optional().describe("CSS selector fallback"),
    value: z.string().optional().describe("Option value attribute"),
    text: z.string().optional().describe("Option visible text"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async ({ uid, selector, value, text, tabId }) => {
    try {
      if (!uid && !selector) throw new Error("Provide either uid or selector.");
      if (value === undefined && text === undefined) throw new Error("Provide value or text.");
      const result = await callExtension("select_option", { uid, selector, value, text, tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_press_key",
  "Dispatch a keyboard key press (with optional modifier keys like ctrl/shift/alt/meta) on an element or document.activeElement.",
  {
    key: z.string().describe("Key name, e.g. Enter, Escape, Tab, ArrowDown, a, c, v"),
    modifiers: z.array(modifierEnum).optional().describe("Modifier keys held during key press, e.g. ['ctrl'] or ['ctrl', 'shift']"),
    uid: z.string().optional().describe("Optional target element uid"),
    selector: z.string().optional().describe("Optional target CSS selector"),
    trusted: z.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchKeyEvent for isTrusted=true"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async ({ key, modifiers, uid, selector, trusted, tabId }) => {
    try {
      const result = await callExtension("press_key", { key, modifiers, uid, selector, trusted, tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_scroll",
  "Scroll the page, scroll an element into view, or scroll a specific overflow container by pixels (using containerUid or containerSelector).",
  {
    direction: z.enum(["down", "up", "top", "bottom", "left", "right"]).optional().describe("Scroll direction (default down)"),
    amount: z.number().int().min(20).max(10000).optional().describe("Pixels to scroll for up/down/left/right (default 600)"),
    containerUid: z.string().optional().describe("Scrollable container uid from chrome_snapshot (e.g. s1 or e5)"),
    containerSelector: z.string().optional().describe("CSS selector for an internal scrollable container"),
    uid: z.string().optional().describe("Scroll a specific target element uid into view"),
    selector: z.string().optional().describe("Scroll a specific CSS selector into view"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async (params) => {
    try {
      const result = await callExtension("scroll", {
        direction: params.direction ?? "down",
        amount: params.amount ?? 600,
        containerUid: params.containerUid,
        containerSelector: params.containerSelector,
        uid: params.uid,
        selector: params.selector,
        tabId: params.tabId,
      });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_wait",
  "Wait for text or a CSS selector to appear on the page, or wait a fixed duration.",
  {
    text: z.string().optional().describe("Wait until visible page text includes this substring"),
    selector: z.string().optional().describe("Wait until this CSS selector exists in the DOM"),
    ms: z.number().int().min(100).max(30000).optional().describe("Timeout or fixed sleep in milliseconds (default 8000 if text/selector given, else 1000)"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async ({ text, selector, ms, tabId }) => {
    try {
      const timeoutMs = ms ?? (text || selector ? 8000 : 1000);
      const result = await callExtension(
        "wait",
        { text, selector, ms: timeoutMs, tabId },
        timeoutMs + 5000
      );
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_get_text",
  "Read visible text from the whole page or a specific CSS selector.",
  {
    selector: z.string().optional().describe("Optional CSS selector to read text from"),
    maxLength: z.number().int().min(200).max(50000).optional().describe("Max characters to return (default 12000)"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async ({ selector, maxLength, tabId }) => {
    try {
      const result = await callExtension("get_text", {
        selector,
        maxLength: maxLength ?? 12000,
        tabId,
      });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_screenshot",
  "Capture a visible screenshot of the Chrome tab, optionally cropped to a uid, CSS selector, or clip box and upscaled for tiny text.",
  {
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
    uid: z.string().optional().describe("Crop screenshot to this element uid"),
    selector: z.string().optional().describe("Crop screenshot to this CSS selector"),
    clip: z
      .object({
        x: z.number(),
        y: z.number(),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .optional()
      .describe("Explicit viewport CSS pixel crop box"),
    padding: z.number().min(0).max(100).optional().describe("Extra pixel padding around cropped element (default 8)"),
    scale: z.number().min(1).max(4).optional().describe("Upscale factor for cropped region (default 2 when cropping, 1 for full viewport)"),
    format: z.enum(["jpeg", "png"]).optional().describe("Image format (default png when cropping, jpeg for full viewport)"),
    quality: z.number().int().min(20).max(100).optional().describe("JPEG quality 20-100 (default 85)"),
    hideOverlay: z.boolean().optional().describe("Temporarily hide the HUD overlay during capture (default true when cropping)"),
  },
  async (params) => {
    try {
      const res = await callExtension("screenshot", params);
      return {
        content: [
          {
            type: "image",
            data: res.base64,
            mimeType: res.mimeType,
          },
          {
            type: "text",
            text: JSON.stringify({
              tabId: res.tabId,
              title: res.title,
              url: res.url,
              cropped: res.cropped,
              clip: res.clip,
              scale: res.scale,
              width: res.width,
              height: res.height,
            }),
          },
        ],
      };
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_batch",
  "Execute a sequence of browser actions (click, double_click, drag, fill, press_key, scroll, wait, navigate, snapshot, set_status) in a single MCP round-trip to minimize latency.",
  {
    actions: z
      .array(
        z.object({
          action: z.enum([
            "navigate",
            "click",
            "double_click",
            "drag",
            "fill",
            "select_option",
            "press_key",
            "scroll",
            "wait",
            "snapshot",
            "get_text",
            "set_status",
          ]),
          params: z.record(z.any()).optional(),
        })
      )
      .min(1)
      .max(30)
      .describe("Ordered list of actions to execute sequentially"),
    tabId: z.number().int().optional().describe("Default tabId applied to steps that omit tabId"),
    stopOnError: z.boolean().optional().describe("Stop immediately on first step error (default true)"),
  },
  async ({ actions, tabId, stopOnError }) => {
    try {
      const result = await callExtension("batch", { actions, tabId, stopOnError: stopOnError ?? true }, 60000);
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_detach_debugger",
  "Detach chrome.debugger from a tab (removes Chrome's debugging infobar after using trusted: true input).",
  {
    tabId: z.number().int().optional().describe("Optional Chrome tab ID; defaults to active/last controlled tab"),
  },
  async ({ tabId }) => {
    try {
      const result = await callExtension("detach_debugger", { tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

server.tool(
  "chrome_set_status",
  "Update the on-page Chrome HUD status banner and optionally highlight an element to show the user what you are doing or waiting for.",
  {
    state: z.enum(["thinking", "working", "waiting_user", "done", "error"]).describe("HUD status badge state"),
    message: z.string().describe("Status message shown in the Chrome HUD"),
    uid: z.string().optional().describe("Optional element uid to highlight"),
    selector: z.string().optional().describe("Optional CSS selector to highlight"),
    tabId: z.number().int().optional().describe("Optional Chrome tab ID"),
  },
  async ({ state, message, uid, selector, tabId }) => {
    try {
      const result = await callExtension("set_status", { state, message, uid, selector, tabId });
      return textResult(result);
    } catch (err) {
      return errorResult(err);
    }
  }
);

async function main() {
  startHubOrPeer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[chrome-agent-bridge] MCP stdio transport connected");
}

main().catch((err) => {
  console.error("[chrome-agent-bridge] Fatal startup error:", err);
  process.exit(1);
});
