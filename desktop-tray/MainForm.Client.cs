using System;
using System.Drawing;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>快速接入和原服务设置共用同一个主窗体、托盘和状态轮询，不再启动第二套服务。</summary>
    public sealed partial class MainForm
    {
        private ClientHome _clientHome;

        /// <summary>首次打开显示接入页；原面板保留服务、主题、端口、更新与退出功能。</summary>
        private void InitializeClient()
        {
            _clientHome = new ClientHome(_manager, _dpiScale, delegate { ShowClient(false); }, _onExitRequested);
            Controls.Add(_clientHome);
            _hintLabel.Text = "← 返回浏览器与 Agent 接入";
            _hintLabel.Cursor = Cursors.Hand;
            _hintLabel.Click += delegate { ShowClient(true); };
            Shown += delegate { _clientHome.LoadAgents(); };
            ShowClient(true);
        }

        /// <summary>切换视图，依据工作区域限制窗口大小，高缩放下用滚动条而非裁掉下部按钮。</summary>
        public void ShowClient(bool home)
        {
            SuspendLayout();
            Rectangle area = Screen.FromControl(this).WorkingArea;
            Point center = Visible ? new Point(Left + Width / 2, Top + Height / 2)
                : new Point(area.Left + area.Width / 2, area.Top + area.Height / 2);
            AutoScrollPosition = Point.Empty;
            foreach (Control control in Controls)
                control.Visible = (control == _clientHome) == home;
            Size logical = home ? _clientHome.Size : new Size(S(430), S(682));
            Size frame = new Size(Width - ClientSize.Width, Height - ClientSize.Height);
            AutoScroll = true;
            AutoScrollMinSize = logical;
            ClientSize = new Size(Math.Min(area.Width - frame.Width, logical.Width +
                    (logical.Height > area.Height - frame.Height ? SystemInformation.VerticalScrollBarWidth : 0)),
                Math.Min(area.Height - frame.Height, logical.Height));
            Location = new Point(Math.Max(area.Left, Math.Min(center.X - Width / 2, area.Right - Width)),
                Math.Max(area.Top, Math.Min(center.Y - Height / 2, area.Bottom - Height)));
            ResumeLayout(true);
        }

        /// <summary>复用主窗口的色板，确保切换主题后接入页同步变化。</summary>
        private void ApplyClientTheme()
        {
            _clientHome.ApplyPalette(_palette);
        }
    }
}
