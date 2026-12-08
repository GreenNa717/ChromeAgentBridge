/**
 * Chrome Debugger (CDP) 会话生命周期、弹窗接管与 Console/Network 缓冲核心模块
 *
 * 职责说明：
 * 1. 管理每个标签页的 `chrome.debugger` 附加/分离、空闲 30 秒自动退出与断线清理。
 * 2. 统一监听 `Page.javascriptDialogOpening/Closed`、`Runtime` 异常与 `Network` 请求生命周期事件。
 * 3. 提供弹窗状态查询、接受/关闭处理与运行态缓冲查询接口。
 */

/** 已挂载调试器的标签页 ID 集合 */
export const attachedTabs = new Set();

/** 已启用 Page 域事件监听的标签页集合 */
export const pageEnabledTabs = new Set();

/** 已开启控制台日志监听的标签页集合 */
export const consoleEnabledTabs = new Set();

/** 已开启网络请求监听的标签页集合 */
export const networkEnabledTabs = new Set();

/** 空闲自动分离调试器定时器（tabId -> timerId） */
const idleDetachTimers = new Map();

/** 空闲自动分离延迟毫秒数（30 秒无 CDP 操作且无常驻监听时自动消除调试横幅） */
const IDLE_DETACH_MS = 30000;

/** 每个标签页保留的最大 Console / Network 记录条数 */
const MAX_BUFFER_ENTRIES = 200;

/** 当前处于打开状态的原生 JS 弹窗记录（tabId -> dialogInfo） */
export const pendingDialogs = new Map();

/** 控制台日志缓冲区（tabId -> Array<Record<string, any>>） */
export const consoleBuffers = new Map();

/** 网络请求缓冲区（tabId -> { list: Array<Record<string, any>>, byId: Map<string, Record<string, any>> }） */
export const networkBuffers = new Map();

/** 每个标签页中已创建的 Runtime 执行上下文（tabId -> Map<contextId, { frameId: string, isDefault: boolean }>） */
export const runtimeContexts = new Map();

/**
 * 取消指定标签页的空闲自动分离定时器
 * @param {number} tabId 标签页 ID
 */
export function clearIdleDetachTimer(tabId) {
  const timer = idleDetachTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    idleDetachTimers.delete(tabId);
  }
}

/**
 * 重置或调度指定标签页的空闲自动分离调试器定时器
 * @param {number} tabId 标签页 ID
 */
export function touchDebuggerActivity(tabId) {
  clearIdleDetachTimer(tabId);
  if (!attachedTabs.has(tabId)) return;
  if (consoleEnabledTabs.has(tabId) || networkEnabledTabs.has(tabId)) return;
  const timer = setTimeout(() => {
    idleDetachTimers.delete(tabId);
    if (!attachedTabs.has(tabId)) return;
    if (pendingDialogs.has(tabId)) return;
    if (consoleEnabledTabs.has(tabId) || networkEnabledTabs.has(tabId)) return;
    detachDebugger(tabId).catch(() => {});
  }, IDLE_DETACH_MS);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  idleDetachTimers.set(tabId, timer);
}

/**
 * 向指定标签页控制台缓冲区追加日志并限制上限
 * @param {number} tabId 标签页 ID
 * @param {Record<string, any>} entry 日志条目
 */
function pushConsoleEntry(tabId, entry) {
  let buf = consoleBuffers.get(tabId);
  if (!buf) {
    buf = [];
    consoleBuffers.set(tabId, buf);
  }
  buf.push(entry);
  if (buf.length > MAX_BUFFER_ENTRIES) {
    buf.splice(0, buf.length - MAX_BUFFER_ENTRIES);
  }
}

/**
 * 获取或初始化指定标签页网络缓冲区
 * @param {number} tabId 标签页 ID
 * @returns {{ list: Array<Record<string, any>>, byId: Map<string, Record<string, any>> }}
 */
