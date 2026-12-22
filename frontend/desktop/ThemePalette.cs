using System;
using System.Collections.Generic;
using System.Drawing;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 桌面端统一主题配色与字体注册表类（与 `shared/themes.js` 保持 100% 色值对齐）。
    /// 设计约束：纯平简洁、充足留白、文本居中、无阴影或动画特效，支持多预设与自定义强调色。
    /// </summary>
    public sealed class ThemePalette
    {
        /// <summary>主题唯一标识</summary>
        public string Id { get; private set; }
        /// <summary>主题中文名称</summary>
        public string Name { get; private set; }
        /// <summary>窗口主背景色</summary>
        public Color Background { get; private set; }
        /// <summary>卡片表面背景色</summary>
        public Color Surface { get; private set; }
        /// <summary>卡片与按钮边框色</summary>
        public Color Border { get; private set; }
        /// <summary>主文本颜色</summary>
        public Color Text { get; private set; }
        /// <summary>次要说明文本颜色</summary>
        public Color Muted { get; private set; }
        /// <summary>主题强调色（支持用户自定义）</summary>
        public Color Accent { get; private set; }
        /// <summary>按钮悬停背景色</summary>
        public Color ButtonHover { get; private set; }
        /// <summary>正常状态色</summary>
        public Color OkColor { get; private set; }
        /// <summary>警告或等待状态色</summary>
        public Color WarnColor { get; private set; }

        /// <summary>按当前字号倍率生成的正文字体</summary>
        public Font BodyFont { get; private set; }
        /// <summary>按当前字号倍率生成的标题字体</summary>
        public Font TitleFont { get; private set; }
        /// <summary>按当前字号倍率生成的说明标签字体</summary>
        public Font LabelFont { get; private set; }

        /// <summary>有序主题 ID 列表（供切换按钮与下拉框动态扩展）</summary>
        public static readonly string[] OrderedThemeIds = { "dark", "light", "slate", "warm" };

        private static readonly Dictionary<string, string> ThemeNames = new Dictionary<string, string>
        {
            { "dark", "深海夜色" },
            { "light", "纯净浅白" },
            { "slate", "石墨灰调" },
            { "warm", "暖纸护眼" },
        };

        /// <summary>校验主题 ID 是否在内置注册表中。</summary>
        public static bool IsKnownTheme(string themeId)
        {
            return !string.IsNullOrEmpty(themeId) && ThemeNames.ContainsKey(themeId);
        }

        /// <summary>校验 6 位 HEX 颜色格式（如 `#2563eb`）。</summary>
        public static bool IsValidHexColor(string hex)
        {
            if (string.IsNullOrEmpty(hex) || hex.Length != 7 || hex[0] != '#') return false;
            for (int i = 1; i < 7; i++)
            {
                char c = hex[i];
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        /// <summary>解析 6 位 HEX 为 Color，非法时回退默认色。</summary>
        public static Color ParseHex(string hex, Color fallback)
        {
            if (!IsValidHexColor(hex)) return fallback;
            try
            {
                return ColorTranslator.FromHtml(hex);
            }
            catch
            {
                return fallback;
            }
        }

        /// <summary>获取主题中文显示名。</summary>
        public static string GetDisplayName(string themeId)
        {
            string name;
            return ThemeNames.TryGetValue(themeId ?? "dark", out name) ? name : "深海夜色";
        }

        /// <summary>按顺序切换到下一个内置主题 ID。</summary>
        public static string NextThemeId(string currentId)
        {
            int idx = Array.IndexOf(OrderedThemeIds, currentId ?? "dark");
            return OrderedThemeIds[(idx + 1 + OrderedThemeIds.Length) % OrderedThemeIds.Length];
        }

        /// <summary>
        /// 依据主题 ID、自定义强调色与字号倍率构造完整配色对象。
        /// </summary>
        /// <param name="themeId">主题 ID（dark / light / slate / warm）</param>
        /// <param name="accentHex">自定义强调色 HEX</param>
        /// <param name="fontScale">字号缩放倍率（0.85 ~ 1.25）</param>
        /// <returns>ThemePalette 实例</returns>
        public static ThemePalette Create(string themeId, string accentHex = null, double fontScale = 1.0)
        {
            double clampedScale = Math.Max(0.85, Math.Min(1.25, fontScale));
            float bodySize = (float)Math.Round(9.5 * clampedScale, 1);
            float titleSize = (float)Math.Round(11.5 * clampedScale, 1);
            float labelSize = (float)Math.Round(8.5 * clampedScale, 1);

            ThemePalette palette;
            string key = (themeId ?? "dark").ToLowerInvariant();
            if (key == "light")
            {
                palette = new ThemePalette
                {
                    Id = "light",
                    Name = "纯净浅白",
                    Background = Color.FromArgb(248, 250, 252),
                    Surface = Color.FromArgb(255, 255, 255),
                    Border = Color.FromArgb(203, 213, 225),
                    Text = Color.FromArgb(15, 23, 42),
                    Muted = Color.FromArgb(71, 85, 105),
                    Accent = Color.FromArgb(37, 99, 235),
                    ButtonHover = Color.FromArgb(241, 245, 249),
                    OkColor = Color.FromArgb(22, 163, 74),
                    WarnColor = Color.FromArgb(217, 119, 6),
                };
            }
            else if (key == "slate")
            {
                palette = new ThemePalette
                {
                    Id = "slate",
                    Name = "石墨灰调",
                    Background = Color.FromArgb(24, 24, 27),
                    Surface = Color.FromArgb(39, 39, 42),
                    Border = Color.FromArgb(63, 63, 70),
                    Text = Color.FromArgb(250, 250, 250),
                    Muted = Color.FromArgb(161, 161, 170),
                    Accent = Color.FromArgb(15, 118, 110),
                    ButtonHover = Color.FromArgb(63, 63, 70),
                    OkColor = Color.FromArgb(22, 163, 74),
                    WarnColor = Color.FromArgb(217, 119, 6),
                };
            }
            else if (key == "warm")
            {
                palette = new ThemePalette
                {
                    Id = "warm",
                    Name = "暖纸护眼",
                    Background = Color.FromArgb(247, 245, 240),
                    Surface = Color.FromArgb(255, 253, 249),
                    Border = Color.FromArgb(214, 207, 194),
                    Text = Color.FromArgb(28, 25, 23),
                    Muted = Color.FromArgb(87, 83, 78),
                    Accent = Color.FromArgb(180, 83, 9),
                    ButtonHover = Color.FromArgb(239, 234, 224),
                    OkColor = Color.FromArgb(21, 128, 61),
                    WarnColor = Color.FromArgb(180, 83, 9),
                };
            }
            else
            {
                palette = new ThemePalette
                {
                    Id = "dark",
                    Name = "深海夜色",
                    Background = Color.FromArgb(15, 23, 42),
                    Surface = Color.FromArgb(30, 41, 59),
                    Border = Color.FromArgb(51, 65, 85),
                    Text = Color.FromArgb(248, 250, 252),
                    Muted = Color.FromArgb(148, 163, 184),
                    Accent = Color.FromArgb(37, 99, 235),
                    ButtonHover = Color.FromArgb(51, 65, 85),
                    OkColor = Color.FromArgb(22, 163, 74),
                    WarnColor = Color.FromArgb(217, 119, 6),
                };
            }

            if (IsValidHexColor(accentHex))
            {
                palette.Accent = ParseHex(accentHex, palette.Accent);
            }
            palette.BodyFont = new Font("Microsoft YaHei UI", bodySize, FontStyle.Regular);
            palette.TitleFont = new Font("Microsoft YaHei UI", titleSize, FontStyle.Bold);
            palette.LabelFont = new Font("Microsoft YaHei UI", labelSize, FontStyle.Bold);
            return palette;
        }
    }
}
