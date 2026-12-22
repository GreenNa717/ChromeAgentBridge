using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// 外部子进程无死锁执行、Node 路径探测与本地鉴权 Token 读取工具类。
    /// </summary>
    public static class ProcessRunner
    {
        /// <summary>
        /// 按用户配置、PATH、NVM 与系统常见目录解析 `node.exe` 可执行路径。
        /// </summary>
        /// <param name="preferredNodePath">可选的用户指定路径</param>
        /// <returns>可执行路径或 `"node"` 回退名</returns>
        public static string ResolveNodeExecutable(string preferredNodePath)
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
            };
            foreach (string f in fallbacks)
            {
                if (!string.IsNullOrEmpty(f) && File.Exists(f)) return f;
            }
            return "node";
        }

        /// <summary>
        /// 从 `%LOCALAPPDATA%\BrowserAgentBridge\bridge-token` 读取本机共享鉴权 Token。
        /// </summary>
        /// <returns>Token 文本，不存在时返回空串</returns>
        public static string LoadLocalBridgeToken()
        {
            try
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string tokenPath = Path.Combine(localAppData, "BrowserAgentBridge", "bridge-token");
                if (!File.Exists(tokenPath)) return string.Empty;
                return File.ReadAllText(tokenPath, Encoding.UTF8).Trim();
            }
            catch
            {
                return string.Empty;
            }
        }

        /// <summary>
        /// 无死锁执行外部命令行程序并收集标准输出与标准错误。
        /// </summary>
        public static string RunCommandCapture(
            string fileName,
            string arguments,
            string workingDir,
            int timeoutMs,
            out int exitCode,
            out string stderrOut)
        {
            exitCode = -1;
            stderrOut = string.Empty;
            var stdoutSb = new StringBuilder();
            var stderrSb = new StringBuilder();

            using (var outDone = new ManualResetEvent(false))
            using (var errDone = new ManualResetEvent(false))
            {
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = fileName,
                        Arguments = arguments,
                        WorkingDirectory = workingDir,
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

                        proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e)
                        {
                            if (e.Data == null) { try { outDone.Set(); } catch { } }
                            else { lock (stdoutSb) { stdoutSb.AppendLine(e.Data); } }
                        };
                        proc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e)
                        {
                            if (e.Data == null) { try { errDone.Set(); } catch { } }
                            else { lock (stderrSb) { stderrSb.AppendLine(e.Data); } }
                        };

                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();

                        if (!proc.WaitForExit(timeoutMs))
                        {
                            try { proc.Kill(); } catch { }
                            stderrOut = "命令超时 (" + timeoutMs + "ms)";
                            return string.Empty;
                        }

                        outDone.WaitOne(1500);
                        errDone.WaitOne(1500);
                        exitCode = proc.ExitCode;
                        lock (stderrSb) { stderrOut = stderrSb.ToString().Trim(); }
                        lock (stdoutSb) { return stdoutSb.ToString().Trim(); }
                    }
                }
                catch (Exception ex)
                {
                    stderrOut = ex.Message;
                    return string.Empty;
                }
            }
        }
    }
}
