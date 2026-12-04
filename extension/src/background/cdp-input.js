/**
 * Chrome Debugger (CDP) 可信输入、原生弹窗与文件上传模块
 *
 * 职责说明：
 * 1. 当网页严格校验 `event.isTrusted === true` 时，通过 CDP 派发硬件级鼠标与键盘事件。
 * 2. 监听并接管浏览器原生 JS 弹窗（`alert` / `confirm` / `prompt` / `beforeunload`）。
 * 3. 通过 `DOM.setFileInputFiles` 直接向 `<input type="file">` 注入本地文件路径，不弹系统文件选择器。
 */

/** 已挂载调试器的标签页 ID 集合 */
const attachedTabs = new Set();

/** 已启用 Page 域事件监听的标签页集合 */
const pageEnabledTabs = new Set();

/** 当前处于打开状态的原生 JS 弹窗记录（tabId -> dialogInfo） */
const pendingDialogs = new Map();

/**
 * 注册调试器分离、事件监听与标签页关闭清理逻辑
 */
export function initDebuggerLifecycleListeners() {
  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === "number") {
      attachedTabs.delete(source.tabId);
      pageEnabledTabs.delete(source.tabId);
      pendingDialogs.delete(source.tabId);
    }
  });

  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source?.tabId;
    if (typeof tabId !== "number") return;

    if (method === "Page.javascriptDialogOpening") {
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
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    attachedTabs.delete(tabId);
    pageEnabledTabs.delete(tabId);
    pendingDialogs.delete(tabId);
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
 * 从指定标签页分离调试器（消除页面顶部调试横幅）
 * @param {number} tabId 目标标签页 ID
 * @returns {Promise<boolean>} 是否执行了分离操作
 */
export async function detachDebugger(tabId) {
  if (!attachedTabs.has(tabId)) return false;
  try {
    await chrome.debugger.detach({ tabId });
  } finally {
    attachedTabs.delete(tabId);
    pageEnabledTabs.delete(tabId);
    pendingDialogs.delete(tabId);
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
    const docRes = await chrome.debugger.sendCommand({ tabId }, "DOM.getDocument", {
      depth: -1,
      pierce: true,
    });
    const node = findTaggedDomNode(docRes?.root, "data-agy-file-id", tagged.token);
    if (!node || !node.backendNodeId) {
      throw new Error("Unable to locate target <input type='file'> node via CDP.");
    }

    await chrome.debugger.sendCommand({ tabId }, "DOM.setFileInputFiles", {
      files: tagged.multiple ? files : [files[0]],
      backendNodeId: node.backendNodeId,
    });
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
  return { pressed: `${modPrefix}${params.key}`, trusted: true };
}
