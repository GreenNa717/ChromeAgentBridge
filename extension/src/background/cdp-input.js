/**
 * Chrome Debugger (CDP) 可信输入、原生弹窗、文件上传与运行态观测模块
 *
 * 职责说明：
 * 1. 当网页严格校验 `event.isTrusted === true` 时，通过 CDP 派发硬件级鼠标与键盘事件（含 hover）。
 * 2. 监听并接管浏览器原生 JS 弹窗（`alert` / `confirm` / `prompt` / `beforeunload`）。
 * 3. 通过 `DOM.setFileInputFiles` 直接向 `<input type="file">` 注入本地文件路径（优先轻量查询，兼容 Shadow DOM）。
 * 4. 提供按需 Console / Network 观测缓冲、整页长截图 (`Page.captureScreenshot`) 与空闲自动分离调试器机制。
 */

/** 已挂载调试器的标签页 ID 集合 */
const attachedTabs = new Set();

/** 已启用 Page 域事件监听的标签页集合 */
const pageEnabledTabs = new Set();

/** 已开启控制台日志监听的标签页集合 */
const consoleEnabledTabs = new Set();

/** 已开启网络请求监听的标签页集合 */
const networkEnabledTabs = new Set();

/** 空闲自动分离调试器定时器（tabId -> timerId） */
const idleDetachTimers = new Map();

/** 空闲自动分离延迟毫秒数（30 秒无 CDP 操作且无常驻监听时自动消除黄条） */
const IDLE_DETACH_MS = 30000;

/** 每个标签页保留的最大 Console / Network 记录条数 */
const MAX_BUFFER_ENTRIES = 200;

/** 当前处于打开状态的原生 JS 弹窗记录（tabId -> dialogInfo） */
const pendingDialogs = new Map();

/** 控制台日志缓冲区（tabId -> Array<Record<string, any>>） */
const consoleBuffers = new Map();

/** 网络请求缓冲区（tabId -> { list: Array<Record<string, any>>, byId: Map<string, Record<string, any>> }） */
const networkBuffers = new Map();

/**
 * 取消指定标签页的空闲自动分离定时器
 * @param {number} tabId 标签页 ID
 */
function clearIdleDetachTimer(tabId) {
  const timer = idleDetachTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    idleDetachTimers.delete(tabId);
  }
}

/**
 * 重置或调度指定标签页的空闲自动分离调试器定时器
 * 仅当不存在未处理的 JS 弹窗且未开启 console/network 长时监听时触发自动分离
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
 * 判断当前浏览器运行时是否支持 `chrome.debugger` CDP 协议（Firefox 等不支持）
 * @returns {boolean} 是否支持
 */
export function isDebuggerSupported() {
  return Boolean(typeof chrome !== "undefined" && chrome.debugger && typeof chrome.debugger.attach === "function");
}

/**
 * 清理指定标签页的全部调试器状态与监听缓冲
 * @param {number} tabId 标签页 ID
 */
function cleanupTabDebuggerState(tabId) {
  clearIdleDetachTimer(tabId);
  attachedTabs.delete(tabId);
  pageEnabledTabs.delete(tabId);
  consoleEnabledTabs.delete(tabId);
  networkEnabledTabs.delete(tabId);
  pendingDialogs.delete(tabId);
}

/**
 * 注册调试器分离、事件监听与标签页关闭清理逻辑（若浏览器不支持 `chrome.debugger` 则安全跳过）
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
      const msg =
        details.exception?.description ||
        details.text ||
        "Uncaught exception";
      pushConsoleEntry(tabId, {
        source: "exception",
        level: "error",
        text: String(msg).slice(0, 1000),
        url: details.url || undefined,
        line: typeof details.lineNumber === "number" ? details.lineNumber + 1 : undefined,
        timestamp: Date.now(),
      });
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
 * 确保指定标签页已附加 `chrome.debugger` 1.3 会话，并按需开启 `Page` 域以追踪弹窗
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
 * 从指定标签页分离调试器（消除页面顶部调试横幅）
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

/**
 * 在 CDP 返回的穿刺 DOM 树中递归查找带有特定属性标记的节点
 * @param {any} node CDP DOM 节点对象
 * @param {string} attrName 目标属性名
 * @param {string} attrValue 目标属性值
 * @returns {any | null} 命中的节点对象
 */
