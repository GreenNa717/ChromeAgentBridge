/**
 * 数据库业务仓储模块（面向对象的持久化访问层）
 *
 * 职责说明：
 * 1. 将底层 SQL 封装为清晰的高层方法，供后端服务与桌面端同步接口直接调用，屏蔽表结构细节。
 * 2. 提供 SettingsRepository（应用设置）、ThemeRepository（主题外观）、SecurityRuleRepository（安全规则）、
 *    AuditLogRepository（操作审计日志）与 CacheRepository（轻量缓存）五大独立仓储。
 */

import { APP_META } from "../shared/constants.js";
import {
  DEFAULT_APPEARANCE,
  normalizeFontScale,
  normalizeHexColor,
  normalizeRadius,
  resolveThemePreset,
} from "../shared/themes.js";
import { getAppDataDir, getDatabaseFilePath, openDatabase } from "./connection.js";

/** 默认应用设置键值 */
export const DEFAULT_SETTINGS = Object.freeze({
  port: APP_META.defaultPort,
  autoStartDaemon: true,
  autoUpdate: true,
  shortcutRegistered: false,
  nodePath: "",
  themeId: DEFAULT_APPEARANCE.themeId,
  accent: DEFAULT_APPEARANCE.accent,
  fontScale: DEFAULT_APPEARANCE.fontScale,
  density: DEFAULT_APPEARANCE.density,
  radius: DEFAULT_APPEARANCE.radius,
  hudDock: DEFAULT_APPEARANCE.hudDock,
  guardSensitiveActions: true,
  allowedTabsOnly: false,
});

/** 审计日志最大保留条数，防止本地数据库无限增长 */
const MAX_AUDIT_LOGS = 500;

/**
 * 应用配置键值对仓储类
 */
export class SettingsRepository {
  /**
   * 构造配置仓储
   * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
   */
  constructor(db) {
    /** 底层数据库连接 */
    this.db = db;
  }

  /**
   * 读取单个配置项，不存在或反序列化异常时返回默认值
   * @template T
   * @param {string} key 配置键
   * @param {T} fallback 兜底默认值
   * @returns {T} 配置值
   */
  get(key, fallback) {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch {
      return fallback;
    }
  }

  /**
   * 写入或更新单个配置项
   * @param {string} key 配置键
   * @param {any} value 可 JSON 序列化的配置值
   */
  set(key, value) {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  /**
   * 读取完整的应用设置对象（自动合并默认值与字段校验）
   * @returns {typeof DEFAULT_SETTINGS & Record<string, any>} 规范化后的全量设置
   */
  getAll() {
    const rows = this.db.prepare("SELECT key, value FROM settings").all();
    const merged = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        merged[row.key] = JSON.parse(row.value);
      } catch {
        // 忽略损坏单条配置
      }
    }
    const portNum = Number.parseInt(String(merged.port), 10);
    merged.port = portNum >= 1024 && portNum <= 65535 ? portNum : APP_META.defaultPort;
    merged.themeId = resolveThemePreset(merged.themeId).id;
    merged.accent = normalizeHexColor(merged.accent, DEFAULT_APPEARANCE.accent);
    merged.fontScale = normalizeFontScale(merged.fontScale);
    merged.radius = normalizeRadius(merged.radius);
    return merged;
  }

  /**
   * 批量写入多个配置项（事务原子提交）
   * @param {Record<string, any>} patch 待更新的配置键值对
   * @returns {typeof DEFAULT_SETTINGS & Record<string, any>} 更新后的完整设置
   */
  updateMany(patch) {
    const entries = Object.entries(patch || {}).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return this.getAll();

    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    );

    this.db.exec("BEGIN;");
    try {
      for (const [key, value] of entries) {
        stmt.run(key, JSON.stringify(value), now);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    return this.getAll();
  }
}

/**
 * 主题预设与自定义外观仓储类
 */
export class ThemeRepository {
  /**
   * 构造主题仓储
   * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
   */
  constructor(db) {
    /** 底层数据库连接 */
    this.db = db;
  }

  /**
   * 列出所有已登记的主题方案（内置主题优先排序）
   * @returns {Array<Record<string, any>>} 主题数组
   */
  listAll() {
    return this.db
      .prepare(
        `SELECT id, name, mode, bg, surface, surface_hover AS surfaceHover, border,
                text_color AS text, muted, accent, font_scale AS fontScale,
                density, radius, hud_dock AS hudDock, is_builtin AS isBuiltin
         FROM theme_profiles
         ORDER BY is_builtin DESC, id ASC`
      )
      .all()
      .map((row) => ({ ...row, isBuiltin: Boolean(row.isBuiltin) }));
  }

