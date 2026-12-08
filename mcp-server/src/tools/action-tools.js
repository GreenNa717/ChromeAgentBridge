/**
 * 页面交互与批处理类 MCP 工具模块
 * 包含：chrome_click、chrome_double_click、chrome_hover、chrome_drag、chrome_fill、
 *      chrome_set_input_files、chrome_select_option、chrome_press_key、chrome_scroll、chrome_wait、chrome_batch。
 */

import { z } from "zod";
import { browserSchemaField, withToolErrorHandling } from "./registry.js";

/** 通用组合修饰键枚举定义 */
const modifierEnum = z.enum(["ctrl", "shift", "alt", "meta"]);

/**
 * 校验点击类参数必须至少提供 uid、selector 或成对的 (x, y) 坐标
 * @param {Record<string, any>} params 工具入参
 */
function assertClickTargetProvided(params) {
  if (!params.uid && !params.selector && (params.x === undefined || params.y === undefined)) {
    throw new Error("Provide uid, selector, or both x and y coordinates.");
  }
}

/**
 * 注册页面交互控制与批处理执行类工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerActionTools(server, hub) {
  server.tool(
    "chrome_click",
    "Move the HUD cursor to an element or (x, y) viewport coordinates, highlight it, and click with real clientX/clientY coordinates. Supports doubleClick, right/middle button, modifiers, iframes, and optional trusted CDP mode.",
    {
      uid: z.string().optional().describe("Element uid from chrome_snapshot (e.g. e12 or f2_e3)"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z.number().optional().describe("Viewport X coordinate (useful for Canvas or exact points)"),
      y: z.number().optional().describe("Viewport Y coordinate (useful for Canvas or exact points)"),
      offsetX: z.number().optional().describe("Horizontal pixel offset from element center"),
      offsetY: z.number().optional().describe("Vertical pixel offset from element center"),
      doubleClick: z.boolean().optional().describe("Dispatch a double click sequence (detail=1 -> detail=2 -> dblclick)"),
      clickCount: z.number().int().min(1).max(3).optional().describe("Number of clicks (1, 2, or 3)"),
      button: z.enum(["left", "middle", "right"]).optional().describe("Mouse button (default left)"),
      modifiers: z.array(modifierEnum).optional().describe("Optional modifier keys held during click"),
      trusted: z.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent for isTrusted=true (shows Chrome debugging bar while attached)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    (params) =>
      withToolErrorHandling(async () => {
        assertClickTargetProvided(params);
        return hub.callExtension("click", params);
      })
  );

  server.tool(
    "chrome_double_click",
    "Double-click an element or (x, y) viewport coordinates (dispatches detail=1, detail=2, and dblclick).",
    {
      uid: z.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z.number().optional().describe("Viewport X coordinate"),
      y: z.number().optional().describe("Viewport Y coordinate"),
      offsetX: z.number().optional().describe("Horizontal offset from element center"),
      offsetY: z.number().optional().describe("Vertical offset from element center"),
      modifiers: z.array(modifierEnum).optional().describe("Optional modifier keys"),
      trusted: z.boolean().optional().describe("Use chrome.debugger CDP input for isTrusted=true"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    (params) =>
      withToolErrorHandling(async () => {
        assertClickTargetProvided(params);
        return hub.callExtension("double_click", { ...params, doubleClick: true, clickCount: 2 });
      })
  );

  server.tool(
    "chrome_hover",
    "Move the virtual cursor over an element or (x, y) viewport coordinates and dispatch hover events (pointerover/mouseover/pointerenter/mousemove) to reveal dropdowns or tooltips.",
    {
      uid: z.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z.number().optional().describe("Viewport X coordinate"),
      y: z.number().optional().describe("Viewport Y coordinate"),
      offsetX: z.number().optional().describe("Horizontal offset from element center"),
      offsetY: z.number().optional().describe("Vertical offset from element center"),
      trusted: z.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent mouseMoved for isTrusted=true"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    (params) =>
      withToolErrorHandling(async () => {
        assertClickTargetProvided(params);
        return hub.callExtension("hover", params);
      })
  );

  server.tool(
    "chrome_drag",
    "Press mouse down at source, smoothly interpolate pointermove/mousemove (and HTML5 drag events) across multiple steps, and release at target.",
    {
      fromUid: z.string().optional().describe("Source element uid from chrome_snapshot"),
      fromSelector: z.string().optional().describe("Source CSS selector"),
      fromX: z.number().optional().describe("Source viewport X coordinate"),
      fromY: z.number().optional().describe("Source viewport Y coordinate"),
      fromOffsetX: z.number().optional().describe("Horizontal offset from source center"),
      fromOffsetY: z.number().optional().describe("Vertical offset from source center"),
      toUid: z.string().optional().describe("Destination element uid from chrome_snapshot"),
      toSelector: z.string().optional().describe("Destination CSS selector"),
      toX: z.number().optional().describe("Destination viewport X coordinate"),
      toY: z.number().optional().describe("Destination viewport Y coordinate"),
      toOffsetX: z.number().optional().describe("Horizontal offset from destination center"),
      toOffsetY: z.number().optional().describe("Vertical offset from destination center"),
      offsetX: z.number().optional().describe("Relative X delta from source point (if toUid/toX omitted)"),
      offsetY: z.number().optional().describe("Relative Y delta from source point (if toUid/toX omitted)"),
      steps: z.number().int().min(2).max(60).optional().describe("Number of interpolated move steps (default 10)"),
      durationMs: z.number().int().min(40).max(3000).optional().describe("Total drag duration in ms (default 140)"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when dragging inside an iframe"),
      trusted: z.boolean().optional().describe("Use chrome.debugger CDP mouse events for isTrusted=true"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    (params) => withToolErrorHandling(() => hub.callExtension("drag", params))
  );

  server.tool(
    "chrome_fill",
    "Visually highlight an input/textarea/contenteditable element and type text into it (works with React/Vue inputs).",
    {
      text: z.string().describe("Text value to enter"),
      uid: z.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      clear: z.boolean().optional().describe("Clear existing value before typing (default true)"),
      pressEnter: z.boolean().optional().describe("Dispatch Enter key after typing (default false)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    ({ text, uid, selector, frameId, clear, pressEnter, tabId, label, browser }) =>
      withToolErrorHandling(async () => {
        if (!uid && !selector) {
          throw new Error("Provide either uid or selector.");
        }
        return hub.callExtension("fill", {
          text,
          uid,
          selector,
          frameId,
          clear: clear ?? true,
          pressEnter: pressEnter ?? false,
          tabId,
          label,
          browser,
        });
      })
  );

  server.tool(
    "chrome_set_input_files",
    "Assign one or more local file paths directly to an <input type='file'> element via CDP without opening a native OS file picker.",
    {
      files: z.array(z.string().min(1)).min(1).describe("Absolute local file paths to attach"),
      uid: z.string().optional().describe("File input uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector for the <input type='file'> element"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    ({ files, uid, selector, frameId, tabId, label, browser }) =>
      withToolErrorHandling(async () => {
        if (!uid && !selector) {
          throw new Error("Provide either uid or selector.");
        }
        return hub.callExtension("set_input_files", { files, uid, selector, frameId, tabId, label, browser });
      })
  );

  server.tool(
    "chrome_select_option",
    "Select one or multiple options in a <select> dropdown by value/text (or values/texts arrays for <select multiple>).",
    {
      uid: z.string().optional().describe("Select element uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      value: z.string().optional().describe("Single option value attribute"),
      text: z.string().optional().describe("Single option visible text"),
      values: z.array(z.string()).optional().describe("Multiple option values (for <select multiple>)"),
      texts: z.array(z.string()).optional().describe("Multiple option visible texts (for <select multiple>)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ uid, selector, frameId, value, text, values, texts, tabId, browser }) =>
      withToolErrorHandling(async () => {
        if (!uid && !selector) throw new Error("Provide either uid or selector.");
        if (
          value === undefined &&
          text === undefined &&
          (!Array.isArray(values) || values.length === 0) &&
          (!Array.isArray(texts) || texts.length === 0)
        ) {
          throw new Error("Provide value, text, values, or texts.");
        }
        return hub.callExtension("select_option", { uid, selector, frameId, value, text, values, texts, tabId, browser });
      })
  );

  server.tool(
    "chrome_check",
    "Idempotently set a checkbox, switch, or radio control to checked or unchecked (clicks only when current state differs).",
    {
      checked: z.boolean().describe("Desired checked state (true = checked, false = unchecked)"),
      uid: z.string().optional().describe("Control uid from chrome_snapshot"),
      selector: z.string().optional().describe("CSS selector fallback"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      label: z.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField,
    },
    ({ checked, uid, selector, frameId, tabId, label, browser }) =>
      withToolErrorHandling(async () => {
        if (!uid && !selector) throw new Error("Provide either uid or selector.");
        return hub.callExtension("check", { checked, uid, selector, frameId, tabId, label, browser });
      })
  );

  server.tool(
    "chrome_press_key",
    "Dispatch a keyboard key press (with optional modifier keys like ctrl/shift/alt/meta) on an element or document.activeElement.",
    {
      key: z.string().describe("Key name, e.g. Enter, Escape, Tab, ArrowDown, a, c, v"),
      modifiers: z.array(modifierEnum).optional().describe("Modifier keys held during key press, e.g. ['ctrl'] or ['ctrl', 'shift']"),
      uid: z.string().optional().describe("Optional target element uid"),
      selector: z.string().optional().describe("Optional target CSS selector"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      trusted: z.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchKeyEvent for isTrusted=true"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ key, modifiers, uid, selector, frameId, trusted, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("press_key", { key, modifiers, uid, selector, frameId, trusted, tabId, browser })
      )
  );

  server.tool(
    "chrome_scroll",
    "Scroll the page, scroll an element into view, or scroll a specific overflow container by pixels (using containerUid or containerSelector).",
    {
      direction: z.enum(["down", "up", "top", "bottom", "left", "right"]).optional().describe("Scroll direction (default down)"),
      amount: z.number().int().min(20).max(10000).optional().describe("Pixels to scroll for up/down/left/right (default 600)"),
      containerUid: z.string().optional().describe("Scrollable container uid from chrome_snapshot (e.g. s1 or e5)"),
      containerSelector: z.string().optional().describe("CSS selector for an internal scrollable container"),
      uid: z.string().optional().describe("Scroll a specific target element uid into view"),
      selector: z.string().optional().describe("Scroll a specific CSS selector into view"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when scrolling inside an iframe"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    (params) =>
      withToolErrorHandling(() =>
        hub.callExtension("scroll", {
          direction: params.direction ?? "down",
          amount: params.amount ?? 600,
          containerUid: params.containerUid,
          containerSelector: params.containerSelector,
          uid: params.uid,
          selector: params.selector,
          frameId: params.frameId,
          tabId: params.tabId,
          browser: params.browser,
        })
      )
  );

  server.tool(
    "chrome_wait",
    "Wait for text, a CSS selector, or URL substring to appear (or disappear when hidden=true), or wait a fixed duration.",
    {
      text: z.string().optional().describe("Wait until visible page text includes (or lacks when hidden=true) this substring"),
      selector: z.string().optional().describe("Wait until this CSS selector exists (or disappears when hidden=true) in the DOM"),
      urlIncludes: z.string().optional().describe("Wait until location.href includes this substring"),
      hidden: z.boolean().optional().describe("When true, wait until the specified selector or text is no longer present (default false)"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when waiting inside an iframe"),
      ms: z.number().int().min(100).max(30000).optional().describe("Timeout or fixed sleep in milliseconds (default 8000 if condition given, else 1000)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ text, selector, urlIncludes, hidden, frameId, ms, tabId, browser }) =>
      withToolErrorHandling(() => {
        const hasCondition = Boolean(text || selector || urlIncludes);
        const timeoutMs = ms ?? (hasCondition ? 8000 : 1000);
        return hub.callExtension(
          "wait",
          { text, selector, urlIncludes, hidden: hidden ?? false, frameId, ms: timeoutMs, tabId, browser },
          timeoutMs + 5000
        );
      })
  );

  server.tool(
    "chrome_batch",
    "Execute a sequence of browser actions (click, double_click, hover, drag, fill, set_input_files, dialog, press_key, scroll, wait, navigate, reload_tab, history, snapshot, evaluate, set_status) in a single MCP round-trip to minimize latency.",
    {
      actions: z
        .array(
          z.object({
            action: z.enum([
              "navigate",
              "reload_tab",
              "history",
              "click",
              "double_click",
              "hover",
              "drag",
              "fill",
              "set_input_files",
              "dialog",
              "select_option",
              "check",
              "press_key",
              "scroll",
              "wait",
              "snapshot",
              "get_text",
              "evaluate",
              "set_status",
            ]),
            params: z.record(z.any()).optional(),
          })
        )
        .min(1)
        .max(30)
        .describe("Ordered list of actions to execute sequentially"),
      tabId: z.number().int().optional().describe("Default tabId applied to steps that omit tabId"),
      stopOnError: z.boolean().optional().describe("Stop immediately on first step error (default true)"),
      browser: browserSchemaField,
    },
    ({ actions, tabId, stopOnError, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("batch", { actions, tabId, stopOnError: stopOnError ?? true, browser }, 60000)
      )
  );
}
