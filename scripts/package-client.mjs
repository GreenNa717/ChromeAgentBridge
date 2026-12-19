/**
 * Windows 免安装发行包生成器。以白名单复制可执行产物并打入当前 Node 运行时，
 * 不携带 .git、用户配置、浏览器配置档、配对密钥或开发依赖目录。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

/** 收集本次 esbuild 实际用到的第三方模块的许可证，不复制 node_modules。 */
function collectNotices(root, builds) {
  const notices = new Map();
  for (const build of builds) {
    for (const input of Object.keys(build.metafile.inputs)) {
      let dir = path.dirname(path.resolve(root, input));
      while (dir.includes(path.sep + "node_modules" + path.sep)) {
        if (fs.existsSync(path.join(dir, "package.json"))) {
          const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
          const license = fs.readdirSync(dir).find((name) => /^licen[sc]e(?:\.md|\.txt)?$/i.test(name));
          if (pkg.name && license) {
            if (!notices.has(pkg.name)) notices.set(pkg.name, fs.readFileSync(path.join(dir, license), "utf8"));
            break;
          }
        }
        dir = path.dirname(dir);
      }
    }
  }
  return [...notices].map(([name, license]) => name + "\n" + license).join("\n\n");
}

/** 优先取本机 Node 许可；没有时读取与当前版本匹配的官方 LICENSE，支持离线传入路径。 */
function nodeLicense() {
  const local = process.env.CAB_NODE_LICENSE || path.join(path.dirname(process.execPath), "LICENSE");
  const license = fs.existsSync(local) ? fs.readFileSync(local, "utf8") :
    execFileSync("curl.exe", ["-fsSL", "--max-time", "15", "-H", "Accept: application/vnd.github.raw+json",
      "https://api.github.com/repos/nodejs/node/contents/LICENSE?ref=" + process.version],
      { encoding: "utf8", windowsHide: true });
  if (!license.startsWith("Node.js is licensed")) throw new Error("请设置 CAB_NODE_LICENSE 指向对应版本的 Node.js LICENSE。");
  return license;
}

/** 创建独立临时目录，压缩完成后仅清理由当前进程创建的目录。 */
export async function packageClient(root, deployment) {
  const dist = fs.realpathSync(path.join(root, "dist"));
  const stage = fs.mkdtempSync(path.join(dist, ".cab-package-"));
  const output = path.join(dist, "ChromeAgentBridge-win-" + process.arch + ".zip");
  const archive = stage + ".zip";
  // 复制路径显式列举，避免把历史构建或未跟踪文件带入发行包。
  const copy = (from, to = from) => {
    const dest = path.join(stage, to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.resolve(root, from), dest);
  };
  try {
    copy("dist/ChromeAgentBridge.exe", "ChromeAgentBridge.exe");
    copy(process.execPath, "runtime/node.exe");
    copy("mcp-server/index.js");
    copy("mcp-server/dist/native.js");
    copy("mcp-server/dist/deploy.js");
    // Cua Fast 是可选组件。只打包正式驱动和许可，不携带测试程序、会话目录或编译缓存。
    const cuaDriver = "dist/cua-fast/cua-driver.exe";
    if (fs.existsSync(path.join(root, cuaDriver))) {
      copy(cuaDriver);
      copy("cua/LICENSE.md", "dist/cua-fast/LICENSE.md");
      copy("cua/libs/cua-driver/rust/THIRD_PARTY_NOTICES.md", "dist/cua-fast/THIRD_PARTY_NOTICES.md");
      console.log("[build] 已包含 Cua Fast 桌面 MCP");
    }
    for (const dir of ["extension", "dist/firefox-extension"]) {
      for (const name of ["manifest.json", "popup.html", "popup.css", "dist/background.js", "dist/content.js", "dist/popup.js"]) {
        copy(path.join(dir, name));
      }
    }
    copy("dist/firefox-extension/background.html");
    const { name, version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name, version, type: "module", private: true }));
    // 将 SDK、ws、zod 等运行依赖全部内联，兼容依赖内部的 CommonJS 内置模块调用。
    const backend = await build({
      absWorkingDir: root, entryPoints: ["mcp-server/src/index.js"],
      outfile: path.join(stage, "mcp-server/dist/index.js"),
      platform: "node", format: "esm", target: "node20", bundle: true, metafile: true,
      banner: { js: 'import {createRequire as cabRequire} from "node:module";const require=cabRequire(import.meta.url);' },
    });
    fs.writeFileSync(path.join(stage, "runtime/LICENSE"), nodeLicense());
    fs.writeFileSync(path.join(stage, "THIRD-PARTY-NOTICES.txt"), collectNotices(root, [backend, deployment]));
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      "[IO.Compression.ZipFile]::CreateFromDirectory($env:CAB_STAGE, $env:CAB_ARCHIVE, [IO.Compression.CompressionLevel]::Fastest, $false)"],
      { windowsHide: true, env: { ...process.env, CAB_STAGE: stage, CAB_ARCHIVE: archive } });
    fs.renameSync(archive, output);
    console.log("[build] 免安装客户端：" + output);
  } finally {
    if (path.dirname(fs.realpathSync(stage)) === dist && path.basename(stage).startsWith(".cab-package-")) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  }
}
