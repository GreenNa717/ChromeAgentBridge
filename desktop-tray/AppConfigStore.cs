using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 桌面端持久化配置数据模型对象。
    /// </summary>
    public sealed class TrayConfig
    {
        /// <summary>本地桥接监听端口（默认 18923）</summary>
        public int Port { get; set; }
        /// <summary>界面主题（dark 或 light）</summary>
        public string Theme { get; set; }
        /// <summary>启动桌面端时是否自动启动本地守护进程</summary>
        public bool AutoStartDaemon { get; set; }
        /// <summary>是否已注册过开始菜单快捷方式</summary>
        public bool ShortcutRegistered { get; set; }
        /// <summary>可选自定义 node.exe 路径（留空则自动探测系统安装位置）</summary>
        public string NodePath { get; set; }

        /// <summary>
        /// 构造默认配置
        /// </summary>
        public TrayConfig()
        {
            Port = 18923;
            Theme = "dark";
            AutoStartDaemon = true;
            ShortcutRegistered = false;
            NodePath = string.Empty;
        }
    }

    /// <summary>
    /// 桌面端配置存储管理器（独立持久化层，与 UI/服务解耦）。
    /// 配置文件保存于 `%LOCALAPPDATA%\ChromeAgentBridge\config.json`。
    /// </summary>
    public static class AppConfigStore
    {
        private static readonly string ConfigDir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "ChromeAgentBridge"
        );

        private static readonly string ConfigPath = Path.Combine(ConfigDir, "config.json");

        /// <summary>
        /// 从本地磁盘读取配置；若不存在或损坏则安全回退到默认值
        /// </summary>
        /// <returns>配置对象</returns>
        public static TrayConfig Load()
        {
            var cfg = new TrayConfig();
            try
            {
                if (!File.Exists(ConfigPath)) return cfg;
                string raw = File.ReadAllText(ConfigPath, Encoding.UTF8);
                var serializer = new JavaScriptSerializer();
                var map = serializer.Deserialize<Dictionary<string, object>>(raw);
                if (map == null) return cfg;

                object val;
                if (map.TryGetValue("Port", out val) && val != null)
                {
                    int p;
                    if (int.TryParse(val.ToString(), out p) && p > 0 && p <= 65535)
                    {
                        cfg.Port = p;
                    }
                }
                if (map.TryGetValue("Theme", out val) && val != null)
                {
                    string t = val.ToString();
                    if (t == "dark" || t == "light") cfg.Theme = t;
                }
                if (map.TryGetValue("AutoStartDaemon", out val) && val is bool)
                {
                    cfg.AutoStartDaemon = (bool)val;
                }
                if (map.TryGetValue("ShortcutRegistered", out val) && val is bool)
                {
                    cfg.ShortcutRegistered = (bool)val;
                }
                if (map.TryGetValue("NodePath", out val) && val != null)
                {
                    cfg.NodePath = val.ToString().Trim();
                }
            }
            catch
            {
                // 忽略损坏配置并回退默认值
            }
            return cfg;
        }

        /// <summary>
        /// 将配置对象序列化写回本地磁盘
        /// </summary>
        /// <param name="cfg">配置对象</param>
        public static void Save(TrayConfig cfg)
        {
            try
            {
                if (!Directory.Exists(ConfigDir))
                {
                    Directory.CreateDirectory(ConfigDir);
                }
                var serializer = new JavaScriptSerializer();
                string json = serializer.Serialize(cfg);
                File.WriteAllText(ConfigPath, json, Encoding.UTF8);
            }
            catch
            {
                // 避免权限异常影响主流程
            }
        }
    }
}
