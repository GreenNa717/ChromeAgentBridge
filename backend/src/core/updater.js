/**
 * GitHub 自动检测更新与拉取重建模块
 *
 * 职责说明：
 * 1. 自动对比本地仓库 `package.json` 版本号、Git HEAD 提交与 GitHub 远端最新分支状态。
 * 2. 将 10 分钟检测缓存直接存储在 SQLite `cache_entries` 表中，不再散落独立缓存文件。
 * 3. 支持一键快进拉取（`git pull --ff-only`）并按变更范围智能重建产物。
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_META } from "../../../shared/constants.js";
import { compareSemver } from "../../../shared/semver.js";
import { getBridgeDatabase } from "../../../database/repositories.js";

export { compareSemver };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
// 源码位于 backend/src/core/，esbuild 产物位于 backend/dist/
const PROJECT_ROOT = path.resolve(MODULE_DIR, path.basename(MODULE_DIR) === "dist" ? "../.." : "../../..");
const CACHE_KEY = "github_update_check";
const CACHE_TTL_MS = 10 * 60 * 1000;
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm";

/**
 * 异步执行外部命令并收集标准输出
 * @param {string} command 命令名或路径
 * @param {string[]} args 参数数组
 * @param {{ cwd?: string, timeoutMs?: number, shell?: boolean }} [options={}] 执行选项
 * @returns {Promise<{ stdout: string, stderr: string }>}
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
 * 从 Git remote URL 中解析 GitHub 仓库 owner 与 repo
 * @param {string} remoteUrl 远程地址
 * @returns {{ owner: string, repo: string }}
 */
