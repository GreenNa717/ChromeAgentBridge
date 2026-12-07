/**
 * 页面 DOM 动作执行引擎模块
 *
 * 职责说明：
 * 1. 基于动作映射表调度点击、双击、悬停、拖拽、输入、下拉选择、按键、滚动与等待动作。
 * 2. 支持批处理零延迟模式与基于节流 `MutationObserver` 的毫秒级条件等待（出现/消失/URL 匹配）。
 * 3. 提供 `registerAction` 扩展接口，并集成 Shadow DOM 穿透查询与高风险文案兜底检测。
 */

import { querySelectorDeep } from "./snapshot.js";

/**
 * 异步延迟等待工具函数
 * @param {number} ms 等待毫秒数
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断元素矩形框是否完整处于当前视口范围内
 * @param {DOMRect} rect 元素边界矩形
 * @returns {boolean} 是否完整可见
 */
function isInViewport(rect) {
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
 * 确保元素已滚动到当前视口内部（instant 模式同步更新布局）
 * @param {Element} el 目标 DOM 元素
 * @returns {DOMRect} 更新后的视口坐标矩形
 */
function ensureInViewport(el) {
  const rect = el.getBoundingClientRect();
  if (!isInViewport(rect)) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return el.getBoundingClientRect();
  }
  return rect;
}

/**
 * 解析修饰键列表为标准布尔标志对象
 * @param {string[]} [modifiers=[]] 修饰键数组
 * @returns {{ ctrlKey: boolean, shiftKey: boolean, altKey: boolean, metaKey: boolean }}
 */
function parseModifiers(modifiers = []) {
  const set = new Set((modifiers || []).map((m) => String(m).toLowerCase()));
  return {
    ctrlKey: set.has("ctrl") || set.has("control"),
    shiftKey: set.has("shift"),
    altKey: set.has("alt") || set.has("option"),
    metaKey: set.has("meta") || set.has("cmd") || set.has("command"),
  };
}

/**
 * 构造标准 MouseEvent 初始化参数
 * @param {number} cx 视口 X 坐标
 * @param {number} cy 视口 Y 坐标
 * @param {Record<string, any>} [extra={}] 附加事件属性
 * @returns {MouseEventInit}
 */
