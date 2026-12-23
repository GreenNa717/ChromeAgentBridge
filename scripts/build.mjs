/**
 * BrowserAgentBridge 一键构建脚本
 *
 * 职责说明：
 * 1. 并行使用 esbuild 编译后端（`backend/dist/*`）与浏览器扩展（`frontend/extension/dist/*`）。
 * 2. 生成 Firefox 专用兼容包（`dist/firefox-extension/`）。
 * 3. 编译前自动检测并关闭运行中的客户端，使用 Windows 自带 `csc.exe` 构建 `dist/BrowserAgentBridge.exe`，完成后自动恢复运行。
 * 4. 执行旧数据迁移、刷新 Native Messaging 注册表与开始菜单快捷方式，按需温和重载在线扩展。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { APP_META, LEGACY_META } from "../shared/constants.js";
import { migrateLegacyUserData } from "../database/migrate-legacy.js";
import { ensureLocalBridgeToken } from "../backend/src/core/auth.js";
import { readLocalBridgeSettings, registerNativeMessagingHosts } from "../backend/src/core/native-host.js";
import { pauseClient, resumeClient } from "./client-process.mjs";
import { createFirefoxManifest } from "./firefox-manifest.mjs";
import { packageClient } from "./package-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const args = new Set(process.argv.slice(2));
const jsOnly = args.has("--js-only");
const exeOnly = args.has("--exe-only");
const exePending = args.has("--exe-pending");
const noReload = args.has("--no-reload");
const artifactsOnly = args.has("--artifacts-only");
const withClient = args.has("--client");

/**
 * 并行编译后端、部署器、Native Host 与浏览器扩展 JS 产物
 * @returns {Promise<import("esbuild").BuildResult>}
 */
