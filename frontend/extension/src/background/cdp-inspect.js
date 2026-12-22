/**
 * 页面长截图、Console/Network 观测读取与安全 JS 求值模块
 *
 * 职责说明：
 * 1. 通过 CDP `Page.captureScreenshot` 抓取超出视口的整页长截图。
 * 2. 提供按需开启/读取/清空/关闭页面 Console 日志与 Network 请求的查询接口。
 * 3. 支持单表达式与多语句 JS 求值，并通过安全递归序列化器兼容 BigInt、循环引用、Map/Set 与 DOM 节点摘要。
 */

import {
  attachedTabs,
  clearIdleDetachTimer,
  consoleBuffers,
  consoleEnabledTabs,
  detachDebugger,
  ensureDebugger,
  networkBuffers,
  networkEnabledTabs,
  pendingDialogs,
  resolveCdpFrameContextId,
  touchDebuggerActivity,
} from "./cdp-core.js";

/**
 * 使用 CDP `Page.captureScreenshot` 截取整页长图
 * @param {number} tabId 标签页 ID
 * @param {{ format?: "png" | "jpeg", quality?: number, autoDetach?: boolean }} [params={}] 截图参数
 * @returns {Promise<{ base64: string, mimeType: string }>} 截图结果
 */
export async function captureCdpFullPageScreenshot(tabId, params = {}) {
  const wasAttached = attachedTabs.has(tabId);
  const format = params.format === "png" ? "png" : "jpeg";
  const quality = Math.max(20, Math.min(100, params.quality ?? 85));

  await ensureDebugger(tabId, true);
  try {
    const cmdParams = {
      format,
      captureBeyondViewport: true,
      fromSurface: true,
    };
    if (format === "jpeg") {
      cmdParams.quality = quality;
    }
    const res = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", cmdParams);
    return {
      base64: res.data,
      mimeType: format === "png" ? "image/png" : "image/jpeg",
    };
  } finally {
    const shouldAutoDetach = params.autoDetach ?? true;
    if (
      !wasAttached &&
      shouldAutoDetach &&
      !pendingDialogs.has(tabId) &&
      !consoleEnabledTabs.has(tabId) &&
      !networkEnabledTabs.has(tabId)
    ) {
      await detachDebugger(tabId).catch(() => {});
    } else {
      touchDebuggerActivity(tabId);
    }
  }
}

/**
 * 启用、读取、清空或关闭标签页控制台日志采集
 * @param {number} tabId 标签页 ID
 * @param {{ action?: "enable" | "read" | "clear" | "disable", level?: string, limit?: number }} [params={}] 参数
 * @returns {Promise<Record<string, any>>}
 */
