/**
 * ChromeAgentBridge 一键快速构建与打包脚本
 *
 * 职责说明：
 * 1. 使用 esbuild 并行编译后端（mcp-server/dist/index.js）与扩展前后端（extension/dist/*.js）。
 * 2. 使用 Windows 内置 .NET csc.exe 将桌面托盘程序编译为轻量单文件 `dist/ChromeAgentBridge.exe`。
 * 3. 调用 `--register-shortcut` 自动刷新 Windows 开始菜单快捷方式以便在 Windows 搜索中被检索。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

/** 解析命令行开关 */
const args = new Set(process.argv.slice(2));
const jsOnly = args.has("--js-only");
const exeOnly = args.has("--exe-only");

/**
 * 并行编译后端与扩展前端 JS 产物
 * @returns {Promise<void>}
 */
async function buildJsBundles() {
  const t0 = performance.now();

  await Promise.all([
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
  const outExe = path.join(outDir, "ChromeAgentBridge.exe");

  const trayDir = path.join(ROOT_DIR, "desktop-tray");
  const csFiles = fs
    .readdirSync(trayDir)
    .filter((f) => f.endsWith(".cs"))
    .map((f) => path.join(trayDir, f));

  if (csFiles.length === 0) {
    throw new Error("desktop-tray 目录中没有找到任何 .cs 源码文件。");
  }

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

  // 注册 Windows 开始菜单快捷方式，保证 Windows 搜索立即可见
  execFileSync(outExe, ["--register-shortcut"], { stdio: "inherit" });

  const sizeKb = Math.round((fs.statSync(outExe).size / 1024) * 10) / 10;
  const dt = Math.round(performance.now() - t0);
  console.log(`[build] Windows 托盘程序打包完成: ${outExe} (${sizeKb} KB, ${dt} ms)`);
}

/**
 * 构建脚本主入口
 */
async function main() {
  const totalStart = performance.now();
  if (!exeOnly) {
    await buildJsBundles();
  }
  if (!jsOnly && process.platform === "win32") {
    buildTrayExe();
  }
  const totalMs = Math.round(performance.now() - totalStart);
  console.log(`[build] 全部构建完成，总耗时 ${totalMs} ms`);
}

main().catch((err) => {
  console.error("[build] 构建失败:", err?.message || err);
  process.exit(1);
});
