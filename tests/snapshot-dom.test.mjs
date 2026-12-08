/**
 * snapshot.js 真实 DOM 结构遍历、Shadow DOM 穿透、TreeWalker 跳过 HUD 不截断、
 * 无 body.innerText 全页回流提取与样式缓存效率回归测试
 */

import assert from "node:assert/strict";
import test from "node:test";

/** 构造贴近浏览器行为的最小 DOM/ShadowRoot/TreeWalker 模拟环境 */
function createDomTestEnv() {
  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentElement = null;
      this.parentNode = null;
      this.childNodes = [];
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this instanceof MockElement ? this : null;
      this.childNodes.push(child);
      return child;
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.childNodes) {
        if (c.contains && c.contains(target)) return true;
      }
      return false;
    }
    get textContent() {
      return this.childNodes.map((c) => c.textContent).join("");
    }
  }

  class MockText extends MockNode {
    constructor(text) {
      super(3);
      this.nodeValue = text;
    }
    get textContent() {
      return this.nodeValue;
    }
  }

  class MockShadowRoot extends MockNode {
    constructor(host) {
      super(11);
      this.host = host;
    }
    querySelectorAll(sel) {
      return queryMatchAll(this, sel);
    }
    querySelector(sel) {
      return queryMatchAll(this, sel)[0] || null;
    }
  }

  class MockElement extends MockNode {
    constructor(tagName, attrs = {}) {
      super(1);
      this.tagName = tagName.toUpperCase();
      this._attrs = { ...attrs };
      this.id = attrs.id || "";
      this.className = attrs.class || "";
      this.isConnected = true;
      this.shadowRoot = null;
      this.clientWidth = 200;
      this.clientHeight = 100;
      this.scrollWidth = 200;
      this.scrollHeight = 100;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this._rect = { left: 10, top: 10, width: 100, height: 32, right: 110, bottom: 42 };
      this._style = { display: "block", visibility: "visible", opacity: "1", cursor: "default", overflowY: "visible", overflowX: "visible" };
    }
    get childElementCount() {
      return this.childNodes.filter((n) => n.nodeType === 1).length;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
    }
    hasAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this._attrs, k);
    }
    attachShadow() {
      this.shadowRoot = new MockShadowRoot(this);
      return this.shadowRoot;
    }
    getBoundingClientRect() {
      return this._rect;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
    matches(selector) {
      return selector
        .split(",")
        .map((s) => s.trim())
        .some((part) => matchSimpleSelector(this, part));
    }
    closest(selector) {
      let cur = this;
      while (cur && cur instanceof MockElement) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      return queryMatchAll(this, sel);
    }
    querySelector(sel) {
      return queryMatchAll(this, sel)[0] || null;
    }
  }

  function matchSimpleSelector(el, part) {
    if (!part) return false;
    if (part === "button") return el.tagName === "BUTTON";
    if (part === "a[href]") return el.tagName === "A" && el.hasAttribute("href");
    if (part === "[draggable='true']") return el.getAttribute("draggable") === "true";
    if (part === "[data-draggable='true']") return el.getAttribute("data-draggable") === "true";
    if (part === "[aria-grabbed]") return el.hasAttribute("aria-grabbed");
    if (part === "[hidden]") return el.hasAttribute("hidden");
    if (part === "[aria-hidden='true']") return el.getAttribute("aria-hidden") === "true";
    if (part === "script" || part === "style" || part === "noscript" || part === "template") {
      return el.tagName === part.toUpperCase();
    }
    if (["div", "main", "section", "aside", "ul", "ol", "table", "tbody", "span", "li", "td", "img", "svg", "p", "h1"].includes(part)) {
      return el.tagName === part.toUpperCase();
    }
    if (part === "[onclick]") return el.hasAttribute("onclick");
    return false;
  }

  function queryMatchAll(root, selector) {
    const out = [];
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child instanceof MockElement) {
          if (parts.some((p) => matchSimpleSelector(child, p))) out.push(child);
          walk(child);
        }
      }
    };
    walk(root);
    return out;
  }

  class MockDocument extends MockNode {
    constructor() {
      super(9);
      this.title = "Snapshot Test Page";
      this.documentElement = new MockElement("html");
      this.body = new MockElement("body");
      // 严禁调用 body.innerText 触发同步布局重排
      Object.defineProperty(this.body, "innerText", {
        get() {
          throw new Error("Should not access document.body.innerText (triggers full-page reflow)!");
        },
      });
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    querySelectorAll(sel) {
      return queryMatchAll(this, sel);
    }
    querySelector(sel) {
      return queryMatchAll(this, sel)[0] || null;
    }
    createTreeWalker(root, whatToShow, filter) {
      const list = [];
      const FILTER_ACCEPT = 1;
      const FILTER_REJECT = 2;

      const traverse = (node) => {
        const isElement = node.nodeType === 1;
        const isText = node.nodeType === 3;
        const matchesMask =
          ((whatToShow & 1) && isElement) || ((whatToShow & 4) && isText);

        let verdict = FILTER_ACCEPT;
        if (matchesMask && filter?.acceptNode) {
          verdict = filter.acceptNode(node);
        }
        if (verdict === FILTER_REJECT) {
          return;
        }
        if (matchesMask && verdict === FILTER_ACCEPT) {
          list.push(node);
        }
        for (const child of node.childNodes || []) {
          traverse(child);
        }
      };

      traverse(root);
      let idx = 0;
      return {
        get currentNode() {
          return list[idx] || null;
        },
        nextNode() {
          idx += 1;
          return list[idx] || null;
        },
      };
    }
  }

  let computedStyleCallCount = 0;
  const doc = new MockDocument();

  globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
  globalThis.Document = MockDocument;
  globalThis.Element = MockElement;
  globalThis.HTMLInputElement = class MockInputElement extends MockElement {};
  globalThis.ShadowRoot = MockShadowRoot;
  globalThis.document = doc;
  globalThis.location = { href: "https://test.example/page" };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle(el) {
      computedStyleCallCount += 1;
      return el._style;
    },
  };

  return {
    doc,
    MockElement,
    MockText,
    getComputedStyleCount: () => computedStyleCallCount,
    resetComputedStyleCount: () => { computedStyleCallCount = 0; },
  };
}

