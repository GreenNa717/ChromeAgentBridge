using System;
using System.IO;
using Microsoft.Win32;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// Windows 开始菜单快捷方式与开机自启注册辅助类。
    /// 通过向开始菜单程序目录写入 `.lnk` 快捷方式使 Windows 搜索可见，
    /// 并通过当前用户注册表 Run 键管理免管理员权限的开机自启。
    /// </summary>
    public static class ShortcutHelper
    {
        private const string RunRegistryKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AutoStartValueName = "ChromeAgentBridge";

        /// <summary>
        /// 获取开始菜单快捷方式完整路径
        /// </summary>
        /// <returns>`.lnk` 文件绝对路径</returns>
        public static string GetStartMenuShortcutPath()
        {
            string startMenuPrograms = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string folder = Path.Combine(startMenuPrograms, "ChromeAgentBridge");
            return Path.Combine(folder, "ChromeAgentBridge.lnk");
        }

        /// <summary>
        /// 检查开始菜单快捷方式是否已经存在
        /// </summary>
        /// <returns>是否存在</returns>
        public static bool IsShortcutRegistered()
        {
            return File.Exists(GetStartMenuShortcutPath());
        }

        /// <summary>
        /// 在 Windows 开始菜单创建指向当前 `.exe` 的快捷方式（供 Windows 搜索索引）
        /// </summary>
        /// <param name="exePath">当前可执行文件完整路径</param>
        /// <param name="workingDir">工作目录（通常为仓库根目录）</param>
        /// <returns>创建后的快捷方式路径</returns>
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
            dynamic shortcut = shell.CreateShortcut(shortcutPath);
            shortcut.TargetPath = exePath;
            shortcut.WorkingDirectory = workingDir;
            shortcut.Description = "ChromeAgentBridge 桌面 Chrome 桥接与守护托盘";
            shortcut.IconLocation = exePath + ",0";
            shortcut.Save();

            return shortcutPath;
        }

        /// <summary>
        /// 检查当前用户是否已开启开机自启
        /// </summary>
        /// <returns>是否已写入开机启动项</returns>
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

        /// <summary>
        /// 设置或取消当前用户的开机静默自启（启动后直接隐藏到系统托盘）
        /// </summary>
        /// <param name="enabled">true 启用自启，false 移除自启</param>
        /// <param name="exePath">可执行文件绝对路径</param>
        public static void SetAutoStart(bool enabled, string exePath)
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegistryKey, true))
            {
                if (key == null)
                {
                    throw new InvalidOperationException("无法打开当前用户开机启动注册表项。");
                }
                if (enabled)
                {
                    key.SetValue(AutoStartValueName, "\"" + exePath + "\" --minimized", RegistryValueKind.String);
                }
                else
                {
                    if (key.GetValue(AutoStartValueName) != null)
                    {
                        key.DeleteValue(AutoStartValueName, false);
                    }
                }
            }
        }
    }
}
