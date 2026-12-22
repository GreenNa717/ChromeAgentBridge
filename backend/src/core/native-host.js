/**
 * 浏览器 Native Messaging 原生宿主与 Windows 注册表自动管理模块
 *
 * 职责说明：
 * 1. 实现标准 4 字节小端长度头 JSON Native Messaging 通信协议，向扩展免密下发本机端口、鉴权 Token 与配置。
 * 2. 在 Windows 当前用户注册表（HKCU，免管理员权限）自动登记主流 Chromium 与 Firefox 的 Native Host 清单。
 * 3. 自动清理历史旧版 `com.chrome_agent_bridge.host` 注册表键，避免残留冲突。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { APP_META, LEGACY_META } from "../../../shared/constants.js";
import { getDesktopCachePath } from "../../../database/connection.js";
import { ensureLocalBridgeToken, getBridgeDataDir } from "./auth.js";

/** 当前 Native Messaging 宿主名称 */
export const NATIVE_HOST_NAME = APP_META.nativeHostName;
/** Chromium 固定扩展 ID */
export const CHROMIUM_FIXED_EXTENSION_ID = APP_META.chromiumExtensionId;
/** Firefox 固定扩展 ID */
export const FIREFOX_FIXED_EXTENSION_ID = APP_META.firefoxExtensionId;

/** 支持自动注册的 Windows Chromium 系注册表前缀表 */
const CHROMIUM_REG_ROOTS = [
  "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
  "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
  "HKCU\\Software\\Chromium\\NativeMessagingHosts",
  "HKCU\\Software\\Vivaldi\\NativeMessagingHosts",
];

/**
 * 轻量读取本机端口与自动更新配置（优先读取 desktop-cache.json，避免高频 Native Host 拉起全量 SQLite）
 * @returns {{ port: number, autoUpdate: boolean }}
 */
export function readLocalBridgeSettings() {
  const envPortRaw = process.env.BROWSER_BRIDGE_PORT || process.env[LEGACY_META.portEnvVar];
  let port = Number.parseInt(envPortRaw || String(APP_META.defaultPort), 10) || APP_META.defaultPort;
  let autoUpdate = true;

  const cachePath = getDesktopCachePath(getBridgeDataDir());
  try {
    if (fs.existsSync(cachePath)) {
      const raw = JSON.parse(fs.readFileSync(cachePath, "utf8").replace(/^\uFEFF/, ""));
      if (typeof raw?.Port === "number" && raw.Port >= 1024 && raw.Port <= 65535) {
        port = raw.Port;
      }
      if (typeof raw?.AutoUpdate === "boolean") {
        autoUpdate = raw.AutoUpdate;
      }
    }
  } catch {
    // 忽略损坏缓存，回退默认值
  }
  return { port, autoUpdate };
}

/**
 * 快速探测本地 Hub 是否已在线监听
 * @param {number} port 目标端口
 * @param {number} [timeoutMs=350] 超时毫秒数
 * @returns {Promise<{ reachable: boolean, mode?: string }>}
 */
function probeLocalHub(port, timeoutMs = 350) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: APP_META.defaultHost,
        port,
        path: "/health",
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(raw);
            resolve({ reachable: Boolean(parsed?.ok), mode: parsed?.mode });
          } catch {
            resolve({ reachable: res.statusCode === 200 });
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ reachable: false });
    });
    req.on("error", () => resolve({ reachable: false }));
  });
}

/**
 * 向标准输出写入一条标准 Native Messaging 协议帧
 * @param {Record<string, any>} payload 响应数据对象
 */
export function writeNativeMessage(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

/**
 * 执行一次完整的 Native Messaging 请求-响应会话
 * @returns {Promise<void>}
 */
export async function runNativeHostSession() {
  await new Promise((resolve) => {
    const chunks = [];
    let expectedLen = null;
    let settled = false;

    const finish = (msg) => {
      if (settled) return;
      settled = true;
      resolve(msg);
    };

    const timer = setTimeout(() => finish({}), 1200);

    process.stdin.on("data", (chunk) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (expectedLen === null && buf.length >= 4) {
        expectedLen = buf.readUInt32LE(0);
        if (expectedLen > 1024 * 1024) {
          clearTimeout(timer);
          finish({});
          return;
        }
      }
      if (expectedLen !== null && buf.length >= 4 + expectedLen) {
        clearTimeout(timer);
        const body = buf.subarray(4, 4 + expectedLen).toString("utf8");
        try {
          finish(JSON.parse(body));
        } catch {
          finish({});
        }
      }
    });

    process.stdin.on("end", () => {
      clearTimeout(timer);
      finish({});
    });
  });

  const token = ensureLocalBridgeToken();
  const { port, autoUpdate } = readLocalBridgeSettings();
  const hubState = await probeLocalHub(port, 350);

  writeNativeMessage({
    ok: true,
    product: APP_META.productName,
    token,
    port,
    wsUrl: `ws://${APP_META.defaultHost}:${port}`,
    hubReachable: hubState.reachable,
    autoUpdate,
  });
}

/**
 * 扫描本机 Chromium 系浏览器配置档，收集磁盘路径严格指向本项目扩展目录的已加载扩展 ID
 * @param {string} extensionDir 项目扩展目录绝对路径
 * @returns {string[]} 白名单扩展 ID 列表
 */