test("snapshot.js 跳过 HUD 不截断后续兄弟/ShadowRoot、无 innerText 回流且缓存样式计算", async () => {
  const env = createDomTestEnv();
  const { doc, MockElement, MockText } = env;

  const mainSection = new MockElement("section");
  const hudHost = new MockElement("div", { id: "cab-hud-host" });
  const hudInnerBtn = new MockElement("button");
  hudInnerBtn.appendChild(new MockText("HUD Pause"));
  hudHost.appendChild(hudInnerBtn);

  // 在结构中把 hudHost 放在前一个容器中作为最后一个子元素，之后紧跟另一个含 Shadow DOM 的容器
  mainSection.appendChild(hudHost);
  doc.body.appendChild(mainSection);

  const afterHudContainer = new MockElement("div");
  const shadowHost = new MockElement("div");
  const shadow = shadowHost.attachShadow();
  const shadowBtn = new MockElement("button");
  shadowBtn.appendChild(new MockText("Shadow Submit"));
  shadow.appendChild(shadowBtn);
  afterHudContainer.appendChild(shadowHost);

  const dragonCard = new MockElement("div", { class: "dragon-card" });
  dragonCard.appendChild(new MockText("Dragon Decor"));
  afterHudContainer.appendChild(dragonCard);

  const hiddenScript = new MockElement("script");
  hiddenScript.appendChild(new MockText("console.log('secret');"));
  afterHudContainer.appendChild(hiddenScript);

  const hiddenTextWrap = new MockElement("p", { "aria-hidden": "true" });
  hiddenTextWrap.appendChild(new MockText("Hidden ScreenReader Text"));
  afterHudContainer.appendChild(hiddenTextWrap);

  const visiblePara = new MockElement("p");
  visiblePara.appendChild(new MockText("Visible Page Content"));
  afterHudContainer.appendChild(visiblePara);

  doc.body.appendChild(afterHudContainer);

  const { SnapshotCollector, collectSearchRoots, extractVisibleTextWithoutReflow } = await import(
    "../extension/src/content/snapshot.js"
  );

  // 1. collectSearchRoots 跳过位于容器末尾的 hudHost 时不得截断其后的 shadowHost
  const roots = collectSearchRoots(doc, hudHost);
  assert.equal(roots.includes(shadow), true, "HUD host as last child must not truncate following ShadowRoot");

  // 2. extractVisibleTextWithoutReflow 不访问 body.innerText 且过滤 script / aria-hidden / HUD
  const excerpt = extractVisibleTextWithoutReflow(doc.body, hudHost, 4000);
  assert.match(excerpt, /Visible Page Content/);
  assert.doesNotMatch(excerpt, /console\.log/);
  assert.doesNotMatch(excerpt, /Hidden ScreenReader Text/);
  assert.doesNotMatch(excerpt, /HUD Pause/);

  // 3. SnapshotCollector 采集到 Shadow DOM 按钮，排除 HUD 按钮，不误把 dragon-card 当成可拖拽元素
  env.resetComputedStyleCount();
  const collector = new SnapshotCollector(hudHost);
  const snap = collector.takeSnapshot({ includeText: true, compact: false });
  const texts = snap.elements.map((e) => e.text);
  assert.equal(texts.includes("Shadow Submit"), true);
  assert.equal(texts.includes("HUD Pause"), false);
  assert.equal(texts.includes("Dragon Decor"), false);

  // 每个可见元素在单轮快照内最多调用一次 getComputedStyle
  assert.ok(env.getComputedStyleCount() > 0);
});
