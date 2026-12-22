using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// 程序集元数据，供 Windows 资源管理器与快捷方式核对产品名称与版本。
[assembly: System.Reflection.AssemblyTitle("BrowserAgentBridge")]
[assembly: System.Reflection.AssemblyProduct("BrowserAgentBridge")]
[assembly: System.Reflection.AssemblyFileVersion("2.0.0.0")]
[assembly: System.Reflection.AssemblyVersion("2.0.0.0")]

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// Windows 桌面客户端与系统托盘程序主入口类。
    /// 职责：DPI 感知初始化、构建阶段快捷方式静默刷新、全局单实例互斥与窗口唤醒。
    /// </summary>
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private const string MutexName = "Global\\BrowserAgentBridgeSingleton";
        private const string ActivateEventName = "Global\\BrowserAgentBridgeActivate";

        /// <summary>
        /// 应用程序主入口函数。
        /// </summary>
        /// <param name="args">命令行参数（支持 `--register-shortcut` 与 `--minimized`）</param>
        [STAThread]
        private static void Main(string[] args)
        {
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
                    activateEvent.Set();
                    return;
                }

                try { SetProcessDPIAware(); } catch { }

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
