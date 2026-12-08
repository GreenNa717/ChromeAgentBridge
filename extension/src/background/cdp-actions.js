/**
 * Chrome Debugger (CDP) 硬件级输入与本地文件挂载模块
 *
 * 职责说明：
 * 1. 通过 CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` 派发 `isTrusted: true` 真实输入。
 * 2. 通过 `DOM.setFileInputFiles` 绕过系统文件选择框直接挂载本地文件路径（兼容 iframe 与 Shadow DOM）。
 */

import { ensureDebugger, touchDebuggerActivity } from "./cdp-core.js";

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
 * @param {Record<string, any>} params 上传参数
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
        const shallowDoc = await chrome.debugger.sendCommand({ tabId }, "DOM.getDocument", { depth: 0 });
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
 * @param {string[]} [modifiers=[]] 修饰键列表
 * @returns {number} 位掩码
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
 * @param {string} key 按键名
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
 * 执行 CDP 可信鼠标点击
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset Frame 视口偏移
 * @param {Record<string, any>} params 点击参数
 * @param {boolean} isDbl 是否双击
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 通信函数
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
 * 执行 CDP 可信鼠标拖拽
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset Frame 视口偏移
 * @param {Record<string, any>} params 拖拽参数
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 通信函数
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
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: sx + (tx - sx) * t,
      y: sy + (ty - sy) * t,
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
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 通信函数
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
 * 执行 CDP 可信鼠标悬停事件
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ x: number, y: number }} frameOffset Frame 视口偏移
 * @param {Record<string, any>} params 悬停参数
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 通信函数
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
