using System;
using System.Drawing;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 桌面端简洁控制面板窗口。
    /// 遵循统一样式规范：充足留白、卡片分区、所有标题与按钮文本居中、无花哨特效。
    /// 点击关闭按钮仅隐藏到系统托盘，避免误杀后台桥接服务。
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
        private Panel _configCard;
        private Label _portTitleLabel;
        private TextBox _portInput;
        private Button _applyPortBtn;
        private Button _themeToggleBtn;
        private Panel _actionCard;
        private Button _toggleDaemonBtn;
        private Button _restartDaemonBtn;
        private Button _openExtBtn;
        private Button _registerShortcutBtn;
        private Button _hideTrayBtn;
        private Button _exitAppBtn;
        private Label _hintLabel;
        private Timer _pollTimer;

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
            RefreshStatus();

            _pollTimer = new Timer();
            _pollTimer.Interval = 2000;
            _pollTimer.Tick += (s, e) => RefreshStatus();
            _pollTimer.Start();
        }

        /// <summary>
        /// 构建留白均匀、文本居中的窗口布局
        /// </summary>
        private void InitializeLayout()
        {
            Text = "ChromeAgentBridge";
            ClientSize = new Size(420, 470);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = ThemePalette.BodyFont;

            int pad = 20;
            int cardWidth = ClientSize.Width - pad * 2;

            // 1. 顶部状态卡片
            _headerCard = CreateCard(pad, 18, cardWidth, 96);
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
                Location = new Point(14, 48),
                Size = new Size(cardWidth - 28, 36),
            };
            _headerCard.Controls.Add(_titleLabel);
            _headerCard.Controls.Add(_statusSummaryLabel);
            Controls.Add(_headerCard);

            // 2. 端口与主题配置卡片
            _configCard = CreateCard(pad, 128, cardWidth, 108);
            _portTitleLabel = new Label
            {
                Text = "本地端口与界面外观",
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
                Size = new Size(110, 28),
            };
            _applyPortBtn = CreateFlatButton("保存端口", 142, 42, 102, 32);
            _applyPortBtn.Click += (s, e) => ApplyPort();

            _themeToggleBtn = CreateFlatButton(
                _config.Theme == "light" ? "切到深色" : "切到浅色",
                256,
                42,
                104,
                32
            );
            _themeToggleBtn.Click += (s, e) => ToggleTheme();

            _configCard.Controls.Add(_portTitleLabel);
            _configCard.Controls.Add(_portInput);
            _configCard.Controls.Add(_applyPortBtn);
            _configCard.Controls.Add(_themeToggleBtn);
            Controls.Add(_configCard);

            // 3. 操作按钮区卡片
            _actionCard = CreateCard(pad, 250, cardWidth, 168);
            int halfW = (cardWidth - 48) / 2;

            _toggleDaemonBtn = CreateFlatButton("启动守护", 18, 18, halfW, 36);
            _toggleDaemonBtn.Click += (s, e) => ToggleDaemon();

            _restartDaemonBtn = CreateFlatButton("重启服务", 18 + halfW + 12, 18, halfW, 36);
            _restartDaemonBtn.Click += (s, e) =>
            {
                try
                {
                    _manager.RestartDaemon(_config.Port);
                    RefreshStatus();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(ex.Message, "重启失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            };

            _openExtBtn = CreateFlatButton("打开扩展目录", 18, 66, halfW, 36);
            _openExtBtn.Click += (s, e) =>
            {
                System.Diagnostics.Process.Start("explorer.exe", _manager.ExtensionDir);
            };

            _registerShortcutBtn = CreateFlatButton("注册开始菜单", 18 + halfW + 12, 66, halfW, 36);
            _registerShortcutBtn.Click += (s, e) => RegisterSearchShortcut();

            _hideTrayBtn = CreateFlatButton("隐藏到托盘", 18, 114, halfW, 36);
            _hideTrayBtn.Click += (s, e) => Hide();

            _exitAppBtn = CreateFlatButton("退出程序", 18 + halfW + 12, 114, halfW, 36);
            _exitAppBtn.Click += (s, e) => _onExitRequested();

            _actionCard.Controls.Add(_toggleDaemonBtn);
            _actionCard.Controls.Add(_restartDaemonBtn);
            _actionCard.Controls.Add(_openExtBtn);
            _actionCard.Controls.Add(_registerShortcutBtn);
            _actionCard.Controls.Add(_hideTrayBtn);
            _actionCard.Controls.Add(_exitAppBtn);
            Controls.Add(_actionCard);

            // 4. 底部说明文字
            _hintLabel = new Label
            {
                Text = "关闭窗口默认隐藏到右下角托盘；可在 Windows 搜索输入 ChromeAgentBridge 唤出",
                Font = ThemePalette.LabelFont,
                TextAlign = ContentAlignment.MiddleCenter,
                Location = new Point(pad, 428),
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
                            lbl.ForeColor = lbl == _portTitleLabel ? _palette.Muted : _palette.Text;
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
        /// 切换深色/浅色主题并立即持久化
        /// </summary>
        private void ToggleTheme()
        {
            _config.Theme = _config.Theme == "light" ? "dark" : "light";
            AppConfigStore.Save(_config);
            ApplyTheme();
            RefreshStatus();
        }

        /// <summary>
        /// 保存新监听端口并在守护运行中时自动重启生效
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
                _manager.RestartDaemon(_config.Port);
            }
            RefreshStatus();
        }

        /// <summary>
        /// 启停当前托盘程序管理的桥接守护进程
        /// </summary>
        private void ToggleDaemon()
        {
            try
            {
                if (_manager.IsManagedDaemonRunning)
                {
                    _manager.StopDaemon();
                }
                else
                {
                    _manager.StartDaemon(_config.Port);
                }
                RefreshStatus();
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "操作失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /// <summary>
        /// 手动触发 Windows 开始菜单快捷方式注册
        /// </summary>
        private void RegisterSearchShortcut()
        {
            try
            {
                string path = ShortcutHelper.RegisterStartMenuShortcut(Application.ExecutablePath, _manager.ProjectRoot);
                _config.ShortcutRegistered = true;
                AppConfigStore.Save(_config);
                MessageBox.Show("已注册到开始菜单，现在可在 Windows 搜索中直接搜索 ChromeAgentBridge。\n位置: " + path, "注册成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "注册失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /// <summary>
        /// 查询本地 `/health` 并刷新状态文案与按钮状态
        /// </summary>
        public void RefreshStatus()
        {
            BridgeHealthStatus health = _manager.QueryHealth(_config.Port);
            if (!health.Reachable)
            {
                _statusSummaryLabel.Text = string.Format("服务未运行（端口 {0} 空闲）", _config.Port);
                _statusSummaryLabel.ForeColor = _palette.Muted;
            }
            else if (health.ExtensionConnected)
            {
                _statusSummaryLabel.Text = string.Format("Chrome 扩展已连接 · 端口 {0} · Peer {1}", _config.Port, health.PeerCount);
                _statusSummaryLabel.ForeColor = _palette.OkColor;
            }
            else
            {
                _statusSummaryLabel.Text = string.Format("守护运行中（等待扩展连接）· 端口 {0}", _config.Port);
                _statusSummaryLabel.ForeColor = _palette.WarnColor;
            }

            _toggleDaemonBtn.Text = _manager.IsManagedDaemonRunning ? "停止守护" : "启动守护";
            _onStateChanged();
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
            if (_pollTimer != null)
            {
                _pollTimer.Stop();
                _pollTimer.Dispose();
            }
            base.OnFormClosing(e);
        }
    }
}
