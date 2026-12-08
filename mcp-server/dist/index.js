// mcp-server/src/index.js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// mcp-server/src/config/constants.js
var BRIDGE_CONFIG = {
  /** 仅绑定本机回环地址，防止局域网暴露 */
  host: "127.0.0.1",
  /** 默认 WebSocket / HTTP 健康检查端口，支持环境变量覆盖 */
  port: Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10),
  /** 单次扩展指令默认超时时间（毫秒） */
  defaultTimeoutMs: 25e3,
  /** 等待扩展或 Hub 就绪的最大阻塞时间（毫秒） */
  bridgeReadyWaitMs: 3500,
  /** Peer 模式断开后尝试重新竞选 Hub 或重连的间隔（毫秒） */
  peerReconnectDelayMs: 250,
  /** MCP 服务注册名称 */
  serverName: "chrome-agent-bridge",
  /** MCP 服务版本号 */
  serverVersion: "1.3.0"
};

// mcp-server/src/bridge/ws-hub.js
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";

// mcp-server/src/bridge/updater.js
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
var PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..", "..");
var DEFAULT_GITHUB_OWNER = "GreenNa717";
var DEFAULT_GITHUB_REPO = "ChromeAgentBridge";
var DEFAULT_BRANCH = "main";
var CACHE_TTL_MS = 10 * 60 * 1e3;
function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd || PROJECT_ROOT,
        timeout: options.timeoutMs || 15e3,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message || String(err)).trim();
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}
function compareSemver(versionA, versionB) {
  const pa = String(versionA || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(versionB || "0.0.0").replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}
function parseGithubRepo(remoteUrl) {
  const match = String(remoteUrl || "").match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i);
  if (!match) {
    return { owner: DEFAULT_GITHUB_OWNER, repo: DEFAULT_GITHUB_REPO };
  }
  return { owner: match[1], repo: match[2] };
}
async function fetchWithTimeout(url, timeoutMs = 6e3) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "ChromeAgentBridge-Updater"
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
var UpdateManager = class {
  /**
   * 初始化更新管理器
   * @param {string} [projectRoot] 仓库根目录路径
   */
  constructor(projectRoot = PROJECT_ROOT) {
    this.projectRoot = projectRoot;
    this.cachedResult = null;
    this.cachedAt = 0;
    this.applyingPromise = null;
  }
  /**
   * 构造 Git 参数列表（当环境提供自定义 CA 证书时启用 OpenSSL 后端以严格校验证书）
   * @param {string[]} args 原始 Git 子命令参数
   * @returns {string[]} 最终参数数组
   */
  buildGitArgs(args) {
    if (process.env.GIT_SSL_CAINFO) {
      return ["-c", "http.sslBackend=openssl", ...args];
    }
    return args;
  }
  /**
   * 读取本地仓库 `package.json`、分支与当前提交哈希
   * @returns {Promise<{ currentVersion: string, currentCommit: string, currentCommitShort: string, branch: string, owner: string, repo: string, isGitRepo: boolean, dirty: boolean }>}
   */
  async getLocalRepoInfo() {
    let currentVersion = "0.0.0";
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.projectRoot, "package.json"), "utf8"));
      if (pkg?.version) currentVersion = String(pkg.version);
    } catch {
    }
    let currentCommit = "";
    let currentCommitShort = "";
    let branch = DEFAULT_BRANCH;
    let owner = DEFAULT_GITHUB_OWNER;
    let repo = DEFAULT_GITHUB_REPO;
    let isGitRepo = false;
    let dirty = false;
    try {
      const headRes = await runCommand("git", ["rev-parse", "HEAD"], {
        cwd: this.projectRoot,
        timeoutMs: 4e3
      });
      currentCommit = headRes.stdout.trim();
      currentCommitShort = currentCommit.slice(0, 7);
      isGitRepo = Boolean(currentCommit);
      const branchRes = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: this.projectRoot,
        timeoutMs: 4e3
      });
      const detectedBranch = branchRes.stdout.trim();
      if (detectedBranch && detectedBranch !== "HEAD") {
        branch = detectedBranch;
      }
      const remoteRes = await runCommand("git", ["remote", "get-url", "origin"], {
        cwd: this.projectRoot,
        timeoutMs: 4e3
      });
      const parsed = parseGithubRepo(remoteRes.stdout.trim());
      owner = parsed.owner;
      repo = parsed.repo;
      const statusRes = await runCommand("git", ["status", "--porcelain"], {
        cwd: this.projectRoot,
        timeoutMs: 4e3
      });
      dirty = statusRes.stdout.trim().length > 0;
    } catch {
    }
    return {
      currentVersion,
      currentCommit,
      currentCommitShort,
      branch,
      owner,
      repo,
      isGitRepo,
      dirty
    };
  }
  /**
   * 判断远端最新提交是否已经存在于本地历史中（即本地领先远端、无需提示更新）
   * @param {string} latestCommit 远端提交 SHA
   * @returns {Promise<boolean>} 本地是否已包含该提交
   */
  async isCommitAlreadyInLocalHistory(latestCommit) {
    if (!latestCommit) return false;
    try {
      await runCommand("git", ["merge-base", "--is-ancestor", latestCommit, "HEAD"], {
        cwd: this.projectRoot,
        timeoutMs: 4e3
      });
      return true;
    } catch {
      return false;
    }
  }
  /**
   * 检测 GitHub 远端是否存在新版本或新提交
   * @param {{ force?: boolean }} [options] 检测选项
   * @returns {Promise<Record<string, any>>} 标准化检测结果
   */
  async checkForUpdates(options = {}) {
    const force = Boolean(options?.force);
    const now = Date.now();
    if (!force && this.cachedResult && now - this.cachedAt < CACHE_TTL_MS) {
      return { ...this.cachedResult, cached: true };
    }
    const local = await this.getLocalRepoInfo();
    const repoUrl = `https://github.com/${local.owner}/${local.repo}`;
    const apiCommitUrl = `https://api.github.com/repos/${local.owner}/${local.repo}/commits/${encodeURIComponent(local.branch)}`;
    const rawPkgUrl = `https://raw.githubusercontent.com/${local.owner}/${local.repo}/${encodeURIComponent(local.branch)}/package.json`;
    let latestCommit = "";
    let latestCommitShort = "";
    let latestMessage = "";
    let latestDate = "";
    let latestVersion = local.currentVersion;
    let errorMsg = "";
    try {
      const [commitResp, pkgResp] = await Promise.all([
        fetchWithTimeout(apiCommitUrl, 6e3),
        fetchWithTimeout(rawPkgUrl, 6e3).catch(() => null)
      ]);
      if (!commitResp.ok) {
        throw new Error(`GitHub API HTTP ${commitResp.status}`);
      }
      const commitJson = await commitResp.json();
      latestCommit = String(commitJson?.sha || "").trim();
      latestCommitShort = latestCommit ? latestCommit.slice(0, 7) : "";
      latestMessage = String(commitJson?.commit?.message || "").split(/\r?\n/)[0].trim();
      latestDate = String(commitJson?.commit?.author?.date || "").trim();
      if (pkgResp && pkgResp.ok) {
        const remotePkg = await pkgResp.json();
        if (remotePkg?.version) {
          latestVersion = String(remotePkg.version).trim();
        }
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }
    const checkedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (errorMsg) {
      return {
        ok: false,
        hasUpdate: false,
        cached: false,
        checkedAt,
        currentVersion: local.currentVersion,
        latestVersion,
        currentCommit: local.currentCommitShort,
        latestCommit: latestCommitShort,
        latestMessage: "",
        latestDate: "",
        branch: local.branch,
        repoUrl,
        canAutoUpdate: local.isGitRepo && !local.dirty,
        dirty: local.dirty,
        reason: `\u68C0\u67E5\u66F4\u65B0\u5931\u8D25: ${errorMsg}`,
        error: errorMsg
      };
    }
    const versionHigher = compareSemver(latestVersion, local.currentVersion) > 0;
    let hasUpdate = false;
    let reason = "\u5DF2\u662F\u6700\u65B0\u7248\u672C";
    if (versionHigher) {
      hasUpdate = true;
      reason = `\u53D1\u73B0\u65B0\u7248\u672C v${latestVersion}\uFF08\u5F53\u524D v${local.currentVersion}\uFF09`;
    } else if (local.isGitRepo && latestCommit && local.currentCommit && latestCommit !== local.currentCommit) {
      const ahead = await this.isCommitAlreadyInLocalHistory(latestCommit);
      if (ahead) {
        hasUpdate = false;
        reason = `\u672C\u5730\u63D0\u4EA4\u9886\u5148\u8FDC\u7AEF\uFF08v${local.currentVersion} \xB7 ${local.currentCommitShort}\uFF09`;
      } else {
        hasUpdate = true;
        reason = `\u53D1\u73B0\u65B0\u63D0\u4EA4 ${latestCommitShort}${latestMessage ? `\uFF1A${latestMessage}` : ""}`;
      }
    } else if (!local.isGitRepo && compareSemver(latestVersion, local.currentVersion) === 0) {
      hasUpdate = false;
      reason = `\u5DF2\u662F\u6700\u65B0\u7248\u672C (v${local.currentVersion})`;
    } else {
      hasUpdate = false;
      reason = `\u5DF2\u662F\u6700\u65B0\u7248\u672C (v${local.currentVersion}${local.currentCommitShort ? ` \xB7 ${local.currentCommitShort}` : ""})`;
    }
    const result = {
      ok: true,
      hasUpdate,
      cached: false,
      checkedAt,
      currentVersion: local.currentVersion,
      latestVersion,
      currentCommit: local.currentCommitShort,
      latestCommit: latestCommitShort,
      latestMessage,
      latestDate,
      branch: local.branch,
      repoUrl,
      canAutoUpdate: local.isGitRepo && !local.dirty,
      dirty: local.dirty,
      reason
    };
    this.cachedResult = result;
    this.cachedAt = now;
    return result;
  }
  /**
   * 拉取 GitHub 最新代码并重新构建运行产物（JS Bundle + Firefox 扩展 + 桌面托盘 exe）
   * @returns {Promise<Record<string, any>>} 更新执行结果
   */
  async applyUpdate() {
    if (this.applyingPromise) {
      return this.applyingPromise;
    }
    this.applyingPromise = this.performUpdate();
    try {
      return await this.applyingPromise;
    } finally {
      this.applyingPromise = null;
    }
  }
  /**
   * 执行实际 Git 快进拉取与全量构建流水线
   * @returns {Promise<Record<string, any>>} 执行结果
   */
  async performUpdate() {
    const before = await this.getLocalRepoInfo();
    if (!before.isGitRepo) {
      return {
        ok: false,
        updated: false,
        error: "\u5F53\u524D\u76EE\u5F55\u4E0D\u662F Git \u4ED3\u5E93\uFF0C\u8BF7\u524D\u5F80 GitHub \u4E0B\u8F7D\u6700\u65B0\u7248\u672C\u3002"
      };
    }
    if (before.dirty) {
      return {
        ok: false,
        updated: false,
        error: "\u68C0\u6D4B\u5230\u672C\u5730\u5DE5\u4F5C\u533A\u5B58\u5728\u672A\u63D0\u4EA4\u6539\u52A8\uFF0C\u5DF2\u4E2D\u6B62\u81EA\u52A8\u66F4\u65B0\u4EE5\u4FDD\u62A4\u672C\u5730\u4FEE\u6539\u3002"
      };
    }
    await runCommand(
      "git",
      this.buildGitArgs(["pull", "--ff-only", "origin", before.branch]),
      { cwd: this.projectRoot, timeoutMs: 45e3 }
    );
    const after = await this.getLocalRepoInfo();
    const changed = after.currentCommit !== before.currentCommit || after.currentVersion !== before.currentVersion;
    if (changed) {
      await runCommand(
        process.execPath,
        [path.join(this.projectRoot, "scripts", "build.mjs")],
        { cwd: this.projectRoot, timeoutMs: 6e4 }
      );
    }
    this.cachedResult = null;
    this.cachedAt = 0;
    return {
      ok: true,
      updated: changed,
      previousVersion: before.currentVersion,
      currentVersion: after.currentVersion,
      previousCommit: before.currentCommitShort,
      currentCommit: after.currentCommitShort,
      message: changed ? `\u5DF2\u66F4\u65B0\u5230 v${after.currentVersion} (${after.currentCommitShort}) \u5E76\u5B8C\u6210\u91CD\u5EFA\u3002\u82E5\u5B88\u62A4\u8FDB\u7A0B\u6216\u6269\u5C55\u6709\u66F4\u65B0\uFF0C\u5EFA\u8BAE\u91CD\u542F\u670D\u52A1/\u91CD\u8F7D\u6269\u5C55\u3002` : `\u5F53\u524D\u5DF2\u5904\u4E8E\u6700\u65B0\u63D0\u4EA4 (${after.currentCommitShort})\uFF0C\u65E0\u9700\u91CD\u590D\u66F4\u65B0\u3002`
    };
  }
};