async function buildJsBundles() {
  const t0 = performance.now();
  if (!artifactsOnly) {
    migrateLegacyUserData();
    ensureLocalBridgeToken();
  }

  const [deployment] = await Promise.all([
    build({
      absWorkingDir: ROOT_DIR,
      entryPoints: ["backend/src/deploy/cli.js"],
      outfile: path.join(ROOT_DIR, "backend/dist/deploy.js"),
      mainFields: ["module", "main"],
      conditions: ["import", "module", "default"],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      metafile: true,
      banner: { js: 'import {createRequire as babRequire} from "node:module";const require=babRequire(import.meta.url);' },
    }),
    build({
      absWorkingDir: ROOT_DIR,
      entryPoints: ["backend/src/core/native-host.js"],
      outfile: path.join(ROOT_DIR, "backend/dist/native.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
    }),
    build({
      entryPoints: [path.join(ROOT_DIR, "backend/src/index.js")],
      outfile: path.join(ROOT_DIR, "backend/dist/index.js"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      packages: "external",
      sourcemap: false,
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(ROOT_DIR, "frontend/extension/src/background/index.js")],
      outfile: path.join(ROOT_DIR, "frontend/extension/dist/background.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(ROOT_DIR, "frontend/extension/src/content/index.js")],
      outfile: path.join(ROOT_DIR, "frontend/extension/dist/content.js"),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
    build({
      entryPoints: [path.join(ROOT_DIR, "frontend/extension/src/popup/index.js")],
      outfile: path.join(ROOT_DIR, "frontend/extension/dist/popup.js"),
      bundle: true,
      platform: "browser",
      format: "iife",
      target: "chrome120",
      sourcemap: false,
      logLevel: "warning",
    }),
  ]);

  console.log(`[build] 前后端 JS 编译完成 (${Math.round(performance.now() - t0)} ms)`);
  return deployment;
}

/**
 * 基于编译产物生成 Firefox MV3 扩展包（`dist/firefox-extension/`）
 */
function buildFirefoxExtensionPackage() {
  const srcExtDir = path.join(ROOT_DIR, "frontend", "extension");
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
  fs.writeFileSync(
    path.join(outDir, "manifest.json"),
    JSON.stringify(createFirefoxManifest(rawManifest), null, 2) + "\n",
    "utf8"
  );
  console.log(`[build] Firefox 兼容扩展已生成: ${outDir}`);
}

/**
 * 查找 Windows 自带 .NET Framework C# 编译器
 * @returns {string}
 */
function findCscCompiler() {
  for (const p of [
    "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe",
    "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("未找到 Windows .NET Framework csc.exe，无法编译桌面客户端。");
}

/**
 * 编译 Windows 轻量桌面客户端 `dist/BrowserAgentBridge.exe` 并清理历史旧 exe
 */
function buildDesktopExe() {
  const t0 = performance.now();
  const csc = findCscCompiler();
  const outDir = path.join(ROOT_DIR, "dist");
  fs.mkdirSync(outDir, { recursive: true });
  const exeName = exePending ? `${APP_META.productName}.exe.pending` : `${APP_META.productName}.exe`;
  const outExe = path.join(outDir, exeName);

  const desktopDir = path.join(ROOT_DIR, "frontend", "desktop");
  const csFiles = fs
    .readdirSync(desktopDir)
    .filter((f) => f.endsWith(".cs"))
    .map((f) => path.join(desktopDir, f));

  if (csFiles.length === 0) throw new Error("frontend/desktop 目录中没有找到 .cs 源码文件。");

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

  // 清理历史旧产物 ChromeAgentBridge.exe，避免 dist 目录残留双份可执行文件
  if (!exePending) {
    const legacyExe = path.join(outDir, `${LEGACY_META.productName}.exe`);
    if (fs.existsSync(legacyExe)) {
      try { fs.rmSync(legacyExe, { force: true }); } catch { }
    }
    if (!artifactsOnly) {
      execFileSync(outExe, ["--register-shortcut"], { stdio: "inherit" });
    }
  }

  const sizeKb = Math.round((fs.statSync(outExe).size / 1024) * 10) / 10;
  console.log(`[build] Windows 客户端打包完成: ${outExe} (${sizeKb} KB, ${Math.round(performance.now() - t0)} ms)`);
}

/**
 * 向运行中的本地服务发送温和重载扩展指令（不刷新用户网页）
 * @returns {Promise<void>}
 */
function triggerExtensionAutoReload() {
  return new Promise((resolve) => {
    const port = readLocalBridgeSettings().port;
    const token = ensureLocalBridgeToken();
    const body = JSON.stringify({ action: "reload_extension", params: { refreshTabs: false } });

    const req = http.request(
      {
        hostname: APP_META.defaultHost,
        port,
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
        res.resume();
        res.on("end", resolve);
      }
    );
    req.on("timeout", () => { req.destroy(); resolve(); });
    req.on("error", () => resolve());
    req.write(body);
    req.end();
  });
}

/** 构建脚本主入口 */
async function main() {
  const totalStart = performance.now();
  if (withClient && (jsOnly || exeOnly || exePending || process.platform !== "win32")) {
    throw new Error("免安装发行包需要在 Windows 上同时构建 JS 与 EXE。");
  }
  const windowsBuild = !jsOnly && process.platform === "win32";
  const shouldRestore = windowsBuild && !exePending && !artifactsOnly && pauseClient(ROOT_DIR);

  let deployment;
  try {
    if (!exeOnly) {
      deployment = await buildJsBundles();
      buildFirefoxExtensionPackage();
      if (!artifactsOnly) {
        const info = registerNativeMessagingHosts(ROOT_DIR);
        console.log(`[build] Native Messaging 已刷新: ${info.chromiumManifest}`);
      }
    }
    if (windowsBuild) buildDesktopExe();
  } finally {
    if (shouldRestore) resumeClient(ROOT_DIR);
  }

  if (!exeOnly && !noReload && !artifactsOnly) await triggerExtensionAutoReload();
  if (withClient) await packageClient(ROOT_DIR, deployment);
  console.log(`[build] 全部构建完成，总耗时 ${Math.round(performance.now() - totalStart)} ms`);
}

main().catch((err) => {
  console.error("[build] 构建失败:", err?.message || err);
  process.exit(1);
});
