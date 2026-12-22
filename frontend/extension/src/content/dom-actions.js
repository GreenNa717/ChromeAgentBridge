/**
 * 页面 DOM 动作执行引擎主控模块
 *
 * 职责说明：
 * 1. 注册并分发点击、双击、悬停、拖拽、表单填充、复选框、按键、滚动、等待、文本读取与 iframe 偏移计算。
 * 2. 将底层合成事件与拖拽流程拆至 `dom-events.js` / `dom-drag.js`，并在元素侧对 `aria-label`/`title`/`data-testid`/文本全面检测高风险操作。
 */

import { matchSensitiveText } from "../../../../shared/guard-rules.js";
import { querySelectorDeep } from "./snapshot.js";
import {
  buildKeyInit,
  buttonNameToCode,
  dispatchClickSequence,
  ensureInViewport,
  handleAnchorFallback,
  makeMouseEventInit,
  makePointerEventInit,
  parseModifiers,
  setNativeValue,
  sleep,
} from "./dom-events.js";
import { executeDragInteraction, resolveDragEndpoints } from "./dom-drag.js";

/**
 * 页面 DOM 动作执行器类
 */
export class DomActionExecutor {
  /**
   * 构造执行器并注册内置动作处理器
   * @param {import("./hud.js").HudOverlayController} hud HUD 控制器
   * @param {import("./snapshot.js").SnapshotCollector} snapshot 快照采集器
   */
  constructor(hud, snapshot) {
    /** HUD 控制器 */
    this.hud = hud;
    /** 快照采集器 */
    this.snapshot = snapshot;
    /** 批处理静音加速模式 */
    this.inBatchMode = false;
    /** 动作处理映射表 */
    this.handlers = {};

    this.registerBuiltinHandlers();
  }

  /** 切换批处理模式 */
  setBatchMode(active) {
    this.inBatchMode = Boolean(active);
  }

  /** 注册动作处理器 */
  registerAction(name, fn) {
    this.handlers[name] = fn;
  }

  /** 执行指定 DOM 动作 */
  async execute(action, params = {}) {
    const handler = this.handlers[action];
    if (!handler) {
      throw new Error(`Unsupported DOM action: ${action}`);
    }
    return handler(params);
  }

  /** 将目标滚入视口并高亮移动虚拟光标 */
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
   * 校验目标元素（及其所在按钮祖先）的可见文本与无障碍/测试属性是否命中高风险敏感规则
   * @param {Element} el 目标元素
   */
  assertNotSensitiveElement(el) {
    if (!el) return;
    const interactiveAncestor = el.closest?.("button, a[href], [role='button'], [role='link']") || null;
    const targets = interactiveAncestor && interactiveAncestor !== el ? [el, interactiveAncestor] : [el];
    const parts = [];
    for (const node of targets) {
      parts.push(
        this.snapshot.getElementLabel(node),
        node.getAttribute?.("aria-label") || "",
        node.getAttribute?.("title") || "",
        node.getAttribute?.("alt") || "",
        node.getAttribute?.("data-testid") || "",
        node.getAttribute?.("name") || "",
        typeof node.value === "string" ? node.value : ""
      );
    }
    const matched = matchSensitiveText(parts.join(" "));
    if (matched) {
      throw new Error(`__SENSITIVE_MATCH__:${matched}`);
    }
  }