// mcp-server/src/bridge/ws-hub.js
var BridgeHubManager = class {
  /**
   * 初始化桥接管理器实例
   * @param {typeof BRIDGE_CONFIG} [config] 可选自定义配置对象
   */
  constructor(config = BRIDGE_CONFIG) {
    this.config = config;
    this.mode = "starting";
    this.httpServer = null;
    this.wss = null;
    this.browsers = /* @__PURE__ */ new Map();
    this.socketToBrowserId = /* @__PURE__ */ new Map();
    this.defaultBrowserId = null;
    this.browserSeq = 0;
    this.peerClients = /* @__PURE__ */ new Set();
    this.peerRouteMap = /* @__PURE__ */ new Map();
    this.peerSocket = null;
    this.peerReconnectTimer = null;
    this.clientConnectedAt = null;
    this.lastHeartbeatAt = null;
    this.lastNetworkError = null;
    this.readyWaiters = [];
    this.pendingRequests = /* @__PURE__ */ new Map();
    this.wsWatchdogTimer = null;
    this.updater = new UpdateManager();
    this.stopping = false;
  }
  /**
   * 获取当前本机服务的基础 WebSocket 地址
   * @returns {string} WebSocket URL
   */
  getWsUrl() {
    return `ws://${this.config.host}:${this.config.port}`;
  }
  /**
   * 唤醒所有正在等待桥接就绪的调用方
   */
  notifyReady() {
    while (this.readyWaiters.length > 0) {
      const waiter = this.readyWaiters.shift();
      waiter?.();
    }
  }
  /**
   * 批量拒绝所有或指定浏览器上尚未收到回复的挂起请求
   * @param {string} reason 失败原因描述
   * @param {string | null} [browserId=null] 若指定则仅拒绝该浏览器的请求
   */
  rejectAllPending(reason, browserId = null) {
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      if (browserId && pending.browserId && pending.browserId !== browserId) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRequests.delete(reqId);
    }
  }
  /**
   * 启动 Hub 服务；若端口已被占用则自动转入 Peer 中继模式
   */
  start() {
    this.stopping = false;
    this.cleanupHubServers();
    const httpServer = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false
    });
    httpServer.on("upgrade", (req, socket, head) => {
      if (!this.isAllowedUpgradeOrigin(req)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });
    wss.on("connection", (ws, req) => {
      const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
      const role = reqUrl.searchParams.get("role");
      if (role === "mcp-peer") {
        this.handlePeerConnection(ws);
      } else {
        this.handleExtensionConnection(ws, req);
      }
    });
    httpServer.once("listening", () => {
      this.httpServer = httpServer;
      this.wss = wss;
      this.mode = "hub";
      this.lastNetworkError = null;
      this.startWsWatchdog();
      console.error(`[chrome-agent-bridge] Hub \u670D\u52A1\u5DF2\u542F\u52A8: ${this.getWsUrl()}`);
    });
    httpServer.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`[chrome-agent-bridge] \u7AEF\u53E3 ${this.config.port} \u5DF2\u88AB\u5360\u7528\uFF0C\u5207\u6362\u4E3A Peer \u4E2D\u7EE7\u6A21\u5F0F`);
        try {
          wss.close();
          httpServer.close();
        } catch {
        }
        this.connectAsPeer();
        return;
      }
      this.lastNetworkError = err?.message || String(err);
      console.error(`[chrome-agent-bridge] Hub \u76D1\u542C\u5F02\u5E38 (${this.getWsUrl()}): ${this.lastNetworkError}`);
    });
    httpServer.listen(this.config.port, this.config.host);
  }
  /**
   * 启动 WebSocket 死链检测定时器，定期发送协议层 ping 以清理睡眠唤醒后的半开连接
   */
  startWsWatchdog() {
    this.stopWsWatchdog();
    this.wsWatchdogTimer = setInterval(() => {
      if (this.peerRouteMap.size > 0) {
        const now = Date.now();
        for (const [reqId, route] of this.peerRouteMap.entries()) {
          if (!route || now - route.createdAt > 7e4) {
            this.peerRouteMap.delete(reqId);
          }
        }
      }
      if (!this.wss) return;
      for (const client of this.wss.clients) {
        if (client.isAlive === false) {
          try {
            client.terminate();
          } catch {
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ping();
        } catch {
        }
      }
    }, 25e3);
    if (typeof this.wsWatchdogTimer.unref === "function") {
      this.wsWatchdogTimer.unref();
    }
  }
  /**
   * 停止 WebSocket 死链检测定时器
   */
  stopWsWatchdog() {
    if (this.wsWatchdogTimer) {
      clearInterval(this.wsWatchdogTimer);
      this.wsWatchdogTimer = null;
    }
  }
  /**
   * 释放旧的 HTTP / WebSocket Server 实例
   */
  cleanupHubServers() {
    this.stopWsWatchdog();
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
      }
      this.wss = null;
    }
    if (this.httpServer) {
      try {
        this.httpServer.close();
      } catch {
      }
      this.httpServer = null;
    }
  }
  /**
   * 优雅关闭所有监听与连接，供进程退出时调用
   * @returns {Promise<void>}
   */
  async stop() {
    this.stopping = true;
    if (this.peerReconnectTimer) {
      clearTimeout(this.peerReconnectTimer);
      this.peerReconnectTimer = null;
    }
    this.rejectAllPending("Bridge hub stopping.");
    for (const entry of this.browsers.values()) {
      try {
        entry.ws?.close(1e3, "Server shutting down");
      } catch {
      }
    }
    this.browsers.clear();
    this.socketToBrowserId.clear();
    this.defaultBrowserId = null;
    const peer = this.peerSocket;
    this.peerSocket = null;
    try {
      peer?.close(1e3, "Peer shutting down");
    } catch {
    }
    for (const peerClient of this.peerClients) {
      try {
        peerClient.close(1e3, "Server shutting down");
      } catch {
      }
    }
    this.peerClients.clear();
    this.cleanupHubServers();
  }
  /**
   * 读取本机 HTTP POST 请求体并解析为 JSON 对象（限制最大 64 KB）
   * @param {http.IncomingMessage} req 请求对象
   * @returns {Promise<Record<string, any>>} 解析后的 JSON 对象
   */
  readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
        if (body.length > 65536) {
          reject(new Error("Request body too large"));
          req.destroy();
        }
      });
      req.on("end", () => {
        if (!body.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch {
          reject(new Error("Invalid JSON body"));
        }
      });
      req.on("error", reject);
    });
  }
  /**
   * 校验是否为受信任的浏览器扩展协议 Origin（支持 Chrome/Edge/Brave/Opera/Vivaldi/Firefox）
   * @param {string} origin HTTP Origin 头
   * @returns {boolean} 是否允许
   */
  isExtensionOrigin(origin) {
    return origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://") || origin.startsWith("extension://");
  }
  /**
   * 校验 WebSocket 握手请求来源，防止任意网页通过本地回环地址劫持扩展或 Peer 通道
   * @param {http.IncomingMessage} req HTTP 升级请求
   * @returns {boolean} 是否允许握手
   */
  isAllowedUpgradeOrigin(req) {
    const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
    const role = reqUrl.searchParams.get("role");
    const origin = String(req.headers.origin || "").trim();
    if (role === "mcp-peer") {
      return origin === "";
    }
    if (!origin) return true;
    return this.isExtensionOrigin(origin);
  }
  /**
   * 校验本机 HTTP 请求是否来自浏览器网页跨站调用（拦截网页 CSRF）
   * @param {http.IncomingMessage} req HTTP 请求
   * @returns {boolean} 是否允许处理
   */
  isAllowedHttpRequest(req) {
    const origin = String(req.headers.origin || "").trim();
    if (!origin) return true;
    return this.isExtensionOrigin(origin);
  }
  /**
   * 统一输出 JSON 格式 HTTP 响应
   * @param {http.ServerResponse} res 响应对象
   * @param {number} statusCode HTTP 状态码
   * @param {Record<string, any>} payload 响应体对象
   */
  sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }
  /**
   * 根据目标标识（`browserId` 或浏览器内核名如 `edge`/`chrome`/`firefox`）查找在线浏览器客户端
   * @param {string} [targetBrowser] 可选目标标识，未传则使用默认浏览器
   * @returns {Record<string, any> | null} 命中的浏览器连接条目
   */
  resolveBrowserEntry(targetBrowser) {
    if (targetBrowser && typeof targetBrowser === "string") {
      const q = targetBrowser.trim().toLowerCase();
      const exact = this.browsers.get(q);
      if (exact && exact.ws?.readyState === WebSocket.OPEN) {
        return exact;
      }
      for (const entry of this.browsers.values()) {
        if (entry.ws?.readyState !== WebSocket.OPEN) continue;
        if (entry.browser.toLowerCase() === q || entry.browserName.toLowerCase().includes(q)) {
          return entry;
        }
      }
      return null;
    }
    if (this.defaultBrowserId) {
      const def = this.browsers.get(this.defaultBrowserId);
      if (def && def.ws?.readyState === WebSocket.OPEN) return def;
    }
    for (const entry of this.browsers.values()) {
      if (entry.ws?.readyState === WebSocket.OPEN) {
        this.defaultBrowserId = entry.browserId;
        return entry;
      }
    }
    return null;
  }
  /**
   * 导出当前所有已连接浏览器的精简摘要列表
   * @returns {Array<Record<string, any>>} 浏览器列表
   */
  getConnectedBrowsersSummary() {
    const list = [];
    for (const entry of this.browsers.values()) {
      if (entry.ws?.readyState !== WebSocket.OPEN) continue;
      list.push({
        browserId: entry.browserId,
        browser: entry.browser,
        browserName: entry.browserName,
        version: entry.version,
        origin: entry.origin || void 0,
        capabilities: entry.capabilities,
        isDefault: entry.browserId === this.defaultBrowserId,
        connectedAt: entry.connectedAt,
        lastHeartbeatAt: entry.lastHeartbeatAt
      });
    }
    return list;
  }
  /**
   * 为新握手注册的浏览器生成人类可读且不冲突的 browserId（如 chrome、edge、edge-2、firefox）
   * @param {string} browserType 浏览器内核/品牌标识
   * @returns {string} 唯一 ID
   */
  allocateBrowserId(browserType) {
    const base = String(browserType || "browser").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "browser";
    if (!this.browsers.has(base)) return base;
    let n = 2;
    while (this.browsers.has(`${base}-${n}`)) {
      n += 1;
    }
    return `${base}-${n}`;
  }
  /**
   * 处理本机 HTTP 请求（供桌面托盘程序查询实时状态与发送联动控制指令）
   * @param {http.IncomingMessage} req 请求对象
   * @param {http.ServerResponse} res 响应对象
   */
  async handleHttpRequest(req, res) {
    if (!this.isAllowedHttpRequest(req)) {
      this.sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }
    const reqUrl = new URL(req.url || "/", `http://${this.config.host}:${this.config.port}`);
    const defaultEntry = this.resolveBrowserEntry();
    const browsers = this.getConnectedBrowsersSummary();
    const extensionConnected = browsers.length > 0;
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      this.sendJson(res, 200, {
        ok: true,
        service: this.config.serverName,
        version: this.config.serverVersion,
        mode: this.mode,
        wsUrl: this.getWsUrl(),
        extensionConnected,
        defaultBrowserId: this.defaultBrowserId,
        browsers,
        clientConnectedAt: defaultEntry?.connectedAt || this.clientConnectedAt,
        lastHeartbeatAt: defaultEntry?.lastHeartbeatAt || this.lastHeartbeatAt,
        peerCount: this.peerClients.size
      });
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/status") {
      if (!extensionConnected) {
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: false,
          defaultBrowserId: null,
          browsers: [],
          peerCount: this.peerClients.size
        });
        return;
      }
      try {
        const targetBrowser = reqUrl.searchParams.get("browser") || void 0;
        const status = await this.callExtension("status", targetBrowser ? { browser: targetBrowser } : {}, 2e3);
        this.sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          extensionConnected: true,
          defaultBrowserId: this.defaultBrowserId,
          browsers,
          peerCount: this.peerClients.size,
          ...status
        });
      } catch (err) {
        this.sendJson(res, 200, {
          ok: false,
          mode: this.mode,
          extensionConnected,
          defaultBrowserId: this.defaultBrowserId,
          browsers,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/control") {
      if (!extensionConnected) {
        this.sendJson(res, 503, { ok: false, error: "Extension not connected" });
        return;
      }
      try {
        const body = await this.readJsonBody(req);
        const action = String(body.action || "");
        const allowed = /* @__PURE__ */ new Set([
          "toggle_pause",
          "set_theme",
          "set_dock",
          "set_visibility",
          "reload_extension"
        ]);
        if (!allowed.has(action)) {
          this.sendJson(res, 400, { ok: false, error: "Unsupported control action" });
          return;
        }
        const params = { ...body.params || {} };
        if (body.browser) params.browser = body.browser;
        const result = await this.callExtension(action, params, 2500);
        this.sendJson(res, 200, { ok: true, result });
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/update-check") {
      try {
        const forceParam = reqUrl.searchParams.get("force");
        const force = forceParam === "1" || forceParam === "true";
        const result = await this.updater.checkForUpdates({ force });
        this.sendJson(res, 200, result);
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          hasUpdate: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/update-apply") {
      try {
        const result = await this.updater.applyUpdate();
        this.sendJson(res, result.ok ? 200 : 409, result);
      } catch (err) {
        this.sendJson(res, 500, {
          ok: false,
          updated: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
      return;
    }
    this.sendJson(res, 404, { ok: false, error: "Not Found" });
  }
  /**
   * 处理浏览器扩展接入的 WebSocket 连接（支持多浏览器实例并发在线）
   * @param {WebSocket} ws 扩展侧 Socket
   * @param {http.IncomingMessage} [req] 握手请求对象
   */
  handleExtensionConnection(ws, req) {
    this.browserSeq += 1;
    const origin = String(req?.headers?.origin || "").trim();
    const fallbackType = origin.startsWith("moz-extension://") ? "firefox" : "chromium";
    const tempId = `${fallbackType}-${this.browserSeq}`;
    const nowIso = (/* @__PURE__ */ new Date()).toISOString();
    const entry = {
      browserId: tempId,
      instanceId: null,
      browser: fallbackType,
      browserName: fallbackType === "firefox" ? "Firefox" : "Chromium Browser",
      version: "",
      origin,
      capabilities: {
        debugger: fallbackType !== "firefox",
        tabGroups: fallbackType !== "firefox",
        scripting: true,
        webNavigation: true
      },
      ws,
      connectedAt: nowIso,
      lastHeartbeatAt: nowIso
    };
    this.browsers.set(tempId, entry);
    this.socketToBrowserId.set(ws, tempId);
    if (!this.defaultBrowserId || !this.browsers.has(this.defaultBrowserId)) {
      this.defaultBrowserId = tempId;
    }
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    this.clientConnectedAt = nowIso;
    this.lastHeartbeatAt = nowIso;
    console.error(`[chrome-agent-bridge] \u6D4F\u89C8\u5668\u6269\u5C55\u5DF2\u8FDE\u63A5 [${tempId}]: ${nowIso}`);
    this.notifyReady();
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "hello") {
        const curId = this.socketToBrowserId.get(ws);
        const curEntry = curId ? this.browsers.get(curId) : null;
        if (!curEntry) return;
        const nextType = String(msg.browser || curEntry.browser || "chromium").toLowerCase();
        const instanceId = typeof msg.instanceId === "string" && msg.instanceId ? msg.instanceId : null;
        let reuseBrowserId = null;
        if (instanceId) {
          for (const [oldId, oldEntry] of this.browsers.entries()) {
            if (oldEntry.ws !== ws && oldEntry.instanceId === instanceId) {
              reuseBrowserId = oldId;
              this.socketToBrowserId.delete(oldEntry.ws);
              this.browsers.delete(oldId);
              try {
                oldEntry.ws.close(1e3, "Replaced by same instance reconnect");
              } catch {
              }
              break;
            }
          }
        }
        const wasDefault = this.defaultBrowserId === curEntry.browserId;
        this.browsers.delete(curEntry.browserId);
        const nextId = reuseBrowserId || this.allocateBrowserId(nextType);
        curEntry.browserId = nextId;
        curEntry.instanceId = instanceId;
        curEntry.browser = nextType;
        curEntry.browserName = String(msg.browserName || nextType);
        curEntry.version = String(msg.version || "");
        if (msg.capabilities && typeof msg.capabilities === "object") {
          curEntry.capabilities = { ...curEntry.capabilities, ...msg.capabilities };
        }
        this.browsers.set(nextId, curEntry);
        this.socketToBrowserId.set(ws, nextId);
        if (wasDefault || !this.defaultBrowserId || !this.browsers.has(this.defaultBrowserId)) {
          this.defaultBrowserId = nextId;
        }
        console.error(
          `[chrome-agent-bridge] \u6D4F\u89C8\u5668\u6CE8\u518C\u5B8C\u6210: ${curEntry.browserName} (${nextId}${curEntry.version ? ` v${curEntry.version}` : ""})`
        );
        return;
      }
      if (msg.type === "ping") {
        const curId = this.socketToBrowserId.get(ws);
        const curEntry = curId ? this.browsers.get(curId) : null;
        const tsIso = (/* @__PURE__ */ new Date()).toISOString();
        if (curEntry) curEntry.lastHeartbeatAt = tsIso;
        this.lastHeartbeatAt = tsIso;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
        return;
      }
      if (msg.type === "response" && msg.requestId) {
        const route = this.peerRouteMap.get(msg.requestId);
        if (route) {
          this.peerRouteMap.delete(msg.requestId);
          const targetPeer = route.ws;
          if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
            targetPeer.send(JSON.stringify(msg));
          }
          return;
        }
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) return;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Extension action failed"));
        }
      }
    });
    ws.on("close", () => {
      const closedId = this.socketToBrowserId.get(ws);
      this.socketToBrowserId.delete(ws);
      if (!closedId) return;
      const curEntry = this.browsers.get(closedId);
      if (!curEntry || curEntry.ws !== ws) return;
      this.browsers.delete(closedId);
      console.error(`[chrome-agent-bridge] \u6D4F\u89C8\u5668\u6269\u5C55\u5DF2\u65AD\u5F00 [${closedId}]`);
      if (this.defaultBrowserId === closedId) {
        const nextEntry = this.resolveBrowserEntry();
        this.defaultBrowserId = nextEntry ? nextEntry.browserId : null;
      }
      this.rejectAllPending(
        `Browser extension "${closedId}" disconnected while executing command.`,
        closedId
      );
      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.browserId && route.browserId !== closedId) continue;
        const targetPeer = route?.ws;
        if (targetPeer && targetPeer.readyState === WebSocket.OPEN) {
          targetPeer.send(
            JSON.stringify({
              type: "response",
              requestId: reqId,
              ok: false,
              error: `Browser extension "${closedId}" disconnected while executing command.`
            })
          );
        }
        this.peerRouteMap.delete(reqId);
      }
    });
    ws.on("error", (err) => {
      console.error(`[chrome-agent-bridge] \u6269\u5C55 Socket \u5F02\u5E38: ${err.message}`);
    });
  }
  /**
   * 切换默认操控的目标浏览器
   * @param {string} targetBrowser 目标 `browserId` 或浏览器类型（如 `edge`、`chrome`、`firefox`）
   * @returns {Record<string, any>} 切换后的目标浏览器信息
   */
  selectDefaultBrowser(targetBrowser) {
    const entry = this.resolveBrowserEntry(targetBrowser);
    if (!entry) {
      const online = this.getConnectedBrowsersSummary().map((b) => `${b.browserId} (${b.browserName})`).join(", ");
      throw new Error(
        `Target browser "${targetBrowser}" is not connected. Online browsers: ${online || "none"}`
      );
    }
    this.defaultBrowserId = entry.browserId;
    return {
      selectedBrowserId: entry.browserId,
      browser: entry.browser,
      browserName: entry.browserName,
      version: entry.version,
      capabilities: entry.capabilities,
      browsers: this.getConnectedBrowsersSummary()
    };
  }
  /**
   * 处理 Peer MCP 客户端连入 Hub 的连接
   * @param {WebSocket} peerWs Peer 侧 Socket
   */
  handlePeerConnection(peerWs) {
    this.peerClients.add(peerWs);
    peerWs.isAlive = true;
    peerWs.on("pong", () => {
      peerWs.isAlive = true;
    });
    console.error(`[chrome-agent-bridge] MCP Peer \u5DF2\u8FDE\u5165\uFF08\u5F53\u524D\u603B\u6570: ${this.peerClients.size}\uFF09`);
    peerWs.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "peer_status" && msg.requestId) {
        const browsers = this.getConnectedBrowsersSummary();
        const defEntry = this.resolveBrowserEntry();
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: true,
            result: {
              hubConnectedToExtension: browsers.length > 0,
              defaultBrowserId: this.defaultBrowserId,
              browsers,
              clientConnectedAt: defEntry?.connectedAt || this.clientConnectedAt,
              lastHeartbeatAt: defEntry?.lastHeartbeatAt || this.lastHeartbeatAt
            }
          })
        );
        return;
      }
      if (msg.type === "list_browsers" && msg.requestId) {
        peerWs.send(
          JSON.stringify({
            type: "response",
            requestId: msg.requestId,
            ok: true,
            result: {
              defaultBrowserId: this.defaultBrowserId,
              browsers: this.getConnectedBrowsersSummary()
            }
          })
        );
        return;
      }
      if (msg.type === "select_browser" && msg.requestId) {
        try {
          const result = this.selectDefaultBrowser(msg.browser);
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: true,
              result
            })
          );
        } catch (err) {
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          );
        }
        return;
      }
      if (msg.type === "request" && msg.requestId) {
        const targetEntry = this.resolveBrowserEntry(msg.browser);
        if (!targetEntry || !targetEntry.ws || targetEntry.ws.readyState !== WebSocket.OPEN) {
          const hint = msg.browser ? `Target browser "${msg.browser}" is not connected.` : `No browser extension is connected to ${this.getWsUrl()}. Load the companion extension in Chrome/Edge/Brave/Firefox.`;
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: hint
            })
          );
          return;
        }
        this.peerRouteMap.set(msg.requestId, {
          ws: peerWs,
          browserId: targetEntry.browserId,
          createdAt: Date.now()
        });
        try {
          targetEntry.ws.send(JSON.stringify(msg));
        } catch (err) {
          this.peerRouteMap.delete(msg.requestId);
          peerWs.send(
            JSON.stringify({
              type: "response",
              requestId: msg.requestId,
              ok: false,
              error: err instanceof Error ? err.message : String(err)
            })
          );
        }
      }
    });
    peerWs.on("close", () => {
      this.peerClients.delete(peerWs);
      for (const [reqId, route] of this.peerRouteMap.entries()) {
        if (route?.ws === peerWs) this.peerRouteMap.delete(reqId);
      }
    });
  }
  /**
   * 以 Peer 身份连接到当前运行的 Hub
   */
  connectAsPeer() {
    this.mode = "peer";
    if (this.peerSocket && (this.peerSocket.readyState === WebSocket.OPEN || this.peerSocket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const ws = new WebSocket(`${this.getWsUrl()}/?role=mcp-peer`, {
      perMessageDeflate: false
    });
    this.peerSocket = ws;
    ws.on("open", () => {
      this.lastNetworkError = null;
      console.error("[chrome-agent-bridge] \u5DF2\u4F5C\u4E3A Peer \u63A5\u5165\u73B0\u6709 Hub");
      this.notifyReady();
    });
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "response" && msg.requestId) {
        const pending = this.pendingRequests.get(msg.requestId);
        if (!pending) return;
        this.pendingRequests.delete(msg.requestId);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || "Extension action failed"));
        }
      }
    });
    ws.on("close", () => {
      if (this.peerSocket !== ws) return;
      this.peerSocket = null;
      this.rejectAllPending("Hub connection closed; reconnecting...");
      if (!this.stopping && !this.peerReconnectTimer) {
        this.peerReconnectTimer = setTimeout(() => {
          this.peerReconnectTimer = null;
          if (!this.stopping) this.start();
        }, this.config.peerReconnectDelayMs);
      }
    });
    ws.on("error", (err) => {
      this.lastNetworkError = err?.message || String(err);
    });
  }
  /**
   * 判断当前桥接通道是否就绪
   * @returns {boolean} 是否可发送指令
   */
  isBridgeReady() {
    if (this.mode === "hub") {
      return Boolean(this.resolveBrowserEntry());
    }
    if (this.mode === "peer") {
      return Boolean(this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN);
    }
    return false;
  }
  /**
   * 等待桥接链路就绪，超时后抛出清晰提示
   * @param {number} [waitMs] 最大等待毫秒数
   * @returns {Promise<void>}
   */
  ensureBridgeReady(waitMs = this.config.bridgeReadyWaitMs) {
    if (this.isBridgeReady()) {
      return Promise.resolve();
    }
    if (this.lastNetworkError && this.mode === "starting") {
      return Promise.reject(
        new Error(`Local WebSocket port ${this.config.port} error (${this.lastNetworkError}).`)
      );
    }
    return new Promise((resolve, reject) => {
      const onReady = () => {
        if (!this.isBridgeReady()) return;
        clearTimeout(timer);
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.readyWaiters.indexOf(onReady);
        if (idx !== -1) this.readyWaiters.splice(idx, 1);
        reject(
          new Error(
            `No browser extension is connected to ${this.getWsUrl()} (mode=${this.mode}). Make sure the ChromeAgentBridge extension is loaded and enabled in Chrome, Edge, Brave, or Firefox.`
          )
        );
      }, waitMs);
      this.readyWaiters.push(onReady);
    });
  }
  /**
   * 列出当前在线的浏览器实例列表（兼容 Hub 与 Peer 模式）
   * @returns {Promise<Record<string, any>>} 浏览器列表与默认选择
   */
  async listBrowsers() {
    if (!this.isBridgeReady()) {
      await this.ensureBridgeReady(1500).catch(() => {
      });
    }
    if (this.mode === "hub") {
      return {
        defaultBrowserId: this.defaultBrowserId,
        browsers: this.getConnectedBrowsersSummary()
      };
    }
    if (this.mode === "peer" && this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN) {
      return this.callExtension("__list_browsers__", {}, 3e3);
    }
    return { defaultBrowserId: null, browsers: [] };
  }
  /**
   * 切换默认操控的目标浏览器（兼容 Hub 与 Peer 模式）
   * @param {string} browser 目标 browserId 或浏览器名（如 edge/chrome/firefox）
   * @returns {Promise<Record<string, any>>} 切换结果
   */
  async selectBrowser(browser) {
    if (this.mode === "hub") {
      return this.selectDefaultBrowser(browser);
    }
    return this.callExtension("__select_browser__", { browser }, 3e3);
  }
  /**
   * 向目标浏览器扩展派发指令并等待异步回包（支持 `params.browser` 指定目标浏览器）
   * @param {string} action 动作名称
   * @param {Record<string, any>} [params] 动作参数
   * @param {number} [timeoutMs] 超时毫秒数
   * @returns {Promise<any>} 扩展执行结果
   */
  async callExtension(action, params = {}, timeoutMs = this.config.defaultTimeoutMs) {
    await this.ensureBridgeReady();
    const cleanParams = params && typeof params === "object" ? { ...params } : {};
    const targetBrowser = typeof cleanParams.browser === "string" && cleanParams.browser.trim() ? cleanParams.browser.trim() : void 0;
    if ("browser" in cleanParams && action !== "__select_browser__") {
      delete cleanParams.browser;
    }
    let targetSocket;
    let targetBrowserId = null;
    if (this.mode === "hub") {
      const entry = this.resolveBrowserEntry(targetBrowser);
      if (!entry || !entry.ws || entry.ws.readyState !== WebSocket.OPEN) {
        const online = this.getConnectedBrowsersSummary().map((b) => `${b.browserId} (${b.browserName})`).join(", ");
        throw new Error(
          targetBrowser ? `Target browser "${targetBrowser}" is not connected. Online: ${online || "none"}` : "No browser bridge socket is open."
        );
      }
      targetSocket = entry.ws;
      targetBrowserId = entry.browserId;
    } else {
      targetSocket = this.peerSocket;
      if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
        throw new Error("MCP Peer socket to Hub is not open.");
      }
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for browser action "${action}".`));
      }, timeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer, browserId: targetBrowserId });
      const msgType = action === "__peer_status__" ? "peer_status" : action === "__list_browsers__" ? "list_browsers" : action === "__select_browser__" ? "select_browser" : "request";
      try {
        targetSocket.send(
          JSON.stringify({
            type: msgType,
            requestId,
            action,
            browser: targetBrowser,
            params: cleanParams
          })
        );
      } catch (err) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  /**
   * 查询完整连接状态（兼容 Hub 与 Peer 两种运行模式及多浏览器列表）
   * @param {string} [browser] 可选指定浏览器 ID/类型
   * @returns {Promise<Record<string, any>>} 状态对象
   */
  async getFullStatus(browser) {
    if (this.mode === "hub") {
      const browsers = this.getConnectedBrowsersSummary();
      const entry = this.resolveBrowserEntry(browser);
      if (!entry) {
        return {
          mode: this.mode,
          connected: false,
          wsUrl: this.getWsUrl(),
          defaultBrowserId: this.defaultBrowserId,
          browsers,
          hint: `Load the unpacked extension in Chrome/Edge/Brave/Opera (extension/) or Firefox (dist/firefox-extension/) pointing to ${this.getWsUrl()}.`
        };
      }
      const status = await this.callExtension("status", browser ? { browser } : {}, 5e3);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        defaultBrowserId: this.defaultBrowserId,
        activeBrowserId: entry.browserId,
        browsers,
        clientConnectedAt: entry.connectedAt,
        lastHeartbeatAt: entry.lastHeartbeatAt,
        ...status
      };
    }
    if (this.mode === "peer" && this.peerSocket && this.peerSocket.readyState === WebSocket.OPEN) {
      const peerStatus = await this.callExtension("__peer_status__", {}, 3e3);
      if (!peerStatus.hubConnectedToExtension) {
        return {
          mode: this.mode,
          connected: false,
          wsUrl: this.getWsUrl(),
          defaultBrowserId: peerStatus.defaultBrowserId || null,
          browsers: peerStatus.browsers || [],
          hint: "Hub is running, waiting for a browser extension to connect."
        };
      }
      const status = await this.callExtension("status", browser ? { browser } : {}, 5e3);
      return {
        mode: this.mode,
        connected: true,
        wsUrl: this.getWsUrl(),
        ...peerStatus,
        ...status
      };
    }
    return {
      mode: this.mode,
      connected: false,
      wsUrl: this.getWsUrl(),
      browsers: [],
      lastNetworkError: this.lastNetworkError
    };
  }
};

// mcp-server/src/tools/registry.js
import { z } from "zod";
var browserSchemaField = z.string().optional().describe("Optional target browser ID or type from chrome_list_browsers (e.g. 'chrome', 'edge', 'firefox')");
function textResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2)
      }
    ]
  };
}
function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error: ${message}` }]
  };
}
async function withToolErrorHandling(fn) {
  try {
    const result = await fn();
    return textResult(result);
  } catch (err) {
    return errorResult(err);
  }
}
function registerAllTools(server, hub, registrars) {
  for (const registerGroup of registrars) {
    registerGroup(server, hub);
  }
}

