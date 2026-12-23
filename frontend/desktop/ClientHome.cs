using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Threading;
using System.Windows.Forms;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 桌面客户端快速接入首页控件。
    /// 设计原则：卡片与按钮留白充足、所有标签与按钮文本居中、无花哨特效；支持自动迁移清理旧版 Agent 配置。
    /// </summary>
    internal sealed class ClientHome : UserControl
    {
        private readonly BridgeProcessManager _manager;
        private readonly AgentDeployment _deploy;
        private readonly float _scale;
        private readonly ToolTip _tips = new ToolTip();
        private readonly Dictionary<string, CheckBox> _checks = new Dictionary<string, CheckBox>();
        private readonly Dictionary<string, Label> _states = new Dictionary<string, Label>();
        private readonly Panel _browsers, _agents, _rows;
        private readonly ComboBox _browser, _format;
        private readonly Label _connection, _service, _guide, _feedback;
        private readonly Button _install, _remove;
        private readonly CheckBox _openOnDeploy;
        private readonly string[] _formats = { "json", "codex", "dsh", "vscode", "opencode", "cli" };
        private ThemePalette _colors;
        private BridgeHealthStatus _latest;
        private bool _busy;

        /// <summary>初始化快速接入页布局。</summary>
        public ClientHome(BridgeProcessManager manager, float scale, Action settings, Action exit)
        {
            _manager = manager;
            _deploy = new AgentDeployment(manager);
            _scale = scale;
            AutoScaleMode = AutoScaleMode.None;
            Size = new Size(S(820), S(586));
            DoubleBuffered = true;

            // 顶部服务状态栏
            Caption(this, "BrowserAgentBridge", 18, 16, 200, 36, "title");
            _service = Caption(this, "正在检测本地服务…", 224, 16, 352, 36, "muted");
            ButtonAt(this, "服务与外观", 588, 16, 110, 36, settings);
            ButtonAt(this, "退出", 710, 16, 90, 36, exit);

            // 左侧目标浏览器与通用配置卡片
            _browsers = AddAt(this, new Panel { BorderStyle = BorderStyle.FixedSingle }, 20, 70, 318, 444);
            Caption(_browsers, "目标浏览器", 18, 16, 282, 30, "title");
            _browser = DropDown(_browsers, 58, BrowserTarget.All);
            _connection = Caption(_browsers, "等待连接", 18, 96, 282, 26, "muted");
            ButtonAt(_browsers, "打开扩展管理", 18, 132, 135, 36, OpenBrowser);
            ButtonAt(_browsers, "复制扩展路径", 165, 132, 135, 36, CopyPath);
            _guide = Caption(_browsers, "", 16, 178, 286, 48, "muted");
            _openOnDeploy = AddAt(_browsers, new CheckBox
            {
                Text = "未连接时，部署后打开扩展页",
                Checked = true,
                TextAlign = ContentAlignment.MiddleCenter,
                CheckAlign = ContentAlignment.MiddleLeft,
                Cursor = Cursors.Hand,
            }, 34, 232, 250, 28);
            _browser.SelectedIndexChanged += delegate { DisplayStatus(_latest); };

            Caption(_browsers, "其他 Agent 通用配置", 18, 280, 282, 28, "title");
            _format = DropDown(_browsers, 318, new[]
            {
                "通用 MCP · JSON",
                "Codex · TOML",
                "DeepSeek Harness · YAML",
                "VS Code · JSON",
                "OpenCode · JSON",
                "PowerShell · 单次调用",
            });
            ButtonAt(_browsers, "复制接入配置 / 命令", 18, 362, 282, 36, CopySnippet);
            Caption(_browsers, "使用本机绝对路径，不含配对密钥", 12, 404, 294, 26, "muted");

            // 右侧本机 Agent 列表与一键部署卡片
            _agents = AddAt(this, new Panel { BorderStyle = BorderStyle.FixedSingle }, 356, 70, 444, 444);
            Caption(_agents, "选择本机 Agent", 132, 16, 180, 30, "title");
            ButtonAt(_agents, "选已检测", 20, 16, 92, 30, SelectDetected);
            ButtonAt(_agents, "刷新", 352, 16, 72, 30, LoadAgents);
            _rows = AddAt(_agents, new Panel { AutoScroll = true }, 2, 58, 438, 310);
            _remove = ButtonAt(_agents, "移除接入", 20, 382, 130, 42, delegate { ChangeAgents(true); });
            _install = ButtonAt(_agents, "一键部署", 164, 382, 260, 42, delegate { ChangeAgents(false); });

            _feedback = Caption(this, "勾选要接入的 Agent。已有配置会先自动备份，并清理旧版重复条目。", 20, 526, 780, 46, "muted");
            _feedback.UseMnemonic = false;
            _feedback.Click += delegate { if (_feedback.Tag is string) MessageBox.Show(this, (string)_feedback.Tag, "接入详情"); };
            UpdateButtons();
        }

        private int S(int value) { return (int)Math.Round(value * _scale); }

        private T AddAt<T>(Control parent, T item, int x, int y, int width, int height) where T : Control
        {
            item.SetBounds(S(x), S(y), S(width), S(height));
            parent.Controls.Add(item);
            return item;
        }

        private Label Caption(Control parent, string text, int x, int y, int width, int height, string role)
        {
            return AddAt(parent, new Label
            {
                Name = role,
                Text = text,
                TextAlign = ContentAlignment.MiddleCenter,
                AutoEllipsis = true,
                UseMnemonic = false,
            }, x, y, width, height);
        }

        private Button ButtonAt(Control parent, string text, int x, int y, int width, int height, Action action)
        {
            var button = AddAt(parent, new Button
            {
                FlatStyle = FlatStyle.Flat,
                Text = text,
                TextAlign = ContentAlignment.MiddleCenter,
                Cursor = Cursors.Hand,
            }, x, y, width, height);
            button.Click += delegate { action(); };
            return button;
        }

        private ComboBox DropDown(Panel parent, int y, object[] choices)
        {
            var box = AddAt(parent, new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                FlatStyle = FlatStyle.Flat,
                DrawMode = DrawMode.OwnerDrawFixed,
                ItemHeight = S(26),
            }, 18, y, 282, 34);
            box.DrawItem += DrawChoice;
            box.Items.AddRange(choices);
            box.SelectedIndex = 0;
            return box;
        }

        private void DrawChoice(object sender, DrawItemEventArgs e)
        {
            var box = (ComboBox)sender;
            int index = e.Index < 0 ? box.SelectedIndex : e.Index;
            if (index < 0 || _colors == null) return;
            bool selected = (e.State & DrawItemState.Selected) != 0;
            using (var fill = new SolidBrush(selected ? _colors.ButtonHover : _colors.Background))
                e.Graphics.FillRectangle(fill, e.Bounds);
            TextRenderer.DrawText(e.Graphics, box.Items[index].ToString(), box.Font, e.Bounds, _colors.Text,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
        }

        private BrowserTarget Target { get { return (BrowserTarget)_browser.SelectedItem; } }

        private bool Online
        {
            get
            {
                return _latest != null && _latest.Reachable &&
                    (Target.Id == "" ? _latest.ExtensionConnected : _latest.BrowserTypes.Contains(Target.Id));
            }
        }

        /// <summary>同步应用共享色板与字号缩放。</summary>
        public void ApplyPalette(ThemePalette palette)
        {
            _colors = palette;
            Font = palette.BodyFont;
            BackColor = palette.Background;
            ForeColor = palette.Text;
            _browsers.BackColor = _agents.BackColor = palette.Surface;
            _rows.BackColor = palette.Surface;

            foreach (Control parent in new Control[] { this, _browsers, _agents, _rows })
            {
                foreach (Control control in parent.Controls)
                {
                    if (control is Label)
                    {
                        control.Font = control.Name == "title" ? palette.TitleFont : palette.BodyFont;
                        control.ForeColor = control.Name == "muted" ? palette.Muted : palette.Text;
                    }
                    else if (control is Button)
                    {
                        var button = (Button)control;
                        button.Font = palette.BodyFont;
                        button.BackColor = button == _install ? palette.Accent : palette.Background;
                        button.ForeColor = button == _install ? Color.White : palette.Text;
                        button.FlatAppearance.BorderColor = button == _install ? palette.Accent : palette.Border;
                        button.FlatAppearance.MouseOverBackColor = button == _install ? palette.Accent : palette.ButtonHover;
                    }
                    else if (control is ComboBox)
                    {
                        control.Font = palette.BodyFont;
                        control.BackColor = palette.Background;
                        control.ForeColor = palette.Text;
                    }
                    else if (control is CheckBox)
                    {
                        control.Font = palette.BodyFont;
                        control.ForeColor = palette.Text;
                    }
                }
            }
            DisplayStatus(_latest);
        }

        /// <summary>刷新顶部与左侧连接状态展示。</summary>
        public void DisplayStatus(BridgeHealthStatus status)
        {
            _latest = status;
            if (_colors == null) return;
            _service.Text = status == null
                ? "正在检测本地服务…"
                : !status.Reachable
                    ? "服务离线 · 请在服务与外观中启动"
                    : string.Format("服务在线   ·   浏览器 {0}   ·   MCP 连接 {1}", status.BrowserCount, status.PeerCount);
            _connection.Text = Online ? "扩展已连接" : "等待浏览器扩展连接";
            _connection.ForeColor = Online ? _colors.OkColor : _colors.WarnColor;
            _openOnDeploy.Enabled = !Online;
            _guide.Text = Target.Id == "firefox"
                ? "打开「此 Firefox」→ 临时载入附加组件\r\n选择复制路径中的 manifest.json"
                : "开启开发人员模式 → 加载解压缩的扩展\r\n在目录选择框粘贴扩展路径";
        }

        private void Feedback(string text, string detail = null)
        {
            _feedback.Tag = detail;
            _feedback.Text = text + (detail == null ? "" : "  ·  点击查看详情");
            _feedback.Cursor = detail == null ? Cursors.Default : Cursors.Hand;
        }

        private void CopyPath()
        {
            try
            {
                Clipboard.SetText(Target.ExtensionPath(_manager));
                Feedback("已复制扩展路径，请在浏览器的加载对话框中粘贴。");
            }
            catch (Exception ex) { Feedback("复制失败：" + ex.Message); }
        }

        private void OpenBrowser()
        {
            try
            {
                Clipboard.SetText(Target.ExtensionPath(_manager));
                bool opened = Target.OpenManager(_manager);
                Feedback((opened ? "已请求打开 " : "请手动打开 ") + Target.Page + "，扩展路径已复制。");
            }
            catch (Exception ex) { Feedback("打开管理页失败：" + ex.Message); }
        }

        private void Background<T>(Func<T> work, Action<T> done)
        {
            if (_busy) return;
            _busy = true;
            _browsers.Enabled = _agents.Enabled = false;
            ThreadPool.QueueUserWorkItem(delegate
            {
                T result = default(T);
                Exception error = null;
                try { result = work(); } catch (Exception ex) { error = ex; }
                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        if (IsDisposed) return;
                        _busy = false;
                        _browsers.Enabled = _agents.Enabled = true;
                        try
                        {
                            if (error != null) Feedback("操作失败：" + error.Message);
                            else done(result);
                        }
                        catch (Exception ex) { Feedback("未完成：" + ex.Message); }
                    }));
                }
                catch (InvalidOperationException) { }
            });
        }

        private void CopySnippet()
        {
            string format = _formats[_format.SelectedIndex];
            BrowserTarget target = Target;
            Background(() => _deploy.Snippet(format, target), delegate(string text)
            {
                Clipboard.SetText(text);
                Feedback(format == "cli"
                    ? "已复制 PowerShell 命令，可将工具名替换为 browser_list_tabs。"
                    : "配置已复制，请合并到 Agent 配置文件后重新加载。");
            });
        }

        /// <summary>扫描并更新全部本机 Agent 状态。</summary>
        public void LoadAgents()
        {
            BrowserTarget target = Target;
            Background(() => _deploy.Query(null, target, false), UpdateAgents);
        }

        private void UpdateAgents(AgentResult[] entries)
        {
            _agents.SuspendLayout();
            foreach (var entry in entries)
            {
                if (!_checks.ContainsKey(entry.Id))
                {
                    int y = 36 * _checks.Count + 4;
                    var check = AddAt(_rows, new CheckBox
                    {
                        Text = entry.Name,
                        TextAlign = ContentAlignment.MiddleCenter,
                        CheckAlign = ContentAlignment.MiddleLeft,
                        Cursor = Cursors.Hand,
                        AutoEllipsis = true,
                        Font = _colors != null ? _colors.BodyFont : Font,
                        ForeColor = _colors != null ? _colors.Text : ForeColor,
                    }, 24, y, 174, 32);
                    check.CheckedChanged += delegate { UpdateButtons(); };
                    _checks.Add(entry.Id, check);
                    _states.Add(entry.Id, Caption(_rows, "", 206, y, 210, 32, "muted"));
                }
                var box = _checks[entry.Id];
                box.Tag = (entry.Detected || entry.HasLegacy) && entry.Ok;
                var state = _states[entry.Id];
                state.Font = _colors != null ? _colors.BodyFont : Font;
                state.Text = entry.Status;
                state.ForeColor = (!entry.Ok || entry.HasLegacy) && _colors != null ? _colors.WarnColor : (_colors != null ? _colors.Muted : ForeColor);
                string tip = entry.File + (entry.Ok ? "" : "\n" + entry.Error);
                _tips.SetToolTip(box, tip);
                _tips.SetToolTip(state, tip);
            }
            _agents.ResumeLayout();
            UpdateButtons();
        }

        private void SelectDetected()
        {
            foreach (var box in _checks.Values) box.Checked = (bool)box.Tag;
        }

        private void UpdateButtons()
        {
            int count = _checks.Values.Count(box => box.Checked);
            _remove.Text = count == 0 ? "移除接入" : "移除接入 (" + count + ")";
            _install.Text = count == 0 ? "一键部署" : "一键部署到 " + count + " 个 Agent";
        }

        private void ChangeAgents(bool remove)
        {
            var ids = _checks.Where(pair => pair.Value.Checked).Select(pair => pair.Key).ToArray();
            if (ids.Length == 0) { Feedback("请先勾选至少一个目标 Agent。"); return; }
            if (remove && MessageBox.Show(this, "仅移除所选 Agent 中由本客户端管理的条目（含旧版残留），继续吗？", "移除接入",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;

            BrowserTarget target = Target;
            Feedback(remove ? "正在移除接入…" : "正在备份并写入配置（同步清理旧版）…");
            Background(() => _deploy.Query(ids, target, remove), delegate(AgentResult[] results)
            {
                UpdateAgents(results);
                var lines = new List<string>();
                foreach (var item in results)
                {
                    string extra = item.LegacyCleaned ? "（已自动清理旧 chrome-agent-bridge）" : "";
                    lines.Add(item.Name + " · " + (!item.Ok ? item.Error : item.Changed ? "已更新" + extra : "无需修改")
                        + "\n" + item.File + (string.IsNullOrEmpty(item.Backup) ? "" : "\n备份：" + item.Backup));
                }
                int success = results.Count(item => item.Ok);
                bool open = !remove && success > 0 && !Online && _openOnDeploy.Checked;
                if (open) OpenBrowser();
                Feedback(string.Format("{0}成功 {1}/{2}，请重新加载 Agent。{3}",
                    remove ? "移除" : "部署", success, results.Length, open ? _feedback.Text : ""),
                    string.Join("\n\n", lines));
            });
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _tips.Dispose();
            base.Dispose(disposing);
        }
    }
}
