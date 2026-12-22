using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 桌面客户端主控制窗体（含快速接入页与服务/高自定义外观设置页）。
    /// 设计约束：充足留白、全部控件居中对齐、无花哨特效，外观修改实时同步 SQLite 与在线扩展。
    /// </summary>
    public sealed partial class MainForm : Form
    {
        private readonly DesktopConfig _config;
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
        private Button _themeCycleBtn;
        private Button _accentPickBtn;
        private Button _fontScaleBtn;
        private Button _autoUpdateBtn;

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

        /// <summary>初始化控制面板主窗体。</summary>
        public MainForm(
            DesktopConfig config,
            BridgeProcessManager manager,
            Action onStateChanged,
            Action onExitRequested)
        {
            _config = config;
            _manager = manager;
            _onStateChanged = onStateChanged;
            _onExitRequested = onExitRequested;
            _palette = ThemePalette.Create(_config.Theme, _config.Accent, _config.FontScale);

            using (var g = CreateGraphics())
            {
                _dpiScale = Math.Max(1.0f, g.DpiX / 96.0f);
            }

            AutoScaleMode = AutoScaleMode.None;
            InitializeLayout();
            InitializeClient();
            ApplyTheme();
            if (!IsHandleCreated) CreateHandle();
        }

        private int S(int logicalPx) { return (int)Math.Round(logicalPx * _dpiScale); }

        private void InitializeLayout()
        {
            Text = "BrowserAgentBridge";
            ClientSize = new Size(S(446), S(736));
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;

            int pad = S(20);
            int cardWidth = ClientSize.Width - pad * 2;
            int halfW = (cardWidth - S(48)) / 2;

            // 1. 顶部运行状态卡片
            _headerCard = CreateCard(pad, S(18), cardWidth, S(116));
            _titleLabel = CreateCenteredLabel("BrowserAgentBridge", S(14), S(14), cardWidth - S(28), S(28));
            _statusSummaryLabel = CreateCenteredLabel("正在检测服务状态...", S(14), S(48), cardWidth - S(28), S(26));
            _activeTabLabel = CreateCenteredLabel("当前网页：暂无", S(14), S(80), cardWidth - S(28), S(24));
            _headerCard.Controls.AddRange(new Control[] { _titleLabel, _statusSummaryLabel, _activeTabLabel });
            Controls.Add(_headerCard);

            // 2. 端口与高自定义外观卡片
            _configCard = CreateCard(pad, S(148), cardWidth, S(182));
            _portTitleLabel = CreateCenteredLabel("端口、外观自定义（4 主题 / 强调色 / 字号）与更新策略", S(14), S(12), cardWidth - S(28), S(22));
            _portInput = new TextBox
            {
                Text = _config.Port.ToString(),
                TextAlign = HorizontalAlignment.Center,
                Location = new Point(S(18), S(44)),
                Size = new Size(halfW, S(30)),
            };
            _applyPortBtn = CreateFlatButton("保存端口", S(18) + halfW + S(12), S(42), halfW, S(34));
            _applyPortBtn.Click += (s, e) => ApplyPort();

            int thirdW = (cardWidth - S(60)) / 3;
            _themeCycleBtn = CreateFlatButton("主题：" + ThemePalette.GetDisplayName(_config.Theme), S(18), S(88), thirdW, S(34));
            _themeCycleBtn.Click += (s, e) => CycleTheme();

            _accentPickBtn = CreateFlatButton("强调色", S(18) + thirdW + S(12), S(88), thirdW, S(34));
            _accentPickBtn.Click += (s, e) => PickAccentColor();

            _fontScaleBtn = CreateFlatButton(string.Format("字号 {0}%", Math.Round(_config.FontScale * 100)), S(18) + (thirdW + S(12)) * 2, S(88), thirdW, S(34));
            _fontScaleBtn.Click += (s, e) => CycleFontScale();

            _autoUpdateBtn = CreateFlatButton(
                _config.AutoUpdate ? "自动检测与更新：开" : "自动检测与更新：关",
                S(18), S(134), cardWidth - S(36), S(34)
            );
            _autoUpdateBtn.Click += (s, e) => ToggleAutoUpdate();

            _configCard.Controls.AddRange(new Control[] { _portTitleLabel, _portInput, _applyPortBtn, _themeCycleBtn, _accentPickBtn, _fontScaleBtn, _autoUpdateBtn });
            Controls.Add(_configCard);

            // 3. 自动更新检测卡片
            _updateCard = CreateCard(pad, S(344), cardWidth, S(98));
            _updateStatusLabel = CreateCenteredLabel(
                string.Format("当前版本 v{0} · 正在检测更新...", _manager.ReadLocalPackageVersion()),
                S(14), S(12), cardWidth - S(28), S(32)
            );
            _checkUpdateBtn = CreateFlatButton("检查更新", S(18), S(52), halfW, S(34));
            _checkUpdateBtn.Click += (s, e) => CheckUpdatesAsync(true, true);

            _applyUpdateBtn = CreateFlatButton("暂无更新", S(18) + halfW + S(12), S(52), halfW, S(34));
            _applyUpdateBtn.Enabled = false;
            _applyUpdateBtn.Click += (s, e) => PromptAndApplyUpdate();

            _updateCard.Controls.AddRange(new Control[] { _updateStatusLabel, _checkUpdateBtn, _applyUpdateBtn });
            Controls.Add(_updateCard);

            // 4. 服务与扩展控制卡片
            _actionCard = CreateCard(pad, S(456), cardWidth, S(218));
            _toggleDaemonBtn = CreateFlatButton("启动守护", S(18), S(18), halfW, S(36));
            _toggleDaemonBtn.Click += (s, e) => ToggleDaemon();

            _restartDaemonBtn = CreateFlatButton("重启服务", S(18) + halfW + S(12), S(18), halfW, S(36));
            _restartDaemonBtn.Click += (s, e) => RunAsyncAction(delegate { _manager.RestartDaemon(_config.Port); }, RefreshStatus, "重启失败");

            _togglePauseBtn = CreateFlatButton("暂停 AI 操控", S(18), S(66), halfW, S(36));
            _togglePauseBtn.Click += (s, e) => RunAsyncAction(delegate { _manager.SendControl(_config.Port, "toggle_pause"); }, RefreshStatus, "切换暂停失败");

            _autoStartBtn = CreateFlatButton("开机自启：关", S(18) + halfW + S(12), S(66), halfW, S(36));
            _autoStartBtn.Click += (s, e) => ToggleAutoStart();

            _openExtBtn = CreateFlatButton("打开扩展目录", S(18), S(114), halfW, S(36));
            _openExtBtn.Click += (s, e) => System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);

            _reloadExtBtn = CreateFlatButton("重载扩展刷新", S(18) + halfW + S(12), S(114), halfW, S(36));
            _reloadExtBtn.Click += (s, e) =>
            {
                bool ok = false;
                RunAsyncAction(
                    delegate { ok = _manager.SendControl(_config.Port, "reload_extension", new Dictionary<string, object> { { "refreshTabs", true } }); },
                    delegate
                    {
                        if (!ok) MessageBox.Show("当前未检测到在线的浏览器扩展。", "重载跳过", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        RefreshStatus();
                    },
                    "重载失败"
                );
            };

            _hideTrayBtn = CreateFlatButton("隐藏到托盘", S(18), S(162), halfW, S(36));
            _hideTrayBtn.Click += (s, e) => Hide();

            _exitAppBtn = CreateFlatButton("退出程序", S(18) + halfW + S(12), S(162), halfW, S(36));
            _exitAppBtn.Click += (s, e) => _onExitRequested();

            _actionCard.Controls.AddRange(new Control[]
            {
                _toggleDaemonBtn, _restartDaemonBtn, _togglePauseBtn, _autoStartBtn,
                _openExtBtn, _reloadExtBtn, _hideTrayBtn, _exitAppBtn,
            });
            Controls.Add(_actionCard);

            // 5. 底部返回入口
            _hintLabel = CreateCenteredLabel("← 返回浏览器与 Agent 快速接入", pad, S(688), cardWidth, S(32));
            Controls.Add(_hintLabel);
        }

        private static Panel CreateCard(int x, int y, int w, int h)
        {
            return new Panel { Location = new Point(x, y), Size = new Size(w, h), BorderStyle = BorderStyle.FixedSingle };
        }

        private static Label CreateCenteredLabel(string text, int x, int y, int w, int h)
        {
            return new Label
            {
                Text = text,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(x, y),
                Size = new Size(w, h),
                AutoEllipsis = true,
            };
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
            _palette = ThemePalette.Create(_config.Theme, _config.Accent, _config.FontScale);
            Font = _palette.BodyFont;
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
                    if (child is Button)
                    {
                        var btn = (Button)child;
                        btn.Font = _palette.BodyFont;
                        btn.BackColor = _palette.Background;
                        btn.ForeColor = _palette.Text;
                        btn.FlatAppearance.BorderColor = _palette.Border;
                        btn.FlatAppearance.MouseOverBackColor = _palette.ButtonHover;
                    }
                    else if (child is TextBox)
                    {
                        var tb = (TextBox)child;
                        tb.Font = _palette.BodyFont;
                        tb.BackColor = _palette.Background;
                        tb.ForeColor = _palette.Text;
                        tb.BorderStyle = BorderStyle.FixedSingle;
                    }
                    else if (child is Label)
                    {
                        var lbl = (Label)child;
                        bool isMuted = lbl == _portTitleLabel || lbl == _activeTabLabel || lbl == _updateStatusLabel;
                        lbl.Font = lbl == _titleLabel ? _palette.TitleFont : (isMuted ? _palette.LabelFont : _palette.BodyFont);
                        lbl.ForeColor = isMuted ? _palette.Muted : _palette.Text;
                    }
                }
            }

            _applyPortBtn.BackColor = _palette.Accent;
            _applyPortBtn.ForeColor = Color.White;
            _applyPortBtn.FlatAppearance.BorderColor = _palette.Accent;

            _accentPickBtn.FlatAppearance.BorderColor = _palette.Accent;
            _accentPickBtn.ForeColor = _palette.Accent;

            _themeCycleBtn.Text = ThemePalette.GetDisplayName(_config.Theme);
            _fontScaleBtn.Text = string.Format("字号 {0}%", Math.Round(_config.FontScale * 100));
            _hintLabel.Font = _palette.LabelFont;
            _hintLabel.ForeColor = _palette.Muted;

            RefreshUpdateControlsStyle();
            ApplyClientTheme();
        }

        private void PersistAndSyncAppearance()
        {
            AppConfigStore.Save(_config);
            ApplyTheme();
            int port = _config.Port;
            var snapshot = new DesktopConfig
            {
                Port = _config.Port,
                Theme = _config.Theme,
                Accent = _config.Accent,
                FontScale = _config.FontScale,
                Density = _config.Density,
                AutoStartDaemon = _config.AutoStartDaemon,
                AutoUpdate = _config.AutoUpdate,
                ShortcutRegistered = _config.ShortcutRegistered,
                NodePath = _config.NodePath,
            };
            RunAsyncAction(
                delegate
                {
                    _manager.SyncSettingsToDatabase(port, snapshot);
                    _manager.SendControl(port, "set_theme", new Dictionary<string, object>
                    {
                        { "theme", snapshot.Theme },
                        { "accent", snapshot.Accent },
                        { "fontScale", snapshot.FontScale },
                    });
                },
                RefreshStatus,
                "同步外观失败"
            );
        }

        private void CycleTheme()
        {
            _config.Theme = ThemePalette.NextThemeId(_config.Theme);
            PersistAndSyncAppearance();
        }

        private void PickAccentColor()
        {
            using (var dlg = new ColorDialog { Color = _palette.Accent, FullOpen = true })
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                _config.Accent = string.Format("#{0:x2}{1:x2}{2:x2}", dlg.Color.R, dlg.Color.G, dlg.Color.B);
                PersistAndSyncAppearance();
            }
        }

        private void CycleFontScale()
        {
            double[] steps = { 0.9, 1.0, 1.1, 1.2 };
            int nextIdx = 1;
            for (int i = 0; i < steps.Length; i++)
            {
                if (Math.Abs(_config.FontScale - steps[i]) < 0.04)
                {
                    nextIdx = (i + 1) % steps.Length;
                    break;
                }
            }
            _config.FontScale = steps[nextIdx];
            PersistAndSyncAppearance();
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

        private void ToggleAutoStart()
        {
            try
            {
                ShortcutHelper.SetAutoStart(!ShortcutHelper.IsAutoStartEnabled(), Application.ExecutablePath);
                RefreshStatus();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "设置开机自启失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void ToggleAutoUpdate()
        {
            _config.AutoUpdate = !_config.AutoUpdate;
            AppConfigStore.Save(_config);
            _autoUpdateBtn.Text = _config.AutoUpdate ? "自动检测与更新：开" : "自动检测与更新：关";
            int port = _config.Port;
            RunAsyncAction(delegate { _manager.SyncSettingsToDatabase(port, _config); }, null, "保存更新策略失败");
            if (_config.AutoUpdate) CheckUpdatesAsync(false, false);
        }

        private void ApplyPort()
        {
            int nextPort;
            if (!int.TryParse(_portInput.Text.Trim(), out nextPort) || nextPort < 1024 || nextPort > 65535)
            {
                MessageBox.Show("请输入 1024 - 65535 之间的有效端口号。", "端口无效", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            int oldPort = _config.Port;
            _config.Port = nextPort;
            AppConfigStore.Save(_config);
            RunAsyncAction(
                delegate
                {
                    _manager.SyncSettingsToDatabase(oldPort, _config);
                    if (_manager.IsManagedDaemonRunning) _manager.RestartDaemon(nextPort);
                },
                RefreshStatus,
                "切换端口失败"
            );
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
            _clientHome.DisplayStatus(status);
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
