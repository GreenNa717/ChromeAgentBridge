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
  "[role='checkbox']",
  "[role='radio']",
  "[role='switch']",
  "[role='option']",
  "[role='slider']",
  "[draggable='true']",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
  "canvas",
].join(",");

/** 自定义放置目标选择器 */
const DROP_TARGET_SELECTOR = "[class*='drop-target'],[class*='dropzone'],[aria-dropeffect]";

/**
 * 判断两个矩形是否与当前视口区域有交集
 * @param {DOMRect} rect 元素边界矩形
 * @returns {boolean} 是否处于视口范围内
 */
function intersectsViewport(rect) {
  return (
    rect.bottom >= 0 &&
    rect.right >= 0 &&
    rect.top <= window.innerHeight &&
    rect.left <= window.innerWidth
  );
}

/**
 * 递归穿透所有开放 Shadow DOM 收集匹配 CSS 选择器的元素列表
 * @param {Document | ShadowRoot | Element} root 起始根节点
 * @param {string} selector CSS 选择器
 * @param {Element | null} [ignoreHost=null] 需跳过的宿主节点（例如扩展自身的 HUD）
 * @param {Element[]} [out=[]] 累加结果数组
 * @returns {Element[]} 匹配的元素集合
 */
export function querySelectorAllDeep(root, selector, ignoreHost = null, out = []) {
  if (!root || typeof root.querySelectorAll !== "function") return out;
  try {
    const direct = root.querySelectorAll(selector);
    for (const el of direct) {
      if (ignoreHost && (el === ignoreHost || ignoreHost.contains(el))) continue;
      out.push(el);
    }
  } catch {
    // 忽略非法选择器导致的查询异常
  }

  const walkerRoot = root instanceof Document ? root.documentElement : root;
  if (!walkerRoot) return out;
  const children = walkerRoot.querySelectorAll("*");
  for (const host of children) {
    if (ignoreHost && (host === ignoreHost || ignoreHost.contains(host))) continue;
    if (host.shadowRoot) {
      querySelectorAllDeep(host.shadowRoot, selector, ignoreHost, out);
    }
  }
  return out;
}

/**
 * 穿透开放 Shadow DOM 查找单个元素（支持 `host >>> inner` 显式链式语法或自动深度回退）
 * @param {string} selector CSS 选择器（支持 `>>>` 穿透分隔符）
 * @param {Element | null} [ignoreHost=null] 需跳过的 HUD 宿主节点
 * @returns {Element | null} 命中的首个元素
 */
