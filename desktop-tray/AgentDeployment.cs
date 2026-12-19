using System;
using System.IO;
using System.Web.Script.Serialization;

namespace ChromeAgentBridgeTray
{
    /// <summary>部署进程返回的脱敏记录。只传递展示信息，不把原配置或凭据带到 UI。</summary>
    public sealed class AgentResult
    {
        /// <summary>部署适配器唯一 ID。</summary>
        public string Id { get; set; }
        /// <summary>Agent 显示名称。</summary>
        public string Name { get; set; }
        /// <summary>当前用户配置文件位置。</summary>
        public string File { get; set; }
        /// <summary>配置目录或配置文件已存在，不等同于进程运行。</summary>
        public bool Detected { get; set; }
        /// <summary>读取或操作是否成功。</summary>
        public bool Ok { get; set; }
        /// <summary>状态摘要，已部署时包含默认浏览器。</summary>
        public string Status { get; set; }
        /// <summary>无敏感内容的失败原因。</summary>
        public string Error { get; set; }
        /// <summary>原文件备份路径，仅有实际变更时返回。</summary>
        public string Backup { get; set; }
        /// <summary>本次是否更改了磁盘文件。</summary>
        public bool Changed { get; set; }
    }

    /// <summary>以短命进程调用部署模块，复用托盘已解析的 Node，不增加后台常驻进程。</summary>
    internal sealed class AgentDeployment
    {
        private readonly BridgeProcessManager _manager;
        private readonly string _entry;

        /// <summary>部署模块随前后端一起编译，开发目录与免安装目录结构相同。</summary>
        public AgentDeployment(BridgeProcessManager manager)
        {
            _manager = manager;
            _entry = Path.Combine(manager.ProjectRoot, "mcp-server", "dist", "deploy.js");
        }

        /// <summary>与源码版及免安装包共用的桌面驱动位置。不搜索本机其它同名安装。</summary>
        public string CuaPath { get { return Path.Combine(_manager.ProjectRoot, "dist", "cua-fast", "cua-driver.exe"); } }

        /// <summary>运行固定操作并捕获 UTF-8 输出；返回码 2 代表部分失败，需展示逐项结果。</summary>
        private string Invoke(string arguments, bool check = false)
        {
            string entry = check ? Path.Combine(_manager.ProjectRoot, "mcp-server", "index.js") : _entry;
            if (!File.Exists(entry)) throw new FileNotFoundException("找不到接入模块，请重新构建客户端。");
            int code;
            string error;
            string output = ProcessRunner.RunCommandCapture(_manager.NodeExecutable,
                "\"" + entry + "\" " + arguments, _manager.ProjectRoot, check ? 22000 : 10000, out code, out error);
            if ((code != 0 && code != 2) || string.IsNullOrWhiteSpace(output))
                throw new InvalidOperationException(string.IsNullOrEmpty(error) ? "部署模块无响应" : error.Substring(0, Math.Min(200, error.Length)));
            return output;
        }

        /// <summary>用真实 stdio 握手并试调指南，仅显示已发现的工具数。</summary>
        public int CheckCua()
        {
            var result = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(
                Invoke("--cua --check", true));
            if (!Convert.ToBoolean(result["ok"])) throw new InvalidOperationException("桌面 MCP 测试失败");
            return Convert.ToInt32(result["toolCount"]);
        }

        /// <summary>仅对勾选的目录 ID 执行操作；无 ID 时仅查询。</summary>
        public AgentResult[] Query(string[] ids, BrowserTarget browser, bool remove, bool cua)
        {
            string args = ids == null ? "--list" : (remove ? "--remove " : "--apply ") + string.Join(",", ids);
            args += cua ? " --cua" : ids == null ? "" : BrowserArgument(browser);
            return new JavaScriptSerializer().Deserialize<AgentResult[]>(Invoke(args));
        }

        /// <summary>生成可直接粘贴的标准配置，兼容自定义 Agent。</summary>
        public string Snippet(string format, BrowserTarget browser, bool cua)
        {
            return Invoke("--copy " + format + (cua ? " --cua" : BrowserArgument(browser)));
        }

        /// <summary>自动路由不指定 --browser，部署到指定内核时添加稳定别名。</summary>
        private static string BrowserArgument(BrowserTarget browser)
        {
            return string.IsNullOrEmpty(browser.Id) ? "" : " --browser=" + browser.Id;
        }
    }
}
