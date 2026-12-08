/**
 * ChromeAgentBridge 一键快速构建与打包脚本
 *
 * 职责说明：
 * 1. 使用 esbuild 并行编译后端（mcp-server/dist/index.js）与扩展前后端（extension/dist/*.js）。
 * 2. 使用 Windows 内置 .NET csc.exe 将桌面托盘程序编译为轻量单文件 `dist/ChromeAgentBridge.exe`。
 * 3. 调用 `--register-shortcut` 自动刷新 Windows 开始菜单快捷方式以便在 Windows 搜索中被检索。
 * 4. 若本机桥接服务和 Chrome 扩展在线，自动触发 `reload_extension` 重载扩展并刷新当前页面。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ensureLocalBridgeToken } from "../mcp-server/src/bridge/auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const BRIDGE_PORT = Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10);

/**
 * 同步本机鉴权 Token 到扩展构建配置文件（该文件受 `.gitignore` 忽略，不入库）
 * @returns {string} 本机共享鉴权 Token
 */
function syncExtensionLocalToken() {
  const token = ensureLocalBridgeToken();
  const configDir = path.join(ROOT_DIR, "extension", "src", "config");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "local-token.js"),
    `/** 本机自动生成的局部鉴权 Token（不提交至 Git） */\nexport const LOCAL_BRIDGE_TOKEN = ${JSON.stringify(token)};\n`,
    "utf8"
  );
  return token;
}

/** 解析命令行开关 */
const args = new Set(process.argv.slice(2));
const jsOnly = args.has("--js-only");
const exeOnly = args.has("--exe-only");
const exePending = args.has("--exe-pending");
const noReload = args.has("--no-reload");

/**
 * 并行编译后端与扩展前端 JS 产物
 * @returns {Promise<void>}
 */
async function buildJsBundles() {
  const t0 = performance.now();
  syncExtensionLocalToken();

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
  const ffPermissions = (rawManifest.permissions || []).filter(
    (p) => p !== "debugger" && p !== "tabGroups"
  );
  const ffManifest = {
    ...rawManifest,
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
  if (!exePending) {
    execFileSync(outExe, ["--register-shortcut"], { stdio: "inherit" });
  }

  const sizeKb = Math.round((fs.statSync(outExe).size / 1024) * 10) / 10;
  const dt = Math.round(performance.now() - t0);
  console.log(`[build] Windows 托盘程序打包完成: ${outExe} (${sizeKb} KB, ${dt} ms)`);
}

/**
 * 若当前本机 Hub 已启动且 Chrome 扩展在线，自动发送重载扩展并刷新活跃标签页指令
 * @returns {Promise<void>}
 */
function triggerExtensionAutoReload() {
  return new Promise((resolve) => {
    const token = ensureLocalBridgeToken();
    const body = JSON.stringify({
      action: "reload_extension",
      params: { refreshTabs: true },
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
              console.log("[build] 已自动通知 Chrome 重载扩展并刷新当前页面");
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
  if (!exeOnly) {
    await buildJsBundles();
    buildFirefoxExtensionPackage();
  }
  if (!jsOnly && process.platform === "win32") {
    buildTrayExe();
  }
  if (!exeOnly && !noReload) {
    await triggerExtensionAutoReload();
  }
  const totalMs = Math.round(performance.now() - totalStart);
  console.log(`[build] 全部构建完成，总耗时 ${totalMs} ms`);
}

main().catch((err) => {
  console.error("[build] 构建失败:", err?.message || err);
  process.exit(1);
});
