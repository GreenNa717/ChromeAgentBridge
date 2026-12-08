using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 桌面端简洁控制面板主窗体（按当前显示 DPI 等比缩放卡片与字体，更新逻辑拆至 `MainForm.Update.cs`）。
    /// </summary>
    public sealed partial class MainForm : Form
    {
        private readonly TrayConfig _config;
        private readonly BridgeProcessManager _manager;
        private readonly Action _onExitRequested;
        private readonly Action _onStateChanged;

        private float _dpiScale = 1.0f;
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
        private Button _copyTokenBtn;
        private Panel _updateCard;
        private Label _updateStatusLabel;
        private Button _checkUpdateBtn;
        private Button _applyUpdateBtn;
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
        /// 初始化控制面板并按系统实际 DPI 等比缩放尺寸
        /// </summary>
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

            using (var g = CreateGraphics())
            {
                _dpiScale = Math.Max(1.0f, g.DpiX / 96.0f);
            }

            AutoScaleMode = AutoScaleMode.None;
            InitializeLayout();
            ApplyTheme();
            CreateHandle();
        }

        /// <summary>将逻辑像素按系统 DPI 倍率换算为实际像素</summary>
        private int S(int logicalPx)
        {
            return (int)Math.Round(logicalPx * _dpiScale);
        }

        private void InitializeLayout()
        {
            Text = "ChromeAgentBridge";
            ClientSize = new Size(S(430), S(682));
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = ThemePalette.BodyFont;

            int pad = S(20);
            int cardWidth = ClientSize.Width - pad * 2;

            // 1. 顶部状态卡片
            _headerCard = CreateCard(pad, S(18), cardWidth, S(114));
            _titleLabel = new Label
            {
                Text = "ChromeAgentBridge",
                Font = ThemePalette.TitleFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(S(14), S(14)),
                Size = new Size(cardWidth - S(28), S(28)),
            };
            _statusSummaryLabel = new Label
            {
                Text = "正在检测服务状态...",
                Font = ThemePalette.BodyFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(S(14), S(46)),
                Size = new Size(cardWidth - S(28), S(28)),
            };
            _activeTabLabel = new Label
            {
                Text = "当前网页：暂无",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(S(14), S(78)),
                Size = new Size(cardWidth - S(28), S(24)),
                AutoEllipsis = true,
            };
            _headerCard.Controls.Add(_titleLabel);
            _headerCard.Controls.Add(_statusSummaryLabel);
            _headerCard.Controls.Add(_activeTabLabel);
            Controls.Add(_headerCard);

            // 2. 端口、主题与配对密钥卡片
            _configCard = CreateCard(pad, S(146), cardWidth, S(138));
            _portTitleLabel = new Label
            {
                Text = "本地端口、外观同步与扩展配对密钥",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(S(14), S(12)),
                Size = new Size(cardWidth - S(28), S(20)),
            };
            _portInput = new TextBox
            {
                Text = _config.Port.ToString(),
                TextAlign = HorizontalAlignment.Center,
                Location = new Point(S(20), S(42)),
                Size = new Size(S(112), S(28)),
            };
            _applyPortBtn = CreateFlatButton("保存端口", S(144), S(40), S(104), S(32));
            _applyPortBtn.Click += (s, e) => ApplyPort();

            _themeToggleBtn = CreateFlatButton(
                _config.Theme == "light" ? "切到深色" : "切到浅色",
                S(260),
                S(40),
                S(110),
                S(32)
            );
            _themeToggleBtn.Click += (s, e) => ToggleTheme();

            _copyTokenBtn = CreateFlatButton("复制本机配对密钥 (Bridge Token)", S(20), S(86), cardWidth - S(40), S(34));
            _copyTokenBtn.Click += (s, e) => CopyBridgeToken();

            _configCard.Controls.Add(_portTitleLabel);
            _configCard.Controls.Add(_portInput);
            _configCard.Controls.Add(_applyPortBtn);
            _configCard.Controls.Add(_themeToggleBtn);
            _configCard.Controls.Add(_copyTokenBtn);
            Controls.Add(_configCard);

            int halfW = (cardWidth - S(48)) / 2;

            // 3. 自动更新检测卡片
            _updateCard = CreateCard(pad, S(298), cardWidth, S(96));
            _updateStatusLabel = new Label
            {
                Text = string.Format("当前版本 v{0} · 正在检测更新...", _manager.ReadLocalPackageVersion()),
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(S(14), S(12)),
                Size = new Size(cardWidth - S(28), S(32)),
                AutoEllipsis = true,
            };
            _checkUpdateBtn = CreateFlatButton("检查更新", S(18), S(50), halfW, S(32));
            _checkUpdateBtn.Click += (s, e) => CheckUpdatesAsync(true, true);

            _applyUpdateBtn = CreateFlatButton("暂无更新", S(18) + halfW + S(12), S(50), halfW, S(32));
            _applyUpdateBtn.Enabled = false;
            _applyUpdateBtn.Click += (s, e) => PromptAndApplyUpdate();

            _updateCard.Controls.Add(_updateStatusLabel);
            _updateCard.Controls.Add(_checkUpdateBtn);
            _updateCard.Controls.Add(_applyUpdateBtn);
            Controls.Add(_updateCard);

            // 4. 操作按钮区卡片
            _actionCard = CreateCard(pad, S(408), cardWidth, S(216));

            _toggleDaemonBtn = CreateFlatButton("启动守护", S(18), S(18), halfW, S(36));
            _toggleDaemonBtn.Click += (s, e) => ToggleDaemon();

            _restartDaemonBtn = CreateFlatButton("重启服务", S(18) + halfW + S(12), S(18), halfW, S(36));
            _restartDaemonBtn.Click += (s, e) =>
            {
                RunAsyncAction(delegate { _manager.RestartDaemon(_config.Port); }, RefreshStatus, "重启失败");
            };

            _togglePauseBtn = CreateFlatButton("暂停 AI 操控", S(18), S(66), halfW, S(36));
            _togglePauseBtn.Click += (s, e) =>
            {
                RunAsyncAction(delegate { _manager.SendControl(_config.Port, "toggle_pause"); }, RefreshStatus, "切换暂停失败");
            };

            _autoStartBtn = CreateFlatButton("开机自启：关", S(18) + halfW + S(12), S(66), halfW, S(36));
            _autoStartBtn.Click += (s, e) => ToggleAutoStart();

            _openExtBtn = CreateFlatButton("打开扩展目录", S(18), S(114), halfW, S(36));
            _openExtBtn.Click += (s, e) => System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);

            _reloadExtBtn = CreateFlatButton("重载扩展刷新", S(18) + halfW + S(12), S(114), halfW, S(36));
            _reloadExtBtn.Click += (s, e) =>
            {
                bool ok = false;
                RunAsyncAction(
                    delegate
                    {
                        ok = _manager.SendControl(_config.Port, "reload_extension", new Dictionary<string, object> { { "refreshTabs", true } });
                    },
                    delegate
                    {
                        if (!ok) MessageBox.Show("当前未检测到在线的浏览器扩展，请先确保扩展已连接。", "重载跳过", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        RefreshStatus();
                    },
                    "重载失败"
                );
            };

            _hideTrayBtn = CreateFlatButton("隐藏到托盘", S(18), S(162), halfW, S(36));
            _hideTrayBtn.Click += (s, e) => Hide();

            _exitAppBtn = CreateFlatButton("退出程序", S(18) + halfW + S(12), S(162), halfW, S(36));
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

            // 5. 底部说明文字
            _hintLabel = new Label
            {
                Text = "关闭窗口默认隐藏到系统托盘；可在 Windows 搜索输入 ChromeAgentBridge 唤出",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(pad, S(636)),
                Size = new Size(cardWidth, S(30)),
            };
            Controls.Add(_hintLabel);
        }

        private static Panel CreateCard(int x, int y, int w, int h)
        {
            return new Panel { Location = new Point(x, y), Size = new Size(w, h), BorderStyle = BorderStyle.FixedSingle };
        }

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

        private void ApplyTheme()
        {
            _palette = ThemePalette.Create(_config.Theme);
            BackColor = _palette.Background;
            ForeColor = _palette.Text;

            foreach (Control ctrl in Controls)
            {
                var panel = ctrl as Panel;
                if (panel == null) continue;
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
                        bool isMuted = lbl == _portTitleLabel || lbl == _activeTabLabel || lbl == _updateStatusLabel;
                        lbl.ForeColor = isMuted ? _palette.Muted : _palette.Text;
                    }
                }
            }

            _applyPortBtn.BackColor = _palette.Accent;
            _applyPortBtn.ForeColor = Color.White;
            _applyPortBtn.FlatAppearance.BorderColor = _palette.Accent;
            _hintLabel.ForeColor = _palette.Muted;
            _themeToggleBtn.Text = _config.Theme == "light" ? "切到深色" : "切到浅色";
            RefreshUpdateControlsStyle();
        }

        private void RunAsyncAction(Action work, Action onComplete, string errorTitle)
        {
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                Exception err = null;
                try { work(); } catch (Exception ex) { err = ex; }

                if (IsDisposed) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action(delegate
                        {
                            if (IsDisposed) return;
                            if (err != null) MessageBox.Show(err.Message, errorTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            else if (onComplete != null) onComplete();
                        }));
                    }
                }
                catch { }
            });
        }

        private void ToggleTheme()
        {
            _config.Theme = _config.Theme == "light" ? "dark" : "light";
            AppConfigStore.Save(_config);
            ApplyTheme();
            string nextTheme = _config.Theme;
            int port = _config.Port;
            RunAsyncAction(
                delegate { _manager.SendControl(port, "set_theme", new Dictionary<string, object> { { "theme", nextTheme } }); },
                RefreshStatus,
                "同步主题失败"
            );
        }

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

        private void CopyBridgeToken()
        {
            string token = _manager.ReadLocalBridgeToken();
            if (string.IsNullOrEmpty(token))
            {
                MessageBox.Show(
                    this,
                    "尚未生成本机配对密钥，请先启动一次守护服务或运行 npm run build。\n路径：" + _manager.GetBridgeTokenPath(),
                    "未找到密钥",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return;
            }
            Clipboard.SetText(token);
            MessageBox.Show(
                this,
                "已复制本机配对密钥到剪贴板！\n请打开浏览器扩展弹窗粘贴并点击「保存密钥」完成一次配对。",
                "复制成功",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information
            );
        }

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
                RunAsyncAction(delegate { _manager.RestartDaemon(nextPort); }, RefreshStatus, "切换端口重启失败");
            }
            else
            {
                RefreshStatus();
            }
        }

        private void ToggleDaemon()
        {
            bool stopping = _manager.IsManagedDaemonRunning;
            int port = _config.Port;
            RunAsyncAction(
                delegate { if (stopping) _manager.StopDaemon(); else _manager.StartDaemon(port); },
                RefreshStatus,
                "操作失败"
            );
        }

        public void RefreshStatus()
        {
            if (IsDisposed) return;
            if (System.Threading.Interlocked.CompareExchange(ref _refreshingFlag, 1, 0) != 0) return;

            int port = _config.Port;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                BridgeHealthStatus status = null;
                try { status = _manager.QueryFullStatus(port); }
                finally { System.Threading.Interlocked.Exchange(ref _refreshingFlag, 0); }

                if (status == null || IsDisposed) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action<BridgeHealthStatus>(delegate(BridgeHealthStatus s) { ApplyStatusToUi(s, true); }), status);
                    }
                }
                catch { }
            });
        }

        public void ApplyStatusFromHost(BridgeHealthStatus status)
        {
            if (status == null || IsDisposed) return;
            ApplyStatusToUi(status, false);
        }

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
            _autoStartBtn.Text = ShortcutHelper.IsAutoStartEnabled() ? "开机自启：开" : "开机自启：关";
            if (notifyTray && _onStateChanged != null) _onStateChanged();
        }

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
