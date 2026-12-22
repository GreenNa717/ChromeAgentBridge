/**
 * 页面结构快照与元素索引模块（单次 Shadow DOM 遍历与样式缓存批处理）
 *
 * 职责说明：
 * 1. 单次遍历收集文档及所有开放 ShadowRoot，并通过 NodeFilter 正确跳过 HUD 宿主子树。
 * 2. 采集标准交互元素、可拖拽元素、放置目标区、轻量剪枝后的非语义 `cursor: pointer` 控件及滚动容器。
 * 3. 在单轮快照期间缓存 `getBoundingClientRect` 与 `getComputedStyle`，并使用无回流 TextWalker 替代 `body.innerText`。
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
 * 判断元素矩形是否与当前视口有交集
 * @param {DOMRect} rect 元素边界矩形
 * @returns {boolean}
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
 * 单次迭代收集当前文档及所有开放 Shadow DOM 的根节点（自动跳过 extension HUD 宿主）
 * @param {Document | ShadowRoot | Element} startRoot 起始根
 * @param {Element | null} [ignoreHost=null] HUD 宿主节点
 * @returns {Array<Document | ShadowRoot | Element>} 可查询根节点列表
 */
export function collectSearchRoots(startRoot, ignoreHost = null) {
  const roots = [];
  const queue = [startRoot];
  let head = 0;
  const visitedRoots = new Set();

  const filter = ignoreHost
    ? {
        acceptNode(node) {
          if (node === ignoreHost || ignoreHost.contains(node)) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      }
    : null;

  while (head < queue.length) {
    const root = queue[head++];
    if (!root || visitedRoots.has(root)) continue;
    visitedRoots.add(root);
    roots.push(root);

    const walkerBase = root instanceof Document ? root.documentElement : root;
    if (!walkerBase) continue;

    try {
      const walker = document.createTreeWalker(walkerBase, NodeFilter.SHOW_ELEMENT, filter);
      let node = walker.currentNode;
      while (node) {
        if ((!ignoreHost || (node !== ignoreHost && !ignoreHost.contains(node))) && node.shadowRoot && !visitedRoots.has(node.shadowRoot)) {
          queue.push(node.shadowRoot);
        }
        node = walker.nextNode();
      }
    } catch {
      // 忽略异常节点导致的遍历失败
    }
  }

  return roots;
}

/**
 * 在所有开放 Shadow DOM 根节点中查询匹配元素列表
 * @param {Document | ShadowRoot | Element} root 起始根
 * @param {string} selector CSS 选择器
 * @param {Element | null} [ignoreHost=null] HUD 宿主节点
 * @param {Element[]} [out=[]] 输出数组
 * @param {Array<Document | ShadowRoot | Element> | null} [precomputedRoots=null] 预先收集好的根节点缓存
 * @returns {Element[]} 匹配元素数组
 */
export function querySelectorAllDeep(
  root,
  selector,
  ignoreHost = null,
  out = [],
  precomputedRoots = null
) {
  if (!root || typeof root.querySelectorAll !== "function") return out;
  const roots = precomputedRoots || collectSearchRoots(root, ignoreHost);
  for (const r of roots) {
    try {
      const matches = r.querySelectorAll(selector);
      for (const el of matches) {
        if (ignoreHost && (el === ignoreHost || ignoreHost.contains(el))) continue;
        out.push(el);
      }
    } catch {
      // 忽略非法选择器导致的查询异常
    }
  }
  return out;
}

/**
 * 穿透开放 Shadow DOM 查找单个元素（支持 `host >>> inner` 显式链式语法或缓存根节点回退）
 * @param {string} selector CSS 选择器
 * @param {Element | null} [ignoreHost=null] HUD 宿主节点
 * @returns {Element | null}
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
      const searchRoot = currentEl?.shadowRoot || currentRoot;
      currentEl = searchRoot?.querySelector(parts[i]) || null;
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
  const roots = collectSearchRoots(document, ignoreHost);
  for (let i = 1; i < roots.length; i += 1) {
    try {
      const hit = roots[i].querySelector(selector);
      if (hit && (!ignoreHost || (hit !== ignoreHost && !ignoreHost.contains(hit)))) {
        return hit;
      }
    } catch {
      // 忽略非法选择器
    }
  }
  return null;
}

const SKIP_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG"]);
const BLOCK_TEXT_TAGS = new Set([
  "P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE",
  "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE",
]);

/**
 * 提取不含回流触发 (`innerText`) 的轻量规范化元素文本
 * @param {Element} el DOM 元素
 * @param {number} [maxLen=80] 最大截断长度
 * @returns {string}
 */
function readCleanText(el, maxLen = 80) {
  const raw = el?.textContent || "";
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * 基于 TreeWalker(SHOW_TEXT) 在不触发 `document.body.innerText` 全页重排的前提下提取可读文本摘要
 * @param {Element | null} root 起始元素
 * @param {Element | null} [ignoreHost=null] 忽略的 HUD 宿主节点
 * @param {number} [maxLen=4000] 最大字符数
 * @returns {string}
 */
export function extractVisibleTextWithoutReflow(root, ignoreHost = null, maxLen = 4000) {
  if (!root || typeof document?.createTreeWalker !== "function") return "";
  const chunks = [];
  let totalLen = 0;
  let lastBlock = null;

  try {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (ignoreHost && (parent === ignoreHost || ignoreHost.contains(parent))) {
          return NodeFilter.FILTER_REJECT;
        }
        if (SKIP_TEXT_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.closest?.("[hidden], [aria-hidden='true'], script, style, noscript, template")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let textNode = walker.nextNode();
    while (textNode && totalLen < maxLen) {
      const cleaned = (textNode.nodeValue || "").replace(/\s+/g, " ").trim();
      if (cleaned) {
        const blockParent = textNode.parentElement?.closest?.(
          "p,div,section,article,header,footer,main,aside,li,tr,h1,h2,h3,h4,h5,h6,blockquote,pre"
        ) || null;
        if (chunks.length > 0 && blockParent && blockParent !== lastBlock && BLOCK_TEXT_TAGS.has(blockParent.tagName)) {
          chunks.push("\n");
          totalLen += 1;
        } else if (chunks.length > 0) {
          chunks.push(" ");
          totalLen += 1;
        }
        lastBlock = blockParent;
        chunks.push(cleaned);
        totalLen += cleaned.length;
      }
      textNode = walker.nextNode();
    }
  } catch {
    return (root.textContent || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  return chunks.join("").replace(/\n{3,}/g, "\n\n").trim().slice(0, maxLen);
}

/**
 * 页面快照与 UID 管理器类
 */
export class SnapshotCollector {
  /**
   * 创建快照采集器实例
   * @param {Element | null} overlayHost HUD 宿主根节点
   */
  constructor(overlayHost) {
    /** 需排除的 HUD 宿主元素 */
    this.overlayHost = overlayHost || null;
    /** uid -> DOM Element 映射表 */
    this.uidRegistry = new Map();
    /** 单轮快照样式缓存，减少重复 `getComputedStyle` 调用 */
    this._styleCache = new WeakMap();
    /** 单轮快照矩形缓存，减少重复 `getBoundingClientRect` 调用 */
    this._rectCache = new WeakMap();
  }

  /** 重置单轮快照的样式与布局缓存 */
  resetMeasureCaches() {
    this._styleCache = new WeakMap();
    this._rectCache = new WeakMap();
  }

  /** 读取并缓存计算样式 */
  getCachedStyle(el) {
    let style = this._styleCache.get(el);
    if (!style) {
      style = window.getComputedStyle(el);
      this._styleCache.set(el, style);
    }
    return style;
  }

  /** 读取并缓存元素布局矩形 */
  getCachedRect(el) {
    let rect = this._rectCache.get(el);
    if (!rect) {
      rect = el.getBoundingClientRect();
      this._rectCache.set(el, rect);
    }
    return rect;
  }

  /**
   * 检测元素是否可见并返回布局矩形与计算样式
   * @param {Element} el 待检测元素
   * @returns {{ rect: DOMRect, style: CSSStyleDeclaration } | null}
   */
  getVisibleRect(el) {
    if (!el || !(el instanceof Element)) return null;
    if (this.overlayHost && (this.overlayHost.contains(el) || el === this.overlayHost)) {
      return null;
    }
    const style = this.getCachedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return null;
    }
    const rect = this.getCachedRect(el);
    if (rect.width <= 1 || rect.height <= 1) return null;
    return { rect, style };
  }

  /**
   * 提取元素可读名称（优先无障碍属性，其次无回流 textContent 与表单值）
   * @param {Element | null} el DOM 元素
   * @returns {string}
   */
  getElementLabel(el) {
    if (!el) return "element";
    const aria = el.getAttribute?.("aria-label") || el.getAttribute?.("title") || "";
    const text = readCleanText(el, 80);
    const placeholder = el.getAttribute?.("placeholder") || "";
    const value = typeof el.value === "string" ? el.value : "";
    return (aria || text || placeholder || value || el.tagName?.toLowerCase() || "element").slice(0, 80);
  }

  /**
   * 根据 uid 或 CSS 选择器解析页面上存活的 DOM 元素
   * @param {{ uid?: string, selector?: string }} target 定位参数
   * @returns {Element}
   */
  resolveTarget({ uid, selector }) {
    if (uid) {
      const el = this.uidRegistry.get(uid);
      if (el && el.isConnected) return el;
      throw new Error(`Element uid "${uid}" is no longer on the page. Run browser_snapshot again.`);
    }
    if (selector) {
      const el = querySelectorDeep(selector, this.overlayHost);
      if (el) return el;
      throw new Error(`No element matched selector: ${selector}`);
    }
    throw new Error("Missing uid or selector.");
  }

  /**
   * 查找页面内具备局部滚动能力且尺寸有效的容器
   * @param {number} [limit=12] 最大数量
   * @param {string} [prefix=""] 跨 iframe UID 前缀
   * @param {Array<Document | ShadowRoot | Element> | null} [searchRoots=null] 根节点缓存
   * @returns {Array<Record<string, any>>}
   */
  findScrollableContainers(limit = 12, prefix = "", searchRoots = null) {
    const containers = [];
    const all = querySelectorAllDeep(
      document,
      "div, main, section, aside, ul, ol, table, tbody",
      this.overlayHost,
      [],
      searchRoots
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
   * 补充采集非语义化但明显可点击的元素（先通过结构/属性预剪枝，再用父级样式缓存降低重排次数）
   * @param {Set<Element>} seen 已收录元素集合
   * @param {number} remaining 剩余可收录额度
   * @param {boolean} [viewportOnly=false] 是否仅保留视口交集内元素
   * @param {Array<Document | ShadowRoot | Element> | null} [searchRoots=null] 根节点缓存
   * @returns {Array<{ el: Element, rect: DOMRect, clickable: boolean }>}
   */
  collectPointerClickableCandidates(seen, remaining, viewportOnly = false, searchRoots = null) {
    if (remaining <= 0) return [];
    const results = [];
    const nodes = querySelectorAllDeep(
      document,
      "[onclick], div, span, li, td, img, svg",
      this.overlayHost,
      [],
      searchRoots
    );

    for (const el of nodes) {
      if (results.length >= remaining) break;
      if (seen.has(el)) continue;

      const hasOnClick = el.hasAttribute("onclick");
      // 跳过大块布局容器节点与已归属语义控件的子节点，在进入布局计算前完成快速剪枝
      if (!hasOnClick && el.childElementCount > 4) continue;
      if (el.closest("a[href],button,[role='button'],[role='link'],[role='menuitem'],[role='tab']")) {
        continue;
      }

      const text = readCleanText(el, 81);
      const aria = el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || "";
      const isGraphic = el.tagName === "IMG" || el.tagName === "svg";
      if (!hasOnClick && !isGraphic && !aria && (!text || text.length > 80)) {
        continue;
      }

      const vis = this.getVisibleRect(el);
      if (!vis) continue;
      const { rect, style } = vis;
      if (viewportOnly && !intersectsViewport(rect)) continue;

      if (!hasOnClick) {
        if (rect.width < 10 || rect.height < 10 || rect.width > 560 || rect.height > 220) {
          continue;
        }
        if (style.cursor !== "pointer") continue;
      }

      if (!hasOnClick && el.parentElement) {
        const parentCursor = this.getCachedStyle(el.parentElement).cursor;
        if (parentCursor === "pointer") continue;
      }

      seen.add(el);
      results.push({ el, rect, clickable: true });
    }

    return results;
  }

  /**
   * 仅收集当前视口内的候选标注元素（绝不清空或改写外部已建立的 `uidRegistry` 索引）
   * @param {number} [maxBadges=80] 最大徽章数
   * @returns {Array<{ uid: string, rect: DOMRect }>} 临时标注坐标表
   */
  collectViewportAnnotationTargets(maxBadges = 80) {
    const searchRoots = collectSearchRoots(document, this.overlayHost);
    const candidates = querySelectorAllDeep(
      document,
      STANDARD_INTERACTIVE_SELECTOR,
      this.overlayHost,
      [],
      searchRoots
    );
    const items = [];
    for (const el of candidates) {
      if (items.length >= maxBadges) break;
      const vis = this.getVisibleRect(el);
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
      items.push({ uid: `v${items.length + 1}`, rect });
    }
    return items;
  }

  /**
   * 推断元素在无障碍语义视角下的紧凑角色名
   * @param {Element} el DOM 元素
   * @returns {string}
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
   * @param {Record<string, boolean>} [flags={}] 附加标记
   * @returns {Record<string, any>}
   */
  buildElementItem(el, rect, uid, flags = {}) {
    const ariaLabel = el.getAttribute("aria-label") || el.getAttribute("alt") || "";
    const text = readCleanText(el, 80);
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
      if (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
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
    if (typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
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
   * 采集当前页面/frame 完整交互快照（复用单次根节点列表，大幅减少重排开销）
   * @param {{ maxElements?: number, includeText?: boolean, viewportOnly?: boolean, compact?: boolean, prefix?: string }} [options] 采集配置
   * @returns {Record<string, any>}
   */
  takeSnapshot({
    maxElements = 180,
    includeText = true,
    viewportOnly = false,
    compact = false,
    prefix = "",
  } = {}) {
    this.uidRegistry.clear();
    this.resetMeasureCaches();

    const searchRoots = collectSearchRoots(document, this.overlayHost);
    const combinedSelector = `${STANDARD_INTERACTIVE_SELECTOR},[data-draggable='true'],[aria-grabbed],${DROP_TARGET_SELECTOR}`;
    const candidates = querySelectorAllDeep(document, combinedSelector, this.overlayHost, [], searchRoots);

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

    const pointerExtras = this.collectPointerClickableCandidates(
      seen,
      Math.min(40, Math.max(0, maxElements - elements.length)),
      viewportOnly,
      searchRoots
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

    const rawScrollables = this.findScrollableContainers(12, prefix, searchRoots);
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
      result.textExcerpt = extractVisibleTextWithoutReflow(document.body, this.overlayHost, 4000);
    }

    return result;
  }
}