function findTaggedDomNode(node, attrName, attrValue) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node.attributes)) {
    for (let i = 0; i < node.attributes.length; i += 2) {
      if (node.attributes[i] === attrName && node.attributes[i + 1] === attrValue) {
        return node;
      }
    }
  }
  if (node.contentDocument) {
    const hit = findTaggedDomNode(node.contentDocument, attrName, attrValue);
    if (hit) return hit;
  }
  if (Array.isArray(node.shadowRoots)) {
    for (const sr of node.shadowRoots) {
      const hit = findTaggedDomNode(sr, attrName, attrValue);
      if (hit) return hit;
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findTaggedDomNode(child, attrName, attrValue);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * 通过 CDP `DOM.setFileInputFiles` 将本地文件直接挂载到 `<input type="file">` 元素
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {Record<string, any>} params 上传参数（uid/selector 与 files 数组）
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 挂载结果
 */
export async function handleSetInputFiles(tabId, frameId, params, sendToTab, getHudSnapshot) {
  const files = Array.isArray(params.files) ? params.files.filter((f) => typeof f === "string" && f.trim()) : [];
  if (files.length === 0) {
    throw new Error("Provide at least one local file path in files.");
  }

  const tagged = await sendToTab(
    tabId,
    {
      type: "dom_action",
      action: "tag_file_input",
      params: {
        uid: params.uid,
        selector: params.selector,
        label: params.label,
      },
      hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
    },
    true,
    frameId
  );
  if (tagged && tagged.__error) {
    throw new Error(tagged.__error);
  }

  try {
    await ensureDebugger(tabId, false);
    await chrome.debugger.sendCommand({ tabId }, "DOM.enable");

    let backendNodeId = null;
    if (frameId === 0) {
      try {
        const shallowDoc = await chrome.debugger.sendCommand({ tabId }, "DOM.getDocument", {
          depth: 0,
        });
        if (shallowDoc?.root?.nodeId) {
          const queried = await chrome.debugger.sendCommand({ tabId }, "DOM.querySelector", {
            nodeId: shallowDoc.root.nodeId,
            selector: `[data-agy-file-id="${tagged.token}"]`,
          });
          if (queried?.nodeId) {
            const desc = await chrome.debugger.sendCommand({ tabId }, "DOM.describeNode", {
              nodeId: queried.nodeId,
            });
            backendNodeId = desc?.node?.backendNodeId || null;
          }
        }
      } catch {
        backendNodeId = null;
      }
    }

    // 若位于子 iframe 或开放 Shadow DOM 内，回退到穿透整树查询
    if (!backendNodeId) {
      const docRes = await chrome.debugger.sendCommand({ tabId }, "DOM.getDocument", {
        depth: -1,
        pierce: true,
      });
      const node = findTaggedDomNode(docRes?.root, "data-agy-file-id", tagged.token);
      backendNodeId = node?.backendNodeId || null;
    }

    if (!backendNodeId) {
      throw new Error("Unable to locate target <input type='file'> node via CDP.");
    }

    await chrome.debugger.sendCommand({ tabId }, "DOM.setFileInputFiles", {
      files: tagged.multiple ? files : [files[0]],
      backendNodeId,
    });
    touchDebuggerActivity(tabId);
  } finally {
    await sendToTab(
      tabId,
      {
        type: "dom_action",
        action: "clear_file_input_tag",
        params: { token: tagged.token },
      },
      false,
      frameId
    ).catch(() => {});
  }

  return {
    uploaded: true,
    tabId,
    frameId,
    label: tagged.label,
    multiple: tagged.multiple,
    fileCount: tagged.multiple ? files.length : 1,
    files: tagged.multiple ? files : [files[0]],
  };
}

/**
 * 将修饰键名称数组转换为 CDP Input 所需的位掩码
 * @param {string[]} [modifiers=[]] 修饰键列表（alt/ctrl/meta/shift）
 * @returns {number} CDP modifiers 位掩码
 */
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

/**
 * 将按键名映射为 CDP `Input.dispatchKeyEvent` 所需的 key/code/vk 描述
 * @param {string} key 按键名称
 * @returns {{ key: string, code: string, vk: number, text?: string }}
 */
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

/**
 * 执行 CDP 可信鼠标点击（支持单击、双击、三击、组合键与 iframe 坐标偏移）
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset 目标 Frame 相对顶层视口的偏移
 * @param {Record<string, any>} params 点击参数
 * @param {boolean} isDbl 是否为双击模式
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 点击结果
 */
export async function handleTrustedMouseClick(
  tabId,
  frameId,
  frameOffset,
  params,
  isDbl,
  sendToTab,
  getHudSnapshot
) {
  const prep = await sendToTab(
    tabId,
    {
      type: "dom_action",
      action: "prepare_click",
      params: { ...params, doubleClick: isDbl },
      hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
    },
    true,
    frameId
  );
  if (prep && prep.__error) throw new Error(prep.__error);

  const absX = prep.cx + (frameOffset?.x || 0);
  const absY = prep.cy + (frameOffset?.y || 0);
  const count = isDbl ? 2 : Math.max(1, Math.min(3, params.clickCount || 1));
  const button = params.button || "left";
  const modifiers = modifiersToBitmask(params.modifiers);

  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: absX,
    y: absY,
    modifiers,
  });

  for (let i = 1; i <= count; i += 1) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: absX,
      y: absY,
      button,
      clickCount: i,
      modifiers,
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: absX,
      y: absY,
      button,
      clickCount: i,
      modifiers,
    });
  }
  touchDebuggerActivity(tabId);

  return {
    clicked: true,
    trusted: true,
    doubleClick: isDbl,
    clickCount: count,
    button,
    label: prep.label,
    tag: prep.tag,
    clientX: Math.round(absX * 100) / 100,
    clientY: Math.round(absY * 100) / 100,
  };
}

