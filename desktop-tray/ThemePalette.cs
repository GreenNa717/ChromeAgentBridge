using System.Drawing;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 桌面端主题配色与统一样式常量类。
    /// 保持与扩展弹窗一致的深/浅双主题体系，留白充足、无花哨特效。
    /// </summary>
    public sealed class ThemePalette
    {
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
        /// <summary>主题强调色</summary>
        public Color Accent { get; private set; }
        /// <summary>按钮悬停背景色</summary>
        public Color ButtonHover { get; private set; }
        /// <summary>运行正常状态色</summary>
        public Color OkColor { get; private set; }
        /// <summary>警告或待连接状态色</summary>
        public Color WarnColor { get; private set; }

        /// <summary>统一基础字体（微软雅黑，兼顾中文清晰度）</summary>
        public static readonly Font BodyFont = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular);
        /// <summary>标题加粗字体</summary>
        public static readonly Font TitleFont = new Font("Microsoft YaHei UI", 11.5f, FontStyle.Bold);
        /// <summary>小号标签字体</summary>
        public static readonly Font LabelFont = new Font("Microsoft YaHei UI", 8.5f, FontStyle.Bold);

        /// <summary>
        /// 根据主题名称创建配色实例
        /// </summary>
        /// <param name="themeName">主题名称（dark 或 light）</param>
        /// <returns>主题配色实例</returns>
        public static ThemePalette Create(string themeName)
        {
            if (themeName == "light")
            {
                return new ThemePalette
                {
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

            return new ThemePalette
            {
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
    }
}
