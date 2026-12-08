using System;
using System.Drawing;
using System.Windows.Forms;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 控制面板自动更新检测与确认交互逻辑分部类。
    /// </summary>
    public sealed partial class MainForm
    {
        private int _updateBusyFlag;
        private UpdateCheckResult _latestUpdate;

        private void RefreshUpdateControlsStyle()
        {
            if (_applyUpdateBtn == null || _updateStatusLabel == null) return;
            bool hasUpdate = _latestUpdate != null && _latestUpdate.Ok && _latestUpdate.HasUpdate;
            if (hasUpdate)
            {
                _updateStatusLabel.ForeColor = _palette.WarnColor;
                _applyUpdateBtn.Enabled = true;
                _applyUpdateBtn.Text = _latestUpdate.CanAutoUpdate ? "立即更新" : "查看更新";
                _applyUpdateBtn.BackColor = _palette.Accent;
                _applyUpdateBtn.ForeColor = Color.White;
                _applyUpdateBtn.FlatAppearance.BorderColor = _palette.Accent;
            }
            else
            {
                _updateStatusLabel.ForeColor = (_latestUpdate != null && _latestUpdate.Ok) ? _palette.OkColor : _palette.Muted;
                _applyUpdateBtn.Enabled = false;
                _applyUpdateBtn.Text = "暂无更新";
                _applyUpdateBtn.BackColor = _palette.Background;
                _applyUpdateBtn.ForeColor = _palette.Muted;
                _applyUpdateBtn.FlatAppearance.BorderColor = _palette.Border;
            }
        }

        /// <summary>
        /// 接收托盘启动自动检测返回的更新结果并刷新界面
        /// </summary>
        public void ApplyUpdateCheckFromHost(UpdateCheckResult result, bool promptIfUpdate)
        {
            if (IsDisposed || result == null) return;
            _latestUpdate = result;
            _updateStatusLabel.Text = result.HasUpdate
                ? string.Format("发现可用更新：{0} · 点击立即更新", result.LatestCommit ?? result.LatestVersion)
                : (result.Reason ?? "检测完成");
            RefreshUpdateControlsStyle();
            if (promptIfUpdate && result.HasUpdate)
            {
                PromptAndApplyUpdate();
            }
        }

        /// <summary>外部或菜单入口触发一次强制联网检查</summary>
        public void TriggerManualUpdateCheck()
        {
            CheckUpdatesAsync(true, true);
        }

        private void CheckUpdatesAsync(bool force, bool interactive)
        {
            if (IsDisposed) return;
            if (System.Threading.Interlocked.CompareExchange(ref _updateBusyFlag, 1, 0) != 0) return;

            _updateStatusLabel.Text = "正在连接 GitHub 检查更新...";
            _checkUpdateBtn.Enabled = false;
            int port = _config.Port;

            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                UpdateCheckResult res = null;
                try { res = _manager.CheckForUpdates(port, force); }
                finally { System.Threading.Interlocked.Exchange(ref _updateBusyFlag, 0); }

                if (IsDisposed || res == null) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action(delegate
                        {
                            if (IsDisposed) return;
                            _checkUpdateBtn.Enabled = true;
                            ApplyUpdateCheckFromHost(res, interactive);
                            if (interactive && !res.HasUpdate)
                            {
                                MessageBox.Show(
                                    this,
                                    res.Reason ?? "当前已是最新版本。",
                                    res.Ok ? "版本检查" : "检查更新失败",
                                    MessageBoxButtons.OK,
                                    res.Ok ? MessageBoxIcon.Information : MessageBoxIcon.Warning
                                );
                            }
                        }));
                    }
                }
                catch { }
            });
        }

        /// <summary>弹出确认对话框询问用户是否执行更新</summary>
        public void PromptAndApplyUpdate()
        {
            if (_latestUpdate == null || !_latestUpdate.HasUpdate) return;
            if (!_latestUpdate.CanAutoUpdate)
            {
                DialogResult openConfirm = MessageBox.Show(
                    this,
                    string.Format("{0}\n\n当前环境无法自动原地拉取（可能存在未提交改动或非 Git 仓库）。是否打开 GitHub 仓库查看？", _latestUpdate.Reason),
                    "发现可用更新",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (openConfirm == DialogResult.Yes)
                {
                    string url = string.IsNullOrEmpty(_latestUpdate.RepoUrl)
                        ? "https://github.com/GreenNa717/ChromeAgentBridge"
                        : _latestUpdate.RepoUrl;
                    System.Diagnostics.Process.Start(url);
                }
                return;
            }

            string commitDetail = string.IsNullOrEmpty(_latestUpdate.LatestMessage)
                ? string.Empty
                : string.Format("\n最新提交：{0}", _latestUpdate.LatestMessage);
            DialogResult confirm = MessageBox.Show(
                this,
                string.Format("检测到 ChromeAgentBridge 有可用更新：\n{0}{1}\n\n是否立即从 GitHub 拉取并重新构建？", _latestUpdate.Reason, commitDetail),
                "发现新版本 · 是否更新",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (confirm == DialogResult.Yes) ApplyUpdateAsync();
        }

        private void ApplyUpdateAsync()
        {
            if (System.Threading.Interlocked.CompareExchange(ref _updateBusyFlag, 1, 0) != 0) return;

            _updateStatusLabel.Text = "正在拉取更新并重新构建，请稍候...";
            _checkUpdateBtn.Enabled = false;
            _applyUpdateBtn.Enabled = false;
            int port = _config.Port;

            System.Threading.ThreadPool.QueueUserWorkItem(delegate
            {
                UpdateApplyResult applyRes = null;
                try { applyRes = _manager.ApplyUpdate(port); }
                catch (Exception ex) { applyRes = new UpdateApplyResult { Ok = false, Updated = false, Error = ex.Message }; }
                finally { System.Threading.Interlocked.Exchange(ref _updateBusyFlag, 0); }

                if (IsDisposed || applyRes == null) return;
                try
                {
                    if (IsHandleCreated)
                    {
                        BeginInvoke(new Action(delegate
                        {
                            if (IsDisposed) return;
                            _checkUpdateBtn.Enabled = true;
                            if (applyRes.Ok)
                            {
                                _latestUpdate = new UpdateCheckResult
                                {
                                    Ok = true,
                                    HasUpdate = false,
                                    CurrentVersion = _manager.ReadLocalPackageVersion(),
                                    Reason = applyRes.Message ?? "更新完成",
                                };
                                _updateStatusLabel.Text = _latestUpdate.Reason;
                                RefreshUpdateControlsStyle();
                                RefreshStatus();
                                if (applyRes.ExePendingRestart && !string.IsNullOrEmpty(applyRes.ExePendingPath))
                                {
                                    DialogResult restartNow = MessageBox.Show(
                                        this,
                                        (applyRes.Message ?? "新版程序已准备就绪。") + "\n\n是否立即自动重启托盘程序以应用桌面端更新？",
                                        "需要重启托盘生效",
                                        MessageBoxButtons.YesNo,
                                        MessageBoxIcon.Information
                                    );
                                    if (restartNow == DialogResult.Yes)
                                    {
                                        _manager.ScheduleSelfExeSwapAndRestart(applyRes.ExePendingPath, Application.ExecutablePath);
                                        if (_onExitRequested != null) _onExitRequested();
                                        return;
                                    }
                                }
                                else
                                {
                                    MessageBox.Show(this, applyRes.Message ?? "更新完成！", "更新成功", MessageBoxButtons.OK, MessageBoxIcon.Information);
                                }
                            }
                            else
                            {
                                _updateStatusLabel.Text = applyRes.Error ?? "更新失败";
                                RefreshUpdateControlsStyle();
                                MessageBox.Show(this, applyRes.Error ?? "自动更新失败，请检查工作区状态。", "更新失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }
                        }));
                    }
                }
                catch { }
            });
        }
    }
}
