/**
 * Firefox / Camoucat 的 MV3 清单适配。默认策略中的 upgrade-insecure-requests
 * 会把本机 ws:// 自动升级到 wss://，普通回环 Hub 因此在握手阶段失败（1015）。
 * 仅为扩展页面声明必要连接：本机桥、截图 data URL 与只读的版本检查文件。
 * 脚本只能来自扩展自身，既不修改网页的 CSP，也不开放远程 WebSocket。
 */
const GECKO_CSP = [
  "script-src 'self'",
  "object-src 'none'",
  "connect-src 'self' data: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* " +
    "https://raw.githubusercontent.com/GreenNa717/ChromeAgentBridge/main/package.json",
].join("; ") + ";";

/**
 * 从通用清单生成独立的 Gecko 版本，不修改 Chromium 产物和 Native Messaging 配对 ID。
 * @param {Record<string, any>} manifest 读入的 Chromium MV3 清单
 * @returns {Record<string, any>} 可作为临时附加组件加载的 Firefox 清单
 */
export function createFirefoxManifest(manifest) {
  const { key: _chromiumKey, ...rest } = manifest;
  return {
    ...rest,
    permissions: (manifest.permissions || []).filter((name) => name !== "debugger" && name !== "tabGroups"),
    background: { page: "background.html" },
    content_security_policy: { extension_pages: GECKO_CSP },
    browser_specific_settings: {
      gecko: { id: "chrome-agent-bridge@local", strict_min_version: "112.0" },
    },
  };
}