export function discoverInstalledUnpackedExtensionIds(extensionDir) {
  const ids = new Set([CHROMIUM_FIXED_EXTENSION_ID]);
  const normalizedTarget = path.resolve(extensionDir).toLowerCase();
  const localAppData = process.env.LOCALAPPDATA || "";
  const home = os.homedir();

  const userDataRoots =
    process.platform === "win32" && localAppData
      ? [
          path.join(localAppData, "Google", "Chrome", "User Data"),
          path.join(localAppData, "Microsoft", "Edge", "User Data"),
          path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
          path.join(localAppData, "Chromium", "User Data"),
          path.join(localAppData, "Vivaldi", "User Data"),
        ]
      : [
          path.join(home, ".config", "google-chrome"),
          path.join(home, ".config", "microsoft-edge"),
          path.join(home, ".config", "chromium"),
        ];

  for (const root of userDataRoots) {
    if (!root || !fs.existsSync(root)) continue;
    let profiles = [];
    try {
      profiles = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const profile of profiles) {
      for (const fileName of ["Secure Preferences", "Preferences"]) {
        const prefPath = path.join(root, profile, fileName);
        if (!fs.existsSync(prefPath)) continue;
        try {
          const raw = fs.readFileSync(prefPath, "utf8");
          if (!raw.includes("AgentBridge") && !raw.includes("extension")) continue;
          const parsed = JSON.parse(raw);
          const settings = parsed?.extensions?.settings;
          if (!settings || typeof settings !== "object") continue;
          for (const [extId, entry] of Object.entries(settings)) {
            if (!entry || typeof entry.path !== "string") continue;
            if (!/^[a-p]{32}$/.test(extId)) continue;
            try {
              if (path.resolve(entry.path).toLowerCase() === normalizedTarget) {
                ids.add(extId);
              }
            } catch {
              // 忽略非法路径
            }
          }
        } catch {
          // 忽略单配置解析异常
        }
      }
    }
  }
  return Array.from(ids);
}

/**
 * 清理旧版 `com.chrome_agent_bridge.host` 在 HKCU 注册表中的历史条目
 */
export function cleanupLegacyNativeMessagingHosts() {
  if (process.platform !== "win32") return;
  const legacyKeys = [
    ...CHROMIUM_REG_ROOTS.map((root) => `${root}\\${LEGACY_META.nativeHostName}`),
    `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${LEGACY_META.nativeHostName}`,
  ];
  for (const keyPath of legacyKeys) {
    try {
      execFileSync("reg.exe", ["delete", keyPath, "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // 键不存在时忽略
    }
  }
}

/**
 * 生成 Native Messaging Host 清单与启动器，并注册到当前用户 Windows 注册表（同步清理旧版注册项）
 * @param {string} projectRoot 项目根目录绝对路径
 * @param {{ nodeExe?: string }} [options={}] 可选配置
 * @returns {{ chromiumManifest: string, firefoxManifest: string, launcherPath: string, allowedExtensionIds: string[] }}
 */
export function registerNativeMessagingHosts(projectRoot, options = {}) {
  const dataDir = getBridgeDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const nodeExe = options.nodeExe || process.execPath;
  const entryScript = path.join(projectRoot, "backend", "index.js");
  const launcherPath =
    process.platform === "win32"
      ? path.join(dataDir, "native-host-launcher.cmd")
      : path.join(dataDir, "native-host-launcher.sh");

  if (process.platform === "win32") {
    const cmdContent = `@echo off\r\nchcp 65001 >nul 2>&1\r\n"${nodeExe.replaceAll("%", "%%")}" "${entryScript.replaceAll("%", "%%")}" --native-host\r\n`;
    fs.writeFileSync(launcherPath, cmdContent, "utf8");
  } else {
    const shContent = `#!/usr/bin/env sh\nexec "${nodeExe}" "${entryScript}" --native-host\n`;
    fs.writeFileSync(launcherPath, shContent, { encoding: "utf8", mode: 0o755 });
  }

  const extDir = path.join(projectRoot, "frontend", "extension");
  const allowedExtensionIds = discoverInstalledUnpackedExtensionIds(extDir);

  const chromiumManifest = path.join(dataDir, "native-host-chromium.json");
  fs.writeFileSync(
    chromiumManifest,
    JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: `${APP_META.productName} Local Bridge Native Host`,
        path: launcherPath,
        type: "stdio",
        allowed_origins: allowedExtensionIds.map((id) => `chrome-extension://${id}/`),
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  const firefoxManifest = path.join(dataDir, "native-host-firefox.json");
  fs.writeFileSync(
    firefoxManifest,
    JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: `${APP_META.productName} Local Bridge Native Host (Firefox)`,
        path: launcherPath,
        type: "stdio",
        allowed_extensions: [FIREFOX_FIXED_EXTENSION_ID],
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  if (process.platform === "win32") {
    for (const root of CHROMIUM_REG_ROOTS) {
      try {
        execFileSync(
          "reg.exe",
          ["add", `${root}\\${NATIVE_HOST_NAME}`, "/ve", "/t", "REG_SZ", "/d", chromiumManifest, "/f"],
          { windowsHide: true, stdio: "ignore" }
        );
      } catch {
        // 忽略单个键写入异常
      }
    }
    try {
      execFileSync(
        "reg.exe",
        [
          "add",
          `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
          "/ve",
          "/t",
          "REG_SZ",
          "/d",
          firefoxManifest,
          "/f",
        ],
        { windowsHide: true, stdio: "ignore" }
      );
    } catch {
      // 忽略异常
    }
    cleanupLegacyNativeMessagingHosts();
  }

  return { chromiumManifest, firefoxManifest, launcherPath, allowedExtensionIds };
}
