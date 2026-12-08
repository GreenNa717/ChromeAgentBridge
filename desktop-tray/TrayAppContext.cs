using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// Windows 系统托盘应用上下文控制器。
    /// 管理托盘图标状态切换、右键上下文菜单（含暂停接管/开机自启）、主窗口唤出以及单实例唤醒。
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

        private ToolStripMenuItem _pauseMenuItem;
        private ToolStripMenuItem _autoStartMenuItem;

        private Icon _iconConnected;
        private Icon _iconPaused;
        private Icon _iconRunning;
        private Icon _iconOffline;
        private int _lastIconState = -1;
        private int _trayUpdatingFlag;
        private bool _hasNotifiedStartupUpdate;
        private UpdateCheckResult _pendingUpdate;

        /// <summary>
        /// 初始化托盘图标、守护服务及主界面
        /// </summary>
        /// <param name="startMinimized">启动时是否直接隐藏到托盘</param>
        /// <param name="activateEvent">单实例唤醒事件句柄</param>
        public TrayAppContext(bool startMinimized, EventWaitHandle activateEvent)
        {
            _activateEvent = activateEvent;
            _config = AppConfigStore.Load();
            _manager = new BridgeProcessManager(Application.ExecutablePath, _config.NodePath);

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
            _iconPaused = BuildStatusIcon(Color.FromArgb(217, 119, 6));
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
            _notifyIcon.BalloonTipClicked += (s, e) =>
            {
                if (_pendingUpdate != null && _pendingUpdate.HasUpdate)
                {
                    ShowMainWindow();
                    _mainForm.ApplyUpdateCheckFromHost(_pendingUpdate, true);
                }
            };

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
            ScheduleStartupUpdateCheck();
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
        /// 构建托盘右键菜单（打开面板、暂停/恢复、开机自启、重启守护、隐藏/退出）
        /// </summary>
        private ContextMenuStrip BuildTrayMenu()
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开控制面板", null, (s, e) => ShowMainWindow());

            _pauseMenuItem = new ToolStripMenuItem("暂停 / 恢复 AI 操控", null, (s, e) =>
            {
                _manager.SendControl(_config.Port, "toggle_pause");
                UpdateTrayIconStatus();
                if (_mainForm.Visible) _mainForm.RefreshStatus();
            });
            menu.Items.Add(_pauseMenuItem);

            _autoStartMenuItem = new ToolStripMenuItem("开机静默自启", null, (s, e) =>
            {
                try
                {
                    bool next = !ShortcutHelper.IsAutoStartEnabled();
                    ShortcutHelper.SetAutoStart(next, Application.ExecutablePath);
                    UpdateAutoStartMenuCheck();
                    if (_mainForm.Visible) _mainForm.RefreshStatus();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(ex.Message, "设置失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            });
            menu.Items.Add(_autoStartMenuItem);
            UpdateAutoStartMenuCheck();

            menu.Items.Add("重载 Chrome 扩展并刷新页面", null, (s, e) =>
            {
                _manager.SendControl(
                    _config.Port,
                    "reload_extension",
                    new System.Collections.Generic.Dictionary<string, object> { { "refreshTabs", true } }
                );
            });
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
            menu.Items.Add("检查 GitHub 更新", null, (s, e) =>
            {
                ShowMainWindow();
                _mainForm.TriggerManualUpdateCheck();
            });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("隐藏窗口到托盘", null, (s, e) => _mainForm.Hide());
            menu.Items.Add("完全退出", null, (s, e) => ExitApplication());
            return menu;
        }

        /// <summary>
        /// 同步托盘右键菜单里「开机自启」勾选状态
        /// </summary>
        private void UpdateAutoStartMenuCheck()
        {
            if (_autoStartMenuItem != null)
            {
                _autoStartMenuItem.Checked = ShortcutHelper.IsAutoStartEnabled();
            }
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
        /// 启动后延迟 2 秒自动检测一次 GitHub 更新，发现新版时显示气泡并同步主窗体状态
        /// </summary>
        private void ScheduleStartupUpdateCheck()
        {
            int port = _config.Port;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(2000);
                if (_mainForm.IsDisposed) return;

                UpdateCheckResult res = null;
                try
                {
                    res = _manager.CheckForUpdates(port, false);
                }
                catch
                {
                    return;
                }

                if (res == null || _mainForm.IsDisposed) return;
                try
                {
                    if (_mainForm.IsHandleCreated)
                    {
                        _mainForm.BeginInvoke(new Action(delegate
                        {
                            if (_mainForm.IsDisposed) return;
                            _mainForm.ApplyUpdateCheckFromHost(res, false);
                            if (res.Ok && res.HasUpdate && !_hasNotifiedStartupUpdate)
                            {
                                _hasNotifiedStartupUpdate = true;
                                _pendingUpdate = res;
                                string tip = string.Format("{0}\n点击此通知可选择是否立即更新。", res.Reason);
                                _notifyIcon.ShowBalloonTip(6000, "ChromeAgentBridge 发现更新", tip, ToolTipIcon.Info);
                            }
                        }));
                    }
                }
                catch
                {
                    // 忽略退出阶段回调异常
                }
            });
        }

        /// <summary>
        /// 在后台线程异步查询本地 `/status`，并回到 UI 线程更新托盘图标、暂停勾选和悬停提示
        /// </summary>
        private void UpdateTrayIconStatus()
        {
            if (Interlocked.CompareExchange(ref _trayUpdatingFlag, 1, 0) != 0)
            {
                return;
            }

            int port = _config.Port;
            ThreadPool.QueueUserWorkItem(delegate
            {
                BridgeHealthStatus status = null;
                try
                {
                    status = _manager.QueryFullStatus(port);
                }
                finally
                {
                    Interlocked.Exchange(ref _trayUpdatingFlag, 0);
                }

                if (status == null || _mainForm.IsDisposed) return;
                try
                {
                    if (_mainForm.IsHandleCreated)
                    {
                        _mainForm.BeginInvoke(new Action<BridgeHealthStatus>(ApplyTrayStatus), status);
                    }
                }
                catch
                {
                    // 忽略程序退出阶段的异步派发异常
                }
            });
        }

        /// <summary>
        /// 将后台查询结果应用到系统托盘图标与右键菜单状态
        /// </summary>
        /// <param name="status">服务状态快照</param>
        private void ApplyTrayStatus(BridgeHealthStatus status)
        {
            if (_mainForm.IsDisposed) return;
            UpdateAutoStartMenuCheck();
            if (_mainForm.Visible)
            {
                _mainForm.ApplyStatusFromHost(status);
            }

            int nextState;
            if (!status.Reachable) nextState = 0;
            else if (!status.ExtensionConnected) nextState = 1;
            else if (status.Paused) nextState = 3;
            else nextState = 2;

            if (_pauseMenuItem != null)
            {
                _pauseMenuItem.Enabled = status.Reachable && status.ExtensionConnected;
                _pauseMenuItem.Text = status.Paused ? "恢复 AI 操控" : "暂停 AI 操控";
            }

            if (nextState != _lastIconState)
            {
                _lastIconState = nextState;
                if (nextState == 3)
                {
                    _notifyIcon.Icon = _iconPaused;
                    _notifyIcon.Text = "ChromeAgentBridge（已暂停接管）";
                }
                else if (nextState == 2)
                {
                    _notifyIcon.Icon = _iconConnected;
                    string text = status.BrowserCount > 1
                        ? string.Format("ChromeAgentBridge（已连接 {0} 等 {1} 个浏览器）", status.BrowserName, status.BrowserCount)
                        : string.Format("ChromeAgentBridge（已连接 {0}）", status.BrowserName);
                    _notifyIcon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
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
