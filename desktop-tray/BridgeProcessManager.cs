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
        /// 释放托管子进程资源
        /// </summary>
        public void Dispose()
        {
            StopDaemon();
        }
    }
}
