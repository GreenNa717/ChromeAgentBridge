/**
 * 跨前后端复用的语义版本比较与回环地址校验工具模块
 */

/**
 * 比较两个标准三段式语义版本号大小
 * @param {string} versionA 版本 A
 * @param {string} versionB 版本 B
 * @returns {number} A > B 返回 1，A < B 返回 -1，相等返回 0
 */
export function compareSemver(versionA, versionB) {
  const pa = String(versionA || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(versionB || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

/**
 * 判断主机名是否为本机回环地址
 * @param {string} hostname 主机名
 * @returns {boolean} 是否为本机回环
 */
export function isLoopbackHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

/**
 * 判断给定 URL 字符串是否仅指向本机回环服务（防止鉴权 Token 意外发送到远端服务器）
 * @param {string} rawUrl URL 字符串
 * @returns {boolean} 是否为安全的本机回环 URL
 */
export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}