  /**
   * 新增或更新自定义主题方案
   * @param {Record<string, any>} profile 主题配置对象
   * @returns {Record<string, any>} 保存后的主题对象
   */
  upsertCustomTheme(profile) {
    const id = String(profile?.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id) throw new Error("主题 ID 不能为空且仅允许字母、数字、连字符和下划线");
    const base = resolveThemePreset(profile?.mode === "light" ? "light" : "dark");
    const record = {
      id,
      name: String(profile?.name || id).trim().slice(0, 32),
      mode: profile?.mode === "light" ? "light" : "dark",
      bg: normalizeHexColor(profile?.bg, base.bg),
      surface: normalizeHexColor(profile?.surface, base.surface),
      surfaceHover: normalizeHexColor(profile?.surfaceHover, base.surfaceHover),
      border: normalizeHexColor(profile?.border, base.border),
      text: normalizeHexColor(profile?.text, base.text),
      muted: normalizeHexColor(profile?.muted, base.muted),
      accent: normalizeHexColor(profile?.accent, base.accent),
      fontScale: normalizeFontScale(profile?.fontScale),
      density: ["compact", "comfortable", "spacious"].includes(profile?.density)
        ? profile.density
        : "comfortable",
      radius: normalizeRadius(profile?.radius),
      hudDock: ["bottom", "top", "right"].includes(profile?.hudDock) ? profile.hudDock : "bottom",
    };

    this.db
      .prepare(
        `INSERT INTO theme_profiles (
           id, name, mode, bg, surface, surface_hover, border,
           text_color, muted, accent, font_scale, density, radius, hud_dock, is_builtin, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           mode = excluded.mode,
           bg = excluded.bg,
           surface = excluded.surface,
           surface_hover = excluded.surface_hover,
           border = excluded.border,
           text_color = excluded.text_color,
           muted = excluded.muted,
           accent = excluded.accent,
           font_scale = excluded.font_scale,
           density = excluded.density,
           radius = excluded.radius,
           hud_dock = excluded.hud_dock,
           updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.name,
        record.mode,
        record.bg,
        record.surface,
        record.surfaceHover,
        record.border,
        record.text,
        record.muted,
        record.accent,
        record.fontScale,
        record.density,
        record.radius,
        record.hudDock,
        new Date().toISOString()
      );
    return record;
  }
}

/**
 * 安全保护规则仓储类（管理受保护域名等可扩展规则）
 */
export class SecurityRuleRepository {
  /**
   * 构造安全规则仓储
   * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
   */
  constructor(db) {
    /** 底层数据库连接 */
    this.db = db;
  }

  /**
   * 查询指定类型的全部启用规则
   * @param {string} [ruleType="protected_domain"] 规则分类
   * @returns {string[]} 规则模式字符串列表
   */
  listPatterns(ruleType = "protected_domain") {
    return this.db
      .prepare(
        "SELECT pattern FROM security_rules WHERE rule_type = ? AND enabled = 1 ORDER BY id ASC"
      )
      .all(ruleType)
      .map((row) => String(row.pattern));
  }

  /**
   * 全量替换某一类型的规则集合（原子事务）
   * @param {string} ruleType 规则分类（如 `protected_domain`）
   * @param {string[]} patterns 规范化后的规则列表
   * @returns {string[]} 落库后的去重列表
   */
  replacePatterns(ruleType, patterns) {
    const unique = Array.from(
      new Set((patterns || []).map((p) => String(p).trim().toLowerCase()).filter(Boolean))
    );
    const now = new Date().toISOString();

    this.db.exec("BEGIN;");
    try {
      this.db.prepare("DELETE FROM security_rules WHERE rule_type = ?").run(ruleType);
      const insertStmt = this.db.prepare(
        "INSERT INTO security_rules (rule_type, pattern, enabled, note, updated_at) VALUES (?, ?, 1, '', ?)"
      );
      for (const pattern of unique) {
        insertStmt.run(ruleType, pattern, now);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
    return unique;
  }
}

/**
 * 操作与系统审计日志仓储类
 */
export class AuditLogRepository {
  /**
   * 构造审计日志仓储
   * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
   */
  constructor(db) {
    /** 底层数据库连接 */
    this.db = db;
  }

  /**
   * 追加一条审计记录并自动裁剪超出上限的历史条目
   * @param {{ source: string, browserId?: string, action: string, status: string, summary: string }} entry 日志对象
   */
  append(entry) {
    this.db
      .prepare(
        `INSERT INTO audit_logs (created_at, source, browser_id, action, status, summary)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        new Date().toISOString(),
        String(entry?.source || "system"),
        String(entry?.browserId || ""),
        String(entry?.action || ""),
        String(entry?.status || "ok"),
        String(entry?.summary || "").slice(0, 300)
      );

    // 定期保持最多保留 MAX_AUDIT_LOGS 条记录
    this.db
      .prepare(
        `DELETE FROM audit_logs
         WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?)`
      )
      .run(MAX_AUDIT_LOGS);
  }

