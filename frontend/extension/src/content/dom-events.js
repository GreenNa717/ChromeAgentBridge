/**
 * 页面内容脚本合成事件、表单写入与视口定位辅助模块
 *
 * 职责说明：
 * 1. 构造 `PointerEvent`、`MouseEvent`、`KeyboardEvent` 与修饰键状态，模拟真实用户事件序列。
 * 2. 提供兼容 React / Vue 受控表单的原生属性描述器写入 `setNativeValue`。
 * 3. 提供元素入视口滚动与标准 `<a>` 链接兜底跳转逻辑。
 */

/**
 * 异步延迟等待函数
 * @param {number} ms 等待毫秒数
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断元素矩形框是否完整处于视口范围内
 * @param {DOMRect} rect 边界矩形
 * @returns {boolean}
 */
export function isInViewport(rect) {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.top >= 0 &&
    rect.left >= 0 &&
    rect.bottom <= window.innerHeight &&
    rect.right <= window.innerWidth
  );
}

/**
 * 确保元素滚动至当前视口中心并同步返回更新后的矩形
 * @param {Element} el 目标 DOM 元素
 * @returns {DOMRect}
 */
export function ensureInViewport(el) {
  const rect = el.getBoundingClientRect();
  if (!isInViewport(rect)) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return el.getBoundingClientRect();
  }
  return rect;
}

/**
 * 解析修饰键名称数组为标准标志位对象
 * @param {string[]} [modifiers=[]] 修饰键数组
 * @returns {{ ctrlKey: boolean, shiftKey: boolean, altKey: boolean, metaKey: boolean }}
 */
export function parseModifiers(modifiers = []) {
  const set = new Set((modifiers || []).map((m) => String(m).toLowerCase()));
  return {
    ctrlKey: set.has("ctrl") || set.has("control"),
    shiftKey: set.has("shift"),
    altKey: set.has("alt") || set.has("option"),
    metaKey: set.has("meta") || set.has("cmd") || set.has("command"),
  };
}

/**
 * 构造标准 MouseEvent 初始化对象
 */
export function makeMouseEventInit(cx, cy, extra = {}) {
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: cx,
    clientY: cy,
    screenX: Math.round(window.screenX + cx),
    screenY: Math.round(window.screenY + cy),
    button: extra.button ?? 0,
    buttons: extra.buttons ?? 0,
    detail: extra.detail ?? 1,
    ctrlKey: Boolean(extra.ctrlKey),
    shiftKey: Boolean(extra.shiftKey),
    altKey: Boolean(extra.altKey),
    metaKey: Boolean(extra.metaKey),
  };
}

/**
 * 构造标准 PointerEvent 初始化对象
 */
export function makePointerEventInit(cx, cy, extra = {}) {
  return {
    ...makeMouseEventInit(cx, cy, extra),
    pointerId: 1,
    pointerType: "mouse",
    isPrimary: true,
    width: 1,
    height: 1,
    pressure: extra.buttons ? 0.5 : 0,
  };
}

/**
 * 映射鼠标按键名到浏览器 button/buttons 数值编码
 * @param {"left" | "middle" | "right"} [button="left"] 按键名
 * @returns {{ code: number, mask: number }}
 */
export function buttonNameToCode(button = "left") {
  if (button === "right") return { code: 2, mask: 2 };
  if (button === "middle") return { code: 1, mask: 4 };
  return { code: 0, mask: 1 };
}

/**
 * 构造标准 KeyboardEvent 初始化对象
 */
export function buildKeyInit(key, modFlags) {
  const keyCodeMap = {
    Enter: 13,
    Tab: 9,
    Escape: 27,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    " ": 32,
    Space: 32,
  };
  const keyCode = keyCodeMap[key] || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  return {
    key: key === "Space" ? " " : key,
    code: key.length === 1 && /[a-zA-Z]/.test(key) ? `Key${key.toUpperCase()}` : key,
    keyCode,
    which: keyCode,
    bubbles: true,
    cancelable: true,
    composed: true,
    ...modFlags,
  };
}

/**
 * 使用原生 setter 写入表单值以触发受控框架变更监听
 * @param {HTMLElement} el 输入框或可编辑节点
 * @param {string} value 目标值
 */
export function setNativeValue(el, value) {
  if (el.isContentEditable) {
    el.textContent = value;
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return;
  }
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor && descriptor.set) {
    descriptor.set.call(el, value);
  } else {
    el.value = value;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/**
 * 派发完整鼠标点击事件序列
 */
export function dispatchClickSequence(el, cx, cy, detail, buttonInfo, modFlags) {
  el.dispatchEvent(
    new PointerEvent(
      "pointerdown",
      makePointerEventInit(cx, cy, {
        button: buttonInfo.code,
        buttons: buttonInfo.mask,
        detail,
        ...modFlags,
      })
    )
  );
  el.dispatchEvent(
    new MouseEvent(
      "mousedown",
      makeMouseEventInit(cx, cy, {
        button: buttonInfo.code,
        buttons: buttonInfo.mask,
        detail,
        ...modFlags,
      })
    )
  );

  if (detail === 1 && typeof el.focus === "function") {
    el.focus({ preventScroll: true });
  }

  el.dispatchEvent(
    new PointerEvent(
      "pointerup",
      makePointerEventInit(cx, cy, {
        button: buttonInfo.code,
        buttons: 0,
        detail,
        ...modFlags,
      })
    )
  );
  el.dispatchEvent(
    new MouseEvent(
      "mouseup",
      makeMouseEventInit(cx, cy, {
        button: buttonInfo.code,
        buttons: 0,
        detail,
        ...modFlags,
      })
    )
  );

  if (buttonInfo.code === 2) {
    const ctxEv = new MouseEvent(
      "contextmenu",
      makeMouseEventInit(cx, cy, { button: 2, buttons: 0, detail, ...modFlags })
    );
    el.dispatchEvent(ctxEv);
    return { defaultPrevented: ctxEv.defaultPrevented };
  }

  const clickEv = new MouseEvent(
    "click",
    makeMouseEventInit(cx, cy, { button: buttonInfo.code, buttons: 0, detail, ...modFlags })
  );
  el.dispatchEvent(clickEv);
  return { defaultPrevented: clickEv.defaultPrevented };
}

/**
 * 若合成点击未自动触发标准 `<a>` 链接导航且事件未被阻止，执行兜底跳转
 */
export async function handleAnchorFallback(el, prevHref, defaultPrevented) {
  if (defaultPrevented) return;
  const anchor = el.closest?.("a[href]");
  if (!anchor) return;
  const rawHref = anchor.getAttribute("href") || "";
  if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:")) return;
  await Promise.resolve();
  if (location.href !== prevHref) return;
  if (anchor.target === "_blank") {
    window.open(anchor.href, "_blank", "noopener");
  } else {
    location.assign(anchor.href);
  }
}