function ensureNetworkBuffer(tabId) {
  let buf = networkBuffers.get(tabId);
  if (!buf) {
    buf = { list: [], byId: new Map() };
    networkBuffers.set(tabId, buf);
  }
  return buf;
}

/**
 * 判断当前浏览器运行时是否支持 `chrome.debugger` CDP 协议
 * @returns {boolean} 是否支持
 */
export function isDebuggerSupported() {
  return Boolean(typeof chrome !== "undefined" && chrome.debugger && typeof chrome.debugger.attach === "function");
}

/**
 * 清理指定标签页的全部调试器状态与监听标志
 * @param {number} tabId 标签页 ID
 */
function cleanupTabDebuggerState(tabId) {
  clearIdleDetachTimer(tabId);
  attachedTabs.delete(tabId);
  pageEnabledTabs.delete(tabId);
  consoleEnabledTabs.delete(tabId);
  networkEnabledTabs.delete(tabId);
  pendingDialogs.delete(tabId);
  runtimeContexts.delete(tabId);
}

/**
 * 注册调试器分离、事件监听与标签页关闭清理逻辑
 */
export function initDebuggerLifecycleListeners() {
  if (!isDebuggerSupported()) return;

  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === "number") {
      cleanupTabDebuggerState(source.tabId);
    }
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== "number") return;

    if (method === "Page.javascriptDialogOpening") {
      clearIdleDetachTimer(tabId);
      pendingDialogs.set(tabId, {
        url: params?.url || "",
        message: params?.message || "",
        type: params?.type || "alert",
        defaultPrompt: params?.defaultPrompt || "",
        hasBrowserHandler: Boolean(params?.hasBrowserHandler),
        openedAt: Date.now(),
      });
    } else if (method === "Page.javascriptDialogClosed") {
      pendingDialogs.delete(tabId);
      touchDebuggerActivity(tabId);
    } else if (method === "Runtime.consoleAPICalled" && consoleEnabledTabs.has(tabId)) {
      const args = Array.isArray(params?.args)
        ? params.args.map((a) => {
            if (a.value !== undefined) return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
            return a.description || a.type || "";
          })
        : [];
      const rawType = String(params?.type || "log").toLowerCase();
      const level = rawType === "warning" ? "warn" : rawType;
      pushConsoleEntry(tabId, {
        source: "console",
        level,
        text: args.join(" ").slice(0, 1000),
        timestamp: Date.now(),
      });
    } else if (method === "Runtime.exceptionThrown" && consoleEnabledTabs.has(tabId)) {
      const details = params?.exceptionDetails || {};
      const msg = details.exception?.description || details.text || "Uncaught exception";
      pushConsoleEntry(tabId, {
        source: "exception",
        level: "error",
        text: String(msg).slice(0, 1000),
        url: details.url || undefined,
        line: typeof details.lineNumber === "number" ? details.lineNumber + 1 : undefined,
        timestamp: Date.now(),
      });
    } else if (method === "Runtime.executionContextCreated") {
      const ctx = params?.context;
      if (ctx && typeof ctx.id === "number") {
        let ctxMap = runtimeContexts.get(tabId);
        if (!ctxMap) {
          ctxMap = new Map();
          runtimeContexts.set(tabId, ctxMap);
        }
        ctxMap.set(ctx.id, {
          frameId: ctx.auxData?.frameId || "",
          isDefault: Boolean(ctx.auxData?.isDefault),
          type: ctx.auxData?.type || "",
        });
      }
    } else if (method === "Runtime.executionContextDestroyed") {
      const ctxMap = runtimeContexts.get(tabId);
      if (ctxMap && typeof params?.executionContextId === "number") {
        ctxMap.delete(params.executionContextId);
      }
    } else if (method === "Runtime.executionContextsCleared") {
      runtimeContexts.delete(tabId);
    } else if (method === "Log.entryAdded" && consoleEnabledTabs.has(tabId)) {
      const entry = params?.entry || {};
      const rawLevel = String(entry.level || "info").toLowerCase();
      pushConsoleEntry(tabId, {
        source: entry.source || "browser",
        level: rawLevel === "warning" ? "warn" : rawLevel,
        text: String(entry.text || "").slice(0, 1000),
        url: entry.url || undefined,
        timestamp: Date.now(),
      });
    } else if (method === "Network.requestWillBeSent" && networkEnabledTabs.has(tabId)) {
      const buf = ensureNetworkBuffer(tabId);
      const reqId = params?.requestId;
      if (!reqId) return;
      const item = {
        requestId: reqId,
        url: params?.request?.url || "",
        method: params?.request?.method || "GET",
        type: params?.type || "Other",
        status: null,
        ok: null,
        failed: false,
        errorText: undefined,
        startedAt: Date.now(),
        durationMs: null,
      };
      buf.byId.set(reqId, item);
      buf.list.push(item);
      if (buf.list.length > MAX_BUFFER_ENTRIES) {
        const dropped = buf.list.splice(0, buf.list.length - MAX_BUFFER_ENTRIES);
        for (const d of dropped) {
          buf.byId.delete(d.requestId);
        }
      }
    } else if (method === "Network.responseReceived" && networkEnabledTabs.has(tabId)) {
      const buf = networkBuffers.get(tabId);
      const item = buf?.byId.get(params?.requestId);
      if (!item) return;
      const status = params?.response?.status ?? null;
      item.status = status;
      item.mimeType = params?.response?.mimeType || undefined;
      item.ok = typeof status === "number" ? status < 400 : null;
      item.failed = typeof status === "number" ? status >= 400 : false;
      item.durationMs = Date.now() - item.startedAt;
    } else if (method === "Network.loadingFailed" && networkEnabledTabs.has(tabId)) {
      const buf = networkBuffers.get(tabId);
      const item = buf?.byId.get(params?.requestId);
      if (!item) return;
      item.failed = true;
      item.ok = false;
      item.errorText = params?.errorText || "Loading failed";
      item.durationMs = Date.now() - item.startedAt;
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTabDebuggerState(tabId);
    consoleBuffers.delete(tabId);
    networkBuffers.delete(tabId);
  });
}

