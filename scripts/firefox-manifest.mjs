/**
 * Firefox / Gecko MV3 扩展清单适配模块
 *
 * 职责说明：
 * 1. 移除 Chromium 专属的 `key`、`debugger` 与 `tabGroups` 权限。
 * 2. 配置 `background.page` 与显式扩展页面 CSP，防止 Gecko 将本机 `ws://127.0.0.1` 自动升级为 TLS 导致 1015 握手失败。
 * 3. 绑定固定 Gecko ID（`browser-agent-bridge@local`）以匹配 Native Messaging 授权白名单。
 */

import { APP_META } from "../shared/constants.js";

/** 仅作用于扩展自身的最小连接策略，不改动任何网页安全设置 */
const GECKO_CSP = [
  "script-src 'self'",
  "object-src 'none'",
  "connect-src 'self' data: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* " +
    `https://raw.githubusercontent.com/${APP_META.githubOwner}/${APP_META.githubRepo}/${APP_META.githubBranch}/package.json`,
].join("; ") + ";";

/**
 * 基于 Chromium MV3 清单生成 Firefox 专用清单对象
 * @param {Record<string, any>} manifest 原始 Chromium 清单
 * @returns {Record<string, any>} Firefox 兼容清单
 */
export function createFirefoxManifest(manifest) {
  const { key: _chromiumKey, ...rest } = manifest;
  return {
    ...rest,
    permissions: (manifest.permissions || []).filter((name) => name !== "debugger" && name !== "tabGroups"),
    background: { page: "background.html" },
    content_security_policy: { extension_pages: GECKO_CSP },
    browser_specific_settings: {
      gecko: { id: APP_META.firefoxExtensionId, strict_min_version: "112.0" },
    },
  };
}
