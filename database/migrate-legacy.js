/**
 * 旧版 ChromeAgentBridge 数据平滑迁移与桌面冷启动缓存同步模块
 *
 * 职责说明：
 * 1. 首次启动 BrowserAgentBridge 时，自动检测旧版 `%LOCALAPPDATA%\ChromeAgentBridge\` 下的配置与鉴权 Token，
 *    将端口、主题、自动更新策略与 Node 路径导入新版 SQLite 数据库，实现无痛升级。
 * 2. 将 SQLite 中桌面客户端启动所需的轻量字段同步写出到无 BOM 的 `desktop-cache.json`，
 *    让 C# WinForms 桌面端保持单文件零外部 SQLite DLL、秒开加载。
 */

import fs from "node:fs";
import path from "node:path";
import {
  getAppDataDir,
  getDatabaseFilePath,
  getDesktopCachePath,
  getLegacyDataDir,
} from "./connection.js";
import { BridgeDatabase } from "./repositories.js";

/**
 * 将最新数据库设置同步为桌面端轻量冷启动缓存 JSON（无 UTF-8 BOM）
 * @param {BridgeDatabase} database 数据库门面实例
 * @param {string} [dataDir] 数据目录路径
 * @returns {Record<string, any>} 写入的桌面缓存对象
 */
export function syncDesktopCacheFromDatabase(database, dataDir = getAppDataDir()) {
  const settings = database.settings.getAll();
  const cacheObj = {
    Port: settings.port,
    Theme: settings.themeId,
    Accent: settings.accent,
    FontScale: settings.fontScale,
    Density: settings.density,
    AutoStartDaemon: Boolean(settings.autoStartDaemon),
    AutoUpdate: Boolean(settings.autoUpdate),
    ShortcutRegistered: Boolean(settings.shortcutRegistered),
    NodePath: String(settings.nodePath || ""),
  };

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      getDesktopCachePath(dataDir),
      JSON.stringify(cacheObj, null, 2) + "\n",
      "utf8"
    );
  } catch {
    // 忽略磁盘镜像写入异常（SQLite 仍为权威主源）
  }
  return cacheObj;
}

/**
 * 将桌面端离线修改后的 `desktop-cache.json` 合并回 SQLite 主库
 * @param {BridgeDatabase} database 数据库门面实例
 * @param {string} [dataDir] 数据目录路径
 * @returns {boolean} 是否检测到并同步了桌面端变更
 */
export function importDesktopCacheIfNewer(database, dataDir = getAppDataDir()) {
  const cachePath = getDesktopCachePath(dataDir);
  if (!fs.existsSync(cachePath)) return false;

  try {
    const stat = fs.statSync(cachePath);
    const lastSyncMtime = Number(database.settings.get("__desktopCacheMtimeMs", 0));
    if (stat.mtimeMs <= lastSyncMtime) return false;

    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8").replace(/^\uFEFF/, ""));
    if (!raw || typeof raw !== "object") return false;

    const patch = { __desktopCacheMtimeMs: stat.mtimeMs };
    if (typeof raw.Port === "number" && raw.Port >= 1024 && raw.Port <= 65535) {
      patch.port = raw.Port;
    }
    if (typeof raw.Theme === "string" && raw.Theme.trim()) {
      patch.themeId = raw.Theme.trim();
    }
    if (typeof raw.Accent === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.Accent.trim())) {
      patch.accent = raw.Accent.trim().toLowerCase();
    }
    if (typeof raw.FontScale === "number") {
      patch.fontScale = raw.FontScale;
    }
    if (typeof raw.Density === "string") {
      patch.density = raw.Density;
    }
    if (typeof raw.AutoStartDaemon === "boolean") {
      patch.autoStartDaemon = raw.AutoStartDaemon;
    }
    if (typeof raw.AutoUpdate === "boolean") {
      patch.autoUpdate = raw.AutoUpdate;
    }
    if (typeof raw.ShortcutRegistered === "boolean") {
      patch.shortcutRegistered = raw.ShortcutRegistered;
    }
    if (typeof raw.NodePath === "string") {
      patch.nodePath = raw.NodePath.trim();
    }

    database.settings.updateMany(patch);
    return true;
  } catch {
    return false;
  }
}