function parseGithubRepo(remoteUrl) {
  const match = String(remoteUrl || "").match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/i);
  if (!match) {
    return { owner: APP_META.githubOwner, repo: APP_META.githubRepo };
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * 带超时控制的 GitHub 只读 GET 请求
 * @param {string} url 目标地址
 * @param {number} [timeoutMs=6000] 超时毫秒数
 * @returns {Promise<Response>}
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
        "User-Agent": `${APP_META.productName}-Updater`,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 项目版本检测与自动更新管理器类
 */
export class UpdateManager {
  /**
   * 初始化更新管理器
   * @param {string} [projectRoot] 仓库根目录路径
   * @param {import("../../../database/repositories.js").BridgeDatabase | null} [database] 可注入数据库实例
   */
  constructor(projectRoot = PROJECT_ROOT, database = null) {
    /** 仓库根目录 */
    this.projectRoot = projectRoot;
    /** 持久化数据库门面（延迟获取或注入） */
    this.database = database;
    /** 内存级缓存结果 */
    this.cachedResult = null;
    /** 内存缓存写入时间戳 */
    this.cachedAt = 0;
    /** 防重入更新 Promise */
    this.applyingPromise = null;
  }

  /**
   * 获取当前使用的缓存仓储（容错处理异常环境）
   * @returns {import("../../../database/repositories.js").CacheRepository | null}
   */
  getCacheRepo() {
    try {
      return (this.database || getBridgeDatabase()).cache;
    } catch {
      return null;
    }
  }

  /**
   * 读取尚在 10 分钟有效期内的更新检测缓存
   * @param {string} branch 当前分支
   * @param {string} currentCommitShort 当前短提交哈希
   * @returns {Record<string, any> | null}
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

    const stored = this.getCacheRepo()?.get(CACHE_KEY, CACHE_TTL_MS);
    if (
      stored &&
      stored.branch === branch &&
      stored.currentCommit === currentCommitShort
    ) {
      this.cachedResult = stored;
      this.cachedAt = now;
      return { ...stored, cached: true };
    }
    return null;
  }

  /**
   * 持久化保存最新更新检测结果
   * @param {Record<string, any>} result 检测结果
   * @param {number} cachedAt 时间戳
   */
  writePersistentCache(result, cachedAt) {
    this.cachedResult = result;
    this.cachedAt = cachedAt;
    try {
      this.getCacheRepo()?.set(CACHE_KEY, result);
    } catch {
      // 忽略缓存写入异常
    }
  }

  /**
   * 清空内存与数据库中的更新检测缓存
   */
  clearCache() {
    this.cachedResult = null;
    this.cachedAt = 0;
    try {
      this.getCacheRepo()?.delete(CACHE_KEY);
    } catch {
      // 忽略异常
    }
  }

  /**
   * 构造 Git 参数列表（存在自定义 CA 时自动切换 OpenSSL 后端）
   * @param {string[]} args 原始参数
   * @returns {string[]}
   */
  buildGitArgs(args) {
    return process.env.GIT_SSL_CAINFO ? ["-c", "http.sslBackend=openssl", ...args] : args;
  }

  /**
   * 读取本地仓库版本号、分支、当前提交与工作区洁净度
   * @returns {Promise<Record<string, any>>}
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
    let branch = APP_META.githubBranch;
    let owner = APP_META.githubOwner;
    let repo = APP_META.githubRepo;
    let isGitRepo = false;
    let dirty = false;

    if (!fs.existsSync(path.join(this.projectRoot, ".git"))) {
      return { currentVersion, currentCommit, currentCommitShort, branch, owner, repo, isGitRepo, dirty };
    }

    try {
      const headRes = await runCommand("git", ["rev-parse", "HEAD"], { cwd: this.projectRoot, timeoutMs: 4000 });
      currentCommit = headRes.stdout.trim();
      currentCommitShort = currentCommit.slice(0, 7);
      isGitRepo = Boolean(currentCommit);

      const branchRes = await runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.projectRoot, timeoutMs: 4000 });
      const detectedBranch = branchRes.stdout.trim();
      if (detectedBranch && detectedBranch !== "HEAD") branch = detectedBranch;

      const remoteRes = await runCommand("git", ["remote", "get-url", "origin"], { cwd: this.projectRoot, timeoutMs: 4000 });
      const parsed = parseGithubRepo(remoteRes.stdout.trim());
      owner = parsed.owner;
      repo = parsed.repo;

      const statusRes = await runCommand("git", ["status", "--porcelain"], { cwd: this.projectRoot, timeoutMs: 4000 });
      dirty = statusRes.stdout.trim().length > 0;
    } catch {
      // 非 Git 环境回退仅按版本号检测
    }

    return { currentVersion, currentCommit, currentCommitShort, branch, owner, repo, isGitRepo, dirty };
  }

  /**
   * 判断远端提交是否已被本地历史包含（防止本地领先远端时误报更新）
   * @param {string} latestCommit 远端提交哈希
   * @returns {Promise<boolean>}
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
   * @param {{ force?: boolean }} [options={}] 检测选项
   * @returns {Promise<Record<string, any>>}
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
      if (!commitResp.ok) throw new Error(`GitHub API HTTP ${commitResp.status}`);
      const commitJson = await commitResp.json();
      latestCommit = String(commitJson?.sha || "").trim();
      latestCommitShort = latestCommit ? latestCommit.slice(0, 7) : "";
      latestMessage = String(commitJson?.commit?.message || "").split(/\r?\n/)[0].trim();
      latestDate = String(commitJson?.commit?.author?.date || "").trim();

      if (pkgResp && pkgResp.ok) {
        const remotePkg = await pkgResp.json();
        if (remotePkg?.version) latestVersion = String(remotePkg.version).trim();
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
   * 拉取最新代码并智能重建（防重入互斥）
   * @param {{ skipExe?: boolean }} [options={}] 更新选项
   * @returns {Promise<Record<string, any>>}
   */
  async applyUpdate(options = {}) {
    if (this.applyingPromise) return this.applyingPromise;
    this.applyingPromise = this.performUpdate(options);
    try {
      return await this.applyingPromise;
    } finally {
      this.applyingPromise = null;
    }
  }

  /**
   * 检测两次提交之间涉及哪些层级变更（按需安装依赖与重建）
   * @param {string} fromCommit 起始提交
   * @param {string} toCommit 目标提交
   * @returns {Promise<{ rootDeps: boolean, backendDeps: boolean, backendChanged: boolean, desktopChanged: boolean }>}
   */
  async detectUpdateScopes(fromCommit, toCommit) {
    if (!fromCommit || !toCommit || fromCommit === toCommit) {
      return { rootDeps: false, backendDeps: false, backendChanged: false, desktopChanged: false };
    }
    try {
      const diffRes = await runCommand(
        "git",
        ["diff", "--name-only", `${fromCommit}..${toCommit}`],
        { cwd: this.projectRoot, timeoutMs: 5000 }
      );
      const changed = diffRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      return {
        rootDeps: changed.some((f) => f === "package.json" || f === "package-lock.json"),
        backendDeps: changed.some((f) => f === "backend/package.json" || f === "backend/package-lock.json"),
        backendChanged: changed.some(
          (f) => f.startsWith("backend/") || f.startsWith("database/") || f.startsWith("shared/")
        ),
        desktopChanged: changed.some((f) => f.startsWith("frontend/desktop/")),
      };
    } catch {
      return { rootDeps: true, backendDeps: true, backendChanged: true, desktopChanged: true };
    }
  }

  /**
   * 执行 Git 快进拉取与按需编译
   * @param {{ skipExe?: boolean }} [options={}] 执行选项
   * @returns {Promise<Record<string, any>>}
   */
  async performUpdate(options = {}) {
    const before = await this.getLocalRepoInfo();
    if (!before.isGitRepo) {
      return { ok: false, updated: false, error: "当前目录不是 Git 仓库，请前往 GitHub 下载最新版本。" };
    }
    if (before.dirty) {
      return { ok: false, updated: false, error: "检测到本地存在未提交改动，已中止自动更新以保护修改。" };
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
    let backendChanged = false;

    if (changed) {
      const scopes = await this.detectUpdateScopes(before.currentCommit, after.currentCommit);
      backendChanged = Boolean(scopes.backendChanged);
      if (scopes.rootDeps) {
        await runCommand(NPM_BIN, ["install"], { cwd: this.projectRoot, timeoutMs: 60000, shell: true });
      }
      if (scopes.backendDeps) {
        await runCommand(NPM_BIN, ["--prefix", "backend", "install"], { cwd: this.projectRoot, timeoutMs: 60000, shell: true });
      }

      const buildScript = path.join(this.projectRoot, "scripts", "build.mjs");
      const pendingName = `${APP_META.productName}.exe.pending`;
      if (!scopes.desktopChanged) {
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
        exePendingPath = path.join(this.projectRoot, "dist", pendingName);
      } else {
        try {
          await runCommand(process.execPath, [buildScript, "--no-reload"], {
            cwd: this.projectRoot,
            timeoutMs: 60000,
          });
        } catch {
          await runCommand(process.execPath, [buildScript, "--exe-pending", "--no-reload"], {
            cwd: this.projectRoot,
            timeoutMs: 60000,
          });
          exePendingRestart = true;
          exePendingPath = path.join(this.projectRoot, "dist", pendingName);
        }
      }
    }

    this.clearCache();

    return {
      ok: true,
      updated: changed,
      backendChanged,
      hubRestartRequired: Boolean(changed && backendChanged),
      exePendingRestart,
      exePendingPath,
      previousVersion: before.currentVersion,
      currentVersion: after.currentVersion,
      previousCommit: before.currentCommitShort,
      currentCommit: after.currentCommitShort,
      message: changed
        ? exePendingRestart
          ? `已更新到 v${after.currentVersion} (${after.currentCommitShort})，新版客户端已就绪，重启即可生效。`
          : `已更新到 v${after.currentVersion} (${after.currentCommitShort}) 并完成重建。`
        : `当前已处于最新提交 (${after.currentCommitShort})，无需重复更新。`,
    };
  }
}

// 允许桌面端离线时直接作为 CLI 调用（避免 C# 重复实现 Git/GitHub 更新逻辑）
if (
  process.argv[1] &&
  path.basename(process.argv[1]) === "updater.js" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = new Set(process.argv.slice(2));
  const manager = new UpdateManager();
  (async () => {
    const output = args.has("--apply")
      ? await manager.applyUpdate({ skipExe: args.has("--skip-exe") })
      : await manager.checkForUpdates({ force: args.has("--force") });
    process.stdout.write(JSON.stringify(output));
    process.exit(output?.ok === false ? 1 : 0);
  })().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
