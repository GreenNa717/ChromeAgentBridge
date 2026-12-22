/**
 * Windows 免安装发行包打包脚本（输出 `dist/BrowserAgentBridge-win-<arch>.zip`）
 *
 * 职责说明：
 * 以白名单方式打包可执行产物、后端内联 Bundle 与当前 Node 运行时，不带入任何用户私密配置、数据库或开发依赖。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { APP_META } from "../shared/constants.js";

/**
 * 收集 esbuild 打包实际引入的第三方库许可证声明
 * @param {string} root 项目根目录
 * @param {Array<import("esbuild").BuildResult>} builds 构建元信息列表
 * @returns {string}
 */
function collectNotices(root, builds) {
  const notices = new Map();
  for (const result of builds) {
    for (const input of Object.keys(result.metafile.inputs)) {
      let dir = path.dirname(path.resolve(root, input));
      while (dir.includes(`${path.sep}node_modules${path.sep}`)) {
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
  return [...notices].map(([name, license]) => `${name}\n${license}`).join("\n\n");
}

/** 读取与本机 Node 匹配的 LICENSE 文件 */
function readNodeLicense() {
  const local = process.env.BAB_NODE_LICENSE || process.env.CAB_NODE_LICENSE || path.join(path.dirname(process.execPath), "LICENSE");
  const license = fs.existsSync(local)
    ? fs.readFileSync(local, "utf8")
    : execFileSync(
        "curl.exe",
        [
          "-fsSL",
          "--max-time",
          "15",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `https://api.github.com/repos/nodejs/node/contents/LICENSE?ref=${process.version}`,
        ],
        { encoding: "utf8", windowsHide: true }
      );
  if (!license.startsWith("Node.js is licensed")) {
    throw new Error("请设置 BAB_NODE_LICENSE 指向对应版本的 Node.js LICENSE 文件。");
  }
  return license;
}

/**
 * 打包免安装客户端 ZIP
 * @param {string} root 仓库根目录
 * @param {import("esbuild").BuildResult} deployment 部署工具构建元信息
 * @returns {Promise<void>}
 */
export async function packageClient(root, deployment) {
  const dist = fs.realpathSync(path.join(root, "dist"));
  const stage = fs.mkdtempSync(path.join(dist, ".bab-package-"));
  const output = path.join(dist, `${APP_META.productName}-win-${process.arch}.zip`);
  const archive = `${stage}.zip`;

  const copy = (from, to = from) => {
    const dest = path.join(stage, to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.resolve(root, from), dest);
  };

  try {
    copy(`dist/${APP_META.productName}.exe`, `${APP_META.productName}.exe`);
    copy(process.execPath, "runtime/node.exe");
    copy("backend/index.js");
    copy("backend/dist/native.js");
    copy("backend/dist/deploy.js");

    for (const dir of ["frontend/extension", "dist/firefox-extension"]) {
      for (const name of ["manifest.json", "popup.html", "popup.css", "dist/background.js", "dist/content.js", "dist/popup.js"]) {
        copy(path.join(dir, name));
      }
    }
    copy("dist/firefox-extension/background.html");

    const { name, version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name, version, type: "module", private: true }));

    const backend = await build({
      absWorkingDir: root,
      entryPoints: ["backend/src/index.js"],
      outfile: path.join(stage, "backend/dist/index.js"),
      platform: "node",
      format: "esm",
      target: "node22",
      bundle: true,
      metafile: true,
      banner: { js: 'import {createRequire as babRequire} from "node:module";const require=babRequire(import.meta.url);' },
    });

    fs.writeFileSync(path.join(stage, "runtime/LICENSE"), readNodeLicense());
    fs.writeFileSync(path.join(stage, "THIRD-PARTY-NOTICES.txt"), collectNotices(root, [backend, deployment]));

    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
          "[IO.Compression.ZipFile]::CreateFromDirectory($env:BAB_STAGE, $env:BAB_ARCHIVE, [IO.Compression.CompressionLevel]::Fastest, $false)",
      ],
      { windowsHide: true, env: { ...process.env, BAB_STAGE: stage, BAB_ARCHIVE: archive } }
    );
    fs.renameSync(archive, output);
    console.log(`[build] 免安装客户端已生成: ${output}`);
  } finally {
    if (path.dirname(fs.realpathSync(stage)) === dist && path.basename(stage).startsWith(".bab-package-")) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  }
}