/**
 * 一次性迁移旧版 `ChromeAgentBridge` 数据目录（`config.json` 与 `bridge-token`）到新版目录与 SQLite 数据库
 * @param {{ dataDir?: string, legacyDir?: string, database?: BridgeDatabase }} [options={}] 可注入目录与数据库实例（便于测试）
 * @returns {{ migrated: boolean, migratedConfig: boolean, migratedToken: boolean }} 迁移执行摘要
 */
export function migrateLegacyUserData(options = {}) {
  const dataDir = options.dataDir || getAppDataDir();
  const legacyDir = options.legacyDir || getLegacyDataDir();
  const database = options.database || new BridgeDatabase(getDatabaseFilePath(dataDir));

  if (database.settings.get("__legacyMigrated", false)) {
    return { migrated: false, migratedConfig: false, migratedToken: false };
  }

  let migratedConfig = false;
  let migratedToken = false;

  fs.mkdirSync(dataDir, { recursive: true });

  // 1. 迁移旧鉴权 Token（若新目录尚无 Token，则沿用旧 Token 保证平滑过渡）
  const legacyTokenPath = path.join(legacyDir, "bridge-token");
  const nextTokenPath = path.join(dataDir, "bridge-token");
  if (!fs.existsSync(nextTokenPath) && fs.existsSync(legacyTokenPath)) {
    try {
      const tokenText = fs.readFileSync(legacyTokenPath, "utf8").trim();
      if (/^[a-f0-9]{32,128}$/i.test(tokenText)) {
        fs.writeFileSync(nextTokenPath, `${tokenText}\n`, { encoding: "utf8", mode: 0o600 });
        migratedToken = true;
      }
    } catch {
      // 忽略旧 Token 读取异常，后续 auth.js 会生成新密钥
    }
  }

  // 2. 迁移旧桌面端 config.json 到 SQLite settings 表
  const legacyConfigPath = path.join(legacyDir, "config.json");
  if (fs.existsSync(legacyConfigPath)) {
    try {
      const legacyCfg = JSON.parse(
        fs.readFileSync(legacyConfigPath, "utf8").replace(/^\uFEFF/, "")
      );
      const patch = {};
      if (typeof legacyCfg?.Port === "number" && legacyCfg.Port >= 1024 && legacyCfg.Port <= 65535) {
        patch.port = legacyCfg.Port;
      }
      if (typeof legacyCfg?.Theme === "string" && legacyCfg.Theme.trim()) {
        patch.themeId = legacyCfg.Theme.trim();
      }
      if (typeof legacyCfg?.AutoStartDaemon === "boolean") {
        patch.autoStartDaemon = legacyCfg.AutoStartDaemon;
      }
      if (typeof legacyCfg?.AutoUpdate === "boolean") {
        patch.autoUpdate = legacyCfg.AutoUpdate;
      }
      if (typeof legacyCfg?.NodePath === "string") {
        patch.nodePath = legacyCfg.NodePath.trim();
      }
      if (Object.keys(patch).length > 0) {
        database.settings.updateMany(patch);
        migratedConfig = true;
      }
    } catch {
      // 忽略损坏的旧配置文件
    }
  }

  database.settings.set("__legacyMigrated", true);
  syncDesktopCacheFromDatabase(database, dataDir);

  if (migratedConfig || migratedToken) {
    database.auditLogs.append({
      source: "migration",
      action: "migrate_legacy_data",
      status: "ok",
      summary: `已从旧版 ChromeAgentBridge 迁移数据（配置: ${migratedConfig ? "是" : "否"}，密钥: ${migratedToken ? "是" : "否"}）`,
    });
  }

  return { migrated: migratedConfig || migratedToken, migratedConfig, migratedToken };
}
