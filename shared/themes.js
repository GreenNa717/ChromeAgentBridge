/**
 * 统一设计 Token 与高自定义主题注册表模块（跨扩展弹窗、页内 HUD、桌面端共享）
 *
 * 职责说明：
 * 1. 定义多套极简平铺、充足留白、无花哨特效的内置主题预设，方便未来随时追加新主题。
 * 2. 提供强调色、字号缩放、间距密度与圆角等外观参数的标准化校验与合并方法。
 */

/**
 * 内置主题配色注册表
 * 每个主题均保证高对比度与中性留白，不包含渐变或阴影特效色值。
 * @type {Readonly<Record<string, {
 *   id: string,
 *   name: string,
 *   mode: "dark" | "light",
 *   bg: string,
 *   surface: string,
 *   surfaceHover: string,
 *   border: string,
 *   text: string,
 *   muted: string,
 *   accent: string,
 *   accentText: string,
 *   ok: string,
 *   warn: string,
 *   danger: string
 * }>>}
 */
export const THEME_PRESETS = Object.freeze({
  dark: Object.freeze({
    id: "dark",
    name: "深海夜色",
    mode: "dark",
    bg: "#0f172a",
    surface: "#1e293b",
    surfaceHover: "#334155",
    border: "#334155",
    text: "#f8fafc",
    muted: "#94a3b8",
    accent: "#2563eb",
    accentText: "#ffffff",
    ok: "#16a34a",
    warn: "#d97706",
    danger: "#dc2626",
  }),
  light: Object.freeze({
    id: "light",
    name: "纯净浅白",
    mode: "light",
    bg: "#f8fafc",
    surface: "#ffffff",
    surfaceHover: "#f1f5f9",
    border: "#cbd5e1",
    text: "#0f172a",
    muted: "#475569",
    accent: "#2563eb",
    accentText: "#ffffff",
    ok: "#16a34a",
    warn: "#d97706",
    danger: "#dc2626",
  }),
  slate: Object.freeze({
    id: "slate",
    name: "石墨灰调",
    mode: "dark",
    bg: "#18181b",
    surface: "#27272a",
    surfaceHover: "#3f3f46",
    border: "#3f3f46",
    text: "#fafafa",
    muted: "#a1a1aa",
    accent: "#0f766e",
    accentText: "#ffffff",
    ok: "#16a34a",
    warn: "#d97706",
    danger: "#dc2626",
  }),
  warm: Object.freeze({
    id: "warm",
    name: "暖纸护眼",
    mode: "light",
    bg: "#f7f5f0",
    surface: "#fffdf9",
    surfaceHover: "#efeae0",
    border: "#d6cfc2",
    text: "#1c1917",
    muted: "#57534e",
    accent: "#b45309",
    accentText: "#ffffff",
    ok: "#15803d",
    warn: "#b45309",
    danger: "#b91c1c",
  }),
});

/** 快捷可选强调色板 */
export const ACCENT_SWATCHES = Object.freeze([
  { label: "海洋蓝", value: "#2563eb" },
  { label: "青碧绿", value: "#0f766e" },
  { label: "靛青紫", value: "#4f46e5" },
  { label: "琥珀棕", value: "#b45309" },
  { label: "松石绿", value: "#15803d" },
  { label: "玫红莓", value: "#be123c" },
]);

/** 间距密度映射表（控制卡片、按钮与区域留白） */
export const DENSITY_TOKENS = Object.freeze({
  compact: Object.freeze({ spaceSm: 8, spaceMd: 12, spaceLg: 16 }),
  comfortable: Object.freeze({ spaceSm: 10, spaceMd: 14, spaceLg: 18 }),
  spacious: Object.freeze({ spaceSm: 12, spaceMd: 18, spaceLg: 22 }),
});

/** 默认外观自定义配置 */
export const DEFAULT_APPEARANCE = Object.freeze({
  /** 主题预设 ID（dark / light / slate / warm） */
  themeId: "dark",
  /** 强调色（6 位 HEX） */
  accent: "#2563eb",
  /** 字号缩放倍率（0.85 ~ 1.25） */
  fontScale: 1.0,
  /** 留白间距密度（compact / comfortable / spacious） */
  density: "comfortable",
  /** 控件圆角像素（4 ~ 14） */
  radius: 8,
  /** 页内 HUD 停靠方位（bottom / top / right） */
  hudDock: "bottom",
});

/**
 * 校验并规范化 6 位十六进制颜色值
 * @param {string | undefined} rawColor 原始色值字符串
 * @param {string} [fallback="#2563eb"] 非法时回退色值
 * @returns {string} 合法的小写 HEX 颜色
 */
export function normalizeHexColor(rawColor, fallback = "#2563eb") {
  const val = String(rawColor || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(val) ? val.toLowerCase() : fallback;
}

/**
 * 规范化字号缩放倍率并限制在安全可读区间内
 * @param {number | string | undefined} rawScale 原始倍率
 * @returns {number} 限制在 0.85 ~ 1.25 之间的两位小数
 */
export function normalizeFontScale(rawScale) {
  const num = Number(rawScale);
  if (!Number.isFinite(num)) return DEFAULT_APPEARANCE.fontScale;
  return Math.round(Math.min(1.25, Math.max(0.85, num)) * 100) / 100;
}

/**
 * 规范化圆角半径像素值
 * @param {number | string | undefined} rawRadius 原始圆角值
 * @returns {number} 限制在 4 ~ 14 之间的整数像素
 */
export function normalizeRadius(rawRadius) {
  const num = Number.parseInt(String(rawRadius ?? ""), 10);
  if (!Number.isFinite(num)) return DEFAULT_APPEARANCE.radius;
  return Math.min(14, Math.max(4, num));
}

/**
 * 根据主题 ID 获取完整主题预设（未知 ID 自动回退 dark）
 * @param {string | undefined} themeId 主题 ID
 * @returns {typeof THEME_PRESETS.dark} 主题色板对象
 */
export function resolveThemePreset(themeId) {
  const key = String(themeId || "").trim().toLowerCase();
  return THEME_PRESETS[key] || THEME_PRESETS.dark;
}

/**
 * 合并用户外观覆盖项与主题预设，生成前后端一致的最终外观 Token
 * @param {Partial<typeof DEFAULT_APPEARANCE>} [override={}] 用户自定义外观项
 * @returns {Record<string, any>} 规范化后的外观配置及最终色板
 */
export function resolveAppearanceTokens(override = {}) {
  const preset = resolveThemePreset(override.themeId);
  const densityKey =
    override.density && Object.hasOwn(DENSITY_TOKENS, override.density)
      ? override.density
      : DEFAULT_APPEARANCE.density;
  const spacing = DENSITY_TOKENS[densityKey];
  const hudDock =
    override.hudDock === "top" || override.hudDock === "right" ? override.hudDock : "bottom";

  return {
    themeId: preset.id,
    themeName: preset.name,
    mode: preset.mode,
    accent: normalizeHexColor(override.accent, preset.accent),
    fontScale: normalizeFontScale(override.fontScale),
    density: densityKey,
    radius: normalizeRadius(override.radius),
    hudDock,
    colors: {
      ...preset,
      accent: normalizeHexColor(override.accent, preset.accent),
    },
    spacing,
  };
}

/**
 * 获取全部内置主题预设列表（供下拉框或主题选择器动态渲染）
 * @returns {Array<typeof THEME_PRESETS.dark>}
 */
export function listThemePresets() {
  return Object.values(THEME_PRESETS);
}
