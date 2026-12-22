using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>本机桥接服务与浏览器扩展实时健康状态数据模型。</summary>
    public sealed class BridgeHealthStatus
    {
        public bool Reachable { get; set; }
        public int Pid { get; set; }
        public string Mode { get; set; }
        public bool ExtensionConnected { get; set; }
        public int PeerCount { get; set; }
        public bool ManagedProcessRunning { get; set; }
        public bool Paused { get; set; }
        public int TabCount { get; set; }
        public string ActiveTabTitle { get; set; }
        public string BrowserName { get; set; }
        public int BrowserCount { get; set; }
        public readonly List<string> BrowserTypes = new List<string>();
    }

    /// <summary>GitHub 更新检测结果模型。</summary>
    public sealed class UpdateCheckResult
    {
        public bool Ok { get; set; }
        public bool HasUpdate { get; set; }
        public string CurrentVersion { get; set; }
        public string LatestVersion { get; set; }
        public string CurrentCommit { get; set; }
        public string LatestCommit { get; set; }
        public string LatestMessage { get; set; }
        public bool CanAutoUpdate { get; set; }
        public bool ViaLocalHub { get; set; }
        public string RepoUrl { get; set; }
        public string Reason { get; set; }
        public string Error { get; set; }
    }

    /// <summary>自动更新执行结果模型。</summary>
    public sealed class UpdateApplyResult
    {
        public bool Ok { get; set; }
        public bool Updated { get; set; }
        public bool ExePendingRestart { get; set; }
        public string ExePendingPath { get; set; }
        public string Message { get; set; }
        public string Error { get; set; }
    }

    /// <summary>
    /// 后端守护进程、本地 HTTP 联动接口、SQLite 设置同步与更新委托管理器。
    /// </summary>
    public sealed class BridgeProcessManager : IDisposable
    {
        private Process _daemonProcess;
        private readonly string _projectRoot;
        private readonly string _serverEntry;
        private readonly string _updaterEntry;
        private readonly string _nodeExe;

        public string ProjectRoot { get { return _projectRoot; } }
        public string NodeExecutable { get { return _nodeExe; } }
        public bool Portable { get { return File.Exists(Path.Combine(_projectRoot, "runtime", "node.exe")); } }
        public string ExtensionDir { get { return Path.Combine(_projectRoot, "frontend", "extension"); } }

        /// <summary>初始化桥接进程管理器并定位项目根目录与 Node 运行时。</summary>
        public BridgeProcessManager(string exePath, string preferredNodePath = null)
        {
            _projectRoot = ResolveProjectRoot(exePath);
            _serverEntry = Path.Combine(_projectRoot, "backend", "index.js");
            _updaterEntry = Path.Combine(_projectRoot, "backend", "src", "core", "updater.js");
            _nodeExe = Portable
                ? Path.Combine(_projectRoot, "runtime", "node.exe")
                : ProcessRunner.ResolveNodeExecutable(preferredNodePath);
        }

        private static string ResolveProjectRoot(string exePath)
        {
            string dir = Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory;
            for (int i = 0; i < 4; i++)
            {
                if (File.Exists(Path.Combine(dir, "backend", "index.js")) &&
                    File.Exists(Path.Combine(dir, "frontend", "extension", "manifest.json")))
                {
                    return dir;
                }
                DirectoryInfo parent = Directory.GetParent(dir);
                if (parent == null) break;
                dir = parent.FullName;
            }
            return Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory;
        }

        /// <summary>托管的守护子进程当前是否在运行。</summary>
        public bool IsManagedDaemonRunning
        {
            get
            {
                try { return _daemonProcess != null && !_daemonProcess.HasExited; }
                catch { return false; }
            }
        }

        /// <summary>启动本地守护服务（若目标端口已有服务运行则跳过）。</summary>
        public void StartDaemon(int port)
        {
            if (IsManagedDaemonRunning) return;
            if (QueryHealth(port).Reachable) return;
            if (!File.Exists(_serverEntry)) throw new FileNotFoundException("未找到后端入口文件: " + _serverEntry);

            var psi = new ProcessStartInfo
            {
                FileName = _nodeExe,
                Arguments = "\"" + _serverEntry + "\" --daemon",
                WorkingDirectory = Path.Combine(_projectRoot, "backend"),
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            psi.EnvironmentVariables["BROWSER_BRIDGE_PORT"] = port.ToString();
            psi.EnvironmentVariables["BAB_MANAGED_BY_TRAY"] = "1";
            _daemonProcess = Process.Start(psi);
        }

        /// <summary>刷新浏览器 Native Messaging 注册表项（同时清理旧版注册项）。</summary>
        public void EnsureNativeMessagingRegistered()
        {
            if (!File.Exists(_serverEntry)) return;
            try
            {
                int code;
                string stderr;
                ProcessRunner.RunCommandCapture(
                    _nodeExe,
                    "\"" + _serverEntry + "\" --register-native-host",
                    _projectRoot,
                    5000,
                    out code,
                    out stderr
                );
            }
            catch { }
        }

        /// <summary>停止由桌面端拉起的托管守护进程。</summary>
        public void StopDaemon()
        {
            try
            {
                if (_daemonProcess != null && !_daemonProcess.HasExited)
                {
                    _daemonProcess.Kill();
                    _daemonProcess.WaitForExit(1500);
                }
            }
            catch { }
            finally
            {
                if (_daemonProcess != null)
                {
                    _daemonProcess.Dispose();
                    _daemonProcess = null;
                }
            }
        }

        /// <summary>干净重启本地桥接服务（支持向外部独立 Hub 发送鉴权 `/shutdown`）。</summary>
        public void RestartDaemon(int port)
        {
            StopDaemon();
            BridgeHealthStatus external = QueryHealth(port);
            if (external.Reachable)
            {
                PostLocalJson(port, "/shutdown", "{}", 3000);
                for (int i = 0; i < 20; i++)
                {
                    Thread.Sleep(120);
                    if (!QueryHealth(port).Reachable) break;
                }
                if (QueryHealth(port).Reachable && external.Pid > 0)
                {
                    try
                    {
                        var proc = Process.GetProcessById(external.Pid);
                        if (proc != null && !proc.HasExited &&
                            proc.ProcessName.IndexOf("node", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            proc.Kill();
                            proc.WaitForExit(1500);
                        }
                    }
                    catch { }
                }
            }
            StartDaemon(port);
        }

        public BridgeHealthStatus QueryHealth(int port) { return QueryEndpoint(port, "/health", 700); }
        public BridgeHealthStatus QueryFullStatus(int port) { return QueryEndpoint(port, "/status", 1200); }

        /// <summary>向本地 Hub 发送扩展控制指令。</summary>
        public bool SendControl(int port, string action, Dictionary<string, object> controlParams = null)
        {
            var payload = new Dictionary<string, object> { { "action", action } };
            if (controlParams != null) payload["params"] = controlParams;
            int status;
            PostLocalJson(port, "/control", new JavaScriptSerializer().Serialize(payload), 2500, out status);
            return status == 200;
        }

        /// <summary>将桌面端修改的配置同步写入后端 SQLite 数据库。</summary>
        public void SyncSettingsToDatabase(int port, DesktopConfig cfg)
        {
            var payload = new Dictionary<string, object>
            {
                { "port", cfg.Port },
                { "themeId", cfg.Theme },
                { "accent", cfg.Accent },
                { "fontScale", cfg.FontScale },
                { "density", cfg.Density },
                { "autoStartDaemon", cfg.AutoStartDaemon },
                { "autoUpdate", cfg.AutoUpdate },
                { "shortcutRegistered", cfg.ShortcutRegistered },
                { "nodePath", cfg.NodePath ?? string.Empty },
            };
            int ignored;
            PostLocalJson(port, "/settings", new JavaScriptSerializer().Serialize(payload), 2000, out ignored);
        }

        private BridgeHealthStatus QueryEndpoint(int port, string path, int timeoutMs)
        {
            var status = new BridgeHealthStatus
            {
                Reachable = false,
                Mode = "offline",
                BrowserName = "浏览器",
                ActiveTabTitle = string.Empty,
                ManagedProcessRunning = IsManagedDaemonRunning,
            };
            try
            {
                string raw = GetLocalJson(port, path, timeoutMs);
                if (string.IsNullOrEmpty(raw)) return status;
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(raw);
                if (map == null || !map.ContainsKey("mode") || !map.ContainsKey("ok")) return status;

                status.Reachable = true;
                object val;
                if (map.TryGetValue("pid", out val) && val != null) { int p; if (int.TryParse(val.ToString(), out p)) status.Pid = p; }
                if (map.TryGetValue("mode", out val) && val != null) status.Mode = val.ToString();
                if (map.TryGetValue("extensionConnected", out val) && val is bool) status.ExtensionConnected = (bool)val;
                if (map.TryGetValue("paused", out val) && val is bool) status.Paused = (bool)val;
                if ((map.TryGetValue("agentCount", out val) || map.TryGetValue("peerCount", out val)) && val != null)
                {
                    int cnt;
                    if (int.TryParse(val.ToString(), out cnt)) status.PeerCount = cnt;
                }
                if (map.TryGetValue("tabCount", out val) && val != null) { int t; if (int.TryParse(val.ToString(), out t)) status.TabCount = t; }
                if (map.TryGetValue("activeTab", out val) && val is Dictionary<string, object>)
                {
                    object titleObj;
                    if (((Dictionary<string, object>)val).TryGetValue("title", out titleObj) && titleObj != null)
                        status.ActiveTabTitle = titleObj.ToString();
                }
                if (map.TryGetValue("browserName", out val) && val != null)
                {
                    string bn = val.ToString().Trim();
                    if (!string.IsNullOrEmpty(bn)) status.BrowserName = bn;
                }
                if (map.TryGetValue("browsers", out val) && val is System.Collections.ICollection)
                {
                    status.BrowserCount = ((System.Collections.ICollection)val).Count;
                    foreach (object item in (System.Collections.ICollection)val)
                    {
                        var entry = item as Dictionary<string, object>;
                        if (entry != null) status.BrowserTypes.Add(GetString(entry, "browser", ""));
                    }
                }
                else if (status.ExtensionConnected)
                {
                    status.BrowserCount = 1;
                }
            }
            catch { }
            return status;
        }

        /// <summary>检测 GitHub 更新（在线走本地 Hub，离线委托 `updater.js`）。</summary>
        public UpdateCheckResult CheckForUpdates(int port, bool force)
        {
            try
            {
                string raw = GetLocalJson(port, force ? "/update-check?force=1" : "/update-check", 8000);
                if (!string.IsNullOrEmpty(raw)) return ParseUpdateCheckJson(raw, true);
            }
            catch { }

            int code;
            string stderr;
            string stdout = ProcessRunner.RunCommandCapture(
                _nodeExe,
                "\"" + _updaterEntry + "\" --check" + (force ? " --force" : string.Empty),
                _projectRoot,
                15000,
                out code,
                out stderr
            );
            if (!string.IsNullOrEmpty(stdout))
            {
                try { return ParseUpdateCheckJson(stdout, false); } catch { }
            }

            return new UpdateCheckResult
            {
                Ok = false,
                HasUpdate = false,
                CurrentVersion = ReadLocalPackageVersion(),
                LatestVersion = ReadLocalPackageVersion(),
                RepoUrl = "https://github.com/GreenNa717/ChromeAgentBridge",
                Reason = "检查更新失败: " + (string.IsNullOrEmpty(stderr) ? "无法调用更新检查脚本" : stderr),
                Error = stderr,
            };
        }

        /// <summary>执行一键拉取重建并自动重启守护服务。</summary>
        public UpdateApplyResult ApplyUpdate(int port)
        {
            int statusCode;
            string hubRaw = PostLocalJson(port, "/update-apply", "{\"skipExe\":true}", 90000, out statusCode);
            if (!string.IsNullOrEmpty(hubRaw))
            {
                var res = ParseUpdateApplyJson(hubRaw);
                if (res.Ok && res.Updated) RestartDaemon(port);
                return res;
            }

            if (IsManagedDaemonRunning) StopDaemon();
            int code;
            string stderr;
            string stdout = ProcessRunner.RunCommandCapture(
                _nodeExe,
                "\"" + _updaterEntry + "\" --apply --skip-exe",
                _projectRoot,
                90000,
                out code,
                out stderr
            );
            if (!string.IsNullOrEmpty(stdout))
            {
                try { return ParseUpdateApplyJson(stdout); } catch { }
            }
            return new UpdateApplyResult { Ok = false, Updated = false, Error = "自动更新执行失败: " + stderr };
        }

        private UpdateCheckResult ParseUpdateCheckJson(string json, bool viaLocalHub)
        {
            var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            if (map == null) return new UpdateCheckResult { Ok = false, Reason = "响应为空" };
            string ver = ReadLocalPackageVersion();
            return new UpdateCheckResult
            {
                Ok = GetBool(map, "ok"),
                HasUpdate = GetBool(map, "hasUpdate"),
                CurrentVersion = GetString(map, "currentVersion", ver),
                LatestVersion = GetString(map, "latestVersion", ver),
                CurrentCommit = GetString(map, "currentCommit", string.Empty),
                LatestCommit = GetString(map, "latestCommit", string.Empty),
                LatestMessage = GetString(map, "latestMessage", string.Empty),
                CanAutoUpdate = GetBool(map, "canAutoUpdate"),
                ViaLocalHub = viaLocalHub,
                RepoUrl = GetString(map, "repoUrl", "https://github.com/GreenNa717/ChromeAgentBridge"),
                Reason = GetString(map, "reason", "检测完成"),
                Error = GetString(map, "error", string.Empty),
            };
        }

        private static UpdateApplyResult ParseUpdateApplyJson(string json)
        {
            var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(json);
            if (map == null) return new UpdateApplyResult { Ok = false, Error = "响应格式异常" };
            return new UpdateApplyResult
            {
                Ok = GetBool(map, "ok"),
                Updated = GetBool(map, "updated"),
                ExePendingRestart = GetBool(map, "exePendingRestart"),
                ExePendingPath = GetString(map, "exePendingPath", string.Empty),
                Message = GetString(map, "message", string.Empty),
                Error = GetString(map, "error", string.Empty),
            };
        }

        public string ReadLocalBridgeToken() { return ProcessRunner.LoadLocalBridgeToken(); }

        /// <summary>等待当前进程退出后替换 pending 镜像并自动拉起新版桌面客户端。</summary>
        public void ScheduleSelfExeSwapAndRestart(string pendingExePath, string currentExePath)
        {
            if (string.IsNullOrEmpty(pendingExePath) || !File.Exists(pendingExePath)) return;
            int currentPid = Process.GetCurrentProcess().Id;
            string escapedPending = pendingExePath.Replace("'", "''");
            string escapedTarget = currentExePath.Replace("'", "''");
            string psScript = string.Format(
                "Wait-Process -Id {0} -Timeout 12 -ErrorAction SilentlyContinue; " +
                "for ($i = 0; $i -lt 10; $i++) {{ try {{ Move-Item -LiteralPath '{1}' -Destination '{2}' -Force; break }} catch {{ Start-Sleep -Milliseconds 200 }} }}; " +
                "& '{2}' --register-shortcut; Start-Process -FilePath '{2}'",
                currentPid, escapedPending, escapedTarget
            );
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(psScript));
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand " + encoded,
                WorkingDirectory = _projectRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            });
        }

        private static string GetLocalJson(int port, string path, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
            req.Method = "GET";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.Proxy = null;
            string token = ProcessRunner.LoadLocalBridgeToken();
            if (!string.IsNullOrEmpty(token)) req.Headers["Authorization"] = "Bearer " + token;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var stream = resp.GetResponseStream())
            {
                if (stream == null) return string.Empty;
                using (var reader = new StreamReader(stream, Encoding.UTF8)) return reader.ReadToEnd();
            }
        }

        private static string PostLocalJson(int port, string path, string bodyJson, int timeoutMs)
        {
            int ignored;
            return PostLocalJson(port, path, bodyJson, timeoutMs, out ignored);
        }

        private static string PostLocalJson(int port, string path, string bodyJson, int timeoutMs, out int statusCode)
        {
            statusCode = 0;
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                string token = ProcessRunner.LoadLocalBridgeToken();
                if (!string.IsNullOrEmpty(token)) req.Headers["Authorization"] = "Bearer " + token;
                byte[] bytes = Encoding.UTF8.GetBytes(bodyJson);
                req.ContentLength = bytes.Length;
                using (var reqStream = req.GetRequestStream()) reqStream.Write(bytes, 0, bytes.Length);

                HttpWebResponse resp = null;
                try { resp = (HttpWebResponse)req.GetResponse(); }
                catch (WebException wex)
                {
                    resp = wex.Response as HttpWebResponse;
                    if (resp == null) return string.Empty;
                }
                using (resp)
                {
                    statusCode = (int)resp.StatusCode;
                    using (var stream = resp.GetResponseStream())
                    {
                        if (stream == null) return string.Empty;
                        using (var reader = new StreamReader(stream, Encoding.UTF8)) return reader.ReadToEnd();
                    }
                }
            }
            catch { return string.Empty; }
        }

        public string ReadLocalPackageVersion()
        {
            try
            {
                string pkgPath = Path.Combine(_projectRoot, "package.json");
                if (!File.Exists(pkgPath)) return "2.0.0";
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(pkgPath, Encoding.UTF8));
                if (map != null)
                {
                    string ver = GetString(map, "version", "2.0.0");
                    if (!string.IsNullOrEmpty(ver)) return ver;
                }
            }
            catch { }
            return "2.0.0";
        }

        private static bool GetBool(Dictionary<string, object> map, string key)
        {
            object val;
            return map.TryGetValue(key, out val) && val is bool && (bool)val;
        }

        private static string GetString(Dictionary<string, object> map, string key, string fallback)
        {
            object val;
            return map.TryGetValue(key, out val) && val != null ? val.ToString() : fallback;
        }

        public void Dispose() { StopDaemon(); }
    }
}