// mcp-server/src/tools/status-tools.js
import { z as z2 } from "zod";
function registerStatusTools(server, hub) {
  server.tool(
    "chrome_list_browsers",
    "List all connected desktop browsers (Chrome, Edge, Brave, Opera, Vivaldi, Firefox, etc.), their capabilities, and which one is currently selected as default.",
    {},
    () => withToolErrorHandling(() => hub.listBrowsers())
  );
  server.tool(
    "chrome_select_browser",
    "Switch the default target browser controlled by subsequent MCP calls (e.g. 'edge', 'chrome', 'firefox', or exact browserId like 'edge-2').",
    {
      browser: z2.string().min(1).describe("Target browserId or browser type (e.g. 'chrome', 'edge', 'firefox')")
    },
    ({ browser }) => withToolErrorHandling(() => hub.selectBrowser(browser))
  );
  server.tool(
    "chrome_status",
    "Check whether companion browser extensions are connected, plus current pause/HUD/debugger/capability state.",
    {
      browser: browserSchemaField
    },
    ({ browser }) => withToolErrorHandling(() => hub.getFullStatus(browser))
  );
  server.tool(
    "chrome_check_update",
    "Check whether a newer version or commit of ChromeAgentBridge is available on GitHub compared to the local repository.",
    {
      force: z2.boolean().optional().describe("Bypass the 10-minute cache and query GitHub directly")
    },
    ({ force }) => withToolErrorHandling(() => hub.updater.checkForUpdates({ force: Boolean(force) }))
  );
  server.tool(
    "chrome_detach_debugger",
    "Detach chrome.debugger from a tab (removes Chrome/Edge debugging infobar after using trusted: true input).",
    {
      tabId: z2.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ tabId, browser }) => withToolErrorHandling(() => hub.callExtension("detach_debugger", { tabId, browser }))
  );
  server.tool(
    "chrome_set_status",
    "Update the on-page HUD status banner and optionally highlight an element to show the user what you are doing or waiting for.",
    {
      state: z2.enum(["thinking", "working", "waiting_user", "done", "error"]).describe("HUD status badge state"),
      message: z2.string().describe("Status message shown in the HUD"),
      uid: z2.string().optional().describe("Optional element uid to highlight"),
      selector: z2.string().optional().describe("Optional CSS selector to highlight"),
      frameId: z2.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z2.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    ({ state, message, uid, selector, frameId, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("set_status", { state, message, uid, selector, frameId, tabId, browser })
    )
  );
  server.tool(
    "chrome_dialog",
    "Inspect or handle a native browser JavaScript dialog (alert, confirm, prompt, or beforeunload) via chrome.debugger (Chromium browsers).",
    {
      action: z2.enum(["status", "accept", "dismiss"]).describe("Query open dialog state, accept (OK), or dismiss (Cancel)"),
      promptText: z2.string().optional().describe("Optional text entered when accepting a prompt() dialog"),
      tabId: z2.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ action, promptText, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("dialog", { action, promptText, tabId, browser })
    )
  );
  server.tool(
    "chrome_reload_extension",
    "Reload the companion browser extension (chrome.runtime.reload) and automatically refresh the active/controlled tab.",
    {
      refreshTabs: z2.boolean().optional().describe("Reload active/controlled browser tab after extension reload (default true)"),
      browser: browserSchemaField
    },
    ({ refreshTabs, browser }) => withToolErrorHandling(
      () => hub.callExtension("reload_extension", { refreshTabs: refreshTabs ?? true, browser })
    )
  );
}

// mcp-server/src/tools/tab-tools.js
import { z as z3 } from "zod";
function registerTabTools(server, hub) {
  server.tool(
    "chrome_list_tabs",
    "List all open tabs in your desktop browser.",
    {
      browser: browserSchemaField
    },
    ({ browser }) => withToolErrorHandling(() => hub.callExtension("list_tabs", { browser }))
  );
  server.tool(
    "chrome_search_tabs",
    "Search across all open tabs by title, URL, and optionally visible page text content.",
    {
      query: z3.string().min(1).describe("Keyword or substring to search for across open tabs"),
      searchContent: z3.boolean().optional().describe("Also search inside visible page text of injectable tabs (default false)"),
      caseSensitive: z3.boolean().optional().describe("Case-sensitive match (default false)"),
      maxResults: z3.number().int().min(1).max(50).optional().describe("Max matched tabs to return (default 15)"),
      browser: browserSchemaField
    },
    ({ query, searchContent, caseSensitive, maxResults, browser }) => withToolErrorHandling(
      () => hub.callExtension("search_tabs", {
        query,
        searchContent: searchContent ?? false,
        caseSensitive: caseSensitive ?? false,
        maxResults: maxResults ?? 15,
        browser
      })
    )
  );
  server.tool(
    "chrome_open_tab",
    "Open a new tab in your desktop browser, load the URL, and wait for initial load.",
    {
      url: z3.string().describe("URL to open (e.g. https://modelscope.cn)"),
      active: z3.boolean().optional().describe("Bring new tab to foreground (default true)"),
      waitUntil: z3.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField
    },
    ({ url, active, waitUntil, browser }) => withToolErrorHandling(
      () => hub.callExtension(
        "open_tab",
        { url, active: active ?? true, waitUntil: waitUntil ?? "load", browser },
        35e3
      )
    )
  );
  server.tool(
    "chrome_navigate",
    "Navigate an existing tab (or the current active tab) to a URL and wait for load.",
    {
      url: z3.string().describe("Target URL"),
      tabId: z3.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      waitUntil: z3.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField
    },
    ({ url, tabId, waitUntil, browser }) => withToolErrorHandling(
      () => hub.callExtension("navigate", { url, tabId, waitUntil: waitUntil ?? "load", browser }, 35e3)
    )
  );
  server.tool(
    "chrome_select_tab",
    "Activate/focus a specific browser tab by tabId.",
    {
      tabId: z3.number().int().describe("Tab ID from chrome_list_tabs"),
      browser: browserSchemaField
    },
    ({ tabId, browser }) => withToolErrorHandling(() => hub.callExtension("select_tab", { tabId, browser }))
  );
  server.tool(
    "chrome_close_tab",
    "Close a browser tab by tabId.",
    {
      tabId: z3.number().int().describe("Tab ID to close"),
      browser: browserSchemaField
    },
    ({ tabId, browser }) => withToolErrorHandling(() => hub.callExtension("close_tab", { tabId, browser }))
  );
  server.tool(
    "chrome_reload_tab",
    "Reload an existing tab (or the current active tab) and wait for page load.",
    {
      tabId: z3.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      bypassCache: z3.boolean().optional().describe("Hard reload ignoring browser cache (default false)"),
      waitUntil: z3.enum(["load", "domcontentloaded"]).optional().describe("Wait until full 'load' (default) or faster 'domcontentloaded'"),
      browser: browserSchemaField
    },
    ({ tabId, bypassCache, waitUntil, browser }) => withToolErrorHandling(
      () => hub.callExtension(
        "reload_tab",
        { tabId, bypassCache: bypassCache ?? false, waitUntil: waitUntil ?? "load", browser },
        35e3
      )
    )
  );
  server.tool(
    "chrome_history",
    "Navigate backward or forward in the tab's browsing history.",
    {
      direction: z3.enum(["back", "forward"]).describe("History direction: back or forward"),
      tabId: z3.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ direction, tabId, browser }) => withToolErrorHandling(() => hub.callExtension("history", { direction, tabId, browser }, 35e3))
  );
}

