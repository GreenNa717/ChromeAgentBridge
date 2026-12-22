using System;
using System.IO;
using System.Web.Script.Serialization;

namespace BrowserAgentBridgeDesktop
{
    /// <summary>
    /// Agent 配置查询或部署结果脱敏数据模型（不含任何私密内容或密钥）。
    /// </summary>
    public sealed class AgentResult
    {
        public string Id { get; set; }
        public string Name { get; set; }
        public string File { get; set; }
        public bool Detected { get; set; }
        public bool Ok { get; set; }
        public string Status { get; set; }
        public string Error { get; set; }
        public string Backup { get; set; }
        public bool Changed { get; set; }
        public bool LegacyCleaned { get; set; }
        public bool HasLegacy { get; set; }
    }

    /// <summary>
    /// 独立 Agent 部署子进程调用封装类（复用已解析的 Node 运行时执行 `backend/dist/deploy.js`）。
    /// </summary>
    internal sealed class AgentDeployment
    {
        private readonly BridgeProcessManager _manager;
        private readonly string _entry;

        /// <summary>初始化部署调用器。</summary>
        public AgentDeployment(BridgeProcessManager manager)
        {
            _manager = manager;
            _entry = Path.Combine(manager.ProjectRoot, "backend", "dist", "deploy.js");
        }

        /// <summary>执行固定部署子命令并捕获 UTF-8 输出。</summary>
        private string Invoke(string arguments)
        {
            if (!File.Exists(_entry)) throw new FileNotFoundException("找不到部署模块，请先重新构建客户端。");
            int code;
            string error;
            string output = ProcessRunner.RunCommandCapture(
                _manager.NodeExecutable,
                "\"" + _entry + "\" " + arguments,
                _manager.ProjectRoot,
                10000,
                out code,
                out error
            );
            if ((code != 0 && code != 2) || string.IsNullOrWhiteSpace(output))
            {
                throw new InvalidOperationException(
                    string.IsNullOrEmpty(error) ? "部署模块无响应" : error.Substring(0, Math.Min(200, error.Length))
                );
            }
            return output;
        }

        /// <summary>查询全部 Agent 状态，或按勾选 ID 批量写入/移除配置（自动清理旧版条目）。</summary>
        public AgentResult[] Query(string[] ids, BrowserTarget browser, bool remove)
        {
            string args = ids == null
                ? "--list"
                : (remove ? "--remove " : "--apply ") + string.Join(",", ids) + BrowserArgument(browser);
            return new JavaScriptSerializer().Deserialize<AgentResult[]>(Invoke(args));
        }

        /// <summary>生成可直接粘贴的配置片段或 PowerShell 调用命令。</summary>
        public string Snippet(string format, BrowserTarget browser)
        {
            return Invoke("--copy " + format + BrowserArgument(browser));
        }

        private static string BrowserArgument(BrowserTarget browser)
        {
            return string.IsNullOrEmpty(browser.Id) ? "" : " --browser=" + browser.Id;
        }
    }
}
