using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// Windows 系统托盘应用上下文控制器（全异步菜单调度、响应构建自动退出信号）。
    /// </summary>
    public sealed class TrayAppContext : ApplicationContext
    {
        private readonly DesktopConfig _config;
        private readonly BridgeProcessManager _manager;
        private readonly NotifyIcon _notifyIcon;
        private readonly MainForm _mainForm;
        private readonly System.Windows.Forms.Timer _trayPollTimer;
        private readonly EventWaitHandle _activateEvent;
        private RegisteredWaitHandle _activateWaitHandle;
        private readonly EventWaitHandle _buildExit;
        private RegisteredWaitHandle _buildWait;

        private ToolStripMenuItem _pauseMenuItem;
        private ToolStripMenuItem _autoStartMenuItem;

        private readonly Icon _iconConnected;
        private readonly Icon _iconPaused;
        private readonly Icon _iconRunning;
        private readonly Icon _iconOffline;
        private int _lastIconState = -1;
        private int _trayUpdatingFlag;
        private bool _hasNotifiedStartupUpdate;
        private UpdateCheckResult _pendingUpdate;

        /// <summary>初始化系统托盘、本地守护与主窗口。</summary>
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
                catch { }
            }

            if (_config.AutoStartDaemon)
            {
                try { _manager.StartDaemon(_config.Port); } catch { }
            }

            ThreadPool.QueueUserWorkItem(delegate { _manager.EnsureNativeMessagingRegistered(); });

            _iconConnected = BuildStatusIcon(Color.FromArgb(22, 163, 74));
            _iconPaused = BuildStatusIcon(Color.FromArgb(217, 119, 6));
            _iconRunning = BuildStatusIcon(Color.FromArgb(37, 99, 235));
            _iconOffline = BuildStatusIcon(Color.FromArgb(100, 116, 139));

            _notifyIcon = new NotifyIcon
            {
                Icon = _iconOffline,
                Text = "BrowserAgentBridge",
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
            if (!startMinimized) ShowMainWindow();

            _trayPollTimer = new System.Windows.Forms.Timer { Interval = 2500 };
            _trayPollTimer.Tick += (s, e) => UpdateTrayIconStatus();
            _trayPollTimer.Start();

            RegisterActivateSignal();
            _buildExit = new EventWaitHandle(false, EventResetMode.AutoReset,
                @"Local\BrowserAgentBridge.BuildExit." + System.Diagnostics.Process.GetCurrentProcess().Id);
            _buildWait = ThreadPool.RegisterWaitForSingleObject(_buildExit, delegate
            {
                try { _mainForm.BeginInvoke(new Action(ExitApplication)); }
                catch (InvalidOperationException) { }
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
                    try { if (_mainForm.IsHandleCreated) _mainForm.BeginInvoke(new Action(ShowMainWindow)); }
                    catch { }
                },
                null, -1, false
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

        private void RunMenuAsync(Action work, string errorTitle)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                Exception err = null;
                try { work(); } catch (Exception ex) { err = ex; }
                if (_mainForm.IsDisposed) return;
                try
                {
                    if (_mainForm.IsHandleCreated)
                    {
                        _mainForm.BeginInvoke(new Action(delegate
                        {
                            if (err != null) MessageBox.Show(err.Message, errorTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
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
            menu.Items.Add("浏览器与 Agent 接入", null, (s, e) => { _mainForm.ShowClient(true); ShowMainWindow(); });
            menu.Items.Add("服务与外观设置", null, (s, e) => { _mainForm.ShowClient(false); ShowMainWindow(); });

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
                    ShortcutHelper.SetAutoStart(!ShortcutHelper.IsAutoStartEnabled(), Application.ExecutablePath);
                    UpdateAutoStartMenuCheck();
                    if (_mainForm.Visible) _mainForm.RefreshStatus();
                }
                catch (Exception ex) { MessageBox.Show(ex.Message, "设置失败", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            });
            menu.Items.Add(_autoStartMenuItem);
            UpdateAutoStartMenuCheck();

            menu.Items.Add("重载扩展并刷新页面", null, (s, e) =>
            {
                int port = _config.Port;
                RunMenuAsync(
                    delegate { _manager.SendControl(port, "reload_extension", new Dictionary<string, object> { { "refreshTabs", true } }); },
                    "重载扩展失败"
                );
            });

            menu.Items.Add("重启本地桥接服务", null, (s, e) =>
            {
                int port = _config.Port;
                RunMenuAsync(delegate { _manager.RestartDaemon(port); }, "重启服务失败");
            });

            menu.Items.Add("打开扩展目录", null, (s, e) => System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir));

            menu.Items.Add("复制配对密钥 (兜底)", null, (s, e) =>
            {
                string tok = _manager.ReadLocalBridgeToken();
                if (!string.IsNullOrEmpty(tok))
                {
                    Clipboard.SetText(tok);
                    _notifyIcon.ShowBalloonTip(2500, "BrowserAgentBridge", "已复制配对密钥到剪贴板", ToolTipIcon.Info);
                }
            });

            menu.Items.Add("检查 GitHub 更新", null, (s, e) => { _mainForm.ShowClient(false); ShowMainWindow(); _mainForm.TriggerManualUpdateCheck(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("隐藏窗口到托盘", null, (s, e) => _mainForm.Hide());
            menu.Items.Add("完全退出", null, (s, e) => ExitApplication());
            return menu;
        }

        private void UpdateAutoStartMenuCheck()
        {
            if (_autoStartMenuItem != null) _autoStartMenuItem.Checked = ShortcutHelper.IsAutoStartEnabled();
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
                try { res = _manager.CheckForUpdates(port, false); } catch { return; }
                if (res == null || _mainForm.IsDisposed) return;

                if (autoUpdate && res.Ok && res.HasUpdate && res.CanAutoUpdate)
                {
                    UpdateApplyResult applyRes = null;
                    try { applyRes = _manager.ApplyUpdate(port); } catch { }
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
                                    _notifyIcon.ShowBalloonTip(4000, "BrowserAgentBridge 已自动更新", refreshed.Reason, ToolTipIcon.Info);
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
                                _notifyIcon.ShowBalloonTip(6000, "BrowserAgentBridge 发现更新", res.Reason + "\n点击此通知查看。", ToolTipIcon.Info);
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
                try { status = formVisible ? _manager.QueryFullStatus(port) : _manager.QueryHealth(port); }
                finally { Interlocked.Exchange(ref _trayUpdatingFlag, 0); }

                if (status == null || _mainForm.IsDisposed) return;
                try
                {
                    if (_mainForm.IsHandleCreated) _mainForm.BeginInvoke(new Action<BridgeHealthStatus>(ApplyTrayStatus), status);
                }
                catch { }
            });
        }

        private void ApplyTrayStatus(BridgeHealthStatus status)
        {
            if (_mainForm.IsDisposed) return;
            UpdateAutoStartMenuCheck();
            if (_mainForm.Visible) _mainForm.ApplyStatusFromHost(status);

            int nextState = !status.Reachable ? 0 : !status.ExtensionConnected ? 1 : status.Paused ? 3 : 2;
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
                    _notifyIcon.Text = "BrowserAgentBridge（已暂停接管）";
                }
                else if (nextState == 2)
                {
                    _notifyIcon.Icon = _iconConnected;
                    string text = status.BrowserCount > 1
                        ? string.Format("BrowserAgentBridge（已连接 {0} 等 {1} 个浏览器）", status.BrowserName, status.BrowserCount)
                        : string.Format("BrowserAgentBridge（已连接 {0}）", status.BrowserName);
                    _notifyIcon.Text = text.Length > 63 ? text.Substring(0, 63) : text;
                }
                else if (nextState == 1)
                {
                    _notifyIcon.Icon = _iconRunning;
                    _notifyIcon.Text = "BrowserAgentBridge（守护运行中）";
                }
                else
                {
                    _notifyIcon.Icon = _iconOffline;
                    _notifyIcon.Text = "BrowserAgentBridge（服务未运行）";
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