// mcp-server/src/tools/inspect-tools.js
import { z as z4 } from "zod";
function registerInspectTools(server, hub) {
  server.tool(
    "chrome_snapshot",
    "Capture interactive elements (uid e1, e2... including open Shadow DOM), scrollable containers (uid s1, s2...), page metadata, and visible text excerpt from a browser tab. Use compact=true for a token-efficient accessibility-like tree.",
    {
      tabId: z4.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      maxElements: z4.number().int().min(10).max(500).optional().describe("Max interactive elements to return (default 180)"),
      includeText: z4.boolean().optional().describe("Include visible page text excerpt (default true unless compact=true)"),
      viewportOnly: z4.boolean().optional().describe("Only collect elements intersecting the current viewport to reduce token usage (default false)"),
      compact: z4.boolean().optional().describe("Return token-efficient semantic summary omitting pixel rects and empty metadata (default false)"),
      browser: browserSchemaField
    },
    ({ tabId, maxElements, includeText, viewportOnly, compact, browser }) => withToolErrorHandling(
      () => hub.callExtension("snapshot", {
        tabId,
        maxElements: maxElements ?? 180,
        includeText: includeText ?? !(compact ?? false),
        viewportOnly: viewportOnly ?? false,
        compact: compact ?? false,
        browser
      })
    )
  );
  server.tool(
    "chrome_get_text",
    "Read visible text from the whole page or a specific CSS selector.",
    {
      selector: z4.string().optional().describe("Optional CSS selector to read text from"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when reading from an iframe"),
      maxLength: z4.number().int().min(200).max(5e4).optional().describe("Max characters to return (default 12000)"),
      tabId: z4.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    ({ selector, frameId, maxLength, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("get_text", {
        selector,
        frameId,
        maxLength: maxLength ?? 12e3,
        tabId,
        browser
      })
    )
  );
  server.tool(
    "chrome_screenshot",
    "Capture a visible screenshot or full-page screenshot of the browser tab, optionally cropped to a uid, CSS selector, or clip box and upscaled for tiny text.",
    {
      tabId: z4.number().int().optional().describe("Optional tab ID"),
      uid: z4.string().optional().describe("Crop screenshot to this element uid"),
      selector: z4.string().optional().describe("Crop screenshot to this CSS selector"),
      frameId: z4.number().int().optional().describe("Optional iframe frameId when cropping by CSS selector"),
      clip: z4.object({
        x: z4.number(),
        y: z4.number(),
        width: z4.number().positive(),
        height: z4.number().positive()
      }).optional().describe("Explicit viewport CSS pixel crop box"),
      padding: z4.number().min(0).max(100).optional().describe("Extra pixel padding around cropped element (default 8)"),
      scale: z4.number().min(1).max(4).optional().describe("Upscale factor for cropped region (default 2 when cropping, 1 for full viewport)"),
      format: z4.enum(["jpeg", "png"]).optional().describe("Image format (default png when cropping, jpeg for full viewport)"),
      quality: z4.number().int().min(20).max(100).optional().describe("JPEG quality 20-100 (default 85)"),
      hideOverlay: z4.boolean().optional().describe("Temporarily hide the HUD overlay during capture (default true when cropping or fullPage)"),
      annotate: z4.boolean().optional().describe("Overlay temporary Set-of-Mark uid badges (e1, e2...) on visible interactive elements during capture for visual grounding (default false)"),
      fullPage: z4.boolean().optional().describe("Capture the entire scrollable page via CDP Page.captureScreenshot (ignored if uid/selector/clip is provided)"),
      autoDetach: z4.boolean().optional().describe("Automatically detach temporary CDP debugger after fullPage screenshot (default true)"),
      browser: browserSchemaField
    },
    async (params) => {
      try {
        const res = await hub.callExtension("screenshot", params, params.fullPage ? 35e3 : void 0);
        return {
          content: [
            {
              type: "image",
              data: res.base64,
              mimeType: res.mimeType
            },
            {
              type: "text",
              text: JSON.stringify({
                tabId: res.tabId,
                title: res.title,
                url: res.url,
                cropped: res.cropped,
                annotated: Boolean(res.annotated),
                fullPage: Boolean(res.fullPage),
                clip: res.clip,
                scale: res.scale,
                width: res.width,
                height: res.height
              })
            }
          ]
        };
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

// mcp-server/src/tools/action-tools.js
import { z as z5 } from "zod";
var modifierEnum = z5.enum(["ctrl", "shift", "alt", "meta"]);
function assertClickTargetProvided(params) {
  if (!params.uid && !params.selector && (params.x === void 0 || params.y === void 0)) {
    throw new Error("Provide uid, selector, or both x and y coordinates.");
  }
}
function registerActionTools(server, hub) {
  server.tool(
    "chrome_click",
    "Move the HUD cursor to an element or (x, y) viewport coordinates, highlight it, and click with real clientX/clientY coordinates. Supports doubleClick, right/middle button, modifiers, iframes, and optional trusted CDP mode.",
    {
      uid: z5.string().optional().describe("Element uid from chrome_snapshot (e.g. e12 or f2_e3)"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z5.number().optional().describe("Viewport X coordinate (useful for Canvas or exact points)"),
      y: z5.number().optional().describe("Viewport Y coordinate (useful for Canvas or exact points)"),
      offsetX: z5.number().optional().describe("Horizontal pixel offset from element center"),
      offsetY: z5.number().optional().describe("Vertical pixel offset from element center"),
      doubleClick: z5.boolean().optional().describe("Dispatch a double click sequence (detail=1 -> detail=2 -> dblclick)"),
      clickCount: z5.number().int().min(1).max(3).optional().describe("Number of clicks (1, 2, or 3)"),
      button: z5.enum(["left", "middle", "right"]).optional().describe("Mouse button (default left)"),
      modifiers: z5.array(modifierEnum).optional().describe("Optional modifier keys held during click"),
      trusted: z5.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent for isTrusted=true (shows Chrome debugging bar while attached)"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("click", params);
    })
  );
  server.tool(
    "chrome_double_click",
    "Double-click an element or (x, y) viewport coordinates (dispatches detail=1, detail=2, and dblclick).",
    {
      uid: z5.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z5.number().optional().describe("Viewport X coordinate"),
      y: z5.number().optional().describe("Viewport Y coordinate"),
      offsetX: z5.number().optional().describe("Horizontal offset from element center"),
      offsetY: z5.number().optional().describe("Vertical offset from element center"),
      modifiers: z5.array(modifierEnum).optional().describe("Optional modifier keys"),
      trusted: z5.boolean().optional().describe("Use chrome.debugger CDP input for isTrusted=true"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("double_click", { ...params, doubleClick: true, clickCount: 2 });
    })
  );
  server.tool(
    "chrome_hover",
    "Move the virtual cursor over an element or (x, y) viewport coordinates and dispatch hover events (pointerover/mouseover/pointerenter/mousemove) to reveal dropdowns or tooltips.",
    {
      uid: z5.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      x: z5.number().optional().describe("Viewport X coordinate"),
      y: z5.number().optional().describe("Viewport Y coordinate"),
      offsetX: z5.number().optional().describe("Horizontal offset from element center"),
      offsetY: z5.number().optional().describe("Vertical offset from element center"),
      trusted: z5.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchMouseEvent mouseMoved for isTrusted=true"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    (params) => withToolErrorHandling(async () => {
      assertClickTargetProvided(params);
      return hub.callExtension("hover", params);
    })
  );
  server.tool(
    "chrome_drag",
    "Press mouse down at source, smoothly interpolate pointermove/mousemove (and HTML5 drag events) across multiple steps, and release at target.",
    {
      fromUid: z5.string().optional().describe("Source element uid from chrome_snapshot"),
      fromSelector: z5.string().optional().describe("Source CSS selector"),
      fromX: z5.number().optional().describe("Source viewport X coordinate"),
      fromY: z5.number().optional().describe("Source viewport Y coordinate"),
      fromOffsetX: z5.number().optional().describe("Horizontal offset from source center"),
      fromOffsetY: z5.number().optional().describe("Vertical offset from source center"),
      toUid: z5.string().optional().describe("Destination element uid from chrome_snapshot"),
      toSelector: z5.string().optional().describe("Destination CSS selector"),
      toX: z5.number().optional().describe("Destination viewport X coordinate"),
      toY: z5.number().optional().describe("Destination viewport Y coordinate"),
      toOffsetX: z5.number().optional().describe("Horizontal offset from destination center"),
      toOffsetY: z5.number().optional().describe("Vertical offset from destination center"),
      offsetX: z5.number().optional().describe("Relative X delta from source point (if toUid/toX omitted)"),
      offsetY: z5.number().optional().describe("Relative Y delta from source point (if toUid/toX omitted)"),
      steps: z5.number().int().min(2).max(60).optional().describe("Number of interpolated move steps (default 10)"),
      durationMs: z5.number().int().min(40).max(3e3).optional().describe("Total drag duration in ms (default 140)"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when dragging inside an iframe"),
      trusted: z5.boolean().optional().describe("Use chrome.debugger CDP mouse events for isTrusted=true"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    (params) => withToolErrorHandling(() => hub.callExtension("drag", params))
  );
  server.tool(
    "chrome_fill",
    "Visually highlight an input/textarea/contenteditable element and type text into it (works with React/Vue inputs).",
    {
      text: z5.string().describe("Text value to enter"),
      uid: z5.string().optional().describe("Element uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      clear: z5.boolean().optional().describe("Clear existing value before typing (default true)"),
      pressEnter: z5.boolean().optional().describe("Dispatch Enter key after typing (default false)"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    ({ text, uid, selector, frameId, clear, pressEnter, tabId, label, browser }) => withToolErrorHandling(async () => {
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
        browser
      });
    })
  );
  server.tool(
    "chrome_set_input_files",
    "Assign one or more local file paths directly to an <input type='file'> element via CDP without opening a native OS file picker.",
    {
      files: z5.array(z5.string().min(1)).min(1).describe("Absolute local file paths to attach"),
      uid: z5.string().optional().describe("File input uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector for the <input type='file'> element"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    ({ files, uid, selector, frameId, tabId, label, browser }) => withToolErrorHandling(async () => {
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
      uid: z5.string().optional().describe("Select element uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      value: z5.string().optional().describe("Single option value attribute"),
      text: z5.string().optional().describe("Single option visible text"),
      values: z5.array(z5.string()).optional().describe("Multiple option values (for <select multiple>)"),
      texts: z5.array(z5.string()).optional().describe("Multiple option visible texts (for <select multiple>)"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    ({ uid, selector, frameId, value, text, values, texts, tabId, browser }) => withToolErrorHandling(async () => {
      if (!uid && !selector) throw new Error("Provide either uid or selector.");
      if (value === void 0 && text === void 0 && (!Array.isArray(values) || values.length === 0) && (!Array.isArray(texts) || texts.length === 0)) {
        throw new Error("Provide value, text, values, or texts.");
      }
      return hub.callExtension("select_option", { uid, selector, frameId, value, text, values, texts, tabId, browser });
    })
  );
  server.tool(
    "chrome_check",
    "Idempotently set a checkbox, switch, or radio control to checked or unchecked (clicks only when current state differs).",
    {
      checked: z5.boolean().describe("Desired checked state (true = checked, false = unchecked)"),
      uid: z5.string().optional().describe("Control uid from chrome_snapshot"),
      selector: z5.string().optional().describe("CSS selector fallback"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      label: z5.string().optional().describe("Optional short description shown in the on-page HUD"),
      browser: browserSchemaField
    },
    ({ checked, uid, selector, frameId, tabId, label, browser }) => withToolErrorHandling(async () => {
      if (!uid && !selector) throw new Error("Provide either uid or selector.");
      return hub.callExtension("check", { checked, uid, selector, frameId, tabId, label, browser });
    })
  );
  server.tool(
    "chrome_press_key",
    "Dispatch a keyboard key press (with optional modifier keys like ctrl/shift/alt/meta) on an element or document.activeElement.",
    {
      key: z5.string().describe("Key name, e.g. Enter, Escape, Tab, ArrowDown, a, c, v"),
      modifiers: z5.array(modifierEnum).optional().describe("Modifier keys held during key press, e.g. ['ctrl'] or ['ctrl', 'shift']"),
      uid: z5.string().optional().describe("Optional target element uid"),
      selector: z5.string().optional().describe("Optional target CSS selector"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when using CSS selector"),
      trusted: z5.boolean().optional().describe("Use chrome.debugger CDP Input.dispatchKeyEvent for isTrusted=true"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    ({ key, modifiers, uid, selector, frameId, trusted, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("press_key", { key, modifiers, uid, selector, frameId, trusted, tabId, browser })
    )
  );
  server.tool(
    "chrome_scroll",
    "Scroll the page, scroll an element into view, or scroll a specific overflow container by pixels (using containerUid or containerSelector).",
    {
      direction: z5.enum(["down", "up", "top", "bottom", "left", "right"]).optional().describe("Scroll direction (default down)"),
      amount: z5.number().int().min(20).max(1e4).optional().describe("Pixels to scroll for up/down/left/right (default 600)"),
      containerUid: z5.string().optional().describe("Scrollable container uid from chrome_snapshot (e.g. s1 or e5)"),
      containerSelector: z5.string().optional().describe("CSS selector for an internal scrollable container"),
      uid: z5.string().optional().describe("Scroll a specific target element uid into view"),
      selector: z5.string().optional().describe("Scroll a specific CSS selector into view"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when scrolling inside an iframe"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    (params) => withToolErrorHandling(
      () => hub.callExtension("scroll", {
        direction: params.direction ?? "down",
        amount: params.amount ?? 600,
        containerUid: params.containerUid,
        containerSelector: params.containerSelector,
        uid: params.uid,
        selector: params.selector,
        frameId: params.frameId,
        tabId: params.tabId,
        browser: params.browser
      })
    )
  );
  server.tool(
    "chrome_wait",
    "Wait for text, a CSS selector, or URL substring to appear (or disappear when hidden=true), or wait a fixed duration.",
    {
      text: z5.string().optional().describe("Wait until visible page text includes (or lacks when hidden=true) this substring"),
      selector: z5.string().optional().describe("Wait until this CSS selector exists (or disappears when hidden=true) in the DOM"),
      urlIncludes: z5.string().optional().describe("Wait until location.href includes this substring"),
      hidden: z5.boolean().optional().describe("When true, wait until the specified selector or text is no longer present (default false)"),
      frameId: z5.number().int().optional().describe("Optional iframe frameId when waiting inside an iframe"),
      ms: z5.number().int().min(100).max(3e4).optional().describe("Timeout or fixed sleep in milliseconds (default 8000 if condition given, else 1000)"),
      tabId: z5.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField
    },
    ({ text, selector, urlIncludes, hidden, frameId, ms, tabId, browser }) => withToolErrorHandling(() => {
      const hasCondition = Boolean(text || selector || urlIncludes);
      const timeoutMs = ms ?? (hasCondition ? 8e3 : 1e3);
      return hub.callExtension(
        "wait",
        { text, selector, urlIncludes, hidden: hidden ?? false, frameId, ms: timeoutMs, tabId, browser },
        timeoutMs + 5e3
      );
    })
  );
  server.tool(
    "chrome_batch",
    "Execute a sequence of browser actions (click, double_click, hover, drag, fill, set_input_files, dialog, press_key, scroll, wait, navigate, reload_tab, history, snapshot, evaluate, set_status) in a single MCP round-trip to minimize latency.",
    {
      actions: z5.array(
        z5.object({
          action: z5.enum([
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
            "set_status"
          ]),
          params: z5.record(z5.any()).optional()
        })
      ).min(1).max(30).describe("Ordered list of actions to execute sequentially"),
      tabId: z5.number().int().optional().describe("Default tabId applied to steps that omit tabId"),
      stopOnError: z5.boolean().optional().describe("Stop immediately on first step error (default true)"),
      browser: browserSchemaField
    },
    ({ actions, tabId, stopOnError, browser }) => withToolErrorHandling(
      () => hub.callExtension("batch", { actions, tabId, stopOnError: stopOnError ?? true, browser }, 6e4)
    )
  );
}

// mcp-server/src/tools/debug-tools.js
import { z as z6 } from "zod";
function registerDebugTools(server, hub) {
  server.tool(
    "chrome_console",
    "Capture or read browser console logs (console.log/warn/error and uncaught errors) for a Chrome tab via chrome.debugger.",
    {
      action: z6.enum(["enable", "read", "clear", "disable"]).describe("Enable capture, read buffered logs, clear buffer, or disable capture"),
      level: z6.enum(["all", "log", "info", "warn", "error"]).optional().describe("Filter read logs by severity level (default all)"),
      limit: z6.number().int().min(1).max(200).optional().describe("Maximum number of latest log entries to return (default 50)"),
      tabId: z6.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ action, level, limit, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("console", {
        action,
        level: level ?? "all",
        limit: limit ?? 50,
        tabId,
        browser
      })
    )
  );
  server.tool(
    "chrome_network",
    "Capture or inspect HTTP/XHR/Fetch network requests and status codes for a Chrome/Chromium tab via chrome.debugger.",
    {
      action: z6.enum(["enable", "read", "clear", "disable"]).describe("Enable network tracking, read captured requests, clear buffer, or disable tracking"),
      urlIncludes: z6.string().optional().describe("Filter captured requests whose URL contains this substring"),
      failedOnly: z6.boolean().optional().describe("Only return failed or HTTP >= 400 requests (default false)"),
      limit: z6.number().int().min(1).max(200).optional().describe("Maximum number of latest requests to return (default 50)"),
      tabId: z6.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ action, urlIncludes, failedOnly, limit, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("network", {
        action,
        urlIncludes,
        failedOnly: failedOnly ?? false,
        limit: limit ?? 50,
        tabId,
        browser
      })
    )
  );
  server.tool(
    "chrome_evaluate",
    "Evaluate a JavaScript expression or async function body in the page's MAIN world and return its JSON-serializable result.",
    {
      expression: z6.string().min(1).describe("JavaScript expression or async IIFE to evaluate in the page context"),
      frameId: z6.number().int().optional().describe("Optional iframe frameId"),
      awaitPromise: z6.boolean().optional().describe("Await returned Promise if expression evaluates to a Promise (default true)"),
      trusted: z6.boolean().optional().describe("Use CDP Runtime.evaluate instead of chrome.scripting.executeScript (default false)"),
      tabId: z6.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      browser: browserSchemaField
    },
    ({ expression, frameId, awaitPromise, trusted, tabId, browser }) => withToolErrorHandling(
      () => hub.callExtension("evaluate", {
        expression,
        frameId,
        awaitPromise: awaitPromise ?? true,
        trusted: trusted ?? false,
        tabId,
        browser
      })
    )
  );
}

// mcp-server/src/index.js
function isDaemonMode(argv) {
  return argv.includes("--daemon") || argv.includes("--hub-only");
}
async function main() {
  const hub = new BridgeHubManager(BRIDGE_CONFIG);
  hub.start();
  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (isDaemonMode(process.argv.slice(2))) {
    console.error("[chrome-agent-bridge] \u8FD0\u884C\u4E8E\u7EAF\u5B88\u62A4\u6A21\u5F0F (--daemon)");
    return;
  }
  const server = new McpServer({
    name: BRIDGE_CONFIG.serverName,
    version: BRIDGE_CONFIG.serverVersion
  });
  registerAllTools(server, hub, [
    registerStatusTools,
    registerTabTools,
    registerInspectTools,
    registerActionTools,
    registerDebugTools
  ]);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[chrome-agent-bridge] MCP stdio \u901A\u9053\u5DF2\u8FDE\u63A5");
}
main().catch((err) => {
  console.error("[chrome-agent-bridge] \u542F\u52A8\u81F4\u547D\u9519\u8BEF:", err);
  process.exit(1);
});
