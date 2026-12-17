/**
 * 本机构建与客户端生命周期。只匹配当前项目的 exe 完整路径；浏览器、
 * 独立 MCP 和其它目录的同名进程都不属于本次编译的管理范围。
 */
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

/** 尝试通知托盘正常退出；旧版不支持退出事件时，只清理已经核对路径的进程。 */
export function pauseClient(root) {
  const script = String.raw`
    $ErrorActionPreference = "Stop"
    $apps = @(Get-Process -Name ChromeAgentBridge -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -eq $env:CAB_BUILD_EXE })
    foreach ($app in $apps) {
      $signal = $null
      if ([Threading.EventWaitHandle]::TryOpenExisting(('Local\ChromeAgentBridge.BuildExit.' + $app.Id), [ref]$signal)) {
        try { [void]$signal.Set(); [void]$app.WaitForExit(2500) } finally { $signal.Dispose() }
      }
      if (!$app.HasExited) {
        $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $app.Id) |
          Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine.Contains($env:CAB_BUILD_ENTRY) -and $_.CommandLine.EndsWith(' --daemon') })
        foreach ($child in $children) { Stop-Process -Id $child.ProcessId -ErrorAction SilentlyContinue }
        $app.Kill()
        if (!$app.WaitForExit(2000)) { throw 'Client is still in use' }
      }
    }
    Write-Output $apps.Count
  `;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    timeout: 12000,
    encoding: "utf8",
    env: {
      ...process.env,
      CAB_BUILD_EXE: path.join(root, "dist", "ChromeAgentBridge.exe"),
      CAB_BUILD_ENTRY: path.join(root, "mcp-server", "index.js"),
    },
  });
  return Number(output.trim()) > 0;
}

/** 仅恢复编译前正在运行的实例，以托盘模式启动，避免抢占用户窗口焦点。 */
export function resumeClient(root) {
  const exe = path.join(root, "dist", "ChromeAgentBridge.exe");
  const proc = spawn(exe, ["--minimized"], { cwd: root, detached: true, windowsHide: true, stdio: "ignore" });
  proc.unref();
}
