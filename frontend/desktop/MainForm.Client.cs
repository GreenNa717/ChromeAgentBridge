using System;
using System.Drawing;
using System.Windows.Forms;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>快速接入页与服务设置页视图切换分部类。</summary>
    public sealed partial class MainForm
    {
        private ClientHome _clientHome;

        /// <summary>挂载快速接入页并在首次显示时扫描已安装的本机 Agent。</summary>
        private void InitializeClient()
        {
            _clientHome = new ClientHome(_manager, _dpiScale, delegate { ShowClient(false); }, _onExitRequested);
            Controls.Add(_clientHome);
            _hintLabel.Cursor = Cursors.Hand;
            _hintLabel.Click += delegate { ShowClient(true); };
            Shown += delegate { _clientHome.LoadAgents(); };
            ShowClient(true);
        }

        /// <summary>在快速接入页与服务设置页之间平滑切换并按工作区限制窗体尺寸。</summary>
        public void ShowClient(bool home)
        {
            SuspendLayout();
            Rectangle area = Screen.FromControl(this).WorkingArea;
            Point center = Visible
                ? new Point(Left + Width / 2, Top + Height / 2)
                : new Point(area.Left + area.Width / 2, area.Top + area.Height / 2);
            AutoScrollPosition = Point.Empty;
            foreach (Control control in Controls)
                control.Visible = (control == _clientHome) == home;

            Size logical = home ? _clientHome.Size : new Size(S(446), S(736));
            Size frame = new Size(Width - ClientSize.Width, Height - ClientSize.Height);
            AutoScroll = true;
            AutoScrollMinSize = logical;
            ClientSize = new Size(
                Math.Min(area.Width - frame.Width, logical.Width +
                    (logical.Height > area.Height - frame.Height ? SystemInformation.VerticalScrollBarWidth : 0)),
                Math.Min(area.Height - frame.Height, logical.Height)
            );
            Location = new Point(
                Math.Max(area.Left, Math.Min(center.X - Width / 2, area.Right - Width)),
                Math.Max(area.Top, Math.Min(center.Y - Height / 2, area.Bottom - Height))
            );
            ResumeLayout(true);
        }

        /// <summary>同步主窗体当前色板与字号给快速接入页。</summary>
        private void ApplyClientTheme()
        {
            if (_clientHome != null) _clientHome.ApplyPalette(_palette);
        }
    }
}