/**
 * 执行 CDP 可信鼠标拖拽（多步插值移动，支持 iframe 坐标偏移）
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset 目标 Frame 相对顶层视口的偏移
 * @param {Record<string, any>} params 拖拽参数
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 拖拽结果
 */
export async function handleTrustedDrag(
  tabId,
  frameId,
  frameOffset,
  params,
  sendToTab,
  getHudSnapshot
) {
  const prep = await sendToTab(
    tabId,
    {
      type: "dom_action",
      action: "prepare_drag",
      params,
      hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
    },
    true,
    frameId
  );
  if (prep && prep.__error) throw new Error(prep.__error);

  const ox = frameOffset?.x || 0;
  const oy = frameOffset?.y || 0;
  const sx = prep.sx + ox;
  const sy = prep.sy + oy;
  const tx = prep.tx + ox;
  const ty = prep.ty + oy;

  const steps = Math.max(2, Math.min(60, params.steps ?? 10));
  const durationMs = Math.max(40, Math.min(3000, params.durationMs ?? 140));
  const stepDelay = Math.max(6, Math.round(durationMs / steps));

  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: sx,
    y: sy,
  });
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: sx,
    y: sy,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });

  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const ix = sx + (tx - sx) * t;
    const iy = sy + (ty - sy) * t;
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
    x: tx,
    y: ty,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  touchDebuggerActivity(tabId);

  return {
    dragged: true,
    trusted: true,
    from: { x: Math.round(sx * 100) / 100, y: Math.round(sy * 100) / 100, label: prep.sourceLabel },
    to: { x: Math.round(tx * 100) / 100, y: Math.round(ty * 100) / 100, label: prep.targetLabel },
    steps,
  };
}

/**
 * 执行 CDP 可信键盘按键事件
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {Record<string, any>} params 按键参数
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 按键结果
 */