/**
 * 获取当前已挂载调试器的标签页列表
 * @returns {number[]} 标签页 ID 数组
 */
export function getAttachedTabIds() {
  return Array.from(attachedTabs);
}

/**
 * 获取指定标签页当前记录的打开中 JS 弹窗信息
 * @param {number} tabId 标签页 ID
 * @returns {Record<string, any> | null}
 */
export function getPendingDialog(tabId) {
  return pendingDialogs.get(tabId) || null;
}

/**
 * 扁平化收集 CDP `Page.getFrameTree` 中的帧列表
 * @param {any} treeNode CDP 帧树节点
 * @param {Array<{ id: string, url: string }>} [out=[]] 输出集合
 * @returns {Array<{ id: string, url: string }>}
 */
function flattenCdpFrameTree(treeNode, out = []) {
  if (!treeNode || !treeNode.frame) return out;
  out.push({ id: treeNode.frame.id, url: treeNode.frame.url || "" });
  if (Array.isArray(treeNode.childFrames)) {
    for (const child of treeNode.childFrames) {
      flattenCdpFrameTree(child, out);
    }
  }
  return out;
}

/**
 * 解析指定 Chrome `frameId` 在 CDP `Runtime.evaluate` 中对应的默认 MAIN world `executionContextId`
 * @param {number} tabId 标签页 ID
 * @param {number} chromeFrameId 浏览器扩展侧 frameId（0 表示顶层）
 * @returns {Promise<number | undefined>} 对应的 contextId，未找到子 frame 上下文时显式抛错
 */
