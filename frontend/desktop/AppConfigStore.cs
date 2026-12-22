using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 桌面客户端配置数据模型（与后端 SQLite 主库字段一一对应）。
    /// </summary>
    public sealed class DesktopConfig
    {
        /// <summary>本地桥接监听端口（默认 18923）</summary>
        public int Port { get; set; }
        /// <summary>主题预设 ID（dark / light / slate / warm）</summary>
        public string Theme { get; set; }
        /// <summary>自定义强调色 HEX（如 #2563eb）</summary>
        public string Accent { get; set; }
        /// <summary>字号缩放倍率（0.85 ~ 1.25）</summary>
        public double FontScale { get; set; }
        /// <summary>留白间距密度（compact / comfortable / spacious）</summary>
        public string Density { get; set; }
        /// <summary>启动桌面端时是否自动启动守护服务</summary>
        public bool AutoStartDaemon { get; set; }
        /// <summary>发现新版本时是否自动拉取重建</summary>
        public bool AutoUpdate { get; set; }
        /// <summary>是否已注册开始菜单快捷方式</summary>
        public bool ShortcutRegistered { get; set; }
        /// <summary>可选自定义 node.exe 路径</summary>
        public string NodePath { get; set; }

        /// <summary>
        /// 构造默认配置对象。
        /// </summary>
        public DesktopConfig()
        {
            Port = 18923;
            Theme = "dark";
            Accent = "#2563eb";
            FontScale = 1.0;
            Density = "comfortable";
            AutoStartDaemon = true;
            AutoUpdate = true;
            ShortcutRegistered = false;
            NodePath = string.Empty;
        }
    }

    /// <summary>
    /// 桌面端轻量冷启动配置缓存存取类。
    /// 读写 `%LOCALAPPDATA%\BrowserAgentBridge\desktop-cache.json`，并与后端 SQLite 主库保持双向同步。
    /// </summary>
    public static class AppConfigStore
    {
        private static readonly string DataDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "BrowserAgentBridge"
        );

        private static readonly string CachePath = Path.Combine(DataDir, "desktop-cache.json");

        /// <summary>
        /// 加载桌面冷启动配置；若不存在则自动回退读取旧版 ChromeAgentBridge 配置或默认值。
        /// </summary>
        /// <returns>规范化的配置对象</returns>
        public static DesktopConfig Load()
        {
            var cfg = new DesktopConfig();
            string sourcePath = File.Exists(CachePath)
                ? CachePath
                : Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "ChromeAgentBridge",
                    "config.json"
                );

            try
            {
                if (!File.Exists(sourcePath)) return cfg;
                string raw = File.ReadAllText(sourcePath, Encoding.UTF8).TrimStart('\uFEFF');
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(raw);
                if (map == null) return cfg;

                object val;
                if (map.TryGetValue("Port", out val) && val != null)
                {
                    int p;
                    if (int.TryParse(val.ToString(), out p) && p >= 1024 && p <= 65535) cfg.Port = p;
                }
                if (map.TryGetValue("Theme", out val) && val != null)
                {
                    string t = val.ToString().Trim().ToLowerInvariant();
                    if (ThemePalette.IsKnownTheme(t)) cfg.Theme = t;
                }
                if (map.TryGetValue("Accent", out val) && val != null)
                {
                    string a = val.ToString().Trim();
                    if (ThemePalette.IsValidHexColor(a)) cfg.Accent = a.ToLowerInvariant();
                }
                if (map.TryGetValue("FontScale", out val) && val != null)
                {
                    double fs;
                    if (double.TryParse(val.ToString(), out fs) && fs >= 0.85 && fs <= 1.25) cfg.FontScale = fs;
                }
                if (map.TryGetValue("Density", out val) && val != null)
                {
                    string d = val.ToString().Trim().ToLowerInvariant();
                    if (d == "compact" || d == "comfortable" || d == "spacious") cfg.Density = d;
                }
                if (map.TryGetValue("AutoStartDaemon", out val) && val is bool) cfg.AutoStartDaemon = (bool)val;
                if (map.TryGetValue("AutoUpdate", out val) && val is bool) cfg.AutoUpdate = (bool)val;
                if (map.TryGetValue("ShortcutRegistered", out val) && val is bool) cfg.ShortcutRegistered = (bool)val;
                if (map.TryGetValue("NodePath", out val) && val != null) cfg.NodePath = val.ToString().Trim();
            }
            catch
            {
                // 忽略损坏配置，回退默认值
            }
            return cfg;
        }

        /// <summary>
        /// 将桌面配置以无 BOM UTF-8 格式落盘（后端启动或运行期会自动同步至 SQLite）。
        /// </summary>
        /// <param name="cfg">配置对象</param>
        public static void Save(DesktopConfig cfg)
        {
            try
            {
                if (!Directory.Exists(DataDir)) Directory.CreateDirectory(DataDir);
                string json = new JavaScriptSerializer().Serialize(cfg);
                File.WriteAllText(CachePath, json, new UTF8Encoding(false));
            }
            catch
            {
                // 避免权限问题打断界面交互
            }
        }
    }
}
