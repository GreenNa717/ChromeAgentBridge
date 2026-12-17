using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// Windows 系统托盘应用上下文控制器（全异步菜单调度，不阻塞 UI 主线程）。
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
        /// <summary>构建脚本按 PID 通知当前客户端释放程序及托管的守护进程。</summary>
        private readonly EventWaitHandle _buildExit;
        private RegisteredWaitHandle _buildWait;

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
        /// 初始化托盘图标、守护服务及主控制窗体
        /// </summary>
        public TrayAppContext(bool startMinimized, EventWaitHandle activateEvent)
        {
            _activateEvent = activateEvent;
            _config = AppConfigStore.Load();
            _manager = new BridgeProcessManager(Application.ExecutablePath, _config.NodePath);

            if (!_config.ShortcutRegistered || !ShortcutHelper.IsShortcutRegistered() || _manager.Portable)
            {
                try
                {
                    ShortcutHelper.RegisterStartMenuShortcut(Application.ExecutablePath, _manager.ProjectRoot);
                    _config.ShortcutRegistered = true;
                    AppConfigStore.Save(_config);
                }
                catch
                {
                    // 忽略快捷方式写入权限异常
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
                    // 允许在主界面手动排查并启动
                }
            }

            ThreadPool.QueueUserWorkItem(delegate { _manager.EnsureNativeMessagingRegistered(); });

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
            _buildExit = new EventWaitHandle(false, EventResetMode.AutoReset,
                @"Local\ChromeAgentBridge.BuildExit." + System.Diagnostics.Process.GetCurrentProcess().Id);
            _buildWait = ThreadPool.RegisterWaitForSingleObject(_buildExit, delegate
            {
                try { _mainForm.BeginInvoke(new Action(ExitApplication)); }
                catch (InvalidOperationException) { /* 主窗口已退出 */ }
            }, null, -1, true);
            UpdateTrayIconStatus();
            ScheduleStartupUpdateCheck();
        }

        private void RegisterActivateSignal()
        {
            _activateWaitHandle = ThreadPool.RegisterWaitForSingleObject(
                _activateEvent,
                delegate
                {
                    if (_mainForm.IsDisposed) return;
                    try
                    {
                        if (_mainForm.IsHandleCreated) _mainForm.BeginInvoke(new Action(ShowMainWindow));
                    }
                    catch { }
                },
                null,
                -1,
                false
            );
        }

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
        /// 在后台线程执行托盘右键菜单命令，完成后异步通知 UI 刷新
        /// </summary>
        private void RunMenuAsync(Action work, string errorTitle)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                Exception err = null;
                try
                {
                    work();
                }
                catch (Exception ex)
                {
                    err = ex;
                }

                if (_mainForm.IsDisposed) return;
                try
                {
                    if (_mainForm.IsHandleCreated)
                    {
                        _mainForm.BeginInvoke(new Action(delegate
                        {
                            if (err != null)
                            {
                                MessageBox.Show(err.Message, errorTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }
                            UpdateTrayIconStatus();
                            if (_mainForm.Visible) _mainForm.RefreshStatus();
                        }));
                    }
                }
                catch { }
            });
        }

        private ContextMenuStrip BuildTrayMenu()
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开控制面板", null, (s, e) => ShowMainWindow());
            menu.Items.Add("浏览器与 Agent 接入", null, (s, e) =>
            {
                _mainForm.ShowClient(true);
                ShowMainWindow();
            });

            _pauseMenuItem = new ToolStripMenuItem("暂停 / 恢复 AI 操控", null, (s, e) =>
            {
                int port = _config.Port;
                RunMenuAsync(delegate { _manager.SendControl(port, "toggle_pause"); }, "切换暂停失败");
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

            menu.Items.Add("重载扩展并刷新页面", null, (s, e) =>
            {
                int port = _config.Port;
                RunMenuAsync(
                    delegate
                    {
                        _manager.SendControl(port, "reload_extension", new Dictionary<string, object> { { "refreshTabs", true } });
                    },
                    "重载扩展失败"
                );
            });

            menu.Items.Add("重启本地桥接服务", null, (s, e) =>
            {
                int port = _config.Port;
                RunMenuAsync(delegate { _manager.RestartDaemon(port); }, "重启服务失败");
            });

            menu.Items.Add("打开扩展目录", null, (s, e) =>
            {
                System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);
            });

            menu.Items.Add("复制配对密钥 (兜底)", null, (s, e) =>
            {
                string tok = _manager.ReadLocalBridgeToken();
                if (!string.IsNullOrEmpty(tok))
                {
                    Clipboard.SetText(tok);
                    _notifyIcon.ShowBalloonTip(2500, "ChromeAgentBridge", "已复制配对密钥到剪贴板", ToolTipIcon.Info);
                }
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

        private void UpdateAutoStartMenuCheck()
        {
            if (_autoStartMenuItem != null)
            {
                _autoStartMenuItem.Checked = ShortcutHelper.IsAutoStartEnabled();
            }
        }

        private void ShowMainWindow()
        {
            if (!_mainForm.Visible) _mainForm.Show();
            if (_mainForm.WindowState == FormWindowState.Minimized) _mainForm.WindowState = FormWindowState.Normal;
            _mainForm.Activate();
            _mainForm.RefreshStatus();
        }

        private void ScheduleStartupUpdateCheck()
        {
            int port = _config.Port;
            bool autoUpdate = _config.AutoUpdate;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(2000);
                if (_mainForm.IsDisposed) return;

                UpdateCheckResult res;
                try
                {
                    res = _manager.CheckForUpdates(port, false);
                }
                catch
                {
                    return;
                }

                if (res == null || _mainForm.IsDisposed) return;

                if (autoUpdate && res.Ok && res.HasUpdate && res.CanAutoUpdate)
                {
                    UpdateApplyResult applyRes = null;
                    try
                    {
                        applyRes = _manager.ApplyUpdate(port);
                    }
                    catch
                    {
                        applyRes = null;
                    }

                    if (applyRes != null && applyRes.Ok && applyRes.Updated && !_mainForm.IsDisposed)
                    {
                        try
                        {
                            if (_mainForm.IsHandleCreated)
                            {
                                _mainForm.BeginInvoke(new Action(delegate
                                {
                                    if (_mainForm.IsDisposed) return;
                                    var refreshed = new UpdateCheckResult
                                    {
                                        Ok = true,
                                        HasUpdate = false,
                                        CurrentVersion = _manager.ReadLocalPackageVersion(),
                                        Reason = applyRes.Message ?? "已自动更新到最新版本",
                                    };
                                    _mainForm.ApplyUpdateCheckFromHost(refreshed, false);
                                    _mainForm.RefreshStatus();
                                    UpdateTrayIconStatus();
                                    if (!applyRes.ExePendingRestart)
                                    {
                                        _notifyIcon.ShowBalloonTip(4000, "ChromeAgentBridge 已自动更新", refreshed.Reason, ToolTipIcon.Info);
                                    }
                                    else
                                    {
                                        _notifyIcon.ShowBalloonTip(5000, "ChromeAgentBridge 已自动更新", refreshed.Reason, ToolTipIcon.Info);
                                    }
                                }));
                            }
                        }
                        catch { }
                        return;
                    }
                }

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
                catch { }
            });
        }

        private void UpdateTrayIconStatus()
        {
            if (_mainForm.IsDisposed) return;
            if (Interlocked.CompareExchange(ref _trayUpdatingFlag, 1, 0) != 0) return;

            int port = _config.Port;
            bool formVisible = _mainForm.Visible;
            ThreadPool.QueueUserWorkItem(delegate
            {
                BridgeHealthStatus status = null;
                try
                {
                    status = formVisible ? _manager.QueryFullStatus(port) : _manager.QueryHealth(port);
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
                catch { }
            });
        }

        private void ApplyTrayStatus(BridgeHealthStatus status)
        {
            if (_mainForm.IsDisposed) return;
            UpdateAutoStartMenuCheck();
            if (_mainForm.Visible) _mainForm.ApplyStatusFromHost(status);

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

        private void ExitApplication()
        {
            _trayPollTimer.Stop();
            _trayPollTimer.Dispose();
            if (_activateWaitHandle != null) _activateWaitHandle.Unregister(null);
            if (_buildWait != null) _buildWait.Unregister(null);
            _buildExit.Dispose();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _manager.Dispose();
            if (!_mainForm.IsDisposed) _mainForm.Dispose();
            ExitThread();
        }
    }
}
