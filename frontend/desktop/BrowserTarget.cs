using System;
using System.Diagnostics;
using System.IO;
using Microsoft.Win32;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 可扩展浏览器目标描述类。
    /// 集中维护受支持浏览器的路由 ID、扩展管理页地址与本地安装路径探测逻辑。
    /// </summary>
    internal sealed class BrowserTarget
    {
        /// <summary>路由标识（空串表示自动路由）</summary>
        public readonly string Id;
        /// <summary>界面显示名称</summary>
        private readonly string _title;
        /// <summary>扩展管理页 URL</summary>
        public readonly string Page;
        /// <summary>浏览器主程序相对安装路径</summary>
        private readonly string _binary;

        private BrowserTarget(string id, string title, string page, string binary)
        {
            Id = id;
            _title = title;
            Page = page;
            _binary = binary;
        }

        /// <summary>全部内置支持浏览器注册表（后续新增浏览器只需追加一条记录）</summary>
        public static readonly BrowserTarget[] All =
        {
            new BrowserTarget("edge", "Microsoft Edge", "edge://extensions/", @"Microsoft\Edge\Application\msedge.exe"),
            new BrowserTarget("chrome", "Google Chrome", "chrome://extensions/", @"Google\Chrome\Application\chrome.exe"),
            new BrowserTarget("brave", "Brave", "brave://extensions/", @"BraveSoftware\Brave-Browser\Application\brave.exe"),
            new BrowserTarget("opera", "Opera", "opera://extensions/", @"Programs\Opera\opera.exe"),
            new BrowserTarget("vivaldi", "Vivaldi", "vivaldi://extensions/", @"Vivaldi\Application\vivaldi.exe"),
            new BrowserTarget("firefox", "Mozilla Firefox", "about:debugging#/runtime/this-firefox", @"Mozilla Firefox\firefox.exe"),
            new BrowserTarget("", "自动选择 / 其他 Chromium", "chrome://extensions/", ""),
        };

        /// <summary>返回下拉列表显示文本。</summary>
        public override string ToString() { return _title; }

        /// <summary>通过 Windows App Paths 注册表与常见安装目录定位浏览器主程序。</summary>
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
            foreach (var folder in new[]
            {
                Environment.SpecialFolder.ProgramFilesX86,
                Environment.SpecialFolder.ProgramFiles,
                Environment.SpecialFolder.LocalApplicationData,
            })
            {
                string candidate = Path.Combine(Environment.GetFolderPath(folder), _binary);
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }

        /// <summary>返回对应内核应加载的扩展路径（Chromium 为目录，Firefox 为 manifest.json）。</summary>
        public string ExtensionPath(BridgeProcessManager manager)
        {
            return Id == "firefox"
                ? Path.Combine(manager.ProjectRoot, "dist", "firefox-extension", "manifest.json")
                : manager.ExtensionDir;
        }

        /// <summary>响应用户点击打开对应浏览器扩展管理页，未安装时打开本地扩展文件夹。</summary>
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
