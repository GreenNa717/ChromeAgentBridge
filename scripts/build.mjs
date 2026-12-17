/**
 * ChromeAgentBridge 一键快速构建与打包脚本
 *
 * 职责说明：
 * 1. 使用 esbuild 并行编译后端（mcp-server/dist/index.js）与扩展前后端（extension/dist/*.js）。
 * 2. 使用 Windows 内置 .NET csc.exe 将桌面托盘程序编译为轻量单文件 `dist/ChromeAgentBridge.exe`。
 * 3. 调用 `--register-shortcut` 自动刷新 Windows 开始菜单快捷方式以便在 Windows 搜索中被检索。
 * 4. 刷新本机启动入口、按需温和重载扩展，可额外生成带运行时的免安装客户端。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ensureLocalBridgeToken } from "../mcp-server/src/bridge/auth.js";
import { registerNativeMessagingHosts, readLocalTrayConfig } from "../mcp-server/src/bridge/native-host.js";
import { pauseClient, resumeClient } from "./client-process.mjs";
import { packageClient } from "./package-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const BRIDGE_PORT = readLocalTrayConfig().port;

/** 解析命令行开关 */
const args = new Set(process.argv.slice(2));
const jsOnly = args.has("--js-only");
const exeOnly = args.has("--exe-only");
const exePending = args.has("--exe-pending");
const noReload = args.has("--no-reload");
/** 纯构建不注册系统入口、不启动程序、不接触运行中的浏览器。 */
const artifactsOnly = args.has("--artifacts-only");
/** 同一次编译同时输出含运行时的免安装 ZIP。 */
const withClient = args.has("--client");

/**
 * 并行编译后端与扩展前端 JS 产物
 * @returns {Promise<import("esbuild").BuildResult>} 部署模块的依赖元数据，供便携包收集许可。
 */
