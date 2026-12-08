/**
 * 本地桥接鉴权与请求来源校验模块
 *
 * 职责说明：
 * 1. 在当前用户私有应用数据目录生成并持久化高熵本地随机 Token（`bridge-token`）。
 * 2. 对 WebSocket 升级握手与本地 HTTP 控制请求强制实施“Origin 协议校验 + Token 常时对比”。
 * 3. 避免本地任意未授权进程通过 `127.0.0.1` 无鉴权操控浏览器或触发更新构建。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 获取跨平台用户级桥接数据目录（Windows 使用 `%LOCALAPPDATA%\ChromeAgentBridge`）
 * @returns {string} 目录绝对路径
 */
export function getBridgeDataDir() {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, "ChromeAgentBridge");
  }
  return path.join(os.homedir(), ".chrome-agent-bridge");
}

/**
 * 获取本地鉴权 Token 存储文件路径
 * @returns {string} Token 文件路径
 */
export function getBridgeTokenPath() {
  return path.join(getBridgeDataDir(), "bridge-token");
}

/**
 * 读取或首次生成本机共享鉴权 Token（64 位十六进制随机串）
 * @returns {string} 本地鉴权 Token
 */
export function ensureLocalBridgeToken() {
  const tokenPath = getBridgeTokenPath();
  try {
    if (fs.existsSync(tokenPath)) {
      const existing = fs.readFileSync(tokenPath, "utf8").trim();
      if (/^[a-f0-9]{32,128}$/i.test(existing)) {
        return existing;
      }
    }
  } catch {
    // 忽略旧文件读取异常并重新生成
  }

  const nextToken = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
  fs.writeFileSync(tokenPath, `${nextToken}\n`, { encoding: "utf8", mode: 0o600 });
  return nextToken;
}

/**
 * 判断 Origin 是否属于允许的桌面浏览器扩展协议
 * @param {string} origin HTTP Origin 头
 * @returns {boolean} 是否为扩展来源
 */
export function isExtensionOrigin(origin) {
  return (
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://") ||
    origin.startsWith("extension://")
  );
}

/**
 * 从请求头或查询参数提取桥接 Token（支持 Bearer、x-bridge-token 与 `?token=`）
 * @param {import("node:http").IncomingMessage} req 请求对象
 * @param {URL} reqUrl 已解析 URL
 * @returns {string} 提取出的 Token
 */
export function extractRequestToken(req, reqUrl) {
  const headerToken = String(req.headers["x-bridge-token"] || "").trim();
  if (headerToken) return headerToken;

  const authHeader = String(req.headers.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }

  return String(reqUrl.searchParams.get("token") || "").trim();
}

/**
 * 恒定时间比对两个鉴权 Token 是否一致
 * @param {string} candidate 待校验 Token
 * @param {string} expected 期望 Token
 * @returns {boolean} 是否校验通过
 */
export function verifyBridgeToken(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 校验 WebSocket 握手请求（结合 Role、Origin 与本地 Token）
 * @param {import("node:http").IncomingMessage} req HTTP 升级请求
 * @param {URL} reqUrl 请求 URL
 * @param {string} expectedToken 期望 Token
 * @returns {{ ok: boolean, status?: number, error?: string }} 鉴权结果
 */
export function authorizeUpgradeRequest(req, reqUrl, expectedToken) {
  const role = reqUrl.searchParams.get("role");
  const origin = String(req.headers.origin || "").trim();

  if (role === "mcp-peer") {
    if (origin !== "") {
      return { ok: false, status: 403, error: "Forbidden origin for MCP peer" };
    }
  } else if (!origin || !isExtensionOrigin(origin)) {
    return { ok: false, status: 403, error: "Forbidden or missing extension origin" };
  }

  const token = extractRequestToken(req, reqUrl);
  if (!verifyBridgeToken(token, expectedToken)) {
    return { ok: false, status: 401, error: "Unauthorized bridge token" };
  }
  return { ok: true };
}

/**
 * 校验本地 HTTP 接口访问权限
 * @param {import("node:http").IncomingMessage} req 请求对象
 * @param {URL} reqUrl 请求 URL
 * @param {string} expectedToken 期望 Token
 * @returns {{ ok: boolean, status?: number, error?: string, authenticated: boolean }} 鉴权结果
 */
export function authorizeHttpRequest(req, reqUrl, expectedToken) {
  const origin = String(req.headers.origin || "").trim();
  if (origin && !isExtensionOrigin(origin)) {
    return { ok: false, authenticated: false, status: 403, error: "Forbidden origin" };
  }

  const token = extractRequestToken(req, reqUrl);
  const authenticated = verifyBridgeToken(token, expectedToken);

  if (req.method === "GET" && reqUrl.pathname === "/health") {
    return { ok: true, authenticated };
  }

  if (!authenticated) {
    return { ok: false, authenticated: false, status: 401, error: "Unauthorized bridge token" };
  }
  return { ok: true, authenticated: true };
}
