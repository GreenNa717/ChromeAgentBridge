using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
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
        /// <summary>当前 Hub/Peer 运行模式</summary>
        public string Mode { get; set; }
        /// <summary>Chrome 扩展是否已建立 WebSocket 连接</summary>
        public bool ExtensionConnected { get; set; }
        /// <summary>已连入的 Peer MCP 客户端数量</summary>
        public int PeerCount { get; set; }
        /// <summary>是否为当前托盘进程托管拉起的守护子进程</summary>
        public bool ManagedProcessRunning { get; set; }
        /// <summary>Chrome 扩展当前是否处于暂停接管状态</summary>
        public bool Paused { get; set; }
        /// <summary>当前活跃标签页数量</summary>
        public int TabCount { get; set; }
        /// <summary>当前活跃标签页标题</summary>
        public string ActiveTabTitle { get; set; }
        /// <summary>当前默认目标浏览器名称（如 Google Chrome / Microsoft Edge）</summary>
        public string BrowserName { get; set; }
        /// <summary>当前在线的浏览器实例总数</summary>
        public int BrowserCount { get; set; }
    }

    /// <summary>
    /// GitHub 自动更新检测结果数据结构。
    /// </summary>
    public sealed class UpdateCheckResult
    {
        /// <summary>检测请求是否成功</summary>
        public bool Ok { get; set; }
        /// <summary>是否存在可用新版本或新提交</summary>
        public bool HasUpdate { get; set; }
        /// <summary>本地版本号</summary>
        public string CurrentVersion { get; set; }
        /// <summary>GitHub 远端最新版本号</summary>
        public string LatestVersion { get; set; }
        /// <summary>本地当前 Git 短提交哈希</summary>
        public string CurrentCommit { get; set; }
        /// <summary>GitHub 远端最新短提交哈希</summary>
        public string LatestCommit { get; set; }
        /// <summary>远端最新提交摘要</summary>
        public string LatestMessage { get; set; }
        /// <summary>是否具备本地一键自动拉取重建条件</summary>
        public bool CanAutoUpdate { get; set; }
        /// <summary>是否经由本机 Node Hub 缓存接口完成检测</summary>
        public bool ViaLocalHub { get; set; }
        /// <summary>仓库主页地址</summary>
        public string RepoUrl { get; set; }
        /// <summary>面向界面的状态说明文案</summary>
        public string Reason { get; set; }
        /// <summary>失败时的错误详情</summary>
        public string Error { get; set; }
    }

    /// <summary>
    /// 自动更新执行结果数据结构。
    /// </summary>
    public sealed class UpdateApplyResult
    {
        /// <summary>更新操作是否成功</summary>
        public bool Ok { get; set; }
        /// <summary>是否实际拉取并应用了新内容</summary>
        public bool Updated { get; set; }
        /// <summary>结果提示文案</summary>
        public string Message { get; set; }
        /// <summary>失败错误详情</summary>
        public string Error { get; set; }
    }

    /// <summary>
    /// Node 桥接守护进程、状态查询与扩展联动控制管理器。
    ///
    /// 职责说明：
    /// 1. 自动定位仓库根目录、`mcp-server/index.js` 与本机 `node.exe`。
    /// 2. 以无黑框子进程形式启动/重启/停止 `--daemon` 守护模式，保持极低内存占用。
    /// 3. 透过本地 `/health`、`/status` 和 `/control` 接口实时查询并联动操控扩展。
    /// </summary>
    public sealed class BridgeProcessManager : IDisposable
    {
        private Process _daemonProcess;
        private readonly string _projectRoot;
        private readonly string _serverEntry;
        private readonly string _nodeExe;

        /// <summary>当前识别到的项目根目录路径</summary>
        public string ProjectRoot { get { return _projectRoot; } }
        /// <summary>Chrome 扩展目录路径（供用户加载或快速打开）</summary>
        public string ExtensionDir { get { return Path.Combine(_projectRoot, "extension"); } }

        /// <summary>
        /// 根据可执行文件所在位置向上定位仓库根目录与 Node 路径
        /// </summary>
        /// <param name="exePath">当前 `.exe` 路径</param>
        /// <param name="preferredNodePath">可选的用户自定义 `node.exe` 路径</param>
        public BridgeProcessManager(string exePath, string preferredNodePath = null)
        {
            _projectRoot = ResolveProjectRoot(exePath);
            _serverEntry = Path.Combine(_projectRoot, "mcp-server", "index.js");
            _nodeExe = ResolveNodeExecutable(preferredNodePath);
        }

        /// <summary>
        /// 向上查找同时包含 `mcp-server/index.js` 与 `extension/manifest.json` 的目录
        /// </summary>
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

        /// <summary>
        /// 按用户配置、环境变量 PATH、NVM 及常见安装目录顺序解析 `node.exe` 可执行路径
        /// </summary>
        /// <param name="preferredNodePath">可选用户配置的 Node 路径</param>
        private static string ResolveNodeExecutable(string preferredNodePath)
        {
            if (!string.IsNullOrWhiteSpace(preferredNodePath) && File.Exists(preferredNodePath))
            {
                return preferredNodePath;
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (string segment in pathEnv.Split(';'))
            {
                string trimmed = segment.Trim();
                if (string.IsNullOrEmpty(trimmed)) continue;
                string candidate = Path.Combine(trimmed, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }

            string nvmSymlink = Environment.GetEnvironmentVariable("NVM_SYMLINK") ?? string.Empty;
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string[] fallbacks =
            {
                string.IsNullOrEmpty(nvmSymlink) ? string.Empty : Path.Combine(nvmSymlink, "node.exe"),
                Path.Combine(localAppData, "Programs", "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe"),
                @"D:\04-Dev-Env\Node\node.exe",
            };
            foreach (string f in fallbacks)
            {
                if (!string.IsNullOrEmpty(f) && File.Exists(f)) return f;
            }
            return "node";
        }

        /// <summary>
        /// 判断当前由本管理器拉起的守护子进程是否仍在运行
        /// </summary>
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
        /// 启动本地守护进程（若对应端口上已有 Hub 运行则跳过重复启动）
        /// </summary>
        /// <param name="port">监听端口</param>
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

            _daemonProcess = Process.Start(psi);
        }

        /// <summary>
        /// 停止由当前托盘程序启动的守护子进程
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
                // 忽略进程已退出的清理异常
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
        /// 重启由当前托盘程序管理的守护进程
        /// </summary>
        /// <param name="port">监听端口</param>
        public void RestartDaemon(int port)
        {
            StopDaemon();
            StartDaemon(port);
        }

        /// <summary>
        /// 探测本机 `/health` 接口获取基础连通性（极低开销，用于周期轮询）
        /// </summary>
        /// <param name="port">监听端口</param>
        /// <returns>健康状态对象</returns>
        public BridgeHealthStatus QueryHealth(int port)
        {
            return QueryEndpoint(port, "/health", 450);
        }

        /// <summary>
        /// 探测本机 `/status` 接口获取扩展暂停状态、标签页数量与当前活跃网页标题
        /// </summary>
        /// <param name="port">监听端口</param>
        /// <returns>完整状态对象</returns>
        public BridgeHealthStatus QueryFullStatus(int port)
        {
            return QueryEndpoint(port, "/status", 1200);
        }

        /// <summary>
        /// 向本地 Hub 发送扩展联动控制指令（如 `toggle_pause`、`set_theme`）
        /// </summary>
        /// <param name="port">监听端口</param>
        /// <param name="action">控制动作名</param>
        /// <param name="extraParams">附加参数字典</param>
        /// <returns>是否执行成功</returns>
        public bool SendControl(int port, string action, Dictionary<string, object> extraParams = null)
        {
            try
            {
                var payload = new Dictionary<string, object>
                {
                    { "action", action },
                    { "params", extraParams ?? new Dictionary<string, object>() },
                };
                var serializer = new JavaScriptSerializer();
                byte[] bytes = Encoding.UTF8.GetBytes(serializer.Serialize(payload));

                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/control");
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = bytes.Length;
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                req.Proxy = null;

                using (Stream reqStream = req.GetRequestStream())
                {
                    reqStream.Write(bytes, 0, bytes.Length);
                }
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>
        /// 请求本地 GET 状态端点并解析为 `BridgeHealthStatus`
        /// </summary>
        private BridgeHealthStatus QueryEndpoint(int port, string path, int timeoutMs)
        {
            var status = new BridgeHealthStatus
            {
                Reachable = false,
                Mode = "offline",
                ExtensionConnected = false,
                PeerCount = 0,
                ManagedProcessRunning = IsManagedDaemonRunning,
                Paused = false,
                TabCount = 0,
                ActiveTabTitle = string.Empty,
                BrowserName = "浏览器",
                BrowserCount = 0,
            };

            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;

                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var stream = resp.GetResponseStream())
                {
                    if (stream == null) return status;
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        string json = reader.ReadToEnd();
                        var serializer = new JavaScriptSerializer();
                        var map = serializer.Deserialize<Dictionary<string, object>>(json);
                        if (map == null) return status;

                        status.Reachable = true;
                        object val;
                        if (map.TryGetValue("mode", out val) && val != null)
                        {
                            status.Mode = val.ToString();
                        }
                        if (map.TryGetValue("extensionConnected", out val) && val is bool)
                        {
                            status.ExtensionConnected = (bool)val;
                        }
                        if (map.TryGetValue("paused", out val) && val is bool)
                        {
                            status.Paused = (bool)val;
                        }
                        if (map.TryGetValue("peerCount", out val) && val != null)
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
                            if (tabMap.TryGetValue("title", out titleObj) && titleObj != null)
                            {
                                status.ActiveTabTitle = titleObj.ToString();
                            }
                        }
                        if (map.TryGetValue("browserName", out val) && val != null)
                        {
                            string bn = val.ToString().Trim();
                            if (!string.IsNullOrEmpty(bn)) status.BrowserName = bn;
                        }
                        if (map.TryGetValue("browsers", out val) && val is System.Collections.ICollection)
                        {
                            status.BrowserCount = ((System.Collections.ICollection)val).Count;
                        }
                        else if (status.ExtensionConnected)
                        {
                            status.BrowserCount = 1;
                        }
                    }
                }
            }
            catch
            {
                // 端口未监听或超时时回退 offline
            }

            return status;
        }

        /// <summary>
        /// 检测是否存在可用更新（优先查询本机 Hub `/update-check` 接口，离线时回退直连 GitHub API）
        /// </summary>
        /// <param name="port">本地桥接端口</param>
        /// <param name="force">是否忽略缓存强制联网检测</param>
        /// <returns>标准化检测结果</returns>
        public UpdateCheckResult CheckForUpdates(int port, bool force)
        {
            var localHubResult = TryCheckUpdateFromLocalHub(port, force);
            if (localHubResult != null)
            {
                return localHubResult;
            }
            return CheckUpdateDirectFromGitHub();
        }

        /// <summary>
        /// 尝试通过本机 Hub `/update-check` 查询缓存化的 GitHub 更新状态
        /// </summary>
        private UpdateCheckResult TryCheckUpdateFromLocalHub(int port, bool force)
        {
            try
            {
                string path = force ? "/update-check?force=1" : "/update-check";
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = "GET";
                req.Timeout = 8000;
                req.ReadWriteTimeout = 8000;
                req.Proxy = null;

                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var stream = resp.GetResponseStream())
                {
                    if (stream == null) return null;
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        string json = reader.ReadToEnd();
                        var serializer = new JavaScriptSerializer();
                        var map = serializer.Deserialize<Dictionary<string, object>>(json);
                        if (map == null) return null;

                        return new UpdateCheckResult
                        {
                            Ok = GetBool(map, "ok"),
                            HasUpdate = GetBool(map, "hasUpdate"),
                            CurrentVersion = GetString(map, "currentVersion", ReadLocalPackageVersion()),
                            LatestVersion = GetString(map, "latestVersion", ReadLocalPackageVersion()),
                            CurrentCommit = GetString(map, "currentCommit", string.Empty),
                            LatestCommit = GetString(map, "latestCommit", string.Empty),
                            LatestMessage = GetString(map, "latestMessage", string.Empty),
                            CanAutoUpdate = GetBool(map, "canAutoUpdate"),
                            ViaLocalHub = true,
                            RepoUrl = GetString(map, "repoUrl", "https://github.com/GreenNa717/ChromeAgentBridge"),
                            Reason = GetString(map, "reason", "检测完成"),
                            Error = GetString(map, "error", string.Empty),
                        };
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        /// <summary>
        /// 在本机守护未运行的情况下，直接比对本地 Git/package.json 与 GitHub 远端最新提交
        /// </summary>
        private UpdateCheckResult CheckUpdateDirectFromGitHub()
        {
            string localVer = ReadLocalPackageVersion();
            string currentCommitFull = RunProcessCapture("git", "rev-parse HEAD", 4000);
            string currentCommitShort = currentCommitFull.Length >= 7 ? currentCommitFull.Substring(0, 7) : currentCommitFull;
            bool isGitRepo = !string.IsNullOrEmpty(currentCommitFull);
            bool dirty = isGitRepo && !string.IsNullOrEmpty(RunProcessCapture("git", "status --porcelain", 4000));

            try
            {
                ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072;
                var serializer = new JavaScriptSerializer();

                string commitJson = HttpGetText("https://api.github.com/repos/GreenNa717/ChromeAgentBridge/commits/main", 6500);
                var commitMap = serializer.Deserialize<Dictionary<string, object>>(commitJson);
                string latestCommitFull = commitMap != null ? GetString(commitMap, "sha", string.Empty) : string.Empty;
                string latestCommitShort = latestCommitFull.Length >= 7 ? latestCommitFull.Substring(0, 7) : latestCommitFull;

                string latestMessage = string.Empty;
                object commitObj;
                if (commitMap != null && commitMap.TryGetValue("commit", out commitObj) && commitObj is Dictionary<string, object>)
                {
                    latestMessage = GetString((Dictionary<string, object>)commitObj, "message", string.Empty);
                    int nl = latestMessage.IndexOfAny(new char[] { '\r', '\n' });
                    if (nl >= 0) latestMessage = latestMessage.Substring(0, nl).Trim();
                }

                string latestVer = localVer;
                try
                {
                    string pkgJson = HttpGetText("https://raw.githubusercontent.com/GreenNa717/ChromeAgentBridge/main/package.json", 6500);
                    var pkgMap = serializer.Deserialize<Dictionary<string, object>>(pkgJson);
                    if (pkgMap != null)
                    {
                        string parsedVer = GetString(pkgMap, "version", localVer);
                        if (!string.IsNullOrEmpty(parsedVer)) latestVer = parsedVer;
                    }
                }
                catch
                {
                    // 忽略 raw 读取失败，回退按 commit 比较
                }

                bool versionHigher = CompareSemver(latestVer, localVer) > 0;
                bool hasUpdate = false;
                string reason;

                if (versionHigher)
                {
                    hasUpdate = true;
                    reason = string.Format("发现新版本 v{0}（当前 v{1}）", latestVer, localVer);
                }
                else if (isGitRepo && !string.IsNullOrEmpty(latestCommitFull) && !string.Equals(latestCommitFull, currentCommitFull, StringComparison.OrdinalIgnoreCase))
                {
                    int exitCode;
                    RunProcessCaptureWithExit("git", "merge-base --is-ancestor " + latestCommitFull + " HEAD", 4000, out exitCode);
                    if (exitCode == 0)
                    {
                        hasUpdate = false;
                        reason = string.Format("本地提交领先远端（v{0} · {1}）", localVer, currentCommitShort);
                    }
                    else
                    {
                        hasUpdate = true;
                        reason = string.IsNullOrEmpty(latestMessage)
                            ? string.Format("发现新提交 {0}", latestCommitShort)
                            : string.Format("发现新提交 {0}：{1}", latestCommitShort, latestMessage);
                    }
                }
                else
                {
                    reason = string.IsNullOrEmpty(currentCommitShort)
                        ? string.Format("已是最新版本 (v{0})", localVer)
                        : string.Format("已是最新版本 (v{0} · {1})", localVer, currentCommitShort);
                }

                return new UpdateCheckResult
                {
                    Ok = true,
                    HasUpdate = hasUpdate,
                    CurrentVersion = localVer,
                    LatestVersion = latestVer,
                    CurrentCommit = currentCommitShort,
                    LatestCommit = latestCommitShort,
                    LatestMessage = latestMessage,
                    CanAutoUpdate = isGitRepo && !dirty,
                    ViaLocalHub = false,
                    RepoUrl = "https://github.com/GreenNa717/ChromeAgentBridge",
                    Reason = reason,
                    Error = string.Empty,
                };
            }
            catch (Exception ex)
            {
                return new UpdateCheckResult
                {
                    Ok = false,
                    HasUpdate = false,
                    CurrentVersion = localVer,
                    LatestVersion = localVer,
                    CurrentCommit = currentCommitShort,
                    LatestCommit = string.Empty,
                    LatestMessage = string.Empty,
                    CanAutoUpdate = isGitRepo && !dirty,
                    ViaLocalHub = false,
                    RepoUrl = "https://github.com/GreenNa717/ChromeAgentBridge",
                    Reason = "检查更新失败: " + ex.Message,
                    Error = ex.Message,
                };
            }
        }

        /// <summary>
        /// 触发执行一键更新（优先委托本机 Hub `/update-apply`，离线时在本地仓库执行 `git pull --ff-only` 与构建）
        /// </summary>
        /// <param name="port">本地桥接端口</param>
        /// <returns>更新执行结果</returns>
        public UpdateApplyResult ApplyUpdate(int port)
        {
            UpdateApplyResult hubResult = TryApplyUpdateViaLocalHub(port);
            if (hubResult != null)
            {
                if (hubResult.Ok && hubResult.Updated && IsManagedDaemonRunning)
                {
                    RestartDaemon(port);
                }
                return hubResult;
            }

            if (IsManagedDaemonRunning)
            {
                StopDaemon();
            }

            int pullExit;
            string gitArgs = string.IsNullOrEmpty(Environment.GetEnvironmentVariable("GIT_SSL_CAINFO"))
                ? "pull --ff-only origin main"
                : "-c http.sslBackend=openssl pull --ff-only origin main";
            string pullOut = RunProcessCaptureWithExit("git", gitArgs, 45000, out pullExit);
            if (pullExit != 0)
            {
                return new UpdateApplyResult
                {
                    Ok = false,
                    Updated = false,
                    Error = "Git 拉取更新失败: " + pullOut,
                };
            }

            string buildScript = Path.Combine(_projectRoot, "scripts", "build.mjs");
            int buildExit;
            string buildOut = RunProcessCaptureWithExit(_nodeExe, "\"" + buildScript + "\"", 60000, out buildExit);
            if (buildExit != 0)
            {
                return new UpdateApplyResult
                {
                    Ok = false,
                    Updated = false,
                    Error = "代码已拉取，但本地构建失败: " + buildOut,
                };
            }

            string ver = ReadLocalPackageVersion();
            return new UpdateApplyResult
            {
                Ok = true,
                Updated = true,
                Message = string.Format("已更新到 v{0} 并完成重建。", ver),
                Error = string.Empty,
            };
        }

        /// <summary>
        /// 尝试委托运行中的本机 Hub `/update-apply` 执行更新与重构
        /// </summary>
        private UpdateApplyResult TryApplyUpdateViaLocalHub(int port)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/update-apply");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = 90000;
                req.ReadWriteTimeout = 90000;
                req.Proxy = null;
                byte[] bytes = Encoding.UTF8.GetBytes("{}");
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
                    if (resp == null) return null;
                }

                using (resp)
                using (var stream = resp.GetResponseStream())
                {
                    if (stream == null) return null;
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        string json = reader.ReadToEnd();
                        var serializer = new JavaScriptSerializer();
                        var map = serializer.Deserialize<Dictionary<string, object>>(json);
                        if (map == null) return null;
                        return new UpdateApplyResult
                        {
                            Ok = GetBool(map, "ok"),
                            Updated = GetBool(map, "updated"),
                            Message = GetString(map, "message", string.Empty),
                            Error = GetString(map, "error", string.Empty),
                        };
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        /// <summary>
        /// 读取本地 `package.json` 中的语义版本号
        /// </summary>
        public string ReadLocalPackageVersion()
        {
            try
            {
                string pkgPath = Path.Combine(_projectRoot, "package.json");
                if (!File.Exists(pkgPath)) return "1.3.0";
                string text = File.ReadAllText(pkgPath, Encoding.UTF8);
                var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                if (map != null)
                {
                    string ver = GetString(map, "version", "1.3.0");
                    if (!string.IsNullOrEmpty(ver)) return ver;
                }
            }
            catch
            {
                // 忽略读取异常
            }
            return "1.3.0";
        }

        /// <summary>
        /// 发起带 User-Agent 的 HTTPS GET 文本请求
        /// </summary>
        private static string HttpGetText(string url, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.UserAgent = "ChromeAgentBridge-Tray";
            req.Accept = "application/vnd.github+json";
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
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

        /// <summary>
        /// 静默执行短命令并返回标准输出文本
        /// </summary>
        private string RunProcessCapture(string fileName, string args, int timeoutMs)
        {
            int code;
            string output = RunProcessCaptureWithExit(fileName, args, timeoutMs, out code);
            return code == 0 ? output : string.Empty;
        }

        /// <summary>
        /// 静默执行外部命令并返回输出与退出码
        /// </summary>
        private string RunProcessCaptureWithExit(string fileName, string args, int timeoutMs, out int exitCode)
        {
            exitCode = -1;
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = fileName,
                    Arguments = args,
                    WorkingDirectory = _projectRoot,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8,
                };
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return string.Empty;
                    string stdout = proc.StandardOutput.ReadToEnd();
                    string stderr = proc.StandardError.ReadToEnd();
                    proc.WaitForExit(timeoutMs);
                    exitCode = proc.HasExited ? proc.ExitCode : -1;
                    string combined = string.IsNullOrEmpty(stdout) ? stderr : stdout;
                    return (combined ?? string.Empty).Trim();
                }
            }
            catch (Exception ex)
            {
                return ex.Message;
            }
        }

        /// <summary>
        /// 比较两个三段式语义版本号大小
        /// </summary>
        private static int CompareSemver(string a, string b)
        {
            string[] pa = (a ?? "0.0.0").TrimStart('v', 'V').Split('.');
            string[] pb = (b ?? "0.0.0").TrimStart('v', 'V').Split('.');
            int len = Math.Max(Math.Max(pa.Length, pb.Length), 3);
            for (int i = 0; i < len; i++)
            {
                int va = 0;
                int vb = 0;
                if (i < pa.Length) int.TryParse(pa[i], out va);
                if (i < pb.Length) int.TryParse(pb[i], out vb);
                if (va > vb) return 1;
                if (va < vb) return -1;
            }
            return 0;
        }

        private static bool GetBool(Dictionary<string, object> map, string key)
        {
            object val;
            return map.TryGetValue(key, out val) && val is bool && (bool)val;
        }

        private static string GetString(Dictionary<string, object> map, string key, string fallback)
        {
            object val;
            if (map.TryGetValue(key, out val) && val != null)
            {
                return val.ToString();
            }
            return fallback;
        }

        /// <summary>
        /// 释放托管子进程资源
        /// </summary>
        public void Dispose()
        {
            StopDaemon();
        }
    }
}