export async function handleTrustedPressKey(tabId, frameId, params, sendToTab, getHudSnapshot) {
  if (params.uid || params.selector) {
    await sendToTab(
      tabId,
      {
        type: "dom_action",
        action: "set_status",
        params: { uid: params.uid, selector: params.selector, message: `KEY · ${params.key}` },
        hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
      },
      true,
      frameId
    );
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
  touchDebuggerActivity(tabId);
  return { pressed: `${modPrefix}${params.key}`, trusted: true };
}

/**
 * 执行 CDP 可信鼠标悬停事件（触发真实 hover 样式与菜单）
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset 目标 Frame 相对顶层视口偏移
 * @param {Record<string, any>} params 悬停参数
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 悬停结果
 */
export async function handleTrustedHover(
  tabId,
  frameId,
  frameOffset,
  params,
  sendToTab,
  getHudSnapshot
) {
  const prep = await sendToTab(
    tabId,
    {
      type: "dom_action",
      action: "prepare_click",
      params: { ...params, hover: true },
      hudSnapshot: frameId === 0 ? getHudSnapshot() : undefined,
    },
    true,
    frameId
  );
  if (prep && prep.__error) throw new Error(prep.__error);

  const absX = prep.cx + (frameOffset?.x || 0);
  const absY = prep.cy + (frameOffset?.y || 0);

  await ensureDebugger(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: absX,
    y: absY,
  });
  touchDebuggerActivity(tabId);

  return {
    hovered: true,
    trusted: true,
    label: prep.label,
    tag: prep.tag,
    clientX: Math.round(absX * 100) / 100,
    clientY: Math.round(absY * 100) / 100,
  };
}

/**
 * 使用 CDP `Page.captureScreenshot` 截取整页长图（超出当前视口区域）
 * @param {number} tabId 标签页 ID
 * @param {{ format?: "png" | "jpeg", quality?: number, autoDetach?: boolean }} params 截图参数
 * @returns {Promise<{ base64: string, mimeType: string }>} 截图数据
 */
export async function captureCdpFullPageScreenshot(tabId, params = {}) {
  const wasAttached = attachedTabs.has(tabId);
  const format = params.format === "png" ? "png" : "jpeg";
  const quality = Math.max(20, Math.min(100, params.quality ?? 85));

  await ensureDebugger(tabId, true);
  try {
    const cmdParams = {
      format,
      captureBeyondViewport: true,
      fromSurface: true,
    };
    if (format === "jpeg") {
      cmdParams.quality = quality;
    }
    const res = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", cmdParams);
    return {
      base64: res.data,
      mimeType: format === "png" ? "image/png" : "image/jpeg",
    };
  } finally {
    const shouldAutoDetach = params.autoDetach ?? true;
    if (
      !wasAttached &&
      shouldAutoDetach &&
      !pendingDialogs.has(tabId) &&
      !consoleEnabledTabs.has(tabId) &&
      !networkEnabledTabs.has(tabId)
    ) {
      await detachDebugger(tabId).catch(() => {});
    } else {
      touchDebuggerActivity(tabId);
    }
  }
}

/**
 * 启用、读取、清空或关闭标签页控制台日志采集
 * @param {number} tabId 标签页 ID
 * @param {{ action: "enable" | "read" | "clear" | "disable", level?: string, limit?: number }} params 参数
 * @returns {Promise<Record<string, any>>} 操作结果
 */
