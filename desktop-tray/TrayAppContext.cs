using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// Windows 系统托盘应用上下文控制器。
    /// 管理托盘图标状态切换、右键上下文菜单、主窗口唤出以及全局单实例激活监听。
    /// </summary>
    public sealed class TrayAppContext : ApplicationContext
    {
        private readonly TrayConfig _config;
        private readonly BridgeProcessManager _manager;
        private readonly NotifyIcon _notifyIcon;
        private readonly MainForm _mainForm;
        private readonly System.Windows.Forms.Timer _trayPollTimer;
        private readonly EventWaitHandle _activateEvent;
        private RegisteredWaitHandle _activateWaitHandle;

        private Icon _iconConnected;
        private Icon _iconRunning;
        private Icon _iconOffline;
        private int _lastIconState = -1;

        /// <summary>
        /// 初始化托盘图标、守护服务及主界面
        /// </summary>
        /// <param name="startMinimized">启动时是否直接隐藏到托盘</param>
        /// <param name="activateEvent">单实例唤醒事件句柄</param>
        public TrayAppContext(bool startMinimized, EventWaitHandle activateEvent)
        {
            _activateEvent = activateEvent;
            _config = AppConfigStore.Load();
            _manager = new BridgeProcessManager(Application.ExecutablePath);

            // 首次启动自动确保开始菜单快捷方式存在，以便 Windows 搜索找到
            if (!_config.ShortcutRegistered || !ShortcutHelper.IsShortcutRegistered())
            {
                try
                {
                    ShortcutHelper.RegisterStartMenuShortcut(Application.ExecutablePath, _manager.ProjectRoot);
                    _config.ShortcutRegistered = true;
                    AppConfigStore.Save(_config);
                }
                catch
                {
                    // 忽略快捷方式写入权限问题
                }
            }

            if (_config.AutoStartDaemon)
            {
                try
                {
                    _manager.StartDaemon(_config.Port);
                }
                catch
                {
                    // 允许在控制面板手动查看并重启
                }
            }

            _iconConnected = BuildStatusIcon(Color.FromArgb(22, 163, 74));
            _iconRunning = BuildStatusIcon(Color.FromArgb(37, 99, 235));
            _iconOffline = BuildStatusIcon(Color.FromArgb(100, 116, 139));

            _notifyIcon = new NotifyIcon
            {
                Icon = _iconOffline,
                Text = "ChromeAgentBridge",
                Visible = true,
                ContextMenuStrip = BuildTrayMenu(),
            };
            _notifyIcon.DoubleClick += (s, e) => ShowMainWindow();

            _mainForm = new MainForm(_config, _manager, UpdateTrayIconStatus, ExitApplication);

            if (!startMinimized)
            {
                ShowMainWindow();
            }

            _trayPollTimer = new System.Windows.Forms.Timer();
            _trayPollTimer.Interval = 2500;
            _trayPollTimer.Tick += (s, e) => UpdateTrayIconStatus();
            _trayPollTimer.Start();

            RegisterActivateSignal();
            UpdateTrayIconStatus();
        }

        /// <summary>
        /// 监听二次启动发来的唤醒信号并激活主窗体
        /// </summary>
        private void RegisterActivateSignal()
        {
            _activateWaitHandle = ThreadPool.RegisterWaitForSingleObject(
                _activateEvent,
                (state, timedOut) =>
                {
                    if (_mainForm.IsDisposed) return;
                    _mainForm.BeginInvoke(new Action(ShowMainWindow));
                },
                null,
                -1,
                false
            );
        }

        /// <summary>
        /// 生成 16x16 极简纯色状态托盘图标，避免依赖外部 `.ico` 资源文件
        /// </summary>
        private static Icon BuildStatusIcon(Color fill)
        {
            using (var bmp = new Bitmap(16, 16))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var bgBrush = new SolidBrush(Color.FromArgb(15, 23, 42)))
                using (var dotBrush = new SolidBrush(fill))
                using (var pen = new Pen(Color.White, 1.2f))
                {
                    g.FillEllipse(bgBrush, 1, 1, 14, 14);
                    g.FillEllipse(dotBrush, 4, 4, 8, 8);
                    g.DrawEllipse(pen, 1, 1, 13, 13);
                }
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        /// <summary>
        /// 构建托盘右键菜单（打开面板、重启守护、隐藏/显示、退出）
        /// </summary>
        private ContextMenuStrip BuildTrayMenu()
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开控制面板", null, (s, e) => ShowMainWindow());
            menu.Items.Add("重启本地桥接服务", null, (s, e) =>
            {
                try
                {
                    _manager.RestartDaemon(_config.Port);
                    UpdateTrayIconStatus();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(ex.Message, "重启失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            });
            menu.Items.Add("打开 Chrome 扩展目录", null, (s, e) =>
            {
                System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);
            });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("隐藏窗口到托盘", null, (s, e) => _mainForm.Hide());
            menu.Items.Add("完全退出", null, (s, e) => ExitApplication());
            return menu;
        }

        /// <summary>
        /// 显示并前置主控制窗口
        /// </summary>
        private void ShowMainWindow()
        {
            if (!_mainForm.Visible)
            {
                _mainForm.Show();
            }
            if (_mainForm.WindowState == FormWindowState.Minimized)
            {
                _mainForm.WindowState = FormWindowState.Normal;
            }
            _mainForm.Activate();
            _mainForm.RefreshStatus();
        }

        /// <summary>
        /// 依据当前本地 `/health` 结果更新托盘图标与悬停提示
        /// </summary>
        private void UpdateTrayIconStatus()
        {
            BridgeHealthStatus health = _manager.QueryHealth(_config.Port);
            int nextState = !health.Reachable ? 0 : (health.ExtensionConnected ? 2 : 1);
            if (nextState != _lastIconState)
            {
                _lastIconState = nextState;
                if (nextState == 2)
                {
                    _notifyIcon.Icon = _iconConnected;
                    _notifyIcon.Text = "ChromeAgentBridge（已连接 Chrome）";
                }
                else if (nextState == 1)
                {
                    _notifyIcon.Icon = _iconRunning;
                    _notifyIcon.Text = "ChromeAgentBridge（守护运行中）";
                }
                else
                {
                    _notifyIcon.Icon = _iconOffline;
                    _notifyIcon.Text = "ChromeAgentBridge（服务未运行）";
                }
            }
        }

        /// <summary>
        /// 清理所有后台进程与托盘图标并退出程序
        /// </summary>
        private void ExitApplication()
        {
            _trayPollTimer.Stop();
            _trayPollTimer.Dispose();
            if (_activateWaitHandle != null)
            {
                _activateWaitHandle.Unregister(null);
            }
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _manager.Dispose();
            if (!_mainForm.IsDisposed)
            {
                _mainForm.Dispose();
            }
            ExitThread();
        }
    }
}