export async function handleConsoleTool(tabId, params = {}) {
  const op = params.action || "read";
  if (op === "enable") {
    clearIdleDetachTimer(tabId);
    await ensureDebugger(tabId, false);
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
    await chrome.debugger.sendCommand({ tabId }, "Log.enable").catch(() => {});
    consoleEnabledTabs.add(tabId);
    return {
      tabId,
      enabled: true,
      bufferedCount: consoleBuffers.get(tabId)?.length || 0,
    };
  }

  if (op === "clear") {
    consoleBuffers.set(tabId, []);
    return { tabId, cleared: true };
  }

  if (op === "disable") {
    consoleEnabledTabs.delete(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Log.disable").catch(() => {});
    await chrome.debugger.sendCommand({ tabId }, "Runtime.disable").catch(() => {});
    touchDebuggerActivity(tabId);
    return { tabId, enabled: false };
  }

  const all = consoleBuffers.get(tabId) || [];
  const level = params.level || "all";
  const filtered = level === "all" ? all : all.filter((item) => item.level === level);
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  return {
    tabId,
    enabled: consoleEnabledTabs.has(tabId),
    totalBuffered: all.length,
    returnedCount: Math.min(limit, filtered.length),
    entries: filtered.slice(-limit),
  };
}

/**
 * 启用、读取、清空或关闭标签页网络请求采集
 * @param {number} tabId 标签页 ID
 * @param {{ action?: "enable" | "read" | "clear" | "disable", urlIncludes?: string, failedOnly?: boolean, limit?: number }} [params={}] 参数
 * @returns {Promise<Record<string, any>>}
 */
export async function handleNetworkTool(tabId, params = {}) {
  const op = params.action || "read";
  if (op === "enable") {
    clearIdleDetachTimer(tabId);
    await ensureDebugger(tabId, false);
    await chrome.debugger.sendCommand({ tabId }, "Network.enable");
    networkEnabledTabs.add(tabId);
    return {
      tabId,
      enabled: true,
      bufferedCount: networkBuffers.get(tabId)?.list.length || 0,
    };
  }

  if (op === "clear") {
    networkBuffers.set(tabId, { list: [], byId: new Map() });
    return { tabId, cleared: true };
  }

  if (op === "disable") {
    networkEnabledTabs.delete(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Network.disable").catch(() => {});
    touchDebuggerActivity(tabId);
    return { tabId, enabled: false };
  }

  const all = networkBuffers.get(tabId)?.list || [];
  let filtered = all;
  if (params.urlIncludes) {
    filtered = filtered.filter((r) => r.url.includes(params.urlIncludes));
  }
  if (params.failedOnly) {
    filtered = filtered.filter((r) => r.failed);
  }
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  return {
    tabId,
    enabled: networkEnabledTabs.has(tabId),
    totalBuffered: all.length,
    returnedCount: Math.min(limit, filtered.length),
    requests: filtered.slice(-limit).map(({ requestId, ...rest }) => rest),
  };
}

/**
 * 注入目标页面 `MAIN` 世界执行的安全求值与递归序列化函数（同时供 `chrome.scripting` 与 CDP `Runtime.evaluate` 复用）
 * @param {string} code JS 表达式或多语句函数体
 * @param {boolean} shouldAwait 是否等待 Promise
 * @returns {Promise<{ ok: boolean, value?: any, error?: string }>}
 */
async function safeEvaluateInPage(code, shouldAwait) {
  const serializeValue = (val, seen = new WeakSet(), depth = 0) => {
    if (val === undefined || val === null) return null;
    const t = typeof val;
    if (t === "boolean" || t === "string") return val;
    if (t === "number") return Number.isFinite(val) ? val : String(val);
    if (t === "bigint") return `${val}n`;
    if (t === "symbol") return String(val);
    if (t === "function") return `[Function: ${val.name || "anonymous"}]`;
    if (depth >= 8) return "[MaxDepth]";

    if (typeof Node !== "undefined" && val instanceof Node) {
      if (val instanceof Element) {
        const idPart = val.id ? `#${val.id}` : "";
        const clsPart =
          typeof val.className === "string" && val.className.trim()
            ? `.${val.className.trim().split(/\s+/).slice(0, 2).join(".")}`
            : "";
        return `[Element <${val.tagName.toLowerCase()}${idPart}${clsPart}>]`;
      }
      return `[Node ${val.nodeName}]`;
    }

    if (val instanceof Date) return Number.isNaN(val.getTime()) ? "Invalid Date" : val.toISOString();
    if (val instanceof RegExp) return val.toString();
    if (val instanceof Error) return { name: val.name, message: val.message };

    if (seen.has(val)) return "[Circular]";
    seen.add(val);

    if (Array.isArray(val)) {
      return val.slice(0, 200).map((item) => serializeValue(item, seen, depth + 1));
    }
    if (ArrayBuffer.isView(val)) {
      return Array.from(val).slice(0, 200);
    }
    if (val instanceof Set) {
      return Array.from(val).slice(0, 200).map((item) => serializeValue(item, seen, depth + 1));
    }
    if (val instanceof Map) {
      const obj = {};
      let count = 0;
      for (const [k, v] of val.entries()) {
        if (count >= 100) break;
        obj[String(k)] = serializeValue(v, seen, depth + 1);
        count += 1;
      }
      return obj;
    }

    const out = {};
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length && i < 150; i += 1) {
      const k = keys[i];
      try {
        out[k] = serializeValue(val[k], seen, depth + 1);
      } catch (err) {
        out[k] = `[Unreadable: ${err?.message || "error"}]`;
      }
    }
    return out;
  };

  try {
    let fn;
    try {
      // 优先尝试作为表达式解析并直接返回求值结果；多语句代码块自动回退为函数体执行
      fn = new Function(`return (${code});`);
    } catch (syntaxErr) {
      if (syntaxErr instanceof SyntaxError) {
        fn = new Function(code);
      } else {
        throw syntaxErr;
      }
    }

    let val = fn();
    if (shouldAwait && val && typeof val.then === "function") {
      val = await val;
    }
    return { ok: true, value: serializeValue(val) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 在页面 MAIN 世界安全执行 JS 表达式或多语句代码块
 * 支持单表达式（隐式 return）、多语句函数体、`BigInt` / 循环引用 / Map / Set / DOM 节点摘要序列化
 * @param {number} tabId 标签页 ID
 * @param {number} frameId 目标 Frame ID
 * @param {{ expression: string, awaitPromise?: boolean, trusted?: boolean }} [params={}] 求值参数
 * @returns {Promise<Record<string, any>>}
 */
export async function handleEvaluateTool(tabId, frameId, params = {}) {
  const expr = String(params.expression || "").trim();
  if (!expr) {
    throw new Error("expression cannot be empty.");
  }
  const awaitPromise = params.awaitPromise ?? true;

  if (params.trusted) {
    await ensureDebugger(tabId, frameId > 0);
    const contextId = await resolveCdpFrameContextId(tabId, frameId);
    const wrappedExpr = `(${safeEvaluateInPage.toString()})(${JSON.stringify(expr)}, ${Boolean(awaitPromise)})`;
    const evalParams = {
      expression: wrappedExpr,
      awaitPromise: true,
      returnByValue: true,
    };
    if (typeof contextId === "number") {
      evalParams.contextId = contextId;
    }
    const res = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", evalParams);
    touchDebuggerActivity(tabId);
    if (res?.exceptionDetails) {
      const errText =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Evaluation failed";
      throw new Error(errText);
    }
    const payload = res?.result?.value;
    if (!payload || typeof payload !== "object") {
      throw new Error("Failed to evaluate trusted expression in target page.");
    }
    if (!payload.ok) {
      throw new Error(payload.error || "Evaluation failed");
    }
    return {
      tabId,
      frameId,
      trusted: true,
      value: payload.value,
      type: typeof payload.value,
    };
  }

  const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };

  let execResults;
  try {
    execResults = await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      args: [expr, awaitPromise],
      func: safeEvaluateInPage,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("world") || msg.includes("MAIN")) {
      execResults = await chrome.scripting.executeScript({
        target,
        args: [expr, awaitPromise],
        func: safeEvaluateInPage,
      });
    } else {
      throw err;
    }
  }

  const first = execResults?.[0]?.result;
  if (!first) {
    throw new Error("Failed to evaluate expression in target page.");
  }
  if (!first.ok) {
    throw new Error(first.error || "Evaluation failed");
  }
  return {
    tabId,
    frameId,
    trusted: false,
    value: first.value,
  };
}