function makeMouseEventInit(cx, cy, extra = {}) {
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
 * 构造标准 PointerEvent 初始化参数
 * @param {number} cx 视口 X 坐标
 * @param {number} cy 视口 Y 坐标
 * @param {Record<string, any>} [extra={}] 附加事件属性
 * @returns {PointerEventInit}
 */
function makePointerEventInit(cx, cy, extra = {}) {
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
 * 将鼠标按键名称映射为浏览器 button/buttons 编码
 * @param {"left" | "middle" | "right"} [button="left"] 按键名称
 * @returns {{ code: number, mask: number }}
 */
function buttonNameToCode(button = "left") {
  if (button === "right") return { code: 2, mask: 2 };
  if (button === "middle") return { code: 1, mask: 4 };
  return { code: 0, mask: 1 };
}

/**
 * 构造标准 KeyboardEvent 初始化参数
 * @param {string} key 按键名称
 * @param {Record<string, boolean>} modFlags 修饰键标志
 * @returns {KeyboardEventInit}
 */
function buildKeyInit(key, modFlags) {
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
 * 使用原生属性描述器写入表单值，兼容 React / Vue 受控组件状态同步
 * @param {HTMLElement} el 输入框或可编辑元素
 * @param {string} value 目标文本值
 */
function setNativeValue(el, value) {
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
 * 向目标元素派发一次完整 pointerdown -> mousedown -> focus -> pointerup -> mouseup -> click/contextmenu 序列
 * @param {Element} el 目标元素
 * @param {number} cx 视口 X 坐标
 * @param {number} cy 视口 Y 坐标
 * @param {number} detail 点击序号（1/2/3）
 * @param {{ code: number, mask: number }} buttonInfo 按键编码
 * @param {Record<string, boolean>} modFlags 修饰键标志
 * @returns {{ defaultPrevented: boolean }}
 */
function dispatchClickSequence(el, cx, cy, detail, buttonInfo, modFlags) {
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
      makeMouseEventInit(cx, cy, {
        button: 2,
        buttons: 0,
        detail,
        ...modFlags,
      })
    );
    el.dispatchEvent(ctxEv);
    return { defaultPrevented: ctxEv.defaultPrevented };
  }

  const clickEv = new MouseEvent(
    "click",
    makeMouseEventInit(cx, cy, {
      button: buttonInfo.code,
      buttons: 0,
      detail,
      ...modFlags,
    })
  );
  el.dispatchEvent(clickEv);
  return { defaultPrevented: clickEv.defaultPrevented };
}

/**
 * 若合成点击未触发标准 `<a>` 链接跳转且事件未被取消，执行兜底导航
 * @param {Element} el 被点击元素
 * @param {string} prevHref 点击前 URL
 * @param {boolean} defaultPrevented 是否被页面脚本阻止默认行为
 * @returns {Promise<void>}
 */
async function handleAnchorFallback(el, prevHref, defaultPrevented) {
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

/**
 * 页面 DOM 动作执行器类
 */
export class DomActionExecutor {
  /**
   * 构造执行器实例并注册内置动作处理器
   * @param {import("./hud.js").HudOverlayController} hud HUD 控制器
   * @param {import("./snapshot.js").SnapshotCollector} snapshot 快照采集器
   */
  constructor(hud, snapshot) {
    /** HUD 可视化控制器 */
    this.hud = hud;
    /** 快照与 UID 解析器 */
    this.snapshot = snapshot;
    /** 是否处于批量执行模式（批量模式下省去单步视觉等待） */
    this.inBatchMode = false;
    /** 可扩展动作处理器注册表 */
    this.handlers = {};

    this.registerBuiltinHandlers();
  }

  /**
   * 切换批处理静默加速标志
   * @param {boolean} active 是否处于 batch 中
   */
  setBatchMode(active) {
    this.inBatchMode = Boolean(active);
  }

  /**
   * 注册自定义或内置 DOM 动作处理器
   * @param {string} name 动作名称
   * @param {(params: Record<string, any>) => Promise<any> | any} fn 动作处理函数
   */
  registerAction(name, fn) {
    this.handlers[name] = fn;
  }

  /**
   * 执行指定 DOM 动作
   * @param {string} action 动作名称
   * @param {Record<string, any>} [params={}] 动作参数
   * @returns {Promise<any>}
   */
  async execute(action, params = {}) {
    const handler = this.handlers[action];
    if (!handler) {
      throw new Error(`Unsupported DOM action: ${action}`);
    }
    return handler(params);
  }

  /**
   * 将目标滚动到视口内、展示高亮框并移动虚拟光标
   * @param {Element} el 目标元素
   * @param {string} badge 提示标签
   * @param {number} [offsetX=0] 横向偏移
   * @param {number} [offsetY=0] 纵向偏移
   * @returns {Promise<{ cx: number, cy: number, rect: DOMRect | null }>}
   */
  async focusAndHighlight(el, badge, offsetX = 0, offsetY = 0) {
    ensureInViewport(el);
    const rect = this.hud.highlightElement(el, badge);
    if (rect) {
      const cx = rect.left + rect.width / 2 + offsetX;
      const cy = rect.top + rect.height / 2 + offsetY;
      this.hud.moveCursorTo(cx, cy, badge);
      if (!this.inBatchMode) await sleep(12);
      return { cx, cy, rect };
    }
    return { cx: 0, cy: 0, rect: null };
  }

  /**
   * 校验目标元素文本是否命中高风险敏感关键词（在页面侧做最后一道兜底保护）
   * @param {Element} el 目标元素
   * @param {string[]} [keywords] 高风险关键词列表
   */
  assertNotSensitiveElement(el, keywords) {
    if (!Array.isArray(keywords) || keywords.length === 0) return;
    const text = (this.snapshot.getElementLabel(el) || "").toLowerCase();
    if (!text) return;
    for (const kw of keywords) {
      if (text.includes(kw)) {
        const err = new Error(`__SENSITIVE_MATCH__:${kw}`);
        throw err;
      }
    }
  }

  /**
   * 解析点击/悬停目标并定位最终视口坐标
   * @param {Record<string, any>} params 目标参数
   * @returns {Promise<{ el: Element, cx: number, cy: number, label: string }>}
   */
  async resolveClickPoint(params) {
    if (params.uid || params.selector) {
      const el = this.snapshot.resolveTarget(params);
      if (Array.isArray(params.__sensitiveKeywords)) {
        this.assertNotSensitiveElement(el, params.__sensitiveKeywords);
      }
      const label = params.label || this.snapshot.getElementLabel(el);
      const badgePrefix = params.hover
        ? "HOVER"
        : params.doubleClick || params.clickCount === 2
          ? "DBLCLICK"
          : "CLICK";
      const badge = `${badgePrefix} · ${label}`;
      const { cx, cy } = await this.focusAndHighlight(
        el,
        badge,
        params.offsetX || 0,
        params.offsetY || 0
      );
      return { el, cx, cy, label };
    }
    if (typeof params.x === "number" && typeof params.y === "number") {
      const cx = params.x;
      const cy = params.y;
      const el = document.elementFromPoint(cx, cy) || document.body;
      if (el && Array.isArray(params.__sensitiveKeywords)) {
        this.assertNotSensitiveElement(el, params.__sensitiveKeywords);
      }
      const label =
        params.label || `${this.snapshot.getElementLabel(el)} (${Math.round(cx)},${Math.round(cy)})`;
      const badgePrefix = params.hover ? "HOVER" : "CLICK";
      if (el && el !== document.body) {
        this.hud.highlightElement(el, `${badgePrefix} · ${label}`);
      }
      this.hud.moveCursorTo(cx, cy, `${badgePrefix} · ${label}`);
      if (!this.inBatchMode) await sleep(12);
      return { el, cx, cy, label };
    }
    throw new Error("Provide uid, selector, or (x, y) coordinates.");
  }

  /**
   * 解析拖拽起点与终点坐标及对应元素
   * @param {Record<string, any>} params 拖拽参数
   * @returns {{ sourceEl: Element, targetEl: Element, sx: number, sy: number, tx: number, ty: number }}
   */
  resolveDragEndpoints(params) {
    let sourceEl;
    let sx;
    let sy;
    if (params.fromUid || params.fromSelector) {
      sourceEl = this.snapshot.resolveTarget({ uid: params.fromUid, selector: params.fromSelector });
      const sRect = ensureInViewport(sourceEl);
      sx = sRect.left + sRect.width / 2 + (params.fromOffsetX || 0);
      sy = sRect.top + sRect.height / 2 + (params.fromOffsetY || 0);
      this.hud.highlightElement(
        sourceEl,
        `DRAG · ${params.label || this.snapshot.getElementLabel(sourceEl)}`
      );
    } else if (typeof params.fromX === "number" && typeof params.fromY === "number") {
      sx = params.fromX;
      sy = params.fromY;
      sourceEl = document.elementFromPoint(sx, sy) || document.body;
    } else {
      throw new Error("Provide fromUid, fromSelector, or (fromX, fromY).");
    }

    let targetEl = null;
    let tx;
    let ty;
    if (params.toUid || params.toSelector) {
      targetEl = this.snapshot.resolveTarget({ uid: params.toUid, selector: params.toSelector });
      const tRect = targetEl.getBoundingClientRect();
      tx = tRect.left + tRect.width / 2 + (params.toOffsetX || 0);
      ty = tRect.top + tRect.height / 2 + (params.toOffsetY || 0);
    } else if (typeof params.toX === "number" && typeof params.toY === "number") {
      tx = params.toX;
      ty = params.toY;
      targetEl = document.elementFromPoint(tx, ty) || document.body;
    } else if (typeof params.offsetX === "number" || typeof params.offsetY === "number") {
      tx = sx + (params.offsetX || 0);
      ty = sy + (params.offsetY || 0);
      targetEl = document.elementFromPoint(tx, ty) || document.body;
    } else {
      throw new Error("Provide toUid, toSelector, (toX, toY), or (offsetX, offsetY).");
    }

    return { sourceEl, targetEl, sx, sy, tx, ty };
  }

  /**
   * 统一注册全部内置 DOM 动作处理器
   */
  registerBuiltinHandlers() {
    this.registerAction("snapshot", (params) => this.snapshot.takeSnapshot(params));

    this.registerAction("get_rect", (params) => {
      let rect;
      if (params.uid || params.selector) {
        const el = this.snapshot.resolveTarget(params);
        rect = ensureInViewport(el);
      } else if (params.clip) {
        rect = params.clip;
      } else {
        throw new Error("Provide uid, selector, or clip.");
      }
      const pad = typeof params.padding === "number" ? params.padding : 8;
      const left = Math.max(0, Math.floor((rect.left ?? rect.x) - pad));
      const top = Math.max(0, Math.floor((rect.top ?? rect.y) - pad));
      const right = Math.min(
        window.innerWidth,
        Math.ceil((rect.left ?? rect.x) + rect.width + pad)
      );
      const bottom = Math.min(
        window.innerHeight,
        Math.ceil((rect.top ?? rect.y) + rect.height + pad)
      );
      return {
        x: left,
        y: top,
        width: Math.max(1, right - left),
        height: Math.max(1, bottom - top),
        dpr: window.devicePixelRatio || 1,
      };
    });

    this.registerAction("set_overlay_hidden", async (params) => {
      await this.hud.setOverlayHidden(Boolean(params.hidden), Boolean(params.keepAnnotations));
      return { hidden: Boolean(params.hidden) };
    });

    this.registerAction("set_annotation_badges", async (params) => {
      if (!params.enabled) {
        this.hud.clearAnnotations();
        return { annotated: false, count: 0 };
      }
      if (this.snapshot.uidRegistry.size === 0) {
        this.snapshot.takeSnapshot({ maxElements: 100, includeText: false, viewportOnly: true });
      }
      const maxBadges = Math.max(10, Math.min(120, params.maxBadges ?? 80));
      const items = [];
      for (const [uid, el] of this.snapshot.uidRegistry.entries()) {
        if (items.length >= maxBadges) break;
        if (!uid.startsWith("e") || !el || !el.isConnected) continue;
        const vis = this.snapshot.getVisibleRect(el);
        if (!vis) continue;
        const { rect } = vis;
        if (
          rect.bottom <= 0 ||
          rect.right <= 0 ||
          rect.top >= window.innerHeight ||
          rect.left >= window.innerWidth
        ) {
          continue;
        }
        items.push({ uid, rect });
      }
      await this.hud.showAnnotations(items);
      return { annotated: true, count: items.length };
    });

    this.registerAction("prepare_click", async (params) => {
      const { el, cx, cy, label } = await this.resolveClickPoint(params);
      return { cx, cy, label, tag: el.tagName.toLowerCase() };
    });

    const clickHandler = async (params, forceDouble = false) => {
      const isDbl = forceDouble || Boolean(params.doubleClick) || params.clickCount === 2;
      const count = isDbl ? 2 : Math.max(1, Math.min(3, params.clickCount || 1));
      const buttonInfo = buttonNameToCode(params.button || "left");
      const modFlags = parseModifiers(params.modifiers);
      const { el, cx, cy, label } = await this.resolveClickPoint({ ...params, doubleClick: isDbl });

      const prevHref = location.href;
      let lastDefaultPrevented = false;

      el.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(cx, cy, modFlags)));
      el.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(cx, cy, modFlags)));

      for (let i = 1; i <= count; i += 1) {
        const res = dispatchClickSequence(el, cx, cy, i, buttonInfo, modFlags);
        lastDefaultPrevented = res.defaultPrevented;
        if (i < count) {
          await sleep(8);
        }
      }

      if (isDbl && buttonInfo.code === 0) {
        el.dispatchEvent(
          new MouseEvent(
            "dblclick",
            makeMouseEventInit(cx, cy, {
              button: 0,
              buttons: 0,
              detail: 2,
              ...modFlags,
            })
          )
        );
      }

      if (count === 1 && buttonInfo.code === 0) {
        await handleAnchorFallback(el, prevHref, lastDefaultPrevented);
      }

      return {
        clicked: true,
        doubleClick: isDbl,
        clickCount: count,
        button: params.button || "left",
        label,
        tag: el.tagName.toLowerCase(),
        clientX: Math.round(cx * 100) / 100,
        clientY: Math.round(cy * 100) / 100,
        url: location.href,
      };
    };

    this.registerAction("click", (params) => clickHandler(params, false));
    this.registerAction("double_click", (params) => clickHandler(params, true));

    this.registerAction("hover", async (params) => {
      const { el, cx, cy, label } = await this.resolveClickPoint({ ...params, hover: true });
      el.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(cx, cy)));
      el.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(cx, cy)));
      el.dispatchEvent(
        new PointerEvent("pointerenter", { ...makePointerEventInit(cx, cy), bubbles: false })
      );
      el.dispatchEvent(
        new MouseEvent("mouseenter", { ...makeMouseEventInit(cx, cy), bubbles: false })
      );
      el.dispatchEvent(new PointerEvent("pointermove", makePointerEventInit(cx, cy)));
      el.dispatchEvent(new MouseEvent("mousemove", makeMouseEventInit(cx, cy)));
      return {
        hovered: true,
        label,
        tag: el.tagName.toLowerCase(),
        clientX: Math.round(cx * 100) / 100,
        clientY: Math.round(cy * 100) / 100,
      };
    });

    this.registerAction("prepare_drag", (params) => {
      const { sourceEl, targetEl, sx, sy, tx, ty } = this.resolveDragEndpoints(params);
      this.hud.moveCursorTo(
        sx,
        sy,
        `DRAG · ${params.label || this.snapshot.getElementLabel(sourceEl)}`
      );
      return {
        sx,
        sy,
        tx,
        ty,
        sourceLabel: this.snapshot.getElementLabel(sourceEl),
        targetLabel: this.snapshot.getElementLabel(targetEl),
      };
    });

    this.registerAction("drag", async (params) => {
      const steps = Math.max(2, Math.min(60, params.steps ?? 10));
      const durationMs = Math.max(40, Math.min(3000, params.durationMs ?? 140));
      const { sourceEl, targetEl, sx, sy, tx, ty } = this.resolveDragEndpoints(params);

      this.hud.moveCursorTo(
        sx,
        sy,
        `DRAG · ${params.label || this.snapshot.getElementLabel(sourceEl)}`,
        true
      );

      sourceEl.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(sx, sy)));
      sourceEl.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(sx, sy)));
      sourceEl.dispatchEvent(
        new PointerEvent("pointerdown", makePointerEventInit(sx, sy, { button: 0, buttons: 1 }))
      );
      sourceEl.dispatchEvent(
        new MouseEvent("mousedown", makeMouseEventInit(sx, sy, { button: 0, buttons: 1 }))
      );

      const isHtml5Drag =
        sourceEl.getAttribute?.("draggable") === "true" || sourceEl.draggable === true;
      let dataTransfer = null;
      if (isHtml5Drag && typeof DataTransfer === "function") {
        try {
          dataTransfer = new DataTransfer();
          sourceEl.dispatchEvent(
            new DragEvent("dragstart", {
              bubbles: true,
              cancelable: true,
              clientX: sx,
              clientY: sy,
              dataTransfer,
            })
          );
        } catch {
          dataTransfer = null;
        }
      }

      const stepDelay = Math.max(5, Math.round(durationMs / steps));
      let lastDragOverEl = sourceEl;

      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const ix = sx + (tx - sx) * t;
        const iy = sy + (ty - sy) * t;
        this.hud.moveCursorTo(ix, iy, `DRAG → (${Math.round(ix)}, ${Math.round(iy)})`, true);

        const overEl = document.elementFromPoint(ix, iy) || document.documentElement;
        overEl.dispatchEvent(
          new PointerEvent("pointermove", makePointerEventInit(ix, iy, { button: 0, buttons: 1 }))
        );
        overEl.dispatchEvent(
          new MouseEvent("mousemove", makeMouseEventInit(ix, iy, { button: 0, buttons: 1 }))
        );

        if (dataTransfer) {
          if (overEl !== lastDragOverEl) {
            lastDragOverEl?.dispatchEvent(
              new DragEvent("dragleave", { bubbles: true, clientX: ix, clientY: iy, dataTransfer })
            );
            overEl.dispatchEvent(
              new DragEvent("dragenter", {
                bubbles: true,
                cancelable: true,
                clientX: ix,
                clientY: iy,
                dataTransfer,
              })
            );
            lastDragOverEl = overEl;
          }
          overEl.dispatchEvent(
            new DragEvent("dragover", {
              bubbles: true,
              cancelable: true,
              clientX: ix,
              clientY: iy,
              dataTransfer,
            })
          );
        }

        await sleep(stepDelay);
      }

      const dropEl = document.elementFromPoint(tx, ty) || targetEl || document.documentElement;
      if (dropEl && dropEl !== document.body && dropEl !== document.documentElement) {
        this.hud.highlightElement(dropEl, `DROP · ${this.snapshot.getElementLabel(dropEl)}`);
      }
      this.hud.moveCursorTo(tx, ty, `DROP · ${this.snapshot.getElementLabel(dropEl)}`, false);

      if (dataTransfer) {
        dropEl.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            clientX: tx,
            clientY: ty,
            dataTransfer,
          })
        );
        sourceEl.dispatchEvent(
          new DragEvent("dragend", { bubbles: true, clientX: tx, clientY: ty, dataTransfer })
        );
      }

      dropEl.dispatchEvent(
        new PointerEvent("pointerup", makePointerEventInit(tx, ty, { button: 0, buttons: 0 }))
      );
      dropEl.dispatchEvent(
        new MouseEvent("mouseup", makeMouseEventInit(tx, ty, { button: 0, buttons: 0 }))
      );

      return {
        dragged: true,
        from: {
          x: Math.round(sx * 100) / 100,
          y: Math.round(sy * 100) / 100,
          label: this.snapshot.getElementLabel(sourceEl),
        },
        to: {
          x: Math.round(tx * 100) / 100,
          y: Math.round(ty * 100) / 100,
          label: this.snapshot.getElementLabel(dropEl),
        },
        steps,
      };
    });

    this.registerAction("fill", async (params) => {
      const el = this.snapshot.resolveTarget(params);
      const label = params.label || this.snapshot.getElementLabel(el);
      await this.focusAndHighlight(el, `FILL · ${label}`);
      if (typeof el.focus === "function") {
        el.focus({ preventScroll: true });
      }
      const existing = el.isContentEditable ? el.textContent || "" : el.value || "";
      const nextVal = params.clear === false ? `${existing}${params.text}` : params.text;
      setNativeValue(el, nextVal);

      if (params.pressEnter) {
        const enterInit = buildKeyInit("Enter", {});
        el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
        el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
        el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
        if (el.form && typeof el.form.requestSubmit === "function") {
          el.form.requestSubmit();
        }
      }
      return { filled: true, label, valueLength: nextVal.length };
    });

    this.registerAction("select_option", async (params) => {
      const el = this.snapshot.resolveTarget(params);
      if (!(el instanceof HTMLSelectElement)) {
        throw new Error(`Target element is <${el.tagName.toLowerCase()}>, expected <select>.`);
      }
      const label = this.snapshot.getElementLabel(el);
      const targetList = Array.isArray(params.values)
        ? params.values.map((v) => ({ type: "value", v: String(v) }))
        : Array.isArray(params.texts)
          ? params.texts.map((v) => ({ type: "text", v: String(v) }))
          : params.value !== undefined
            ? [{ type: "value", v: String(params.value) }]
            : [{ type: "text", v: String(params.text ?? "") }];

      await this.focusAndHighlight(el, `SELECT · ${targetList.map((t) => t.v).join(", ")}`);
      const options = Array.from(el.options);

      if (el.multiple && (Array.isArray(params.values) || Array.isArray(params.texts))) {
        for (const opt of options) {
          opt.selected = false;
        }
      }

      const selectedItems = [];
      for (const target of targetList) {
        const match = options.find((opt) =>
          target.type === "value"
            ? opt.value === target.v
            : opt.text.trim() === target.v || opt.text.includes(target.v)
        );
        if (!match) {
          throw new Error(`Option not found (${target.v}).`);
        }
        match.selected = true;
        if (!el.multiple) {
          el.value = match.value;
        }
        selectedItems.push({ value: match.value, text: match.text.trim() });
      }

      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        selected: true,
        multiple: Boolean(el.multiple),
        label,
        value: selectedItems[0]?.value,
        text: selectedItems[0]?.text,
        selectedOptions: selectedItems,
      };
    });

    this.registerAction("check", async (params) => {
      const el = this.snapshot.resolveTarget(params);
      const targetChecked = Boolean(params.checked);
      const label = params.label || this.snapshot.getElementLabel(el);

      const getCurrentChecked = () => {
        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
          return Boolean(el.checked);
        }
        if (el.hasAttribute("aria-checked")) {
          return el.getAttribute("aria-checked") === "true";
        }
        throw new Error(
          `Element <${el.tagName.toLowerCase()}> is not a checkbox, radio, or ARIA checkable control.`
        );
      };

      const current = getCurrentChecked();
      const { cx, cy } = await this.focusAndHighlight(
        el,
        `${targetChecked ? "CHECK" : "UNCHECK"} · ${label}`
      );

      if (current === targetChecked) {
        return { checked: current, changed: false, label };
      }

      if (el instanceof HTMLInputElement && el.type === "radio" && !targetChecked) {
        throw new Error("Radio buttons cannot be unchecked directly; select another radio option instead.");
      }

      const modFlags = {};
      dispatchClickSequence(el, cx, cy, 1, buttonNameToCode("left"), modFlags);
      let after = getCurrentChecked();
      if (after === current && el instanceof HTMLInputElement) {
        el.checked = targetChecked;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        after = Boolean(el.checked);
      }

      return { checked: after, changed: after !== current, label };
    });

    this.registerAction("press_key", (params) => {
      const el =
        params.uid || params.selector
          ? this.snapshot.resolveTarget(params)
          : document.activeElement || document.body;
      if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
      const modFlags = parseModifiers(params.modifiers);
      const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
      this.hud.highlightElement(el, `KEY · ${modPrefix}${params.key}`, 1200);

      const keyInit = buildKeyInit(params.key, modFlags);
      const kd = new KeyboardEvent("keydown", keyInit);
      el.dispatchEvent(kd);

      if (
        !kd.defaultPrevented &&
        (modFlags.ctrlKey || modFlags.metaKey) &&
        String(params.key).toLowerCase() === "a"
      ) {
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.select();
        } else if (el.isContentEditable) {
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
      }

      if (params.key.length === 1 || params.key === "Enter") {
        el.dispatchEvent(new KeyboardEvent("keypress", keyInit));
      }
      el.dispatchEvent(new KeyboardEvent("keyup", keyInit));

      if (!kd.defaultPrevented && params.key === "Enter" && !modFlags.ctrlKey && !modFlags.shiftKey) {
        if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.form?.requestSubmit) {
          el.form.requestSubmit();
        }
      }
      return { pressed: `${modPrefix}${params.key}` };
    });

    this.registerAction("scroll", async (params) => {
      const direction = params.direction ?? "down";
      const amount = params.amount ?? 600;

      if (params.containerUid || params.containerSelector) {
        const containerEl = this.snapshot.resolveTarget({
          uid: params.containerUid,
          selector: params.containerSelector,
        });
        ensureInViewport(containerEl);
        this.hud.highlightElement(containerEl, `SCROLL · ${direction} ${amount}px`, 1200);

        if (direction === "top") {
          containerEl.scrollTo({ top: 0, behavior: "instant" });
        } else if (direction === "bottom") {
          containerEl.scrollTo({ top: containerEl.scrollHeight, behavior: "instant" });
        } else if (direction === "up") {
          containerEl.scrollBy({ top: -amount, behavior: "instant" });
        } else if (direction === "left") {
          containerEl.scrollBy({ left: -amount, behavior: "instant" });
        } else if (direction === "right") {
          containerEl.scrollBy({ left: amount, behavior: "instant" });
        } else {
          containerEl.scrollBy({ top: amount, behavior: "instant" });
        }
        return {
          container: this.snapshot.getElementLabel(containerEl),
          scrollTop: Math.round(containerEl.scrollTop),
          scrollLeft: Math.round(containerEl.scrollLeft),
          scrollHeight: Math.round(containerEl.scrollHeight),
          scrollWidth: Math.round(containerEl.scrollWidth),
          clientHeight: Math.round(containerEl.clientHeight),
          clientWidth: Math.round(containerEl.clientWidth),
        };
      }

      if (params.uid || params.selector) {
        const el = this.snapshot.resolveTarget(params);
        await this.focusAndHighlight(el, `SCROLL · ${this.snapshot.getElementLabel(el)}`);
      } else {
        if (direction === "top") {
          window.scrollTo({ top: 0, behavior: "instant" });
        } else if (direction === "bottom") {
          window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        } else if (direction === "up") {
          window.scrollBy({ top: -amount, behavior: "instant" });
        } else if (direction === "left") {
          window.scrollBy({ left: -amount, behavior: "instant" });
        } else if (direction === "right") {
          window.scrollBy({ left: amount, behavior: "instant" });
        } else {
          window.scrollBy({ top: amount, behavior: "instant" });
        }
      }
      return {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      };
    });

    this.registerAction("wait", async (params) => {
      const timeoutMs = params.ms ?? 8000;
      const hasCondition = Boolean(params.text || params.selector || params.urlIncludes);
      if (!hasCondition) {
        await sleep(timeoutMs);
        return { waitedMs: timeoutMs, url: location.href };
      }

      const waitHidden = Boolean(params.hidden);
      const checkMatch = () => {
        if (params.urlIncludes) {
          const hitUrl = location.href.includes(params.urlIncludes);
          if (waitHidden ? !hitUrl : hitUrl) {
            return { matched: "urlIncludes", urlIncludes: params.urlIncludes, hidden: waitHidden, url: location.href };
          }
          return null;
        }
        if (params.selector) {
          const matchedEl = querySelectorDeep(params.selector, this.snapshot.overlayHost);
          const visibleExists = Boolean(matchedEl && this.snapshot.getVisibleRect(matchedEl));
          if (waitHidden ? !visibleExists : Boolean(matchedEl)) {
            return { matched: "selector", selector: params.selector, hidden: waitHidden, url: location.href };
          }
          return null;
        }
        if (params.text) {
          const hasText = (document.body?.innerText || "").includes(params.text);
          if (waitHidden ? !hasText : hasText) {
            return { matched: "text", text: params.text, hidden: waitHidden, url: location.href };
          }
        }
        return null;
      };

      const immediate = checkMatch();
      if (immediate) return immediate;

      return await new Promise((resolve, reject) => {
        let settled = false;
        let observer = null;
        let fallbackTimer = null;
        let deadlineTimer = null;
        let throttleTimer = null;

        const cleanup = () => {
          if (throttleTimer) {
            clearTimeout(throttleTimer);
            throttleTimer = null;
          }
          if (observer) {
            observer.disconnect();
            observer = null;
          }
          if (fallbackTimer) {
            clearInterval(fallbackTimer);
            fallbackTimer = null;
          }
          if (deadlineTimer) {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
          }
        };

        const tryResolve = () => {
          if (settled) return;
          const hit = checkMatch();
          if (hit) {
            settled = true;
            cleanup();
            resolve(hit);
          }
        };

        // 对高频 DOM 变化做 30ms 合并节流，避免反复计算 innerText 引发卡顿
        const scheduleCheck = () => {
          if (settled || throttleTimer) return;
          throttleTimer = setTimeout(() => {
            throttleTimer = null;
            tryResolve();
          }, 30);
        };

        if (!params.urlIncludes) {
          const root = document.documentElement || document.body;
          if (root) {
            observer = new MutationObserver(scheduleCheck);
            observer.observe(root, {
              childList: true,
              subtree: true,
              attributes: true,
              characterData: true,
            });
          }
        }

        fallbackTimer = setInterval(tryResolve, 60);
        deadlineTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const condName = params.selector || params.text || params.urlIncludes;
          reject(
            new Error(
              `Timed out waiting for ${waitHidden ? "disappearance of " : ""}${condName}`
            )
          );
        }, timeoutMs);
      });
    });

    this.registerAction("get_text", (params) => {
      const target = params.selector
        ? querySelectorDeep(params.selector, this.snapshot.overlayHost)
        : document.body;
      if (!target) {
        throw new Error(`No element matched selector: ${params.selector}`);
      }
      const maxLength = params.maxLength ?? 12000;
      const text = (target.innerText || target.textContent || "").trim().slice(0, maxLength);
      return { title: document.title, url: location.href, text };
    });

    this.registerAction("search_text", (params) => {
      const query = String(params.query || "");
      if (!query) return { matched: false };
      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const hay = params.caseSensitive ? bodyText : bodyText.toLowerCase();
      const needle = params.caseSensitive ? query : query.toLowerCase();
      const idx = hay.indexOf(needle);
      if (idx === -1) return { matched: false };
      const start = Math.max(0, idx - 60);
      const end = Math.min(bodyText.length, idx + query.length + 100);
      return {
        matched: true,
        snippet: bodyText.slice(start, end),
      };
    });

    this.registerAction("set_status", async (params) => {
      if (this.hud.lastHudState) {
        this.hud.renderState({
          ...this.hud.lastHudState,
          hudState: params.state || this.hud.lastHudState.hudState,
          hudMessage: params.message || this.hud.lastHudState.hudMessage,
        });
      }
      if (params.uid || params.selector) {
        const el = this.snapshot.resolveTarget(params);
        await this.focusAndHighlight(el, params.message || "TARGET");
      }
      return { ok: true, state: params.state, message: params.message };
    });

    this.registerAction("test_hud", () => {
      const target = document.querySelector("a, button, input") || document.body;
      if (target) {
        const rect = this.hud.highlightElement(target, "TEST · 停靠栏与虚拟光标正常", 2000);
        if (rect) {
          this.hud.moveCursorTo(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
            "TEST · 定位正常"
          );
        }
      }
      return { ok: true };
    });

    this.registerAction("tag_file_input", (params) => {
      const el = this.snapshot.resolveTarget(params);
      if (!(el instanceof HTMLInputElement) || el.type !== "file") {
        throw new Error(`Target element is not <input type="file">.`);
      }
      const label = params.label || this.snapshot.getElementLabel(el);
      ensureInViewport(el);
      this.hud.highlightElement(el, `UPLOAD · ${label}`, 1500);
      const token = `agy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      el.setAttribute("data-agy-file-id", token);
      return {
        token,
        label,
        multiple: Boolean(el.multiple),
        accept: el.accept || "",
      };
    });

    this.registerAction("clear_file_input_tag", (params) => {
      if (!params.token) return { ok: true };
      const el = document.querySelector(`[data-agy-file-id="${params.token}"]`);
      if (el) {
        el.removeAttribute("data-agy-file-id");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return { ok: true };
    });

    this.registerAction("get_iframe_offset", (params) => {
      const targetUrl = String(params.frameUrl || "");
      const stripHash = (u) => {
        const idx = u.indexOf("#");
        return idx === -1 ? u : u.slice(0, idx);
      };
      const normTarget = stripHash(targetUrl);
      const iframes = document.querySelectorAll("iframe, frame");

      for (const frame of iframes) {
        try {
          const cwHref = frame.contentWindow?.location?.href;
          if (cwHref && normTarget && stripHash(cwHref) === normTarget) {
            const rect = frame.getBoundingClientRect();
            return { x: Math.round(rect.left), y: Math.round(rect.top) };
          }
        } catch {
          // 跨域 iframe 无法访问 contentWindow.location，回退到 src 属性比对
        }

        const rawSrc = frame.getAttribute("src") || frame.src || "";
        let resolvedSrc = rawSrc;
        try {
          if (rawSrc) resolvedSrc = new URL(rawSrc, location.href).href;
        } catch {
          // 忽略非法 URL
        }
        const normSrc = stripHash(resolvedSrc);
        if (
          normTarget &&
          normSrc &&
          (normSrc === normTarget || normTarget.startsWith(normSrc) || normSrc.startsWith(normTarget))
        ) {
          const rect = frame.getBoundingClientRect();
          return { x: Math.round(rect.left), y: Math.round(rect.top) };
        }
      }
      return { x: 0, y: 0 };
    });
  }
}