export async function resolveCdpFrameContextId(tabId, chromeFrameId) {
  if (!chromeFrameId || chromeFrameId <= 0) {
    return undefined;
  }

  let frameUrl = "";
  if (chrome.webNavigation?.getFrame) {
    const info = await chrome.webNavigation.getFrame({ tabId, frameId: chromeFrameId }).catch(() => null);
    frameUrl = info?.url || "";
  }
  if (!frameUrl) {
    throw new Error(`Cannot resolve frame metadata for trusted evaluate in frameId=${chromeFrameId}.`);
  }

  await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
  pageEnabledTabs.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
  await new Promise((r) => setTimeout(r, 25));

  const treeRes = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree");
  const cdpFrames = flattenCdpFrameTree(treeRes?.frameTree);
  const matchingCdpFrames = cdpFrames.filter((f) => f.url === frameUrl);
  const ctxMap = runtimeContexts.get(tabId);

  if (ctxMap && matchingCdpFrames.length > 0) {
    for (const targetFrame of matchingCdpFrames) {
      for (const [ctxId, meta] of ctxMap.entries()) {
        if (meta.frameId === targetFrame.id && meta.isDefault) {
          return ctxId;
        }
      }
    }
  }

  throw new Error(
    `Cannot resolve CDP MAIN world execution context for frameId=${chromeFrameId} (${frameUrl}).`
  );
}

/**
 * 确保指定标签页已附加 `chrome.debugger` 1.3 会话，并按需开启 `Page` 域
 * @param {number} tabId 目标标签页 ID
 * @param {boolean} [enablePage=true] 是否开启 Page 域事件
 * @returns {Promise<void>}
 */
export async function ensureDebugger(tabId, enablePage = true) {
  if (!isDebuggerSupported()) {
    throw new Error(
      "当前浏览器不支持 chrome.debugger (CDP) 协议，该能力仅适用于 Chrome / Edge / Brave / Opera 等 Chromium 内核浏览器。"
    );
  }
  if (!attachedTabs.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTabs.add(tabId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Already attached") || msg.includes("Another debugger")) {
        attachedTabs.add(tabId);
      } else {
        throw err;
      }
    }
  }

  if (enablePage && !pageEnabledTabs.has(tabId)) {
    await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
    pageEnabledTabs.add(tabId);
  }
}

/**
 * 判断指定标签页当前是否已附加调试器
 * @param {number} tabId 标签页 ID
 * @returns {boolean} 是否已附加
 */
export function isDebuggerAttached(tabId) {
  return attachedTabs.has(tabId);
}

/**
 * 从指定标签页分离调试器
 * @param {number} tabId 目标标签页 ID
 * @returns {Promise<boolean>} 是否执行了分离操作
 */
export async function detachDebugger(tabId) {
  if (!isDebuggerSupported() || !attachedTabs.has(tabId)) return false;
  try {
    await chrome.debugger.detach({ tabId });
  } finally {
    cleanupTabDebuggerState(tabId);
  }
  return true;
}

/**
 * 查询或处理网页原生 JavaScript 弹窗（alert / confirm / prompt / beforeunload）
 * @param {number} tabId 标签页 ID
 * @param {{ action: "status" | "accept" | "dismiss", promptText?: string }} params 弹窗处理参数
 * @returns {Promise<Record<string, any>>} 处理结果
 */
export async function handleDialogAction(tabId, params) {
  const op = params.action || "status";
  if (op === "status") {
    await ensureDebugger(tabId, true).catch(() => {});
    const dlg = pendingDialogs.get(tabId) || null;
    return {
      tabId,
      open: Boolean(dlg),
      dialog: dlg,
    };
  }

  await ensureDebugger(tabId, true);
  const accept = op === "accept";
  const cmdParams = { accept };
  if (accept && typeof params.promptText === "string") {
    cmdParams.promptText = params.promptText;
  }

  const prevDialog = pendingDialogs.get(tabId) || null;
  await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", cmdParams);
  pendingDialogs.delete(tabId);

  return {
    tabId,
    handled: true,
    action: op,
    previousDialog: prevDialog,
  };
}
