/**
 * 页面结构快照与元素索引模块
 *
 * 职责说明：
 * 1. 维护当前页面/iframe 快照的元素引用表（支持顶层 `e1/s1` 与子 frame `f12_e1/f12_s1`）。
 * 2. 采集标准交互元素、可拖拽元素（`cursor: grab`）、放置目标区、非语义 `cursor: pointer` 假按钮及滚动容器。
 * 3. 提供可见性检测、可读标签提取和目标解析辅助函数。
 */

/** 标准语义交互元素选择器 */
const STANDARD_INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "textarea",
  "select",
  "[role='button']",
  "[role='link']",
  "[role='textbox']",
  "[role='combobox']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='slider']",
  "[draggable='true']",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
  "canvas",
].join(",");

/** 自定义放置目标选择器 */
const DROP_TARGET_SELECTOR = "[class*='drop-target'],[class*='dropzone'],[aria-dropeffect]";

/**
 * 页面快照与 UID 管理器类
 */
export class SnapshotCollector {
  /**
   * 创建快照采集器实例
   * @param {Element | null} overlayHost HUD 宿主根节点（子 iframe 下可为 null）
   */
  constructor(overlayHost) {
    /** 需排除的 HUD 宿主元素 */
    this.overlayHost = overlayHost || null;
    /** uid -> DOM Element 映射表 */
    this.uidRegistry = new Map();
  }

