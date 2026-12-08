using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 桌面端简洁控制面板窗口。
    /// 遵循统一样式规范：充足留白、卡片分区、所有标题与按钮文本居中、无花哨特效。
    /// 支持开机自启开关、主题同步扩展、一键暂停接管、查看当前受控标签页以及托盘最小化。
    /// </summary>
    public sealed class MainForm : Form
    {
        private readonly TrayConfig _config;
        private readonly BridgeProcessManager _manager;
        private readonly Action _onExitRequested;
        private readonly Action _onStateChanged;

        private ThemePalette _palette;
        private Panel _headerCard;
        private Label _titleLabel;
        private Label _statusSummaryLabel;
        private Label _activeTabLabel;
        private Panel _configCard;
        private Label _portTitleLabel;
        private TextBox _portInput;
        private Button _applyPortBtn;
        private Button _themeToggleBtn;
        private Panel _actionCard;
        private Button _toggleDaemonBtn;
        private Button _restartDaemonBtn;
        private Button _togglePauseBtn;
        private Button _autoStartBtn;
        private Button _openExtBtn;
        private Button _reloadExtBtn;
        private Button _hideTrayBtn;
        private Button _exitAppBtn;
        private Label _hintLabel;
        private int _refreshingFlag;

        /// <summary>
        /// 初始化桌面端控制窗口
        /// </summary>
        /// <param name="config">配置对象</param>
        /// <param name="manager">进程管理器</param>
        /// <param name="onStateChanged">状态变更后通知托盘图标刷新回调</param>
        /// <param name="onExitRequested">点击完全退出回调</param>
        public MainForm(
            TrayConfig config,
            BridgeProcessManager manager,
            Action onStateChanged,
            Action onExitRequested)
        {
            _config = config;
            _manager = manager;
            _onStateChanged = onStateChanged;
            _onExitRequested = onExitRequested;
            _palette = ThemePalette.Create(_config.Theme);

            InitializeLayout();
            ApplyTheme();
            CreateHandle();
        }

        /// <summary>
        /// 构建留白均匀、文本居中的窗口布局
        /// </summary>
        private void InitializeLayout()
        {
            Text = "ChromeAgentBridge";
            ClientSize = new Size(430, 540);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = ThemePalette.BodyFont;

            int pad = 20;
            int cardWidth = ClientSize.Width - pad * 2;

            // 1. 顶部状态卡片
            _headerCard = CreateCard(pad, 18, cardWidth, 114);
            _titleLabel = new Label
            {
                Text = "ChromeAgentBridge",
                Font = ThemePalette.TitleFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(14, 14),
                Size = new Size(cardWidth - 28, 28),
            };
            _statusSummaryLabel = new Label
            {
                Text = "正在检测服务状态...",
                Font = ThemePalette.BodyFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(14, 46),
                Size = new Size(cardWidth - 28, 28),
            };
            _activeTabLabel = new Label
            {
                Text = "当前网页：暂无",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(14, 78),
                Size = new Size(cardWidth - 28, 24),
                AutoEllipsis = true,
            };
            _headerCard.Controls.Add(_titleLabel);
            _headerCard.Controls.Add(_statusSummaryLabel);
            _headerCard.Controls.Add(_activeTabLabel);
            Controls.Add(_headerCard);

            // 2. 端口与主题同步卡片
            _configCard = CreateCard(pad, 146, cardWidth, 108);
            _portTitleLabel = new Label
            {
                Text = "本地端口与外观同步（切换主题同步至浏览器扩展）",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(14, 12),
                Size = new Size(cardWidth - 28, 20),
            };
            _portInput = new TextBox
            {
                Text = _config.Port.ToString(),
                TextAlign = HorizontalAlignment.Center,
                Location = new Point(20, 44),
                Size = new Size(112, 28),
            };
            _applyPortBtn = CreateFlatButton("保存端口", 144, 42, 104, 32);
            _applyPortBtn.Click += (s, e) => ApplyPort();

            _themeToggleBtn = CreateFlatButton(
                _config.Theme == "light" ? "切到深色" : "切到浅色",
                260,
                42,
                110,
                32
            );
            _themeToggleBtn.Click += (s, e) => ToggleTheme();

            _configCard.Controls.Add(_portTitleLabel);
            _configCard.Controls.Add(_portInput);
            _configCard.Controls.Add(_applyPortBtn);
            _configCard.Controls.Add(_themeToggleBtn);
            Controls.Add(_configCard);

            // 3. 操作按钮区卡片（4 行 × 2 列，留白充足）
            _actionCard = CreateCard(pad, 268, cardWidth, 216);
            int halfW = (cardWidth - 48) / 2;

            _toggleDaemonBtn = CreateFlatButton("启动守护", 18, 18, halfW, 36);
            _toggleDaemonBtn.Click += (s, e) => ToggleDaemon();

            _restartDaemonBtn = CreateFlatButton("重启服务", 18 + halfW + 12, 18, halfW, 36);
            _restartDaemonBtn.Click += (s, e) =>
            {
                RunAsyncAction(
                    delegate { _manager.RestartDaemon(_config.Port); },
                    RefreshStatus,
                    "重启失败"
                );
            };

            _togglePauseBtn = CreateFlatButton("暂停 AI 操控", 18, 66, halfW, 36);
            _togglePauseBtn.Click += (s, e) =>
            {
                RunAsyncAction(
                    delegate { _manager.SendControl(_config.Port, "toggle_pause"); },
                    RefreshStatus,
                    "切换暂停失败"
                );
            };

            _autoStartBtn = CreateFlatButton("开机自启：关", 18 + halfW + 12, 66, halfW, 36);
            _autoStartBtn.Click += (s, e) => ToggleAutoStart();

            _openExtBtn = CreateFlatButton("打开扩展目录", 18, 114, halfW, 36);
            _openExtBtn.Click += (s, e) =>
            {
                System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);
            };

            _reloadExtBtn = CreateFlatButton("重载扩展刷新", 18 + halfW + 12, 114, halfW, 36);
            _reloadExtBtn.Click += (s, e) =>
            {
                bool ok = false;
                RunAsyncAction(
                    delegate
                    {
                        ok = _manager.SendControl(
                            _config.Port,
                            "reload_extension",
                            new Dictionary<string, object> { { "refreshTabs", true } }
                        );
                    },
                    delegate
                    {
                        if (!ok)
                        {
                            MessageBox.Show("当前未检测到在线的 Chrome 扩展，请先确保扩展已启用连接。", "重载跳过", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        }
                        RefreshStatus();
                    },
                    "重载失败"
                );
            };

            _hideTrayBtn = CreateFlatButton("隐藏到托盘", 18, 162, halfW, 36);
            _hideTrayBtn.Click += (s, e) => Hide();

            _exitAppBtn = CreateFlatButton("退出程序", 18 + halfW + 12, 162, halfW, 36);
            _exitAppBtn.Click += (s, e) => _onExitRequested();

            _actionCard.Controls.Add(_toggleDaemonBtn);
            _actionCard.Controls.Add(_restartDaemonBtn);
            _actionCard.Controls.Add(_togglePauseBtn);
            _actionCard.Controls.Add(_autoStartBtn);
            _actionCard.Controls.Add(_openExtBtn);
            _actionCard.Controls.Add(_reloadExtBtn);
            _actionCard.Controls.Add(_hideTrayBtn);
            _actionCard.Controls.Add(_exitAppBtn);
            Controls.Add(_actionCard);

            // 4. 底部说明文字
            _hintLabel = new Label
            {
                Text = "关闭窗口默认隐藏到系统托盘；可在 Windows 搜索输入 ChromeAgentBridge 唤出",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(pad, 496),
                Size = new Size(cardWidth, 30),
            };
            Controls.Add(_hintLabel);
        }

        /// <summary>
        /// 创建带单像素边框的卡片面板
        /// </summary>
        private static Panel CreateCard(int x, int y, int w, int h)
        {
            return new Panel
            {
                Location = new Point(x, y),
                Size = new Size(w, h),
                BorderStyle = BorderStyle.FixedSingle,
            };
        }

        /// <summary>
        /// 创建统一无立体特效、文本居中的扁平按钮
        /// </summary>
        private static Button CreateFlatButton(string text, int x, int y, int w, int h)
        {
            var btn = new Button
            {
                Text = text,
                Location = new Point(x, y),
                Size = new Size(w, h),
                FlatStyle = FlatStyle.Flat,
                TextAlign = ContentAlignment.MiddleCenter,
                Cursor = Cursors.Hand,
            };
            btn.FlatAppearance.BorderSize = 1;
            return btn;
        }

        /// <summary>
        /// 将当前主题配色应用到窗口与所有子控件
        /// </summary>
        private void ApplyTheme()
        {
            _palette = ThemePalette.Create(_config.Theme);
            BackColor = _palette.Background;
            ForeColor = _palette.Text;

            foreach (Control ctrl in Controls)
            {
                var panel = ctrl as Panel;
                if (panel != null)
                {
                    panel.BackColor = _palette.Surface;
                    panel.ForeColor = _palette.Text;
                    foreach (Control child in panel.Controls)
                    {
                        var btn = child as Button;
                        if (btn != null)
                        {
                            btn.BackColor = _palette.Background;
                            btn.ForeColor = _palette.Text;
                            btn.FlatAppearance.BorderColor = _palette.Border;
                            btn.FlatAppearance.MouseOverBackColor = _palette.ButtonHover;
                            continue;
                        }
                        var tb = child as TextBox;
                        if (tb != null)
                        {
                            tb.BackColor = _palette.Background;
                            tb.ForeColor = _palette.Text;
                            tb.BorderStyle = BorderStyle.FixedSingle;
                            continue;
                        }
                        var lbl = child as Label;
                        if (lbl != null)
                        {
                            bool isMuted = lbl == _portTitleLabel || lbl == _activeTabLabel;
                            lbl.ForeColor = isMuted ? _palette.Muted : _palette.Text;
                        }
                    }
                }
            }

            _applyPortBtn.BackColor = _palette.Accent;
            _applyPortBtn.ForeColor = Color.White;
            _applyPortBtn.FlatAppearance.BorderColor = _palette.Accent;
            _hintLabel.ForeColor = _palette.Muted;
            _themeToggleBtn.Text = _config.Theme == "light" ? "切到深色" : "切到浅色";
        }

        /// <summary>
        /// 在后台线程池执行可能涉及本地网络或进程启停的控制操作，完成后回到 UI 线程回调
        /// </summary>
        /// <param name="work">后台耗时操作</param>
        /// <param name="onComplete">UI 线程完成回调</param>
        /// <param name="errorTitle">异常提示标题</param>
        private void RunAsyncAction(Action work, Action onComplete, string errorTitle)
        {
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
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

                if (IsDisposed) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action(delegate
                        {
                            if (IsDisposed) return;
                            if (err != null)
                            {
                                MessageBox.Show(err.Message, errorTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }
                            else if (onComplete != null)
                            {
                                onComplete();
                            }
                        }));
                    }
                }
                catch
                {
                    // 忽略窗口关闭期间的回调异常
                }
            });
        }

        /// <summary>
        /// 切换深色/浅色主题并异步同步下发至 Chrome 扩展与页内 HUD
        /// </summary>
        private void ToggleTheme()
        {
            _config.Theme = _config.Theme == "light" ? "dark" : "light";
            AppConfigStore.Save(_config);
            ApplyTheme();
            string nextTheme = _config.Theme;
            int port = _config.Port;
            RunAsyncAction(
                delegate
                {
                    _manager.SendControl(
                        port,
                        "set_theme",
                        new Dictionary<string, object> { { "theme", nextTheme } }
                    );
                },
                RefreshStatus,
                "同步主题失败"
            );
        }

        /// <summary>
        /// 切换开机静默自启开关
        /// </summary>
        private void ToggleAutoStart()
        {
            try
            {
                bool next = !ShortcutHelper.IsAutoStartEnabled();
                ShortcutHelper.SetAutoStart(next, Application.ExecutablePath);
                RefreshStatus();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "设置开机自启失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /// <summary>
        /// 保存新监听端口并在守护运行中时异步重启生效
        /// </summary>
        private void ApplyPort()
        {
            int nextPort;
            if (!int.TryParse(_portInput.Text.Trim(), out nextPort) || nextPort < 1024 || nextPort > 65535)
            {
                MessageBox.Show("请输入 1024 - 65535 之间的有效端口号。", "端口无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _config.Port = nextPort;
            AppConfigStore.Save(_config);
            if (_manager.IsManagedDaemonRunning)
            {
                RunAsyncAction(
                    delegate { _manager.RestartDaemon(nextPort); },
                    RefreshStatus,
                    "切换端口重启失败"
                );
            }
            else
            {
                RefreshStatus();
            }
        }

        /// <summary>
        /// 异步启停当前托盘程序管理的桥接守护进程
        /// </summary>
        private void ToggleDaemon()
        {
            bool stopping = _manager.IsManagedDaemonRunning;
            int port = _config.Port;
            RunAsyncAction(
                delegate
                {
                    if (stopping)
                    {
                        _manager.StopDaemon();
                    }
                    else
                    {
                        _manager.StartDaemon(port);
                    }
                },
                RefreshStatus,
                "操作失败"
            );
        }

        /// <summary>
        /// 在后台线程池异步查询本地 `/status`，完成后回到 UI 线程刷新文案，避免轮询阻塞界面响应
        /// </summary>
        public void RefreshStatus()
        {
            if (IsDisposed) return;
            if (System.Threading.Interlocked.CompareExchange(ref _refreshingFlag, 1, 0) != 0)
            {
                return;
            }

            int port = _config.Port;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                BridgeHealthStatus status = null;
                try
                {
                    status = _manager.QueryFullStatus(port);
                }
                finally
                {
                    System.Threading.Interlocked.Exchange(ref _refreshingFlag, 0);
                }

                if (status == null || IsDisposed) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action<BridgeHealthStatus>(delegate(BridgeHealthStatus s) { ApplyStatusToUi(s, true); }), status);
                    }
                }
                catch
                {
                    // 忽略窗口关闭瞬间的异步回调异常
                }
            });
        }

        /// <summary>
        /// 供托盘调度器直接同步最新查询结果，避免窗口可见时重复请求 `/status`
        /// </summary>
        /// <param name="status">实时健康状态快照</param>
        public void ApplyStatusFromHost(BridgeHealthStatus status)
        {
            if (status == null || IsDisposed) return;
            ApplyStatusToUi(status, false);
        }

        /// <summary>
        /// 将查询得到的服务状态安全应用到 WinForms 控件
        /// </summary>
        /// <param name="status">实时健康状态快照</param>
        /// <param name="notifyTray">是否回推通知托盘图标刷新</param>
        private void ApplyStatusToUi(BridgeHealthStatus status, bool notifyTray = true)
        {
            if (IsDisposed) return;
            if (!status.Reachable)
            {
                _statusSummaryLabel.Text = string.Format("服务未运行（端口 {0} 空闲）", _config.Port);
                _statusSummaryLabel.ForeColor = _palette.Muted;
                _activeTabLabel.Text = "当前网页：未连接";
                _togglePauseBtn.Enabled = false;
                _togglePauseBtn.Text = "暂停 AI 操控";
            }
            else if (status.ExtensionConnected)
            {
                string browserSummary = status.BrowserCount > 1
                    ? string.Format("{0} (共{1}个)", status.BrowserName, status.BrowserCount)
                    : status.BrowserName;
                if (status.Paused)
                {
                    _statusSummaryLabel.Text = string.Format("已暂停接管 · {0} · 端口 {1} · 标签 {2}", browserSummary, _config.Port, status.TabCount);
                    _statusSummaryLabel.ForeColor = _palette.WarnColor;
                    _togglePauseBtn.Text = "恢复 AI 操控";
                }
                else
                {
                    _statusSummaryLabel.Text = string.Format("已连接 {0} · 端口 {1} · 标签 {2}", browserSummary, _config.Port, status.TabCount);
                    _statusSummaryLabel.ForeColor = _palette.OkColor;
                    _togglePauseBtn.Text = "暂停 AI 操控";
                }
                _togglePauseBtn.Enabled = true;
                _activeTabLabel.Text = string.IsNullOrWhiteSpace(status.ActiveTabTitle)
                    ? "当前网页：未知标签页"
                    : "当前网页：" + status.ActiveTabTitle;
            }
            else
            {
                _statusSummaryLabel.Text = string.Format("守护运行中（等待扩展连接）· 端口 {0}", _config.Port);
                _statusSummaryLabel.ForeColor = _palette.WarnColor;
                _activeTabLabel.Text = "当前网页：等待浏览器扩展连入";
                _togglePauseBtn.Enabled = false;
                _togglePauseBtn.Text = "暂停 AI 操控";
            }

            _toggleDaemonBtn.Text = _manager.IsManagedDaemonRunning ? "停止守护" : "启动守护";
            bool autoOn = ShortcutHelper.IsAutoStartEnabled();
            _autoStartBtn.Text = autoOn ? "开机自启：开" : "开机自启：关";
            if (notifyTray && _onStateChanged != null)
            {
                _onStateChanged();
            }
        }

        /// <summary>
        /// 拦截窗口右上角关闭事件，改为最小化隐藏到系统托盘
        /// </summary>
        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            base.OnFormClosing(e);
        }
    }
}
