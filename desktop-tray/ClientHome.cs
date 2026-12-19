using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Threading;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>客户端快速接入页。浏览器安装和 Agent 配置相互独立，可先部署后配对。</summary>
    internal sealed class ClientHome : UserControl
    {
        // 复用外层管理器与状态轮询；不会在每次刷新时扫描 Agent 或重新加载文件。
        private readonly BridgeProcessManager _manager;
        private readonly AgentDeployment _deploy;
        private readonly float _scale;
        private readonly ToolTip _tips = new ToolTip();
        private readonly Dictionary<string, CheckBox> _checks = new Dictionary<string, CheckBox>();
        private readonly Dictionary<string, Label> _states = new Dictionary<string, Label>();
        private readonly Panel _browsers, _agents, _rows;
        private readonly ComboBox _browser, _format;
        private readonly Label _connection, _service, _guide, _feedback, _desktopTitle;
        private readonly Button _install, _remove, _openTarget, _copyPath;
        private readonly RadioButton _cua;
        private readonly CheckBox _openOnDeploy;
        private readonly string[] _formats = { "json", "codex", "vscode", "opencode", "cli" };
        private ThemePalette _colors;
        private BridgeHealthStatus _latest;
        private bool _busy;

        /// <summary>接收主窗体的 DPI 和导航回调；布局逻辑尺寸统一为 804 × 574。</summary>
        public ClientHome(BridgeProcessManager manager, float scale, Action settings, Action exit)
        {
            _manager = manager;
            _deploy = new AgentDeployment(manager);
            _scale = scale;
            AutoScaleMode = AutoScaleMode.None;
            Size = new Size(S(804), S(574));
            Font = ThemePalette.BodyFont;
            DoubleBuffered = true;

            // 顶栏只保留服务状态和全局入口，关闭窗体仍走原来的隐藏托盘逻辑。
            Caption(this, "ChromeAgentBridge", 16, 15, 188, 36, "title");
            _service = Caption(this, "正在检测本地服务…", 209, 15, 354, 36, "muted");
            ButtonAt(this, "服务设置", 576, 15, 106, 36, settings);
            ButtonAt(this, "退出", 692, 15, 92, 36, exit);

            // 左侧选择每个 Agent 的默认浏览器，管理页和路径可分别手动打开或复制。
            _browsers = AddAt(this, new Panel(), 20, 68, 312, 438);
            // 两套服务分别部署。切换时清空勾选，避免把浏览器的选择误用于桌面控制。
            AddAt(_browsers, new RadioButton { Text = "浏览器扩展", Checked = true,
                TextAlign = ContentAlignment.MiddleCenter, Cursor = Cursors.Hand }, 24, 14, 116, 30);
            _cua = AddAt(_browsers, new RadioButton { Text = "Cua Fast · 桌面",
                TextAlign = ContentAlignment.MiddleCenter, Cursor = Cursors.Hand }, 155, 14, 140, 30);
            _browser = DropDown(_browsers, 56, BrowserTarget.All);
            _desktopTitle = Caption(_browsers, "Windows 桌面 · MCP stdio", 12, 53, 288, 34, "title");
            _desktopTitle.Visible = false;
            _connection = Caption(_browsers, "等待连接", 16, 91, 280, 26, "muted");
            _openTarget = ButtonAt(_browsers, "打开扩展管理", 18, 128, 133, 36, OpenTarget);
            _copyPath = ButtonAt(_browsers, "复制扩展路径", 161, 128, 133, 36, CopyPath);
            _guide = Caption(_browsers, "", 14, 174, 284, 48, "muted");
            _openOnDeploy = AddAt(_browsers, new CheckBox {
                Text = "未连接时，部署后打开扩展页", Checked = true, TextAlign = ContentAlignment.MiddleCenter,
                CheckAlign = ContentAlignment.MiddleLeft, Cursor = Cursors.Hand,
            }, 36, 226, 240, 28);
            _browser.SelectedIndexChanged += delegate { DisplayStatus(_latest); };

            // 其它工具可使用通用 stdio 配置，或直接通过 PowerShell 执行单次工具调用。
            Caption(_browsers, "其他 Agent", 18, 273, 276, 28, "title");
            _format = DropDown(_browsers, 312, new[] { "通用 MCP · JSON", "Codex · TOML", "VS Code · JSON", "OpenCode · JSON", "PowerShell · 单次调用" });
            ButtonAt(_browsers, "复制接入配置 / 命令", 18, 355, 276, 36, CopySnippet);
            Caption(_browsers, "使用本机绝对路径，不含配对密钥", 10, 397, 292, 26, "muted");

            // 右侧行由部署注册表动态生成。勾选是唯一写入范围，不默认修改其它客户端。
            _agents = AddAt(this, new Panel(), 348, 68, 436, 438);
            Caption(_agents, "选择 Agent", 128, 14, 180, 30, "title");
            ButtonAt(_agents, "刷新", 346, 14, 70, 30, LoadAgents);
            ButtonAt(_agents, "选已检测", 20, 14, 86, 30, SelectDetected);
            // 注册表增加更多 Agent 时只在列表内滚动，不挤占底部操作区。
            _rows = AddAt(_agents, new Panel { AutoScroll = true }, 0, 55, 436, 308);
            _remove = ButtonAt(_agents, "移除接入", 20, 375, 126, 42, delegate { ChangeAgents(true); });
            _install = ButtonAt(_agents, "一键部署", 158, 375, 258, 42, delegate { ChangeAgents(false); });
            _feedback = Caption(this, "勾选要接入的 Agent。已有配置会先备份，部署后请重新加载 Agent。", 20, 515, 764, 48, "muted");
            _feedback.UseMnemonic = false;
            _feedback.Click += delegate { if (_feedback.Tag is string) MessageBox.Show(this, (string)_feedback.Tag, "接入详情"); };
            _cua.CheckedChanged += delegate {
                foreach (var box in _checks.Values) { box.Checked = false; box.Tag = false; }
                foreach (var label in _states.Values) label.Text = "检测中…";
                DisplayStatus(_latest);
                Feedback(_cua.Checked ? "仅为选中的 Agent 配置桌面控制工具，不改变浏览器接入。"
                    : "为选中的 Agent 配置浏览器扩展，不改变桌面接入。");
                LoadAgents();
            };
            UpdateButtons();
        }

        /// <summary>应用与外层一致的系统缩放比例。</summary>
        private int S(int value) { return (int)Math.Round(value * _scale); }

        /// <summary>统一添加控件并将逻辑坐标转换为物理像素。</summary>
        private T AddAt<T>(Control parent, T item, int x, int y, int width, int height) where T : Control
        {
            item.SetBounds(S(x), S(y), S(width), S(height));
            parent.Controls.Add(item);
            return item;
        }

        /// <summary>文本统一居中，不使用动画。Name 只用于区分标题、状态和次级文字。</summary>
        private Label Caption(Control parent, string text, int x, int y, int width, int height, string role)
        {
            return AddAt(parent, new Label {
                Name = role, Text = text, TextAlign = ContentAlignment.MiddleCenter,
                Font = role == "title" ? ThemePalette.TitleFont : ThemePalette.BodyFont,
                AutoEllipsis = true, UseMnemonic = false,
            }, x, y, width, height);
        }

        /// <summary>所有按钮共用一套边框、字体和交互样式。</summary>
        private Button ButtonAt(Control parent, string text, int x, int y, int width, int height, Action action)
        {
            var button = AddAt(parent, new Button {
                FlatStyle = FlatStyle.Flat, Text = text, TextAlign = ContentAlignment.MiddleCenter, Cursor = Cursors.Hand,
            }, x, y, width, height);
            button.Click += delegate { action(); };
            return button;
        }

        /// <summary>下拉选项禁用自由输入，防止把路径或命令行传给部署进程。</summary>
        private ComboBox DropDown(Panel parent, int y, object[] choices)
        {
            var box = AddAt(parent, new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, FlatStyle = FlatStyle.Flat,
                DrawMode = DrawMode.OwnerDrawFixed, ItemHeight = S(24) },
                18, y, 276, 32);
            box.DrawItem += DrawChoice;
            box.Items.AddRange(choices);
            box.SelectedIndex = 0;
            return box;
        }

        /// <summary>使用系统文本渲染器居中绘制选项，避免深色主题下出现白底白字。</summary>
        private void DrawChoice(object sender, DrawItemEventArgs e)
        {
            ComboBox box = (ComboBox)sender;
            int index = e.Index < 0 ? box.SelectedIndex : e.Index;
            if (index < 0 || _colors == null) return;
            bool selected = (e.State & DrawItemState.Selected) != 0;
            using (var fill = new SolidBrush(selected ? _colors.ButtonHover : _colors.Background))
                e.Graphics.FillRectangle(fill, e.Bounds);
            TextRenderer.DrawText(e.Graphics, box.Items[index].ToString(), box.Font, e.Bounds, _colors.Text,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
        }

        /// <summary>当前默认目标只应用到本次勾选的 Agent。</summary>
        private BrowserTarget Target { get { return (BrowserTarget)_browser.SelectedItem; } }

        /// <summary>根据实时连接列表而非全局默认值判断选中的浏览器是否已上线。</summary>
        private bool Online
        {
            get { return _latest != null && _latest.Reachable && (Target.Id == "" ? _latest.ExtensionConnected : _latest.BrowserTypes.Contains(Target.Id)); }
        }

        /// <summary>按共享色板渲染动态行和所有按钮，保留主操作的强调色。</summary>
        public void ApplyPalette(ThemePalette palette)
        {
            _colors = palette;
            BackColor = palette.Background;
            ForeColor = palette.Text;
            _browsers.BackColor = _agents.BackColor = palette.Surface;
            foreach (Control parent in new Control[] { this, _browsers, _agents, _rows })
            {
                foreach (Control control in parent.Controls)
                {
                    control.ForeColor = control.Name == "muted" ? palette.Muted : palette.Text;
                    var button = control as Button;
                    if (button != null)
                    {
                        button.BackColor = button == _install ? palette.Accent : palette.Background;
                        button.ForeColor = button == _install ? Color.White : palette.Text;
                        button.FlatAppearance.BorderColor = button == _install ? palette.Accent : palette.Border;
                        button.FlatAppearance.MouseOverBackColor = button == _install ? palette.Accent : palette.ButtonHover;
                    }
                    if (control is ComboBox) control.BackColor = palette.Background;
                }
            }
            DisplayStatus(_latest);
        }

        /// <summary>状态切换不改变用户勾选集合，也不会覆盖刚才的操作提示。</summary>
        public void DisplayStatus(BridgeHealthStatus status)
        {
            _latest = status;
            bool desktop = _cua.Checked;
            _browser.Visible = _openOnDeploy.Visible = !desktop;
            _desktopTitle.Visible = desktop;
            _openTarget.Text = desktop ? "测试 MCP" : "打开扩展管理";
            _copyPath.Text = desktop ? "复制驱动路径" : "复制扩展路径";
            bool ready = !desktop || File.Exists(_deploy.CuaPath);
            _install.Enabled = _openTarget.Enabled = _copyPath.Enabled = ready;
            if (desktop)
            {
                _service.Text = "桌面模式   ·   由 Agent 按需启动";
                _connection.Text = ready ? "Cua Fast 驱动已就绪" : "未找到 Cua Fast 驱动";
                _connection.ForeColor = ready ? _colors.OkColor : _colors.WarnColor;
                _guide.Text = ready ? "无需浏览器扩展或常驻服务\r\n接入后可读取和操作本机桌面"
                    : "请使用含驱动的完整免安装包\r\n或运行 npm run cua:build";
                return;
            }
            _service.Text = status == null ? "正在检测本地服务…" : !status.Reachable ? "服务离线 · 请在服务设置中启动"
                : string.Format("服务在线   ·   浏览器 {0}   ·   MCP 连接 {1}", status.BrowserCount, status.PeerCount);
            _connection.Text = Online ? "扩展已连接" : "等待浏览器扩展连接";
            _connection.ForeColor = Online ? _colors.OkColor : _colors.WarnColor;
            _openOnDeploy.Enabled = !Online;
            _guide.Text = Target.Id == "firefox"
                ? "打开「此 Firefox」→ 临时载入附加组件\r\n选择复制路径中的 manifest.json"
                : "开启开发人员模式 → 加载解压缩的扩展\r\n在目录选择框粘贴扩展路径";
        }

        /// <summary>显示简短结果，详细路径和逐项失败原因点击后才展开。</summary>
        private void Feedback(string text, string detail = null)
        {
            _feedback.Tag = detail;
            _feedback.Text = text + (detail == null ? "" : "  ·  点击查看详情");
            _feedback.Cursor = detail == null ? Cursors.Default : Cursors.Hand;
        }

        /// <summary>仅用户主动点击时修改剪贴板。</summary>
        private void CopyPath()
        {
            try
            {
                Clipboard.SetText(_cua.Checked ? _deploy.CuaPath : Target.ExtensionPath(_manager));
                Feedback(_cua.Checked ? "驱动路径已复制。启动参数：mcp --direct" : "已复制扩展路径，请在浏览器的加载对话框中粘贴。");
            }
            catch (Exception ex) { Feedback("复制失败：" + ex.Message); }
        }

        /// <summary>桌面模式仅发起一次只读探测，不开浏览器，也不把驱动设为自启动。</summary>
        private void OpenTarget()
        {
            if (!_cua.Checked) { OpenBrowser(); return; }
            Feedback("正在测试桌面 MCP…");
            Background(_deploy.CheckCua, count => Feedback("MCP 已连通，发现 " + count + " 个工具，指南试调用成功。"));
        }

        /// <summary>打开安装指引时同时复制路径。如浏览器在非标准位置，展示手动管理地址。</summary>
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

        /// <summary>后台执行一次短任务，完成后切回 UI 线程，避免窗口关闭期间重复操作。</summary>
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
                catch (InvalidOperationException) { /* 主窗口已经释放 */ }
            });
        }

        /// <summary>按选中的方言生成配置，不扫描也不写入用户文件。</summary>
        private void CopySnippet()
        {
            string format = _formats[_format.SelectedIndex];
            BrowserTarget target = Target;
            bool desktop = _cua.Checked;
            Background(() => _deploy.Snippet(format, target, desktop), delegate(string text) {
                Clipboard.SetText(text);
                Feedback(format == "cli" ? (desktop ? "已复制桌面 MCP 测试命令。可把 --check 换成 --tools 列出工具。"
                    : "已复制 PowerShell 命令。可将工具名替换为 chrome_list_tabs。")
                    : "配置已复制。请将其中的服务条目合并到 Agent 配置中，再重新加载。");
            });
        }

        /// <summary>首次进入或手动刷新时检测 Agent，状态更新不重新创建已有行。</summary>
        public void LoadAgents()
        {
            BrowserTarget target = Target;
            bool desktop = _cua.Checked;
            Background(() => _deploy.Query(null, target, false, desktop), UpdateAgents);
        }

        /// <summary>用独立行展示每项的安装和配置状态，悬停可查看实际文件路径。</summary>
        private void UpdateAgents(AgentResult[] entries)
        {
            _agents.SuspendLayout();
            foreach (var entry in entries)
            {
                if (!_checks.ContainsKey(entry.Id))
                {
                    int y = 34 * _checks.Count;
                    var check = AddAt(_rows, new CheckBox {
                        Text = entry.Name, TextAlign = ContentAlignment.MiddleCenter, CheckAlign = ContentAlignment.MiddleLeft,
                        Cursor = Cursors.Hand, AutoEllipsis = true,
                    }, 30, y, 172, 31);
                    check.CheckedChanged += delegate { UpdateButtons(); };
                    _checks.Add(entry.Id, check);
                    _states.Add(entry.Id, Caption(_rows, "", 208, y, 202, 31, "muted"));
                }
                var box = _checks[entry.Id];
                box.Tag = entry.Detected && entry.Ok;
                var state = _states[entry.Id];
                state.Text = entry.Status;
                state.ForeColor = entry.Ok ? _colors.Muted : _colors.WarnColor;
                string tip = entry.File + (entry.Ok ? "" : "\n" + entry.Error);
                _tips.SetToolTip(box, tip);
                _tips.SetToolTip(state, tip);
            }
            _agents.ResumeLayout();
            UpdateButtons();
        }

        /// <summary>只勾选检测到本地配置的 Agent，不触发写入。</summary>
        private void SelectDetected()
        {
            foreach (var box in _checks.Values) box.Checked = (bool)box.Tag;
        }

        /// <summary>随勾选项更新按钮，未选择时仅提供引导，不写入配置。</summary>
        private void UpdateButtons()
        {
            int count = _checks.Values.Count(box => box.Checked);
            _remove.Text = count == 0 ? "移除接入" : "移除接入 (" + count + ")";
            _install.Text = count == 0 ? "一键部署" : "一键部署到 " + count + " 个 Agent";
        }

        /// <summary>按当前选择批量部署或撤销。移除只删除本安装写入的服务，保留其它配置。</summary>
        private void ChangeAgents(bool remove)
        {
            var ids = _checks.Where(pair => pair.Value.Checked).Select(pair => pair.Key).ToArray();
            if (ids.Length == 0) { Feedback("请先勾选至少一个目标 Agent。"); return; }
            bool desktop = _cua.Checked;
            string service = desktop ? "Cua Fast 桌面" : "浏览器桥接";
            if (remove && MessageBox.Show(this, "仅移除所选 Agent 中本客户端管理的" + service + "服务，继续吗？", "移除接入",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            BrowserTarget target = Target;
            Feedback(remove ? "正在移除接入…" : "正在备份并配置所选 Agent…");
            Background(() => _deploy.Query(ids, target, remove, desktop), delegate(AgentResult[] results)
            {
                UpdateAgents(results);
                var lines = new List<string>();
                foreach (var item in results)
                    lines.Add(item.Name + " · " + (!item.Ok ? item.Error : item.Changed ? "已更新" : "无需修改")
                        + "\n" + item.File + (string.IsNullOrEmpty(item.Backup) ? "" : "\n备份：" + item.Backup));
                int success = results.Count(item => item.Ok);
                bool open = !desktop && !remove && success > 0 && !Online && _openOnDeploy.Checked;
                if (open) OpenBrowser();
                Feedback(string.Format("{0}成功 {1}/{2}，请重新加载 Agent。{3}", remove ? "移除" : "部署", success,
                    results.Length, open ? _feedback.Text : ""), string.Join("\n\n", lines));
            });
        }

        /// <summary>释放原生提示窗口和托管资源。</summary>
        protected override void Dispose(bool disposing)
        {
            if (disposing) _tips.Dispose();
            base.Dispose(disposing);
        }
    }
}
