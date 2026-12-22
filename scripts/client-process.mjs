/**
 * Windows 客户端编译前后生命周期管理模块
 *
 * 职责说明：
 * 1. 编译前检测本项目目录的 `BrowserAgentBridge.exe`（及历史遗留 `ChromeAgentBridge.exe`）是否正在运行。
 * 2. 若正在运行则发送优雅退出信号（超时则结束该实例及其托管守护子进程），绝不触碰浏览器或其它程序。
 * 3. 编译完成后按需自动重新拉起新版 `BrowserAgentBridge.exe`（托盘模式，不抢焦点）。
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { APP_META, LEGACY_META } from "../shared/constants.js";

/**
 * 检测并关闭当前仓库运行中的桌面客户端实例
 * @param {string} root 项目根目录绝对路径
 * @returns {boolean} 编译前是否存在运行中的客户端（决定编译后是否自动重启）
 */
export function pauseClient(root) {
  const script = String.raw`
    $ErrorActionPreference = "Stop"
    $targets = @($env:BAB_BUILD_EXE, $env:BAB_LEGACY_EXE) | Where-Object { $_ }
    $apps = @(Get-Process -Name BrowserAgentBridge,ChromeAgentBridge -ErrorAction SilentlyContinue |
      Where-Object { $targets -contains $_.Path })
    foreach ($app in $apps) {
      $signal = $null
      $eventPrefix = if ($app.Name -eq 'ChromeAgentBridge') { 'Local\ChromeAgentBridge.BuildExit.' } else { 'Local\BrowserAgentBridge.BuildExit.' }
      if ([Threading.EventWaitHandle]::TryOpenExisting(($eventPrefix + $app.Id), [ref]$signal)) {
        try { [void]$signal.Set(); [void]$app.WaitForExit(2500) } finally { $signal.Dispose() }
      }
      if (!$app.HasExited) {
        $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $app.Id) |
          Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.EndsWith(' --daemon') })
        foreach ($child in $children) { Stop-Process -Id $child.ProcessId -ErrorAction SilentlyContinue }
        $app.Kill()
        if (!$app.WaitForExit(2000)) { throw '客户端进程未能及时释放，请手动关闭后重试' }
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
      BAB_BUILD_EXE: path.join(root, "dist", `${APP_META.productName}.exe`),
      BAB_LEGACY_EXE: path.join(root, "dist", `${LEGACY_META.productName}.exe`),
    },
  });
  return Number(output.trim()) > 0;
}

/**
 * 以托盘静默模式重新拉起编译后的新版客户端
 * @param {string} root 项目根目录绝对路径
 */
export function resumeClient(root) {
  const exe = path.join(root, "dist", `${APP_META.productName}.exe`);
  if (!fs.existsSync(exe)) return;
  const proc = spawn(exe, ["--minimized"], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  proc.unref();
}
