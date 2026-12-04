/**
 * Chrome Debugger (CDP) 可信输入模块
 *
 * 当网页严格校验 `event.isTrusted === true` 时，通过 `chrome.debugger` 协议
 * 派发硬件级鼠标点击、平滑拖拽和键盘按键事件，并管理标签页调试器挂载生命周期。
 */

/** 已挂载调试器的标签页 ID 集合 */
const attachedTabs = new Set();

/**
 * 注册调试器分离与标签页关闭监听，防止状态集合泄漏
 */
export function initDebuggerLifecycleListeners() {
  chrome.debugger.onDetach.addListener((source) => {
    if (typeof source?.tabId === "number") {
      attachedTabs.delete(source.tabId);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    attachedTabs.delete(tabId);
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
 * 确保指定标签页已附加 `chrome.debugger` 1.3 会话
 * @param {number} tabId 目标标签页 ID
 * @returns {Promise<void>}
 */
export async function ensureDebugger(tabId) {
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
  }
  return true;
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
 * 执行 CDP 可信鼠标点击（支持单击、双击、三击与组合键）
 * @param {number} tabId 标签页 ID
 * @param {Record<string, any>} params 点击参数
 * @param {boolean} isDbl 是否为双击模式
 * @param {(tabId: number, msg: any) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 点击结果
 */
export async function handleTrustedMouseClick(tabId, params, isDbl, sendToTab, getHudSnapshot) {
  const prep = await sendToTab(tabId, {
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

/**
 * 执行 CDP 可信鼠标拖拽（多步插值移动）
 * @param {number} tabId 标签页 ID
 * @param {Record<string, any>} params 拖拽参数
 * @param {(tabId: number, msg: any) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 拖拽结果
 */
export async function handleTrustedDrag(tabId, params, sendToTab, getHudSnapshot) {
  const prep = await sendToTab(tabId, {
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

/**
 * 执行 CDP 可信键盘按键事件
 * @param {number} tabId 标签页 ID
 * @param {Record<string, any>} params 按键参数
 * @param {(tabId: number, msg: any) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 按键结果
 */
export async function handleTrustedPressKey(tabId, params, sendToTab, getHudSnapshot) {
  if (params.uid || params.selector) {
    await sendToTab(tabId, {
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