export async function handleConsoleTool(tabId, params = {}) {
  const op = params.action || "read";
  if (op === "enable") {
    clearIdleDetachTimer(tabId);
    await ensureDebugger(tabId, false);
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
    await chrome.debugger.sendCommand({ tabId }, "Log.enable").catch(() => {});
    consoleEnabledTabs.add(tabId);
    return {
      tabId,
      enabled: true,
      bufferedCount: consoleBuffers.get(tabId)?.length || 0,
    };
  }

  if (op === "clear") {
    consoleBuffers.set(tabId, []);
    return { tabId, cleared: true };
  }

  if (op === "disable") {
    consoleEnabledTabs.delete(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Log.disable").catch(() => {});
    await chrome.debugger.sendCommand({ tabId }, "Runtime.disable").catch(() => {});
    touchDebuggerActivity(tabId);
    return { tabId, enabled: false };
  }

  const all = consoleBuffers.get(tabId) || [];
  const level = params.level || "all";
  const filtered = level === "all" ? all : all.filter((item) => item.level === level);
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  return {
    tabId,
    enabled: consoleEnabledTabs.has(tabId),
    totalBuffered: all.length,
    returnedCount: Math.min(limit, filtered.length),
    entries: filtered.slice(-limit),
  };
}

/**
 * 启用、读取、清空或关闭标签页网络请求采集
 * @param {number} tabId 标签页 ID
 * @param {{ action: "enable" | "read" | "clear" | "disable", urlIncludes?: string, failedOnly?: boolean, limit?: number }} params 参数
 * @returns {Promise<Record<string, any>>} 操作结果
 */
export async function handleNetworkTool(tabId, params = {}) {
  const op = params.action || "read";
  if (op === "enable") {
    clearIdleDetachTimer(tabId);
    await ensureDebugger(tabId, false);
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    networkEnabledTabs.add(tabId);
    return {
      tabId,
      enabled: true,
      bufferedCount: networkBuffers.get(tabId)?.list.length || 0,
    };
  }

  if (op === "clear") {
    networkBuffers.set(tabId, { list: [], byId: new Map() });
    return { tabId, cleared: true };
  }

  if (op === "disable") {
    networkEnabledTabs.delete(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Network.disable").catch(() => {});
    touchDebuggerActivity(tabId);
    return { tabId, enabled: false };
  }

  const all = networkBuffers.get(tabId)?.list || [];
  let filtered = all;
  if (params.urlIncludes) {
    filtered = filtered.filter((r) => r.url.includes(params.urlIncludes));
  }
  if (params.failedOnly) {
    filtered = filtered.filter((r) => r.failed);
  }
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  return {
    tabId,
    enabled: networkEnabledTabs.has(tabId),
    totalBuffered: all.length,
    returnedCount: Math.min(limit, filtered.length),
    requests: filtered.slice(-limit).map(({ requestId, ...rest }) => rest),
  };
}

/**
 * 在页面 MAIN 世界执行 JavaScript 表达式并返回可序列化结果
 * 默认优先使用 `chrome.scripting.executeScript` 以避免显示调试横幅；开启 `trusted: true` 时走 CDP `Runtime.evaluate`
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ expression: string, awaitPromise?: boolean, trusted?: boolean }} params 执行参数
 * @returns {Promise<Record<string, any>>} 求值结果
 */
export async function handleEvaluateTool(tabId, frameId, params = {}) {
  const expr = String(params.expression || "").trim();
  if (!expr) {
    throw new Error("expression cannot be empty.");
  }
  const awaitPromise = params.awaitPromise ?? true;

  if (params.trusted) {
    await ensureDebugger(tabId, false);
    const res = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression: expr,
      awaitPromise,
      returnByValue: true,
    });
    touchDebuggerActivity(tabId);
    if (res?.exceptionDetails) {
      const errText =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Evaluation failed";
      throw new Error(errText);
    }
    return {
      tabId,
      frameId,
      trusted: true,
      value: res?.result?.value,
      type: res?.result?.type,
    };
  }

  const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
  const evalFunc = async (code, shouldAwait) => {
    try {
      const fn = new Function(`return (${code});`);
      let val = fn();
      if (shouldAwait && val && typeof val.then === "function") {
        val = await val;
      }
      return { ok: true, value: val === undefined ? null : JSON.parse(JSON.stringify(val)) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  let execResults;
  try {
    execResults = await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      args: [expr, awaitPromise],
      func: evalFunc,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("world") || msg.includes("MAIN")) {
      execResults = await chrome.scripting.executeScript({
        target,
        args: [expr, awaitPromise],
        func: evalFunc,
      });
    } else {
      throw err;
    }
  }

  const first = execResults?.[0]?.result;
  if (!first) {
    throw new Error("Failed to evaluate expression in target page.");
  }
  if (!first.ok) {
    throw new Error(first.error || "Evaluation failed");
  }
  return {
    tabId,
    frameId,
    trusted: false,
    value: first.value,
  };
}
