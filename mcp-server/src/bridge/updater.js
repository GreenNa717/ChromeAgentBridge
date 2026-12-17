/**
 * GitHub 自动检测更新与一键拉取重建模块
 *
 * 职责说明：
 * 1. 自动对比本地仓库 `package.json` 版本号、Git HEAD 提交与 GitHub 远端最新分支状态。
 * 2. 提供内存缓存（默认 10 分钟），避免弹窗与托盘高频触发 GitHub API 速率限制。
 * 3. 支持在一键确认后执行快速前向拉取（`git pull --ff-only`）并调用构建脚本重建产物。
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareSemver } from "../../../shared/semver.js";
import { getBridgeDataDir } from "./auth.js";

export { compareSemver };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
// 源码位于 src/bridge/，esbuild 产物则位于 dist/，不能越过应用根目录操作上层仓库。
const PROJECT_ROOT = path.resolve(MODULE_DIR, path.basename(MODULE_DIR) === "dist" ? "../.." : "../../..");
const DEFAULT_GITHUB_OWNER = "GreenNa717";
const DEFAULT_GITHUB_REPO = "ChromeAgentBridge";
const DEFAULT_BRANCH = "main";
const CACHE_TTL_MS = 10 * 60 * 1000;
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

/**
 * 异步执行外部子进程并收集标准输出
 * @param {string} command 可执行文件
 * @param {string[]} args 参数数组
 * @param {{ cwd?: string, timeoutMs?: number }} [options] 执行选项
 * @returns {Promise<{ stdout: string, stderr: string }>} 执行输出
 */
function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd || PROJECT_ROOT,
        timeout: options.timeoutMs || 15000,
        windowsHide: true,
        shell: options.shell === true,
        maxBuffer: 4 * 1024 * 1024,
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

/**
 * 从 Git origin URL 中提取 GitHub owner 与 repo 名称
 * @param {string} remoteUrl 远程地址
 * @returns {{ owner: string, repo: string }} 仓库归属信息
 */