  /** 解析点击/悬停目标及视口中心坐标 */
  async resolveClickPoint(params) {
    const checkSensitive = Boolean(params.__checkSensitive) || Array.isArray(params.__sensitiveKeywords);
    if (params.uid || params.selector) {
      const el = this.snapshot.resolveTarget(params);
      if (checkSensitive) {
        this.assertNotSensitiveElement(el);
      }
      const label = params.label || this.snapshot.getElementLabel(el);
      const badgePrefix = params.hover
        ? "HOVER"
        : params.doubleClick || params.clickCount === 2
          ? "DBLCLICK"
          : "CLICK";
      const { cx, cy } = await this.focusAndHighlight(
        el,
        `${badgePrefix} · ${label}`,
        params.offsetX || 0,
        params.offsetY || 0
      );
      return { el, cx, cy, label };
    }
    if (typeof params.x === "number" && typeof params.y === "number") {
      const cx = params.x;
      const cy = params.y;
      const el = document.elementFromPoint(cx, cy) || document.body;
      if (el && checkSensitive) {
        this.assertNotSensitiveElement(el);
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

  /** 注册内置 DOM 动作处理器 */
  registerBuiltinHandlers() {
    this.registerAction("snapshot", (params) => this.snapshot.takeSnapshot(params));

    this.registerAction("get_rect", (params) => {
      let rect;
      if (params.uid || params.selector) {
        rect = ensureInViewport(this.snapshot.resolveTarget(params));
      } else if (params.clip) {
        rect = params.clip;
      } else {
        throw new Error("Provide uid, selector, or clip.");
      }
      const pad = typeof params.padding === "number" ? params.padding : 8;
      const left = Math.max(0, Math.floor((rect.left ?? rect.x) - pad));
      const top = Math.max(0, Math.floor((rect.top ?? rect.y) - pad));
      const right = Math.min(window.innerWidth, Math.ceil((rect.left ?? rect.x) + rect.width + pad));
      const bottom = Math.min(window.innerHeight, Math.ceil((rect.top ?? rect.y) + rect.height + pad));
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
      const maxBadges = Math.max(10, Math.min(120, params.maxBadges ?? 80));
      let items = [];
      let ephemeral = false;

      if (this.snapshot.uidRegistry.size > 0) {
        for (const [uid, el] of this.snapshot.uidRegistry.entries()) {
          if (items.length >= maxBadges) break;
          if (!uid.startsWith("e") || !el || !el.isConnected) continue;
          const vis = this.snapshot.getVisibleRect(el);
          if (!vis) continue;
          const { rect } = vis;
          if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
            continue;
          }
          items.push({ uid, rect });
        }
      } else {
        // 尚未运行 browser_snapshot 时仅做临时视口标注，绝不悄悄覆写 uidRegistry
        ephemeral = true;
        items = this.snapshot.collectViewportAnnotationTargets(maxBadges);
      }
      await this.hud.showAnnotations(items);
      return { annotated: true, ephemeral, count: items.length };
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
        if (i < count) await sleep(8);
      }

      if (isDbl && buttonInfo.code === 0) {
        el.dispatchEvent(
          new MouseEvent("dblclick", makeMouseEventInit(cx, cy, { button: 0, buttons: 0, detail: 2, ...modFlags }))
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
      el.dispatchEvent(new PointerEvent("pointerenter", { ...makePointerEventInit(cx, cy), bubbles: false }));
      el.dispatchEvent(new MouseEvent("mouseenter", { ...makeMouseEventInit(cx, cy), bubbles: false }));
      el.dispatchEvent(new PointerEvent("pointermove", makePointerEventInit(cx, cy)));
      el.dispatchEvent(new MouseEvent("mousemove", makeMouseEventInit(cx, cy)));
      return { hovered: true, label, tag: el.tagName.toLowerCase(), clientX: Math.round(cx * 100) / 100, clientY: Math.round(cy * 100) / 100 };
    });

    this.registerAction("prepare_drag", (params) => {
      const { sourceEl, targetEl, sx, sy, tx, ty } = resolveDragEndpoints(this.snapshot, this.hud, params);
      this.hud.moveCursorTo(sx, sy, `DRAG · ${params.label || this.snapshot.getElementLabel(sourceEl)}`);
      return {
        sx,
        sy,
        tx,
        ty,
        sourceLabel: this.snapshot.getElementLabel(sourceEl),
        targetLabel: this.snapshot.getElementLabel(targetEl),
      };
    });

    this.registerAction("drag", (params) => executeDragInteraction(this.snapshot, this.hud, params));

    this.registerAction("fill", async (params) => {
      const el = this.snapshot.resolveTarget(params);
      const label = params.label || this.snapshot.getElementLabel(el);
      await this.focusAndHighlight(el, `FILL · ${label}`);
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      const existing = el.isContentEditable ? el.textContent || "" : el.value || "";
      const nextVal = params.clear === false ? `${existing}${params.text}` : params.text;
      setNativeValue(el, nextVal);

      if (params.pressEnter) {
        const enterInit = buildKeyInit("Enter", {});
        el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
        el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
        el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
        if (el.form && typeof el.form.requestSubmit === "function") el.form.requestSubmit();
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
        for (const opt of options) opt.selected = false;
      }

      const selectedItems = [];
      for (const target of targetList) {
        const match = options.find((opt) =>
          target.type === "value" ? opt.value === target.v : opt.text.trim() === target.v || opt.text.includes(target.v)
        );
        if (!match) throw new Error(`Option not found (${target.v}).`);
        match.selected = true;
        if (!el.multiple) el.value = match.value;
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
        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) return Boolean(el.checked);
        if (el.hasAttribute("aria-checked")) return el.getAttribute("aria-checked") === "true";
        throw new Error(`Element <${el.tagName.toLowerCase()}> is not a checkbox, radio, or ARIA checkable control.`);
      };

      const current = getCurrentChecked();
      const { cx, cy } = await this.focusAndHighlight(el, `${targetChecked ? "CHECK" : "UNCHECK"} · ${label}`);
      if (current === targetChecked) return { checked: current, changed: false, label };
      if (el instanceof HTMLInputElement && el.type === "radio" && !targetChecked) {
        throw new Error("Radio buttons cannot be unchecked directly; select another radio option instead.");
      }

      dispatchClickSequence(el, cx, cy, 1, buttonNameToCode("left"), {});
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
        params.uid || params.selector ? this.snapshot.resolveTarget(params) : document.activeElement || document.body;
      if (el && typeof el.focus === "function") el.focus({ preventScroll: true });
      const modFlags = parseModifiers(params.modifiers);
      const modPrefix = params.modifiers?.length ? `${params.modifiers.join("+")}+` : "";
      this.hud.highlightElement(el, `KEY · ${modPrefix}${params.key}`, 1200);

      const keyInit = buildKeyInit(params.key, modFlags);
      const kd = new KeyboardEvent("keydown", keyInit);
      el.dispatchEvent(kd);

      if (!kd.defaultPrevented && (modFlags.ctrlKey || modFlags.metaKey) && String(params.key).toLowerCase() === "a") {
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

      if (params.key.length === 1 || params.key === "Enter") el.dispatchEvent(new KeyboardEvent("keypress", keyInit));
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
        const containerEl = this.snapshot.resolveTarget({ uid: params.containerUid, selector: params.containerSelector });
        ensureInViewport(containerEl);
        this.hud.highlightElement(containerEl, `SCROLL · ${direction} ${amount}px`, 1200);
        if (direction === "top") containerEl.scrollTo({ top: 0, behavior: "instant" });
        else if (direction === "bottom") containerEl.scrollTo({ top: containerEl.scrollHeight, behavior: "instant" });
        else if (direction === "up") containerEl.scrollBy({ top: -amount, behavior: "instant" });
        else if (direction === "left") containerEl.scrollBy({ left: -amount, behavior: "instant" });
        else if (direction === "right") containerEl.scrollBy({ left: amount, behavior: "instant" });
        else containerEl.scrollBy({ top: amount, behavior: "instant" });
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
        await this.focusAndHighlight(this.snapshot.resolveTarget(params), `SCROLL · ${params.label || ""}`);
      } else {
        if (direction === "top") window.scrollTo({ top: 0, behavior: "instant" });
        else if (direction === "bottom") window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
        else if (direction === "up") window.scrollBy({ top: -amount, behavior: "instant" });
        else if (direction === "left") window.scrollBy({ left: -amount, behavior: "instant" });
        else if (direction === "right") window.scrollBy({ left: amount, behavior: "instant" });
        else window.scrollBy({ top: amount, behavior: "instant" });
      }
      return {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        scrollHeight: document.documentElement.scrollHeight,
      };
    });

    this.registerAction("wait", async (params) => {
      const timeoutMs = params.ms ?? 8000;
      if (!params.text && !params.selector && !params.urlIncludes) {
        await sleep(timeoutMs);
        return { waitedMs: timeoutMs, url: location.href };
      }

      const waitHidden = Boolean(params.hidden);
      const checkMatch = () => {
        if (params.urlIncludes) {
          const hitUrl = location.href.includes(params.urlIncludes);
          return (waitHidden ? !hitUrl : hitUrl)
            ? { matched: "urlIncludes", urlIncludes: params.urlIncludes, hidden: waitHidden, url: location.href }
            : null;
        }
        if (params.selector) {
          const matchedEl = querySelectorDeep(params.selector, this.snapshot.overlayHost);
          const visibleExists = Boolean(matchedEl && this.snapshot.getVisibleRect(matchedEl));
          return (waitHidden ? !visibleExists : Boolean(matchedEl))
            ? { matched: "selector", selector: params.selector, hidden: waitHidden, url: location.href }
            : null;
        }
        if (params.text) {
          const hasText = (document.body?.innerText || "").includes(params.text);
          return (waitHidden ? !hasText : hasText)
            ? { matched: "text", text: params.text, hidden: waitHidden, url: location.href }
            : null;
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
          if (throttleTimer) clearTimeout(throttleTimer);
          if (observer) observer.disconnect();
          if (fallbackTimer) clearInterval(fallbackTimer);
          if (deadlineTimer) clearTimeout(deadlineTimer);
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
            observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
          }
        }
        fallbackTimer = setInterval(tryResolve, 60);
        deadlineTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(`Timed out waiting for ${waitHidden ? "disappearance of " : ""}${params.selector || params.text || params.urlIncludes}`));
        }, timeoutMs);
      });
    });

    this.registerAction("get_text", (params) => {
      const target = params.selector ? querySelectorDeep(params.selector, this.snapshot.overlayHost) : document.body;
      if (!target) throw new Error(`No element matched selector: ${params.selector}`);
      return {
        title: document.title,
        url: location.href,
        text: (target.innerText || target.textContent || "").trim().slice(0, params.maxLength ?? 12000),
      };
    });

    this.registerAction("search_text", (params) => {
      const query = String(params.query || "");
      if (!query) return { matched: false };
      const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
      const hay = params.caseSensitive ? bodyText : bodyText.toLowerCase();
      const idx = hay.indexOf(params.caseSensitive ? query : query.toLowerCase());
      if (idx === -1) return { matched: false };
      return {
        matched: true,
        snippet: bodyText.slice(Math.max(0, idx - 60), Math.min(bodyText.length, idx + query.length + 100)),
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
        await this.focusAndHighlight(this.snapshot.resolveTarget(params), params.message || "TARGET");
      }
      return { ok: true, state: params.state, message: params.message };
    });

    this.registerAction("test_hud", () => {
      const target = document.querySelector("a, button, input") || document.body;
      if (target) {
        const rect = this.hud.highlightElement(target, "TEST · 停靠栏与虚拟光标正常", 2000);
        if (rect) this.hud.moveCursorTo(rect.left + rect.width / 2, rect.top + rect.height / 2, "TEST · 定位正常");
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
      const token = `cab_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      el.setAttribute("data-bab-file-id", token);
      return { token, label, multiple: Boolean(el.multiple), accept: el.accept || "" };
    });

    this.registerAction("clear_file_input_tag", (params) => {
      if (!params.token) return { ok: true };
      const el = document.querySelector(`[data-bab-file-id="${params.token}"]`);
      if (el) {
        el.removeAttribute("data-bab-file-id");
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
      for (const frame of document.querySelectorAll("iframe, frame")) {
        try {
          const cwHref = frame.contentWindow?.location?.href;
          if (cwHref && normTarget && stripHash(cwHref) === normTarget) {
            const rect = frame.getBoundingClientRect();
            return { x: Math.round(rect.left), y: Math.round(rect.top) };
          }
        } catch {
          // 跨域回退至 src 属性比对
        }
        const rawSrc = frame.getAttribute("src") || frame.src || "";
        let resolvedSrc = rawSrc;
        try {
          if (rawSrc) resolvedSrc = new URL(rawSrc, location.href).href;
        } catch {
          // 忽略非法 URL
        }
        const normSrc = stripHash(resolvedSrc);
        if (normTarget && normSrc && (normSrc === normTarget || normTarget.startsWith(normSrc) || normSrc.startsWith(normTarget))) {
          const rect = frame.getBoundingClientRect();
          return { x: Math.round(rect.left), y: Math.round(rect.top) };
        }
      }
      return { x: 0, y: 0 };
    });
  }
}