export function querySelectorDeep(selector, ignoreHost = null) {
  if (!selector || typeof selector !== "string") return null;
  if (selector.includes(">>>")) {
    const parts = selector
      .split(">>>")
      .map((s) => s.trim())
      .filter(Boolean);
    let currentRoot = document;
    let currentEl = null;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const searchRoot = currentEl?.shadowRoot || currentRoot;
      currentEl = searchRoot?.querySelector(part) || null;
      if (!currentEl) return null;
      if (ignoreHost && (currentEl === ignoreHost || ignoreHost.contains(currentEl))) return null;
      if (i < parts.length - 1) {
        currentRoot = currentEl.shadowRoot || currentEl;
      }
    }
    return currentEl;
  }

  const direct = document.querySelector(selector);
  if (direct && (!ignoreHost || (direct !== ignoreHost && !ignoreHost.contains(direct)))) {
    return direct;
  }
  const deepMatches = querySelectorAllDeep(document, selector, ignoreHost, []);
  return deepMatches[0] || null;
}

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
   * 根据 uid 或 CSS 选择器解析页面上的存活 DOM 元素（自动穿透开放 Shadow DOM）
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
      const el = querySelectorDeep(selector, this.overlayHost);
      if (el) return el;
      throw new Error(`No element matched selector: ${selector}`);
    }
    throw new Error("Missing uid or selector.");
  }

  /**
   * 查找页面内具备局部滚动能力且尺寸有效的容器（兼容开放 Shadow DOM）
   * @param {number} [limit=12] 最大返回数量
   * @param {string} [prefix=""] 跨 iframe UID 前缀
   * @returns {Array<Record<string, any>>} 滚动容器描述列表
   */
  findScrollableContainers(limit = 12, prefix = "") {
    const containers = [];
    const all = querySelectorAllDeep(
      document,
      "div, main, section, aside, ul, ol, table, tbody",
      this.overlayHost
    );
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
   * @param {boolean} [viewportOnly=false] 是否仅保留视口交集内元素
   * @returns {Array<{ el: Element, rect: DOMRect, clickable: boolean }>}
   */
  collectPointerClickableCandidates(seen, remaining, viewportOnly = false) {
    if (remaining <= 0) return [];
    const results = [];
    const nodes = querySelectorAllDeep(
      document,
      "[onclick], div, span, li, td, img, svg",
      this.overlayHost
    );

    for (const el of nodes) {
      if (results.length >= remaining) break;
      if (seen.has(el)) continue;
      if (el.closest("a[href],button,[role='button'],[role='link'],[role='menuitem'],[role='tab']")) {
        continue;
      }

      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;
      if (viewportOnly && !intersectsViewport(rect)) continue;

      const hasOnClick = el.hasAttribute("onclick");
      if (!hasOnClick) {
        if (rect.width < 10 || rect.height < 10 || rect.width > 560 || rect.height > 220) {
          continue;
        }
        if (style.cursor !== "pointer") continue;
      }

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
   * 推断元素在无障碍语义视角下的紧凑角色名（供 `compact: true` 模式压缩输出）
   * @param {Element} el DOM 元素
   * @returns {string} 语义角色名
   */
  inferSemanticRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox" || t === "radio" || t === "button" || t === "submit" || t === "reset") {
        return t;
      }
      if (t === "range") return "slider";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    return tag;
  }

  /**
   * 将 DOM 元素转换为标准或紧凑语义快照输出条目
   * @param {Element} el 目标元素
   * @param {DOMRect} rect 边界矩形
   * @param {string} uid 输出 uid
   * @param {Record<string, boolean>} [flags={}] 附加标记（draggable / dropTarget / clickable / compact）
   * @returns {Record<string, any>}
   */
  buildElementItem(el, rect, uid, flags = {}) {
    const ariaLabel = el.getAttribute("aria-label") || el.getAttribute("alt") || "";
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const placeholder = el.getAttribute("placeholder") || "";

    if (flags.compact) {
      const compactItem = {
        uid,
        role: this.inferSemanticRole(el),
      };
      const name = (ariaLabel || text || placeholder || el.getAttribute("name") || "").slice(0, 80);
      if (name) compactItem.name = name;
      if ("value" in el && typeof el.value === "string" && el.value) {
        compactItem.value = el.type === "password" ? "***" : el.value.slice(0, 60);
      }
      if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
        compactItem.checked = Boolean(el.checked);
      } else if (el.hasAttribute("aria-checked")) {
        compactItem.checked = el.getAttribute("aria-checked") === "true";
      }
      if (el.hasAttribute("aria-expanded")) {
        compactItem.expanded = el.getAttribute("aria-expanded") === "true";
      }
      if (el.hasAttribute("aria-selected")) {
        compactItem.selected = el.getAttribute("aria-selected") === "true";
      }
      if (el.disabled) compactItem.disabled = true;
      if (el.getRootNode() instanceof ShadowRoot) compactItem.inShadowDom = true;
      return compactItem;
    }

    const item = {
      uid,
      tag: el.tagName.toLowerCase(),
      text,
    };

    const role = el.getAttribute("role");
    if (role) item.role = role;
    if (ariaLabel) item.ariaLabel = ariaLabel.slice(0, 80);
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
    if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      item.checked = Boolean(el.checked);
    } else if (el.hasAttribute("aria-checked")) {
      item.checked = el.getAttribute("aria-checked") === "true";
    }
    if (el.hasAttribute("aria-expanded")) {
      item.expanded = el.getAttribute("aria-expanded") === "true";
    }
    if (el.hasAttribute("aria-selected")) {
      item.selected = el.getAttribute("aria-selected") === "true";
    }
    if (el.multiple) item.multiple = true;
    if (el.readOnly) item.readOnly = true;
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
   * 采集当前页面/frame 完整交互快照（支持穿透开放 Shadow DOM、视口裁剪与精简无障碍语义输出）
   * @param {{ maxElements?: number, includeText?: boolean, viewportOnly?: boolean, compact?: boolean, prefix?: string }} [options] 采集配置
   * @returns {Record<string, any>} 页面元数据、元素表、滚动容器表与文本摘要
   */
  takeSnapshot({
    maxElements = 180,
    includeText = true,
    viewportOnly = false,
    compact = false,
    prefix = "",
  } = {}) {
    this.uidRegistry.clear();

    const combinedSelector = `${STANDARD_INTERACTIVE_SELECTOR},[class*='drag']:not([class*='dragon']),${DROP_TARGET_SELECTOR}`;
    const candidates = querySelectorAllDeep(document, combinedSelector, this.overlayHost);

    const elements = [];
    const seen = new Set();
    let counter = 0;

    for (const el of candidates) {
      if (elements.length >= maxElements) break;
      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;
      if (viewportOnly && !intersectsViewport(rect)) continue;

      const isStandardInteractive = el.matches(STANDARD_INTERACTIVE_SELECTOR);
      const isGrabCursor =
        style.cursor === "grab" || style.cursor === "grabbing" || style.cursor === "move";
      const isDropTarget = el.matches(DROP_TARGET_SELECTOR);
      if (!isStandardInteractive && !isGrabCursor && !isDropTarget) continue;

      seen.add(el);
      counter += 1;
      const localUid = `e${counter}`;
      this.uidRegistry.set(localUid, el);

      const item = this.buildElementItem(el, rect, `${prefix}${localUid}`, {
        draggable: el.getAttribute("draggable") === "true" || isGrabCursor,
        dropTarget: isDropTarget,
        compact,
      });
      if (!compact && el.getRootNode() instanceof ShadowRoot) {
        item.inShadowDom = true;
      }
      elements.push(item);
    }

    // 在剩余额度内补充非语义 cursor:pointer 控件
    const pointerExtras = this.collectPointerClickableCandidates(
      seen,
      Math.min(40, Math.max(0, maxElements - elements.length)),
      viewportOnly
    );
    for (const extra of pointerExtras) {
      counter += 1;
      const localUid = `e${counter}`;
      this.uidRegistry.set(localUid, extra.el);
      const item = this.buildElementItem(extra.el, extra.rect, `${prefix}${localUid}`, {
        clickable: true,
        compact,
      });
      if (!compact && extra.el.getRootNode() instanceof ShadowRoot) {
        item.inShadowDom = true;
      }
      elements.push(item);
    }

    const rawScrollables = this.findScrollableContainers(12, prefix);
    const scrollableContainers = compact
      ? rawScrollables.map(({ uid, tag, id, scrollTop, scrollHeight, clientHeight }) => ({
          uid,
          tag,
          id,
          scrollTop,
          scrollHeight,
          clientHeight,
        }))
      : rawScrollables;

    const result = {
      title: document.title,
      url: location.href,
      compact: Boolean(compact),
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
