/**
 * 本地桥接鉴权与请求来源安全校验模块
 *
 * 职责说明：
 * 1. 在用户私有数据目录生成并持久化 64 位高熵本地随机 Token（`bridge-token`）。
 * 2. 对 WebSocket 握手与本地 HTTP 接口强制执行「Host 回环校验 + Origin 协议校验 + 常时 Token 对比」。
 * 3. 严禁通过 URL 查询参数传递 Token，浏览器扩展通过 WebSocket 首帧 `auth` 完成鉴权。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAppDataDir } from "../../../database/connection.js";
import { isLoopbackHostname } from "../../../shared/semver.js";

/**
 * 获取当前用户级数据目录路径（转发自 database 层，确保前后端单一来源）
 * @returns {string} 数据目录绝对路径
 */
export function getBridgeDataDir() {
  return getAppDataDir();
}

/**
 * 获取本机鉴权 Token 文件路径
 * @param {string} [dataDir] 可选自定义数据目录
 * @returns {string} Token 文件绝对路径
 */
export function getBridgeTokenPath(dataDir = getBridgeDataDir()) {
  return path.join(dataDir, "bridge-token");
}

/**
 * 读取或首次生成本机共享鉴权 Token（64 位十六进制随机串）
 * @param {string} [dataDir] 可选自定义数据目录
 * @returns {string} 本机鉴权 Token
 */
export function ensureLocalBridgeToken(dataDir = getBridgeDataDir()) {
  const tokenPath = getBridgeTokenPath(dataDir);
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
 * 校验 HTTP Host 请求头是否严格指向本机回环地址（防范 DNS Rebinding）
 * @param {string | undefined} hostHeader HTTP Host 请求头
 * @returns {boolean} 是否合法回环 Host
 */
export function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 判断 HTTP Origin 是否来自浏览器扩展协议
 * @param {string} origin HTTP Origin 头
 * @returns {boolean} 是否为合法扩展来源
 */
export function isExtensionOrigin(origin) {
  return (
    origin.startsWith("chrome-extension://") ||
    origin.startsWith("moz-extension://") ||
    origin.startsWith("extension://")
  );
}

/**
 * 仅从 HTTP 请求头提取桥接 Token（支持 `x-bridge-token` 与 `Authorization: Bearer`）
 * @param {import("node:http").IncomingMessage} req HTTP 请求对象
 * @returns {string} 提取到的 Token，未提供时返回空串
 */
export function extractRequestToken(req) {
  const headerToken = String(req?.headers?.["x-bridge-token"] || "").trim();
  if (headerToken) return headerToken;

  const authHeader = String(req?.headers?.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }
  return "";
}

/**
 * 恒定时间比对两个鉴权 Token，防止时序侧信道泄露
 * @param {string} candidate 待校验 Token
 * @param {string} expected 期望 Token
 * @returns {boolean} 是否完全一致
 */
export function verifyBridgeToken(candidate, expected) {
  if (!candidate || !expected) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 校验 WebSocket 握手请求（区分 MCP Peer 与浏览器扩展两种角色）
 * @param {import("node:http").IncomingMessage} req HTTP 升级请求
 * @param {URL} reqUrl 解析后的请求 URL
 * @param {string} expectedToken 期望 Token
 * @returns {{ ok: boolean, authenticated?: boolean, role?: string, status?: number, error?: string }} 鉴权结果
 */
export function authorizeUpgradeRequest(req, reqUrl, expectedToken) {
  if (req?.headers?.host !== undefined && !isLoopbackHostHeader(req.headers.host)) {
    return { ok: false, status: 403, error: "Forbidden non-loopback host" };
  }

  const role = reqUrl.searchParams.get("role") || "extension";
  const origin = String(req?.headers?.origin || "").trim();
  const headerToken = extractRequestToken(req);

  if (role === "mcp-peer") {
    if (origin !== "") {
      return { ok: false, status: 403, error: "Forbidden origin for MCP peer" };
    }
    if (!verifyBridgeToken(headerToken, expectedToken)) {
      return { ok: false, status: 401, error: "Unauthorized bridge token" };
    }
    return { ok: true, role: "mcp-peer", authenticated: true };
  }

  if (!origin || !isExtensionOrigin(origin)) {
    return { ok: false, status: 403, error: "Forbidden or missing extension origin" };
  }

  if (headerToken) {
    if (!verifyBridgeToken(headerToken, expectedToken)) {
      return { ok: false, status: 401, error: "Unauthorized bridge token" };
    }
    return { ok: true, role: "extension", authenticated: true };
  }

  // 浏览器标准 WebSocket API 无法自定义握手头，放行升级后强制在首帧 auth 完成鉴权
  return { ok: true, role: "extension", authenticated: false };
}

/**
 * 校验本地 HTTP 接口访问权限（仅 `/health` 允许无 Token 返回最小存活信号）
 * @param {import("node:http").IncomingMessage} req HTTP 请求对象
 * @param {URL} reqUrl 解析后的请求 URL
 * @param {string} expectedToken 期望 Token
 * @returns {{ ok: boolean, status?: number, error?: string, authenticated: boolean }} 鉴权结果
 */
export function authorizeHttpRequest(req, reqUrl, expectedToken) {
  if (req?.headers?.host !== undefined && !isLoopbackHostHeader(req.headers.host)) {
    return { ok: false, authenticated: false, status: 403, error: "Forbidden non-loopback host" };
  }

  const origin = String(req?.headers?.origin || "").trim();
  if (origin && !isExtensionOrigin(origin)) {
    return { ok: false, authenticated: false, status: 403, error: "Forbidden origin" };
  }

  const token = extractRequestToken(req);
  const authenticated = verifyBridgeToken(token, expectedToken);

  if (req.method === "GET" && reqUrl.pathname === "/health") {
    return { ok: true, authenticated };
  }

  if (!authenticated) {
    return { ok: false, authenticated: false, status: 401, error: "Unauthorized bridge token" };
  }
  return { ok: true, authenticated: true };
}