  /**
   * 读取最近若干条审计日志（倒序）
   * @param {number} [limit=50] 返回条数上限
   * @returns {Array<Record<string, any>>} 审计日志数组
   */
  listRecent(limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt, source, browser_id AS browserId, action, status, summary
         FROM audit_logs
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(safeLimit);
  }

  /**
   * 清空全部审计日志
   */
  clear() {
    this.db.prepare("DELETE FROM audit_logs").run();
  }
}

/**
 * 持久化键值缓存仓储类（替代散落磁盘的各类缓存 JSON）
 */
export class CacheRepository {
  /**
   * 构造缓存仓储
   * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
   */
  constructor(db) {
    /** 底层数据库连接 */
    this.db = db;
  }

  /**
   * 读取缓存记录（支持按 TTL 判断是否过期）
   * @param {string} key 缓存键
   * @param {number} [ttlMs] 可选有效期毫秒数
   * @returns {any | null} 命中返回反序列化对象，否则返回 null
   */
  get(key, ttlMs) {
    const row = this.db
      .prepare("SELECT payload, updated_at AS updatedAt FROM cache_entries WHERE key = ?")
      .get(key);
    if (!row) return null;
    if (typeof ttlMs === "number" && Date.now() - Number(row.updatedAt) >= ttlMs) {
      return null;
    }
    try {
      return JSON.parse(row.payload);
    } catch {
      return null;
    }
  }

  /**
   * 写入或覆盖缓存记录
   * @param {string} key 缓存键
   * @param {any} payload 可序列化对象
   */
  set(key, payload) {
    this.db
      .prepare(
        `INSERT INTO cache_entries (key, payload, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(payload), Date.now());
  }

  /**
   * 删除指定缓存记录
   * @param {string} key 缓存键
   */
  delete(key) {
    this.db.prepare("DELETE FROM cache_entries WHERE key = ?").run(key);
  }
}

/**
 * BrowserAgentBridge 数据库统一门面类
 * 聚合全部仓储，便于后端服务按单一入口依赖注入与单元测试隔离。
 */
export class BridgeDatabase {
  /**
   * 初始化数据库门面
   * @param {string} [dbPath] 可选数据库路径（默认用户数据目录 `bridge.db`）
   */
  constructor(dbPath = getDatabaseFilePath(getAppDataDir())) {
    /** 当前数据库文件路径 */
    this.dbPath = dbPath;
    /** 底层 SQLite 连接 */
    this.db = openDatabase(dbPath);
    /** 应用配置仓储 */
    this.settings = new SettingsRepository(this.db);
    /** 主题预设仓储 */
    this.themes = new ThemeRepository(this.db);
    /** 安全规则仓储 */
    this.securityRules = new SecurityRuleRepository(this.db);
    /** 操作审计日志仓储 */
    this.auditLogs = new AuditLogRepository(this.db);
    /** 持久化缓存仓储 */
    this.cache = new CacheRepository(this.db);
  }
}

/** 单例默认门面缓存 */
let defaultFacade = null;

/**
 * 获取当前用户数据目录对应的默认数据库门面单例
 * @returns {BridgeDatabase} 数据库门面实例
 */
export function getBridgeDatabase() {
  const expectedPath = getDatabaseFilePath(getAppDataDir());
  if (!defaultFacade || defaultFacade.dbPath !== expectedPath) {
    defaultFacade = new BridgeDatabase(expectedPath);
  }
  return defaultFacade;
}
