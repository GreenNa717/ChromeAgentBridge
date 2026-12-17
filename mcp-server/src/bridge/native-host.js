/**
 * 浏览器 Native Messaging 原生宿主与自动注册模块
 *
 * 职责说明：
 * 1. 实现 Chrome / Edge / Brave / Firefox 标准 Native Messaging 4 字节长度头 JSON 通信协议。
 * 2. 将 `%LOCALAPPDATA%\ChromeAgentBridge\bridge-token` 与当前配置端口安全下发给白名单内的本扩展，
 *    使浏览器扩展无需手动复制粘贴密钥即可全自动完成首帧鉴权与端口同步。
 * 3. 在 Windows 当前用户注册表（HKCU，免管理员权限）自动注册主流浏览器的 Native Host 清单。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ensureLocalBridgeToken, getBridgeDataDir } from "./auth.js";

export const NATIVE_HOST_NAME = "com.chrome_agent_bridge.host";
export const CHROMIUM_FIXED_EXTENSION_ID = "kdgoidndfbolkbhphjohfhehjdafedhf";
export const FIREFOX_FIXED_EXTENSION_ID = "chrome-agent-bridge@local";

/**
 * 读取桌面托盘/本地配置文件中的端口与自动更新设置
 * @returns {{ port: number, autoUpdate: boolean }}
 */
export function readLocalTrayConfig() {
  const cfgPath = path.join(getBridgeDataDir(), "config.json");
  let port = Number.parseInt(process.env.CHROME_BRIDGE_PORT || "18923", 10) || 18923;
  let autoUpdate = true;
  try {
    if (fs.existsSync(cfgPath)) {
      // .NET Framework 的 Encoding.UTF8 默认带 BOM；直接 JSON.parse 会回退到错误端口。
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
      if (typeof raw?.Port === "number" && raw.Port >= 1024 && raw.Port <= 65535) {
        port = raw.Port;
      }
      if (typeof raw?.AutoUpdate === "boolean") {
        autoUpdate = raw.AutoUpdate;
      }
    }
  } catch {
    // 忽略损坏配置回退默认值
  }
  return { port, autoUpdate };
}

/**
 * 快速探测本地 Hub 是否已在监听
 * @param {number} port 目标端口
 * @param {number} [timeoutMs=400] 超时毫秒数
 * @returns {Promise<{ reachable: boolean, pid?: number, mode?: string }>}
 */
function probeLocalHub(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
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
 * 编码并向 stdout 输出一条 Native Messaging 协议帧（4 字节小端 uint32 长度 + UTF-8 JSON）
 * @param {Record<string, any>} payload 响应数据
 */
export function writeNativeMessage(payload) {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

/**
 * 解析一条 Native Messaging 输入帧并返回本机 Token、端口与在线状态
 * @returns {Promise<void>}
 */
export async function runNativeHostSession() {
  const readPromise = new Promise((resolve) => {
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

  await readPromise;
  const token = ensureLocalBridgeToken();
  const { port, autoUpdate } = readLocalTrayConfig();
  const hubState = await probeLocalHub(port, 350);

  writeNativeMessage({
    ok: true,
    token,
    port,
    wsUrl: `ws://127.0.0.1:${port}`,
    hubReachable: hubState.reachable,
    autoUpdate,
  });
}

/**
 * 扫描本机常见 Chromium 系浏览器 Profile，收集磁盘路径严格指向当前项目 `extension/` 的已加载扩展 ID
 * （兼容用户在加入固定 `key` 前已加载过的历史未打包扩展，防止刷新后因 ID 仍为旧值被 Native Host 拒绝）
 * @param {string} extensionDir 项目 `extension/` 目录绝对路径
 * @returns {string[]} 已验证本地扩展路径的扩展 ID 列表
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
          if (!raw.includes("ChromeAgentBridge") && !raw.includes("extension")) continue;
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
          // 忽略单个偏好文件解析异常
        }
      }
    }
  }

  return Array.from(ids);
}

/**
 * 生成 Native Messaging Host 清单与启动器，并注册到当前用户 Windows 注册表（免管理员权限）
 * @param {string} projectRoot 项目根目录绝对路径
 * @param {{ nodeExe?: string }} [options={}] 可选项
 * @returns {{ chromiumManifest: string, firefoxManifest: string, launcherPath: string, allowedExtensionIds: string[] }}
 */
export function registerNativeMessagingHosts(projectRoot, options = {}) {
  const dataDir = getBridgeDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const nodeExe = options.nodeExe || process.execPath;
  const entryScript = path.join(projectRoot, "mcp-server", "index.js");
  const launcherPath =
    process.platform === "win32"
      ? path.join(dataDir, "native-host-launcher.cmd")
      : path.join(dataDir, "native-host-launcher.sh");

  if (process.platform === "win32") {
    // 便携客户端常被解压到带中文或 % 的目录，先切至 UTF-8，禁止路径被当作批处理变量展开。
    const cmdContent = `@echo off\r\nchcp 65001 >nul 2>&1\r\n"${nodeExe.replaceAll("%", "%%")}" "${entryScript.replaceAll("%", "%%")}" --native-host\r\n`;
    fs.writeFileSync(launcherPath, cmdContent, "utf8");
  } else {
    const shContent = `#!/usr/bin/env sh\nexec "${nodeExe}" "${entryScript}" --native-host\n`;
    fs.writeFileSync(launcherPath, shContent, { encoding: "utf8", mode: 0o755 });
  }

  const allowedExtensionIds = discoverInstalledUnpackedExtensionIds(path.join(projectRoot, "extension"));
  const chromiumManifest = path.join(dataDir, "native-host-chromium.json");
  fs.writeFileSync(
    chromiumManifest,
    JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: "ChromeAgentBridge Local Bridge Native Host",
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
        description: "ChromeAgentBridge Local Bridge Native Host (Firefox)",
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
    const chromiumRegKeys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      `HKCU\\Software\\Vivaldi\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    ];
    for (const keyPath of chromiumRegKeys) {
      try {
        execFileSync("reg.exe", ["add", keyPath, "/ve", "/t", "REG_SZ", "/d", chromiumManifest, "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } catch {
        // 忽略单个键值写入异常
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
      // 忽略
    }
  }

  return { chromiumManifest, firefoxManifest, launcherPath, allowedExtensionIds };
}