function parseGithubRepo(remoteUrl) {
  const match = String(remoteUrl || "").match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i);
  if (!match) {
    return { owner: DEFAULT_GITHUB_OWNER, repo: DEFAULT_GITHUB_REPO };
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * 带超时控制的 JSON/文本 HTTP GET 请求
 * @param {string} url 目标地址
 * @param {number} [timeoutMs] 超时毫秒数
 * @returns {Promise<Response>} Fetch 响应对象
 */
async function fetchWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "ChromeAgentBridge-Updater",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 项目更新检查与自动更新管理器类
 */
export class UpdateManager {
  /**
   * 初始化更新管理器
   * @param {string} [projectRoot] 仓库根目录路径
   * @param {string} [cacheFilePath] 磁盘缓存文件绝对路径（默认置于用户目录）
   */
  constructor(projectRoot = PROJECT_ROOT, cacheFilePath = path.join(getBridgeDataDir(), "update-cache.json")) {
    /** 仓库根目录 */
    this.projectRoot = projectRoot;
    /** 磁盘缓存文件（跨短命 CLI 子进程共享 10 分钟 GitHub 查询结果） */
    this.cacheFilePath = cacheFilePath;
    /** 最近一次更新检测缓存结果 */
    this.cachedResult = null;
    /** 最近一次成功检测时间戳 */
    this.cachedAt = 0;
    /** 防止并发触发更新的互斥 Promise */
    this.applyingPromise = null;
  }

  /**
   * 从磁盘读取仍在 10 分钟有效期内的检测缓存（并校验本地分支/提交是否未发生切换）
   * @param {string} branch 当前分支
   * @param {string} currentCommitShort 当前短提交哈希
   * @returns {Record<string, any> | null} 命中缓存时返回结果
   */
  readPersistentCache(branch, currentCommitShort) {
    const now = Date.now();
    if (
      this.cachedResult &&
      now - this.cachedAt < CACHE_TTL_MS &&
      this.cachedResult.branch === branch &&
      this.cachedResult.currentCommit === currentCommitShort
    ) {
      return { ...this.cachedResult, cached: true };
    }

    try {
      if (!fs.existsSync(this.cacheFilePath)) return null;
      const disk = JSON.parse(fs.readFileSync(this.cacheFilePath, "utf8"));
      if (
        disk &&
        typeof disk.cachedAt === "number" &&
        now - disk.cachedAt < CACHE_TTL_MS &&
        disk.result &&
        disk.result.branch === branch &&
        disk.result.currentCommit === currentCommitShort
      ) {
        this.cachedResult = disk.result;
        this.cachedAt = disk.cachedAt;
        return { ...disk.result, cached: true };
      }
    } catch {
      // 忽略损坏缓存文件
    }
    return null;
  }

  /**
   * 将成功检测的结果写入磁盘缓存
   */
  writePersistentCache(result, cachedAt) {
    this.cachedResult = result;
    this.cachedAt = cachedAt;
    try {
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true });
      fs.writeFileSync(
        this.cacheFilePath,
        JSON.stringify({ cachedAt, result }),
        "utf8"
      );
    } catch {
      // 忽略磁盘缓存写入失败
    }
  }

  /**
   * 清空内存与磁盘更新缓存
   */
  clearCache() {
    this.cachedResult = null;
    this.cachedAt = 0;
    try {
      if (fs.existsSync(this.cacheFilePath)) {
        fs.unlinkSync(this.cacheFilePath);
      }
    } catch {
      // 忽略删除异常
    }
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
      // 忽略读取异常
    }

    let currentCommit = "";
    let currentCommitShort = "";
    let branch = DEFAULT_BRANCH;
    let owner = DEFAULT_GITHUB_OWNER;
    let repo = DEFAULT_GITHUB_REPO;
    let isGitRepo = false;
    let dirty = false;

    // 免安装包即使解压在其它 Git 工作区内，也绝不能在那里执行拉取或构建。
    if (!fs.existsSync(path.join(this.projectRoot, ".git"))) {
      return { currentVersion, currentCommit, currentCommitShort, branch, owner, repo, isGitRepo, dirty };
    }

    try {
      const headRes = await runCommand("git", ["rev-parse", "HEAD"], {
        cwd: this.projectRoot,
        timeoutMs: 4000,
      });
      currentCommit = headRes.stdout.trim();
      currentCommitShort = currentCommit.slice(0, 7);
      isGitRepo = Boolean(currentCommit);

      const branchRes = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: this.projectRoot,
        timeoutMs: 4000,
      });
      const detectedBranch = branchRes.stdout.trim();
      if (detectedBranch && detectedBranch !== "HEAD") {
        branch = detectedBranch;
      }

      const remoteRes = await runCommand("git", ["remote", "get-url", "origin"], {
        cwd: this.projectRoot,
        timeoutMs: 4000,
      });
      const parsed = parseGithubRepo(remoteRes.stdout.trim());
      owner = parsed.owner;
      repo = parsed.repo;

      const statusRes = await runCommand("git", ["status", "--porcelain"], {
        cwd: this.projectRoot,
        timeoutMs: 4000,
      });
      dirty = statusRes.stdout.trim().length > 0;
    } catch {
      // 非 Git 目录或未安装 Git 时回退仅按版本号检测
    }

    return {
      currentVersion,
      currentCommit,
      currentCommitShort,
      branch,
      owner,
      repo,
      isGitRepo,
      dirty,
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
        timeoutMs: 4000,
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
    const local = await this.getLocalRepoInfo();
    if (!force) {
      const hit = this.readPersistentCache(local.branch, local.currentCommitShort);
      if (hit) return hit;
    }

    const now = Date.now();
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
        fetchWithTimeout(apiCommitUrl, 6000),
        fetchWithTimeout(rawPkgUrl, 6000).catch(() => null),
      ]);

      if (!commitResp.ok) {
        throw new Error(`GitHub API HTTP ${commitResp.status}`);
      }
      const commitJson = await commitResp.json();
      latestCommit = String(commitJson?.sha || "").trim();
      latestCommitShort = latestCommit ? latestCommit.slice(0, 7) : "";
      latestMessage = String(commitJson?.commit?.message || "")
        .split(/\r?\n/)[0]
        .trim();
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

    const checkedAt = new Date().toISOString();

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
        reason: `检查更新失败: ${errorMsg}`,
        error: errorMsg,
      };
    }

    const versionHigher = compareSemver(latestVersion, local.currentVersion) > 0;
    let hasUpdate = false;
    let reason = "已是最新版本";

    if (versionHigher) {
      hasUpdate = true;
      reason = `发现新版本 v${latestVersion}（当前 v${local.currentVersion}）`;
    } else if (local.isGitRepo && latestCommit && local.currentCommit && latestCommit !== local.currentCommit) {
      const ahead = await this.isCommitAlreadyInLocalHistory(latestCommit);
      if (ahead) {
        hasUpdate = false;
        reason = `本地提交领先远端（v${local.currentVersion} · ${local.currentCommitShort}）`;
      } else {
        hasUpdate = true;
        reason = `发现新提交 ${latestCommitShort}${latestMessage ? `：${latestMessage}` : ""}`;
      }
    } else if (!local.isGitRepo && compareSemver(latestVersion, local.currentVersion) === 0) {
      hasUpdate = false;
      reason = `已是最新版本 (v${local.currentVersion})`;
    } else {
      hasUpdate = false;
      reason = `已是最新版本 (v${local.currentVersion}${local.currentCommitShort ? ` · ${local.currentCommitShort}` : ""})`;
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
      reason,
    };

    this.writePersistentCache(result, now);
    return result;
  }

  /**
   * 拉取 GitHub 最新代码并重新构建运行产物（JS Bundle + 必要时桌面托盘 exe）
   * @param {{ skipExe?: boolean }} [options] 更新构建选项
   * @returns {Promise<Record<string, any>>} 更新执行结果
   */
  async applyUpdate(options = {}) {
    if (this.applyingPromise) {
      return this.applyingPromise;
    }

    this.applyingPromise = this.performUpdate(options);
    try {
      return await this.applyingPromise;
    } finally {
      this.applyingPromise = null;
    }
  }

  /**
   * 检测两次提交之间依赖清单或托盘 C# 源码是否发生变化
   * @param {string} fromCommit 起始提交
   * @param {string} toCommit 目标提交
   * @returns {Promise<{ rootDeps: boolean, mcpDeps: boolean, trayChanged: boolean }>}
   */
  async detectUpdateScopes(fromCommit, toCommit) {
    if (!fromCommit || !toCommit || fromCommit === toCommit) {
      return { rootDeps: false, mcpDeps: false, mcpChanged: false, trayChanged: false };
    }
    try {
      const diffRes = await runCommand(
        "git",
        ["diff", "--name-only", `${fromCommit}..${toCommit}`],
        { cwd: this.projectRoot, timeoutMs: 5000 }
      );
      const changedFiles = diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return {
        rootDeps: changedFiles.some((f) => f === "package.json" || f === "package-lock.json"),
        mcpDeps: changedFiles.some((f) => f === "mcp-server/package.json" || f === "mcp-server/package-lock.json"),
        mcpChanged: changedFiles.some((f) => f.startsWith("mcp-server/") || f.startsWith("shared/")),
        trayChanged: changedFiles.some((f) => f.startsWith("desktop-tray/")),
      };
    } catch {
      return { rootDeps: true, mcpDeps: true, mcpChanged: true, trayChanged: true };
    }
  }

  /**
   * 执行实际 Git 快进拉取、按需同步 npm 依赖与智能构建流水线
   * @param {{ skipExe?: boolean }} [options] 执行选项
   * @returns {Promise<Record<string, any>>} 执行结果
   */
  async performUpdate(options = {}) {
    const before = await this.getLocalRepoInfo();
    if (!before.isGitRepo) {
      return {
        ok: false,
        updated: false,
        error: "当前目录不是 Git 仓库，请前往 GitHub 下载最新版本。",
      };
    }
    if (before.dirty) {
      return {
        ok: false,
        updated: false,
        error: "检测到本地工作区存在未提交改动，已中止自动更新以保护本地修改。",
      };
    }

    await runCommand(
      "git",
      this.buildGitArgs(["pull", "--ff-only", "origin", before.branch]),
      { cwd: this.projectRoot, timeoutMs: 45000 }
    );

    const after = await this.getLocalRepoInfo();
    const changed = after.currentCommit !== before.currentCommit || after.currentVersion !== before.currentVersion;
    let exePendingRestart = false;
    let exePendingPath = "";
    let mcpChanged = false;

    if (changed) {
      const scopes = await this.detectUpdateScopes(before.currentCommit, after.currentCommit);
      mcpChanged = Boolean(scopes.mcpChanged);
      if (scopes.rootDeps) {
        await runCommand(NPM_BIN, ["install"], { cwd: this.projectRoot, timeoutMs: 60000, shell: true });
      }
      if (scopes.mcpDeps) {
        await runCommand(NPM_BIN, ["--prefix", "mcp-server", "install"], { cwd: this.projectRoot, timeoutMs: 60000, shell: true });
      }

      const buildScript = path.join(this.projectRoot, "scripts", "build.mjs");
      if (!scopes.trayChanged) {
        await runCommand(process.execPath, [buildScript, "--js-only", "--no-reload"], {
          cwd: this.projectRoot,
          timeoutMs: 60000,
        });
      } else if (options.skipExe) {
        await runCommand(process.execPath, [buildScript, "--exe-pending", "--no-reload"], {
          cwd: this.projectRoot,
          timeoutMs: 60000,
        });
        exePendingRestart = true;
        exePendingPath = path.join(this.projectRoot, "dist", "ChromeAgentBridge.exe.pending");
      } else {
        try {
          await runCommand(process.execPath, [buildScript, "--no-reload"], {
            cwd: this.projectRoot,
            timeoutMs: 60000,
          });
        } catch {
          // 若主 exe 正在运行被锁，回退输出 .pending 镜像供重启自替换
          await runCommand(process.execPath, [buildScript, "--exe-pending", "--no-reload"], {
            cwd: this.projectRoot,
            timeoutMs: 60000,
          });
          exePendingRestart = true;
          exePendingPath = path.join(this.projectRoot, "dist", "ChromeAgentBridge.exe.pending");
        }
      }
    }

    this.clearCache();

    return {
      ok: true,
      updated: changed,
      mcpChanged,
      hubRestartRequired: Boolean(changed && mcpChanged),
      exePendingRestart,
      exePendingPath,
      previousVersion: before.currentVersion,
      currentVersion: after.currentVersion,
      previousCommit: before.currentCommitShort,
      currentCommit: after.currentCommitShort,
      message: changed
        ? exePendingRestart
          ? `已更新到 v${after.currentVersion} (${after.currentCommitShort})，新版桌面端镜像已就绪，重启托盘即可自动生效。`
          : mcpChanged
            ? `已更新到 v${after.currentVersion} (${after.currentCommitShort}) 并完成重建（后端已更新，建议重启托盘/MCP 服务）。`
            : `已更新到 v${after.currentVersion} (${after.currentCommitShort}) 并完成重建。`
        : `当前已处于最新提交 (${after.currentCommitShort})，无需重复更新。`,
    };
  }
}

// 支持作为独立 CLI 脚本直接调用（供离线桌面端复用同一份检测/更新逻辑，避免多语言重复实现）
if (process.argv[1] && path.basename(process.argv[1]) === "updater.js" &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const manager = new UpdateManager();
  (async () => {
    const output = args.has("--apply")
      ? await manager.applyUpdate({ skipExe: args.has("--skip-exe") })
      : await manager.checkForUpdates({ force: args.has("--force") });
    process.stdout.write(JSON.stringify(output));
    process.exit(output?.ok === false ? 1 : 0);
  })().catch((err) => {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    process.exit(1);
  });
}
