using System;
using System.IO;
using Microsoft.Win32;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// Windows 开始菜单快捷方式、开机静默自启及旧版 ChromeAgentBridge 入口迁移辅助类。
    /// </summary>
    public static class ShortcutHelper
    {
        private const string RunRegistryKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutoStartValueName = "BrowserAgentBridge";
        private const string LegacyAutoStartValueName = "ChromeAgentBridge";

        /// <summary>获取新版开始菜单快捷方式绝对路径。</summary>
        public static string GetStartMenuShortcutPath()
        {
            string startMenuPrograms = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string folder = Path.Combine(startMenuPrograms, "BrowserAgentBridge");
            return Path.Combine(folder, "BrowserAgentBridge.lnk");
        }

        /// <summary>检查开始菜单快捷方式是否已创建。</summary>
        public static bool IsShortcutRegistered()
        {
            return File.Exists(GetStartMenuShortcutPath());
        }

        /// <summary>
        /// 创建指向当前 `BrowserAgentBridge.exe` 的开始菜单快捷方式，并自动迁移/清理旧版快捷方式与已启用的旧自启动项。
        /// </summary>
        public static string RegisterStartMenuShortcut(string exePath, string workingDir)
        {
            string shortcutPath = GetStartMenuShortcutPath();
            string folder = Path.GetDirectoryName(shortcutPath);
            if (!string.IsNullOrEmpty(folder) && !Directory.Exists(folder))
            {
                Directory.CreateDirectory(folder);
            }

            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null)
            {
                throw new InvalidOperationException("系统缺少 WScript.Shell 组件，无法创建快捷方式。");
            }

            dynamic shell = Activator.CreateInstance(shellType);
            string programsDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            string startupDir = Environment.GetFolderPath(Environment.SpecialFolder.Startup);

            var targets = new[]
            {
                shortcutPath,
                Path.Combine(programsDir, "BrowserAgentBridge.lnk"),
                Path.Combine(desktopDir, "BrowserAgentBridge.lnk"),
                Path.Combine(startupDir, "BrowserAgentBridge.lnk"),
            };

            foreach (string link in targets)
            {
                if (link != shortcutPath && !File.Exists(link)) continue;
                dynamic shortcut = shell.CreateShortcut(link);
                if (link != shortcutPath && !string.Equals(Path.GetFileName((string)shortcut.TargetPath),
                    "BrowserAgentBridge.exe", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                shortcut.TargetPath = exePath;
                shortcut.WorkingDirectory = workingDir;
                shortcut.Description = "BrowserAgentBridge · 多浏览器与本机 AI Agent 接入";
                shortcut.IconLocation = exePath + ",0";
                if (link == shortcutPath) shortcut.Arguments = "";
                shortcut.Save();
            }

            // 清理旧版 ChromeAgentBridge 开始菜单快捷方式，避免 Windows 搜索出现两个重复入口
            TryRemoveLegacyShortcut(Path.Combine(programsDir, "ChromeAgentBridge", "ChromeAgentBridge.lnk"));
            TryRemoveEmptyDir(Path.Combine(programsDir, "ChromeAgentBridge"));
            TryRemoveLegacyShortcut(Path.Combine(programsDir, "ChromeAgentBridge.lnk"));

            // 若用户曾开启旧版自启，自动迁移至新版并删除旧值；未开启则绝不擅自打开
            MigrateLegacyAutoStartIfEnabled(exePath);
            if (IsAutoStartEnabled()) SetAutoStart(true, exePath);

            return shortcutPath;
        }

        private static void TryRemoveLegacyShortcut(string path)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
            }
            catch
            {
                // 忽略删除异常
            }
        }

        private static void TryRemoveEmptyDir(string dir)
        {
            try
            {
                if (Directory.Exists(dir) && Directory.GetFileSystemEntries(dir).Length == 0)
                {
                    Directory.Delete(dir);
                }
            }
            catch
            {
                // 忽略异常
            }
        }

        private static void MigrateLegacyAutoStartIfEnabled(string exePath)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, true))
                {
                    if (key == null) return;
                    object legacyVal = key.GetValue(LegacyAutoStartValueName);
                    if (legacyVal != null && !string.IsNullOrWhiteSpace(legacyVal.ToString()))
                    {
                        key.SetValue(AutoStartValueName, "\"" + exePath + "\" --minimized", RegistryValueKind.String);
                        key.DeleteValue(LegacyAutoStartValueName, false);
                    }
                }
            }
            catch
            {
                // 忽略注册表访问异常
            }
        }

        /// <summary>检查当前用户是否已启用开机静默自启。</summary>
        public static bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AutoStartValueName);
                    return val != null && !string.IsNullOrWhiteSpace(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>开启或关闭当前用户开机静默自启（仅写入 HKCU，免管理员权限）。</summary>
        public static void SetAutoStart(bool enabled, string exePath)
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, true))
            {
                if (key == null) throw new InvalidOperationException("无法打开当前用户开机启动注册表项。");
                if (enabled)
                {
                    key.SetValue(AutoStartValueName, "\"" + exePath + "\" --minimized", RegistryValueKind.String);
                }
                else
                {
                    if (key.GetValue(AutoStartValueName) != null) key.DeleteValue(AutoStartValueName, false);
                }
                if (key.GetValue(LegacyAutoStartValueName) != null) key.DeleteValue(LegacyAutoStartValueName, false);
            }
        }
    }
}
