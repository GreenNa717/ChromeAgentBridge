using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// 资源管理器和启动入口都可直接核对实际客户端版本。
[assembly: System.Reflection.AssemblyTitle("ChromeAgentBridge")]
[assembly: System.Reflection.AssemblyProduct("ChromeAgentBridge")]
[assembly: System.Reflection.AssemblyFileVersion("1.4.1.0")]
[assembly: System.Reflection.AssemblyVersion("1.4.1.0")]

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// Windows 托盘程序主入口类。
    /// 负责 DPI 感知设置、命令行快捷方式静默注册，以及全局单实例唤醒。
    /// </summary>
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private const string MutexName = "Global\\ChromeAgentBridgeTraySingleton";
        private const string ActivateEventName = "Global\\ChromeAgentBridgeTrayActivate";

        /// <summary>
        /// 应用程序主入口函数
        /// </summary>
        /// <param name="args">命令行参数（支持 `--register-shortcut` 与 `--minimized`）</param>
        [STAThread]
        private static void Main(string[] args)
        {
            // 构建脚本调用 `--register-shortcut` 时仅刷新开始菜单快捷方式并立即退出
            foreach (string arg in args)
            {
                if (string.Equals(arg, "--register-shortcut", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        using (var mgr = new BridgeProcessManager(Application.ExecutablePath))
                        {
                            ShortcutHelper.RegisterStartMenuShortcut(Application.ExecutablePath, mgr.ProjectRoot);
                        }
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine("刷新启动入口失败：" + ex.Message);
                        Environment.ExitCode = 1;
                    }
                    return;
                }
            }

            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            using (var activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ActivateEventName))
            {
                if (!createdNew)
                {
                    // 已有实例在托盘运行：发出唤醒信号后直接退出
                    activateEvent.Set();
                    return;
                }

                try
                {
                    SetProcessDPIAware();
                }
                catch
                {
                    // 忽略旧版系统兼容性异常
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                bool startMinimized = false;
                foreach (string arg in args)
                {
                    if (string.Equals(arg, "--minimized", StringComparison.OrdinalIgnoreCase))
                    {
                        startMinimized = true;
                        break;
                    }
                }

                Application.Run(new TrayAppContext(startMinimized, activateEvent));
            }
        }
    }
}