  /**
   * 检测元素在页面上是否可见，同时返回其布局矩形与计算样式避免重复计算
   * @param {Element} el 待检测元素
   * @returns {{ rect: DOMRect, style: CSSStyleDeclaration } | null} 不可见时返回 null
   */
  getVisibleRect(el) {
    if (!el || !(el instanceof Element)) return null;
    if (this.overlayHost && (this.overlayHost.contains(el) || el === this.overlayHost)) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return null;
    }
    return { rect, style };
  }

  /**
   * 提取元素最易读的标签描述，用于日志和提示气泡
   * @param {Element | null} el DOM 元素
   * @returns {string} 截断后的可读名称
   */
  getElementLabel(el) {
    if (!el) return "element";
    const aria = el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "";
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const placeholder = el.getAttribute?.("placeholder") || "";
    const value = typeof el.value === "string" ? el.value : "";
    return (aria || text || placeholder || value || el.tagName?.toLowerCase() || "element").slice(
      0,
      80
    );
  }

  /**
   * 根据 uid 或 CSS 选择器解析页面上的存活 DOM 元素
   * @param {{ uid?: string, selector?: string }} target 定位参数
   * @returns {Element} 解析到的 DOM 元素
   */
  resolveTarget({ uid, selector }) {
    if (uid) {
      const el = this.uidRegistry.get(uid);
      if (el && el.isConnected) return el;
      throw new Error(`Element uid "${uid}" is no longer on the page. Run chrome_snapshot again.`);
    }
    if (selector) {
      const el = document.querySelector(selector);
      if (el) return el;
      throw new Error(`No element matched selector: ${selector}`);
    }
    throw new Error("Missing uid or selector.");
  }

  /**
   * 查找页面内具备局部滚动能力且尺寸有效的容器
   * @param {number} [limit=12] 最大返回数量
   * @param {string} [prefix=""] 跨 iframe UID 前缀
   * @returns {Array<Record<string, any>>} 滚动容器描述列表
   */
  findScrollableContainers(limit = 12, prefix = "") {
    const containers = [];
    const all = document.querySelectorAll("div, main, section, aside, ul, ol, table, tbody");
    let idx = 0;

    for (const el of all) {
      if (containers.length >= limit) break;
      if (el.clientHeight <= 0 && el.clientWidth <= 0) continue;
      const mayScrollY = el.scrollHeight > el.clientHeight + 4;
      const mayScrollX = el.scrollWidth > el.clientWidth + 4;
      if (!mayScrollY && !mayScrollX) continue;

      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;
      const oy = style.overflowY;
      const ox = style.overflowX;
      const canScrollY = mayScrollY && (oy === "auto" || oy === "scroll" || oy === "overlay");
      const canScrollX = mayScrollX && (ox === "auto" || ox === "scroll" || ox === "overlay");
      if (!canScrollY && !canScrollX) continue;

      idx += 1;
      const localUid = `s${idx}`;
      this.uidRegistry.set(localUid, el);
      containers.push({
        uid: `${prefix}${localUid}`,
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        className:
          typeof el.className === "string"
            ? el.className.trim().slice(0, 80) || undefined
            : undefined,
        scrollTop: Math.round(el.scrollTop),
        scrollHeight: Math.round(el.scrollHeight),
        clientHeight: Math.round(el.clientHeight),
        scrollLeft: Math.round(el.scrollLeft),
        scrollWidth: Math.round(el.scrollWidth),
        clientWidth: Math.round(el.clientWidth),
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        },
      });
    }

    return containers;
  }

  /**
   * 补充采集非语义化但明显可点击的元素（`onclick` 或 `cursor: pointer` 独立控件/卡片），避免漏掉前端自定义假按钮
   * @param {Set<Element>} seen 已收录元素集合
   * @param {number} remaining 剩余可收录额度
   * @returns {Array<{ el: Element, rect: DOMRect, clickable: boolean }>}
   */
  collectPointerClickableCandidates(seen, remaining) {
    if (remaining <= 0) return [];
    const results = [];
    const nodes = document.querySelectorAll("[onclick], div, span, li, td, img, svg");

    for (const el of nodes) {
      if (results.length >= remaining) break;
      if (seen.has(el)) continue;
      if (el.closest("a[href],button,[role='button'],[role='link'],[role='menuitem'],[role='tab']")) {
        continue;
      }

      const rect = el.getBoundingClientRect();
      const hasOnClick = el.hasAttribute("onclick");
      if (!hasOnClick) {
        if (rect.width < 10 || rect.height < 10 || rect.width > 560 || rect.height > 220) {
          continue;
        }
      }

      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { style } = vis;
      if (!hasOnClick && style.cursor !== "pointer") continue;

      // 避免把继承了父级 cursor:pointer 的子节点重复加入快照
      if (!hasOnClick && el.parentElement) {
        const parentStyle = window.getComputedStyle(el.parentElement);
        if (parentStyle.cursor === "pointer") continue;
      }

      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      const aria = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "";
      const isGraphic = el.tagName === "IMG" || el.tagName === "svg";
      if (!hasOnClick && !isGraphic && !aria && (!text || text.length > 80)) {
        continue;
      }

      seen.add(el);
      results.push({ el, rect, clickable: true });
    }

    return results;
  }

  /**
   * 将 DOM 元素转换为标准快照输出条目
   * @param {Element} el 目标元素
   * @param {DOMRect} rect 边界矩形
   * @param {string} uid 输出 uid
   * @param {Record<string, boolean>} [flags={}] 附加标记（draggable / dropTarget / clickable）
   * @returns {Record<string, any>}
   */
  buildElementItem(el, rect, uid, flags = {}) {
    const item = {
      uid,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
    };

    const role = el.getAttribute("role");
    if (role) item.role = role;
    const ariaLabel = el.getAttribute("aria-label") || el.getAttribute("alt");
    if (ariaLabel) item.ariaLabel = ariaLabel.slice(0, 80);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) item.placeholder = placeholder.slice(0, 60);
    const type = el.getAttribute("type");
    if (type) item.type = type;
    const name = el.getAttribute("name");
    if (name) item.name = name;
    if (flags.draggable) item.draggable = true;
    if (flags.dropTarget) item.dropTarget = true;
    if (flags.clickable) item.clickable = true;
    if (el.tagName === "A" && el.getAttribute("href")) {
      item.href = el.getAttribute("href").slice(0, 120);
    }
    if ("value" in el && typeof el.value === "string" && el.value) {
      item.value = el.type === "password" ? "***" : el.value.slice(0, 60);
    }
    if (el.disabled) item.disabled = true;
    item.rect = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    };
    return item;
  }

  /**
   * 采集当前页面/frame 完整交互快照
   * @param {{ maxElements?: number, includeText?: boolean, prefix?: string }} [options] 采集配置
   * @returns {Record<string, any>} 页面元数据、元素表、滚动容器表与文本摘要
   */
  takeSnapshot({ maxElements = 180, includeText = true, prefix = "" } = {}) {
    this.uidRegistry.clear();

    const combinedSelector = `${STANDARD_INTERACTIVE_SELECTOR},[class*='drag']:not([class*='dragon']),${DROP_TARGET_SELECTOR}`;
    const candidates = document.querySelectorAll(combinedSelector);

    const elements = [];
    const seen = new Set();
    let counter = 0;

    for (const el of candidates) {
      if (elements.length >= maxElements) break;
      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;

      const isStandardInteractive = el.matches(STANDARD_INTERACTIVE_SELECTOR);
      const isGrabCursor =
        style.cursor === "grab" || style.cursor === "grabbing" || style.cursor === "move";
      const isDropTarget = el.matches(DROP_TARGET_SELECTOR);
      if (!isStandardInteractive && !isGrabCursor && !isDropTarget) continue;

      seen.add(el);
      counter += 1;
      const localUid = `e${counter}`;
      this.uidRegistry.set(localUid, el);

      elements.push(
        this.buildElementItem(el, rect, `${prefix}${localUid}`, {
          draggable: el.getAttribute("draggable") === "true" || isGrabCursor,
          dropTarget: isDropTarget,
        })
      );
    }

    // 在剩余额度内补充非语义 cursor:pointer 控件
    const pointerExtras = this.collectPointerClickableCandidates(
      seen,
      Math.min(40, Math.max(0, maxElements - elements.length))
    );
    for (const extra of pointerExtras) {
      counter += 1;
      const localUid = `e${counter}`;
      this.uidRegistry.set(localUid, extra.el);
      elements.push(
        this.buildElementItem(extra.el, extra.rect, `${prefix}${localUid}`, {
          clickable: true,
        })
      );
    }

    const scrollableContainers = this.findScrollableContainers(12, prefix);

    const result = {
      title: document.title,
      url: location.href,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      },
      elements,
      scrollableContainers,
    };

    if (includeText) {
      result.textExcerpt = (document.body?.innerText || "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 4000);
    }

    return result;
  }
}