async function buildJsBundles() {
  const t0 = performance.now();
  if (!artifactsOnly) ensureLocalBridgeToken();

  const [deployment] = await Promise.all([
    // 独立的配置管理工具，不由 MCP 主服务加载，也不向浏览器暴露写入接口。
    build({
      absWorkingDir: ROOT_DIR, entryPoints: ["client/deploy.js"],
      outfile: path.join(ROOT_DIR, "mcp-server/dist/deploy.js"),
      // jsonc-parser 的 UMD 入口使用动态 require，必须选 ESM 入口才能在无 node_modules 的发行包中运行。
      mainFields: ["module", "main"],
      bundle: true, platform: "node", format: "esm", target: "node20", metafile: true,
    }),
    // 高频 Native Messaging 配对独立编译，避免为读取配置而加载整个 MCP SDK。
    build({
      absWorkingDir: ROOT_DIR, entryPoints: ["mcp-server/src/bridge/native-host.js"],
      outfile: path.join(ROOT_DIR, "mcp-server/dist/native.js"),
      bundle: true, platform: "node", format: "esm", target: "node20",
    }),
    // 后端 MCP Server（保留外部 node_modules 引用以保持产物精简）
    build({
      entryPoints: [path.join(ROOT_DIR, "mcp-server/src/index.js")],
      outfile: path.join(ROOT_DIR, "mcp-server/dist/index.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      packages: "external",
      sourcemap: false,
      logLevel: "warning",
    }),
    // 扩展后台 Service Worker
    build({
      entryPoints: [path.join(ROOT_DIR, "extension/src/background/index.js")],
      outfile: path.join(ROOT_DIR, "extension/dist/background.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
    // 扩展页面注入脚本
    build({
      entryPoints: [path.join(ROOT_DIR, "extension/src/content/index.js")],
      outfile: path.join(ROOT_DIR, "extension/dist/content.js"),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
    // 扩展弹窗前端脚本
    build({
      entryPoints: [path.join(ROOT_DIR, "extension/src/popup/index.js")],
      outfile: path.join(ROOT_DIR, "extension/dist/popup.js"),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
  ]);

  const dt = Math.round(performance.now() - t0);
  console.log(`[build] 前后端 JS 编译完成 (${dt} ms)`);
  return deployment;
}

/**
 * 基于已编译的扩展产物生成 Firefox MV3 兼容包（`dist/firefox-extension/`）
 * 自动适配 `background.html`、`browser_specific_settings.gecko` 并剔除 Firefox 不支持的 `debugger` / `tabGroups` 权限
 */
function buildFirefoxExtensionPackage() {
  const srcExtDir = path.join(ROOT_DIR, "extension");
  const outDir = path.join(ROOT_DIR, "dist", "firefox-extension");
  const outDistDir = path.join(outDir, "dist");
  fs.mkdirSync(outDistDir, { recursive: true });

  for (const file of ["background.js", "content.js", "popup.js"]) {
    fs.copyFileSync(path.join(srcExtDir, "dist", file), path.join(outDistDir, file));
  }
  for (const file of ["popup.html", "popup.css"]) {
    fs.copyFileSync(path.join(srcExtDir, file), path.join(outDir, file));
  }

  fs.writeFileSync(
    path.join(outDir, "background.html"),
    '<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module" src="dist/background.js"></script></body></html>\n',
    "utf8"
  );

  const rawManifest = JSON.parse(fs.readFileSync(path.join(srcExtDir, "manifest.json"), "utf8"));
  const { key: _chromiumKey, ...restManifest } = rawManifest;
  const ffPermissions = (rawManifest.permissions || []).filter(
    (p) => p !== "debugger" && p !== "tabGroups"
  );
  const ffManifest = {
    ...restManifest,
    permissions: ffPermissions,
    background: {
      page: "background.html",
    },
    browser_specific_settings: {
      gecko: {
        id: "chrome-agent-bridge@local",
        strict_min_version: "112.0",
      },
    },
  };
  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(ffManifest, null, 2) + "\n",
    "utf8"
  );
  console.log(`[build] Firefox 兼容扩展已生成: ${outDir}`);
}

/**
 * 查找 Windows 本机自带的 .NET Framework C# 编译器 `csc.exe`
 * @returns {string} 编译器绝对路径
 */
function findCscCompiler() {
  const candidates = [
    "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到 Windows .NET Framework csc.exe，无法编译托盘 exe。");
}

/**
 * 编译轻量级 Windows 托盘程序 `dist/ChromeAgentBridge.exe` 并更新开始菜单快捷方式
 */
function buildTrayExe() {
  const t0 = performance.now();
  const csc = findCscCompiler();
  const outDir = path.join(ROOT_DIR, "dist");
  fs.mkdirSync(outDir, { recursive: true });
  const outExe = path.join(outDir, exePending ? "ChromeAgentBridge.exe.pending" : "ChromeAgentBridge.exe");

  const trayDir = path.join(ROOT_DIR, "desktop-tray");
  const csFiles = fs
    .readdirSync(trayDir)
    .filter((f) => f.endsWith(".cs"))
    .map((f) => path.join(trayDir, f));

  if (csFiles.length === 0) {
    throw new Error("desktop-tray 目录中没有找到任何 .cs 源码文件。");
  }

  try {
    execFileSync(
      csc,
      [
        "/nologo",
        "/utf8output",
        "/target:winexe",
        "/optimize+",
        "/platform:anycpu",
        "/r:System.Windows.Forms.dll",
        "/r:System.Drawing.dll",
        "/r:System.Web.Extensions.dll",
        "/r:Microsoft.CSharp.dll",
        `/out:${outExe}`,
        ...csFiles,
      ],
      { stdio: "inherit" }
    );
  } catch (err) {
    throw new Error(
      `编译 ${outExe} 失败（若 ChromeAgentBridge.exe 正在托盘运行，请先退出托盘后再重新执行 npm run build）：${err?.message || err}`
    );
  }

  // 注册 Windows 开始菜单快捷方式（生成 pending 镜像时跳过，由重启替换后再生效）
  if (!exePending && !artifactsOnly) {
    execFileSync(outExe, ["--register-shortcut"], { stdio: "inherit" });
  }

  const sizeKb = Math.round((fs.statSync(outExe).size / 1024) * 10) / 10;
  const dt = Math.round(performance.now() - t0);
  console.log(`[build] Windows 托盘程序打包完成: ${outExe} (${sizeKb} KB, ${dt} ms)`);
}

/**
 * 温和重载在线扩展，保留正在编辑的网页和输入状态。
 * @returns {Promise<void>}
 */
function triggerExtensionAutoReload() {
  return new Promise((resolve) => {
    const token = ensureLocalBridgeToken();
    const body = JSON.stringify({
      action: "reload_extension",
      params: { refreshTabs: false },
    });

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: BRIDGE_PORT,
        path: "/control",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
        timeout: 900,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw);
            if (res.statusCode === 200 && parsed?.ok) {
              console.log("[build] 已通知扩展重载，无需刷新当前页面");
            } else {
              console.log(`[build] 未触发扩展自动重载 (${parsed?.error || res.statusCode})`);
            }
          } catch {
            // 忽略解析异常
          }
          resolve();
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve();
    });
    req.on("error", () => {
      // Hub 未运行属于正常状态，静默跳过
      resolve();
    });

    req.write(body);
    req.end();
  });
}

/**
 * 构建脚本主入口
 */
async function main() {
  const totalStart = performance.now();
  if (withClient && (jsOnly || exeOnly || exePending || process.platform !== "win32")) {
    throw new Error("免安装包需要在 Windows 上同时构建 JS 与 EXE。");
  }
  const windowsBuild = !jsOnly && process.platform === "win32";
  const restore = windowsBuild && !exePending && !artifactsOnly && pauseClient(ROOT_DIR);
  let deployment;
  try {
    if (!exeOnly) {
      deployment = await buildJsBundles();
      buildFirefoxExtensionPackage();
      if (!artifactsOnly) {
        const info = registerNativeMessagingHosts(ROOT_DIR);
        console.log("[build] Native Messaging：" + info.chromiumManifest);
      }
    }
    if (windowsBuild) buildTrayExe();
  } finally {
    if (restore) resumeClient(ROOT_DIR);
  }
  if (!exeOnly && !noReload && !artifactsOnly) await triggerExtensionAutoReload();
  if (withClient) await packageClient(ROOT_DIR, deployment);
  const totalMs = Math.round(performance.now() - totalStart);
  console.log(`[build] 全部构建完成，总耗时 ${totalMs} ms`);
}

main().catch((err) => {
  console.error("[build] 构建失败:", err?.message || err);
  process.exit(1);
});
