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
    /// 本机桥接服务健康状态数据结构。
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
    }

    /// <summary>
    /// Node 桥接守护进程与健康探测管理器。
    ///
    /// 职责说明：
    /// 1. 自动定位仓库根目录、`mcp-server/index.js` 与本机 `node.exe`。
    /// 2. 以无黑框子进程形式启动/重启/停止 `--daemon` 守护模式，不占用多余内存。
    /// 3. 透过 `http://127.0.0.1:<port>/health` 在毫秒级获取真实桥接状态。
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
        public BridgeProcessManager(string exePath)
        {
            _projectRoot = ResolveProjectRoot(exePath);
            _serverEntry = Path.Combine(_projectRoot, "mcp-server", "index.js");
            _nodeExe = ResolveNodeExecutable();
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
        /// 从 PATH 或常见安装位置解析 `node.exe` 可执行路径
        /// </summary>
        private static string ResolveNodeExecutable()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (string segment in pathEnv.Split(';'))
            {
                string trimmed = segment.Trim();
                if (string.IsNullOrEmpty(trimmed)) continue;
                string candidate = Path.Combine(trimmed, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            string[] fallbacks =
            {
                @"D:\04-Dev-Env\Node\node.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
            };
            foreach (string f in fallbacks)
            {
                if (File.Exists(f)) return f;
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
        /// 探测本机 `/health` 接口获取当前桥接状态
        /// </summary>
        /// <param name="port">监听端口</param>
        /// <returns>健康状态对象</returns>
        public BridgeHealthStatus QueryHealth(int port)
        {
            var status = new BridgeHealthStatus
            {
                Reachable = false,
                Mode = "offline",
                ExtensionConnected = false,
                PeerCount = 0,
                ManagedProcessRunning = IsManagedDaemonRunning,
            };

            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/health");
                req.Method = "GET";
                req.Timeout = 450;
                req.ReadWriteTimeout = 450;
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
                        if (map.TryGetValue("peerCount", out val) && val != null)
                        {
                            int cnt;
                            if (int.TryParse(val.ToString(), out cnt)) status.PeerCount = cnt;
                        }
                    }
                }
            }
            catch
            {
                // 端口未监听时返回 offline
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
