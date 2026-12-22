/**
 * 浏览器内核识别、实例 ID 生成与运行时能力探测模块
 *
 * 职责说明：
 * 1. 自动识别当前宿主浏览器品牌与版本号（Chrome / Microsoft Edge / Brave / Opera / Vivaldi / Firefox）。
 * 2. 为每个浏览器配置档维护稳定的持久化 `instanceId`，防止同浏览器重连冲突、同时允许多浏览器并发在线。
 * 3. 探测 `chrome.debugger`、`chrome.tabGroups`、`chrome.scripting` 与 `chrome.webNavigation` 可用性，供后端与降级路径判断。
 */

const INSTANCE_ID_KEY = "bridgeInstanceId";

/** @type {Record<string, any> | null} */
let cachedBrowserInfo = null;

/**
 * 解析 User-Agent 与浏览器特征对象识别宿主浏览器名称与版本
 * @param {Navigator} [runtime] 当前浏览器或测试时注入的 Navigator
 * @returns {Promise<{ browser: string, browserName: string, version: string }>}
 */
export async function detectBrowserBrand(runtime = globalThis.navigator) {
  const ua = runtime?.userAgent || "";
  // Edge 同时带 Chromium 标识。UA 被精简时仍可用低熵 Client Hints 识别品牌。
  const edgMatch = /\b(?:Edg|Edge)\/([\d.]+)/i.exec(ua);
  const edge = runtime?.userAgentData?.brands?.find((item) => /^Microsoft Edge$/i.test(item.brand));
  if (edgMatch || edge) {
    return { browser: "edge", browserName: "Microsoft Edge", version: edgMatch?.[1] || edge.version || "" };
  }

  const oprMatch = /\b(?:OPR|Opera)\/([\d.]+)/.exec(ua);
  if (oprMatch) {
    return { browser: "opera", browserName: "Opera", version: oprMatch[1] };
  }

  const vivaldiMatch = /\bVivaldi\/([\d.]+)/.exec(ua);
  if (vivaldiMatch) {
    return { browser: "vivaldi", browserName: "Vivaldi", version: vivaldiMatch[1] };
  }

  const ffMatch = /\bFirefox\/([\d.]+)/.exec(ua);
  if (ffMatch || (typeof browser !== "undefined" && !globalThis.chrome?.debugger)) {
    return { browser: "firefox", browserName: "Mozilla Firefox", version: ffMatch?.[1] || "" };
  }

  try {
    if (typeof runtime?.brave?.isBrave === "function") {
      const isBrave = await runtime.brave.isBrave();
      if (isBrave) {
        const chMatch = /\bChrome\/([\d.]+)/.exec(ua);
        return { browser: "brave", browserName: "Brave", version: chMatch?.[1] || "" };
      }
    }
  } catch {
    // 忽略 Brave 特性探测异常
  }

  const chromeMatch = /\bChrome\/([\d.]+)/.exec(ua);
  if (chromeMatch) {
    return { browser: "chrome", browserName: "Google Chrome", version: chromeMatch[1] };
  }

  return { browser: "chromium", browserName: "Chromium Browser", version: "" };
}

/**
 * 读取或创建当前扩展实例的唯一 ID（持久化于 `chrome.storage.local`）
 * @returns {Promise<string>}
 */
async function getOrCreateInstanceId() {
  try {
    const stored = await chrome.storage.local.get([INSTANCE_ID_KEY]);
    if (typeof stored[INSTANCE_ID_KEY] === "string" && stored[INSTANCE_ID_KEY]) {
      return stored[INSTANCE_ID_KEY];
    }
    const nextId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inst_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    await chrome.storage.local.set({ [INSTANCE_ID_KEY]: nextId });
    return nextId;
  } catch {
    return `inst_${Date.now()}`;
  }
}

/**
 * 获取当前运行浏览器的完整识别信息与 API 能力矩阵
 * @returns {Promise<Record<string, any>>}
 */
export async function getBrowserProfile() {
  if (cachedBrowserInfo) return cachedBrowserInfo;

  const [brand, instanceId] = await Promise.all([detectBrowserBrand(), getOrCreateInstanceId()]);
  const capabilities = {
    debugger: Boolean(typeof chrome !== "undefined" && chrome.debugger?.attach),
    tabGroups: Boolean(typeof chrome !== "undefined" && chrome.tabs?.group && chrome.tabGroups?.query),
    scripting: Boolean(typeof chrome !== "undefined" && chrome.scripting?.executeScript),
    webNavigation: Boolean(typeof chrome !== "undefined" && chrome.webNavigation?.getAllFrames),
  };

  cachedBrowserInfo = {
    instanceId,
    ...brand,
    capabilities,
  };
  return cachedBrowserInfo;
}
