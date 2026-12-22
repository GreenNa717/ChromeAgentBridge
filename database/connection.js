/**
 * 数据库连接管理模块（基于 Node 原生 `node:sqlite`）
 *
 * 职责说明：
 * 1. 计算跨平台用户级数据目录与 SQLite 数据库文件路径（Windows: `%LOCALAPPDATA%\BrowserAgentBridge\bridge.db`）。
 * 2. 以单连接复用方式打开数据库，自动开启 WAL 日志模式与外键约束，保证并发读写性能与数据一致性。
 * 3. 支持测试场景显式传入临时路径或 `:memory:`，避免污染本机真实用户数据。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { APP_META, LEGACY_META } from "../shared/constants.js";
import { applyDatabaseSchema } from "./schema.js";

/** 全局默认数据库实例缓存（按文件路径索引，支持多路径独立关闭） */
const connectionPool = new Map();

/**
 * 解析当前平台下的 BrowserAgentBridge 用户级数据目录
 * @param {NodeJS.ProcessEnv} [env=process.env] 环境变量对象（可注入用于测试）
 * @returns {string} 数据目录绝对路径
 */
export function getAppDataDir(env = process.env) {
  if (env.BAB_DATA_DIR && String(env.BAB_DATA_DIR).trim()) {
    return path.resolve(String(env.BAB_DATA_DIR).trim());
  }
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, APP_META.dataDirName);
  }
  return path.join(os.homedir(), APP_META.unixDataDirName);
}

/**
 * 解析旧版 ChromeAgentBridge 用户级数据目录（供平滑迁移使用）
 * @param {NodeJS.ProcessEnv} [env=process.env] 环境变量对象
 * @returns {string} 旧版数据目录绝对路径
 */
export function getLegacyDataDir(env = process.env) {
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, LEGACY_META.dataDirName);
  }
  return path.join(os.homedir(), LEGACY_META.unixDataDirName);
}

/**
 * 获取主 SQLite 数据库文件绝对路径
 * @param {string} [dataDir] 可选自定义数据目录
 * @returns {string} `bridge.db` 文件路径
 */
export function getDatabaseFilePath(dataDir = getAppDataDir()) {
  return path.join(dataDir, "bridge.db");
}

/**
 * 获取桌面端冷启动只读镜像配置路径（零额外 DLL 秒开读取）
 * @param {string} [dataDir] 可选自定义数据目录
 * @returns {string} `desktop-cache.json` 文件路径
 */
export function getDesktopCachePath(dataDir = getAppDataDir()) {
  return path.join(dataDir, "desktop-cache.json");
}

/**
 * 打开（或复用）一个已初始化表结构的 SQLite 数据库连接
 * @param {string} [dbPath] 数据库路径（默认主库路径，测试可传 `:memory:` 或临时文件）
 * @returns {DatabaseSync} SQLite 数据库实例
 */
export function openDatabase(dbPath = getDatabaseFilePath()) {
  const normalizedKey = dbPath === ":memory:" ? `:memory:${Math.random()}` : path.resolve(dbPath);
  if (dbPath !== ":memory:" && connectionPool.has(normalizedKey)) {
    return connectionPool.get(normalizedKey);
  }

  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(normalizedKey), { recursive: true });
  }

  const db = new DatabaseSync(dbPath === ":memory:" ? ":memory:" : normalizedKey);
  db.exec("PRAGMA foreign_keys = ON;");
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 3000;");
  }

  applyDatabaseSchema(db);

  if (dbPath !== ":memory:") {
    connectionPool.set(normalizedKey, db);
  }
  return db;
}

/**
 * 关闭指定路径的数据库连接并从缓存池移除
 * @param {string} [dbPath] 目标数据库路径；不传时关闭所有已缓存连接
 */
export function closeDatabase(dbPath) {
  if (!dbPath) {
    for (const [key, db] of connectionPool.entries()) {
      try {
        db.close();
      } catch {
        // 忽略重复关闭异常
      }
      connectionPool.delete(key);
    }
    return;
  }

  const key = path.resolve(dbPath);
  const db = connectionPool.get(key);
  if (!db) return;
  try {
    db.close();
  } catch {
    // 忽略关闭异常
  }
  connectionPool.delete(key);
}
