using System;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32;

namespace ChromeAgentBridgeTray
{
    /// <summary>浏览器适配描述。安装引导只使用内置地址和本机程序，不修改用户配置档或开发者模式。</summary>
    internal sealed class BrowserTarget
    {
        /// <summary>路由类型；空串表示由当前 MCP 会话自动选择。</summary>
        public readonly string Id;
        /// <summary>浏览器下拉框的友好名称。</summary>
        private readonly string _title;
        /// <summary>只读的浏览器扩展管理地址。</summary>
        public readonly string Page;
        /// <summary>浏览器安装目录相对于 Windows 程序目录的路径。</summary>
        private readonly string _binary;

        /// <summary>一个目标同时描述部署参数、管理地址及浏览器程序。</summary>
        private BrowserTarget(string id, string title, string page, string binary)
        {
            Id = id;
            _title = title;
            Page = page;
            _binary = binary;
        }

        /// <summary>共享的 Chromium 包和 Firefox 专用包由同一份注册表驱动。</summary>
        public static readonly BrowserTarget[] All = {
            new BrowserTarget("edge", "Microsoft Edge", "edge://extensions/", @"Microsoft\Edge\Application\msedge.exe"),
            new BrowserTarget("chrome", "Google Chrome", "chrome://extensions/", @"Google\Chrome\Application\chrome.exe"),
            new BrowserTarget("brave", "Brave", "brave://extensions/", @"BraveSoftware\Brave-Browser\Application\brave.exe"),
            new BrowserTarget("opera", "Opera", "opera://extensions/", @"Programs\Opera\opera.exe"),
            new BrowserTarget("vivaldi", "Vivaldi", "vivaldi://extensions/", @"Vivaldi\Application\vivaldi.exe"),
            new BrowserTarget("firefox", "Mozilla Firefox", "about:debugging#/runtime/this-firefox", @"Mozilla Firefox\firefox.exe"),
            new BrowserTarget("", "自动选择 / 其他 Chromium", "chrome://extensions/", "")
        };

        /// <summary>提供给 WinForms 选择框的显示文本。</summary>
        public override string ToString() { return _title; }

        /// <summary>优先按浏览器注册位置查找，再回退常用安装目录；不执行任意命令行字符串。</summary>
        private string FindExecutable()
        {
            if (_binary.Length == 0) return null;
            string name = Path.GetFileName(_binary);
            foreach (string root in new[] { "HKEY_CURRENT_USER", "HKEY_LOCAL_MACHINE" })
            {
                string key = root + @"\Software\Microsoft\Windows\CurrentVersion\App Paths\" + name;
                string candidate = (Registry.GetValue(key, "", "") as string ?? "").Trim('"');
                if (File.Exists(candidate) && string.Equals(Path.GetFileName(candidate), name, StringComparison.OrdinalIgnoreCase))
                    return candidate;
            }
            foreach (var folder in new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.LocalApplicationData })
            {
                string candidate = Path.Combine(Environment.GetFolderPath(folder), _binary);
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }

        /// <summary>Chromium 的选择器需要整个目录，Firefox 临时加载需要 manifest.json 文件。</summary>
        public string ExtensionPath(BridgeProcessManager manager)
        {
            return Id == "firefox" ? Path.Combine(manager.ProjectRoot, "dist", "firefox-extension", "manifest.json") : manager.ExtensionDir;
        }

        /// <summary>仅响应用户点击。能找到浏览器就打开管理页，否则显示本地扩展目录供手动加载。</summary>
        public bool OpenManager(BridgeProcessManager manager)
        {
            string file = FindExecutable();
            if (file != null)
            {
                Process.Start(new ProcessStartInfo(file, Page) { UseShellExecute = false });
                return true;
            }
            string selected = ExtensionPath(manager);
            Process.Start("explorer.exe", "\"" + (File.Exists(selected) ? Path.GetDirectoryName(selected) : selected) + "\"");
            return false;
        }
    }
}
