using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace ChromeAgentBridgeTray
{
    /// <summary>
    /// 本机桥接服务与扩展实时联动状态数据结构。
    /// </summary>
    public sealed class BridgeHealthStatus
    {
        /// <summary>本地端口是否可访问</summary>
        public bool Reachable { get; set; }
        /// <summary>当前 Hub PID（仅已鉴权响应包含）</summary>
        public int Pid { get; set; }
        /// <summary>当前 Hub/Peer 运行模式</summary>
        public string Mode { get; set; }
        /// <summary>浏览器扩展是否已连接</summary>
        public bool ExtensionConnected { get; set; }
        /// <summary>在线的 MCP 客户端数量，老版本只统计 Peer。</summary>
        public int PeerCount { get; set; }
        /// <summary>是否为当前托盘托管拉起的守护子进程</summary>
        public bool ManagedProcessRunning { get; set; }
        /// <summary>扩展当前是否处于暂停接管状态</summary>
        public bool Paused { get; set; }
        /// <summary>当前活跃标签页数量</summary>
        public int TabCount { get; set; }
        /// <summary>当前活跃标签页标题</summary>
        public string ActiveTabTitle { get; set; }
        /// <summary>默认目标浏览器名称</summary>
        public string BrowserName { get; set; }
        /// <summary>在线浏览器实例总数</summary>
        public int BrowserCount { get; set; }
        /// <summary>在线实例的内核列表，用来单独判断所选 Edge 等目标是否就绪。</summary>
        public readonly List<string> BrowserTypes = new List<string>();
    }

    /// <summary>
    /// GitHub 自动更新检测结果数据结构（直接映射 `updater.js` JSON 输出，无多语言重复解析）。
    /// </summary>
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

    /// <summary>
    /// 自动更新执行结果数据结构。
    /// </summary>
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
    /// Node 桥接守护进程、鉴权 HTTP 接口与更新流水线委托管理器。
    /// </summary>
    public sealed class BridgeProcessManager : IDisposable
    {
        private Process _daemonProcess;
        private readonly string _projectRoot;
        private readonly string _serverEntry;
        private readonly string _updaterEntry;
        private readonly string _nodeExe;

        /// <summary>仓库根目录路径</summary>
        public string ProjectRoot { get { return _projectRoot; } }
        /// <summary>给 Agent 和服务使用同一个 Node 运行时，避免 GUI 启动时 PATH 不完整。</summary>
        public string NodeExecutable { get { return _nodeExe; } }
        /// <summary>免安装包带有私有 Node，不依赖 PATH 和源码目录。</summary>
        public bool Portable { get { return File.Exists(Path.Combine(_projectRoot, "runtime", "node.exe")); } }
        /// <summary>扩展目录路径</summary>
        public string ExtensionDir { get { return Path.Combine(_projectRoot, "extension"); } }

        /// <summary>
        /// 初始化进程与桥接管理器
        /// </summary>
        /// <param name="exePath">当前 `.exe` 路径</param>
        /// <param name="preferredNodePath">可选自定义 Node 路径</param>
        public BridgeProcessManager(string exePath, string preferredNodePath = null)
        {
            _projectRoot = ResolveProjectRoot(exePath);
            _serverEntry = Path.Combine(_projectRoot, "mcp-server", "index.js");
            _updaterEntry = Path.Combine(_projectRoot, "mcp-server", "src", "bridge", "updater.js");
            _nodeExe = Portable ? Path.Combine(_projectRoot, "runtime", "node.exe") : ProcessRunner.ResolveNodeExecutable(preferredNodePath);
        }

        private static string ResolveProjectRoot(string exePath)
        {
            string dir = Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory;
            for (int i = 0; i < 4; i++)
            {
                if (File.Exists(Path.Combine(dir, "mcp-server", "index.js")) &&
                    File.Exists(Path.Combine(dir, "extension", "manifest.json")))
                {
                    return dir;
                }
                DirectoryInfo parent = Directory.GetParent(dir);
                if (parent == null) break;
                dir = parent.FullName;
            }
            return Path.GetDirectoryName(exePath) ?? Environment.CurrentDirectory;
        }

        /// <summary>当前由本托盘拉起的守护子进程是否仍在运行</summary>
        public bool IsManagedDaemonRunning
        {
            get
            {
                try
                {
                    return _daemonProcess != null && !_daemonProcess.HasExited;
                }
                catch
                {
                    return false;
                }
            }
        }

        /// <summary>
        /// 启动本地守护进程（若端口已有 Hub 运行则不重复启动）
        /// </summary>
        public void StartDaemon(int port)
        {
            if (IsManagedDaemonRunning) return;
            BridgeHealthStatus existing = QueryHealth(port);
            if (existing.Reachable) return;

            if (!File.Exists(_serverEntry))
            {
                throw new FileNotFoundException("未找到后端入口文件: " + _serverEntry);
            }

            var psi = new ProcessStartInfo
            {
                FileName = _nodeExe,
                Arguments = "\"" + _serverEntry + "\" --daemon",
                WorkingDirectory = Path.Combine(_projectRoot, "mcp-server"),
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            psi.EnvironmentVariables["CHROME_BRIDGE_PORT"] = port.ToString();
            psi.EnvironmentVariables["CAB_MANAGED_BY_TRAY"] = "1";
            _daemonProcess = Process.Start(psi);
        }

        /// <summary>
        /// 注册浏览器 Native Messaging 原生宿主，使 Chrome/Edge/Firefox 扩展免手填密钥自动鉴权连接
        /// </summary>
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
            catch
            {
                // 忽略注册表写入异常
            }
        }

        /// <summary>
        /// 停止托盘托管的守护进程
        /// </summary>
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
            catch
            {
                // 忽略已退出进程清理异常
            }
            finally
            {
                if (_daemonProcess != null)
                {
                    _daemonProcess.Dispose();
                    _daemonProcess = null;
                }
            }
        }

        /// <summary>
        /// 真正执行重启：先停掉托管进程；若端口仍由外部 Hub 占用则通过鉴权 `/shutdown` 接口或 Node PID 干净停止后再重新拉起
        /// </summary>
        public void RestartDaemon(int port)
        {
            StopDaemon();

            BridgeHealthStatus external = QueryHealth(port);
            if (external.Reachable)
            {
                PostLocalJson(port, "/shutdown", "{}", 3000);
                for (int i = 0; i < 20; i++)
                {
                    Thread.Sleep(150);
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
                    catch
                    {
                        // 忽略无权限或已退出的外部进程异常
                    }
                }
            }

            StartDaemon(port);
        }

        public BridgeHealthStatus QueryHealth(int port)
        {
            return QueryEndpoint(port, "/health", 700);
        }

        public BridgeHealthStatus QueryFullStatus(int port)
        {
            return QueryEndpoint(port, "/status", 1200);
        }

        public bool SendControl(int port, string action, Dictionary<string, object> controlParams = null)
        {
            var payload = new Dictionary<string, object> { { "action", action } };
            if (controlParams != null)
            {
                payload["params"] = controlParams;
            }
            string json = new JavaScriptSerializer().Serialize(payload);
            int status;
            PostLocalJson(port, "/control", json, 2500, out status);
            return status == 200;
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
                if (map.TryGetValue("pid", out val) && val != null)
                {
                    int pidVal;
                    if (int.TryParse(val.ToString(), out pidVal)) status.Pid = pidVal;
                }
                if (map.TryGetValue("mode", out val) && val != null) status.Mode = val.ToString();
                if (map.TryGetValue("extensionConnected", out val) && val is bool) status.ExtensionConnected = (bool)val;
                if (map.TryGetValue("paused", out val) && val is bool) status.Paused = (bool)val;
                if ((map.TryGetValue("agentCount", out val) || map.TryGetValue("peerCount", out val)) && val != null)
                {
                    int cnt;
                    if (int.TryParse(val.ToString(), out cnt)) status.PeerCount = cnt;
                }
                if (map.TryGetValue("tabCount", out val) && val != null)
                {
                    int tabs;
                    if (int.TryParse(val.ToString(), out tabs)) status.TabCount = tabs;
                }
                if (map.TryGetValue("activeTab", out val) && val is Dictionary<string, object>)
                {
                    var tabMap = (Dictionary<string, object>)val;
                    object titleObj;
                    if (tabMap.TryGetValue("title", out titleObj) && titleObj != null) status.ActiveTabTitle = titleObj.ToString();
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
            catch
            {
                // 端口不可达回退 offline
            }

            return status;
        }

        /// <summary>
        /// 检测可用更新（在线走 Hub `/update-check`，离线时直接委托 `updater.js --check`，单一真相源无重复逻辑）
        /// </summary>
        public UpdateCheckResult CheckForUpdates(int port, bool force)
        {
            try
            {
                string path = force ? "/update-check?force=1" : "/update-check";
                string raw = GetLocalJson(port, path, 8000);
                if (!string.IsNullOrEmpty(raw))
                {
                    return ParseUpdateCheckJson(raw, true);
                }
            }
            catch
            {
                // Hub 未运行，回退直接调用 updater.js
            }

            string cliArgs = "\"" + _updaterEntry + "\" --check" + (force ? " --force" : string.Empty);
            int code;
            string stderr;
            string stdout = ProcessRunner.RunCommandCapture(_nodeExe, cliArgs, _projectRoot, 15000, out code, out stderr);
            if (!string.IsNullOrEmpty(stdout))
            {
                try
                {
                    return ParseUpdateCheckJson(stdout, false);
                }
                catch
                {
                    // 解析异常继续走统一错误返回
                }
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

        /// <summary>
        /// 执行一键更新并跳过运行中 exe 重编（由 `updater.js` 统一处理 git pull 与构建）
        /// </summary>
        public UpdateApplyResult ApplyUpdate(int port)
        {
            int statusCode;
            string hubRaw = PostLocalJson(port, "/update-apply", "{\"skipExe\":true}", 90000, out statusCode);
            if (!string.IsNullOrEmpty(hubRaw))
            {
                var res = ParseUpdateApplyJson(hubRaw);
                if (res.Ok && res.Updated)
                {
                    RestartDaemon(port);
                }
                return res;
            }

            if (IsManagedDaemonRunning)
            {
                StopDaemon();
            }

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
                try
                {
                    return ParseUpdateApplyJson(stdout);
                }
                catch
                {
                    // 回退错误处理
                }
            }

            return new UpdateApplyResult
            {
                Ok = false,
                Updated = false,
                Error = "自动更新执行失败: " + (string.IsNullOrEmpty(stderr) ? "未知错误" : stderr),
            };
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

        /// <summary>读取当前本机共享鉴权 Token</summary>
        public string ReadLocalBridgeToken()
        {
            return ProcessRunner.LoadLocalBridgeToken();
        }

        /// <summary>获取本机鉴权 Token 存储路径</summary>
        public string GetBridgeTokenPath()
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localAppData, "ChromeAgentBridge", "bridge-token");
        }

        /// <summary>
        /// 等待当前托盘 PID 退出并释放文件锁后，原子替换可执行文件并重新启动
        /// </summary>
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
                currentPid,
                escapedPending,
                escapedTarget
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
            if (!string.IsNullOrEmpty(token))
            {
                req.Headers["Authorization"] = "Bearer " + token;
            }
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var stream = resp.GetResponseStream())
            {
                if (stream == null) return string.Empty;
                using (var reader = new StreamReader(stream, Encoding.UTF8))
                {
                    return reader.ReadToEnd();
                }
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
                if (!string.IsNullOrEmpty(token))
                {
                    req.Headers["Authorization"] = "Bearer " + token;
                }
                byte[] bytes = Encoding.UTF8.GetBytes(bodyJson);
                req.ContentLength = bytes.Length;
                using (var reqStream = req.GetRequestStream())
                {
                    reqStream.Write(bytes, 0, bytes.Length);
                }

                HttpWebResponse resp = null;
                try
                {
                    resp = (HttpWebResponse)req.GetResponse();
                }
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
                        using (var reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            return reader.ReadToEnd();
                        }
                    }
                }
            }
            catch
            {
                return string.Empty;
            }
        }

        /// <summary>读取本地 `package.json` 版本号</summary>
        public string ReadLocalPackageVersion()
        {
            try
            {
                string pkgPath = Path.Combine(_projectRoot, "package.json");
                if (!File.Exists(pkgPath)) return "1.4.1";
                string text = File.ReadAllText(pkgPath, Encoding.UTF8);
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                if (map != null)
                {
                    string ver = GetString(map, "version", "1.4.1");
                    if (!string.IsNullOrEmpty(ver)) return ver;
                }
            }
            catch
            {
                // 忽略异常
            }
            return "1.4.1";
        }

        private static bool GetBool(Dictionary<string, object> map, string key)
        {
            object val;
            return map.TryGetValue(key, out val) && val is bool && (bool)val;
        }

        private static string GetString(Dictionary<string, object> map, string key, string fallback)
        {
            object val;
            if (map.TryGetValue(key, out val) && val != null) return val.ToString();
            return fallback;
        }

        public void Dispose()
        {
            StopDaemon();
        }
    }
}
