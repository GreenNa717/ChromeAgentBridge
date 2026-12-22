/**
 * SQLite 数据库表结构定义与版本化自动迁移模块
 *
 * 职责说明：
 * 1. 通过递增的 `MIGRATIONS` 列表声明表结构变更，未来新增功能只需追加新版本迁移脚本，不破坏存量用户数据。
 * 2. 涵盖应用设置、主题配置、安全规则、操作审计日志与持久化缓存五大核心数据表。
 */

import { THEME_PRESETS } from "../shared/themes.js";

/**
 * 数据库版本迁移清单（按 version 升序执行）
 * @type {Array<{ version: number, name: string, up: (db: import("node:sqlite").DatabaseSync) => void }>}
 */
const MIGRATIONS = [
  {
    version: 1,
    name: "init_core_tables",
    /**
     * 初始化核心持久化表与内置主题种子数据
     * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
     */
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS theme_profiles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          mode TEXT NOT NULL,
          bg TEXT NOT NULL,
          surface TEXT NOT NULL,
          surface_hover TEXT NOT NULL,
          border TEXT NOT NULL,
          text_color TEXT NOT NULL,
          muted TEXT NOT NULL,
          accent TEXT NOT NULL,
          font_scale REAL NOT NULL DEFAULT 1.0,
          density TEXT NOT NULL DEFAULT 'comfortable',
          radius INTEGER NOT NULL DEFAULT 8,
          hud_dock TEXT NOT NULL DEFAULT 'bottom',
          is_builtin INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS security_rules (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rule_type TEXT NOT NULL,
          pattern TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          note TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          UNIQUE(rule_type, pattern)
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL,
          source TEXT NOT NULL,
          browser_id TEXT NOT NULL DEFAULT '',
          action TEXT NOT NULL,
          status TEXT NOT NULL,
          summary TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC);

        CREATE TABLE IF NOT EXISTS cache_entries (
          key TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      const now = new Date().toISOString();
      const insertTheme = db.prepare(`
        INSERT OR IGNORE INTO theme_profiles (
          id, name, mode, bg, surface, surface_hover, border,
          text_color, muted, accent, font_scale, density, radius, hud_dock, is_builtin, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 'comfortable', 8, 'bottom', 1, ?)
      `);

      for (const preset of Object.values(THEME_PRESETS)) {
        insertTheme.run(
          preset.id,
          preset.name,
          preset.mode,
          preset.bg,
          preset.surface,
          preset.surfaceHover,
          preset.border,
          preset.text,
          preset.muted,
          preset.accent,
          now
        );
      }
    },
  },
];

/**
 * 检查并顺序执行所有尚未应用的数据库迁移脚本
 * @param {import("node:sqlite").DatabaseSync} db SQLite 数据库实例
 */
export function applyDatabaseSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = db.prepare("SELECT version FROM schema_migrations").all();
  const appliedVersions = new Set(appliedRows.map((row) => Number(row.version)));
  const recordStmt = db.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
  );

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) continue;
    db.exec("BEGIN;");
    try {
      migration.up(db);
      recordStmt.run(migration.version, migration.name, new Date().toISOString());
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
}
