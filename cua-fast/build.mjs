/**
 * 从固定的 Cua 源码导出私有构建副本。补丁只作用于副本，不改变子模块或系统驱动。
 * --baseline 同参数构建原版供测速；--test 附带 Rust 回归测试。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const upstream = "3ba6c9dff63e38084324306f23fd27513381f1be";
const work = path.join(root, "dist", "cua-work");
const output = path.join(root, "dist", "cua-fast");
const target = path.join(work, "target");
const driver = path.join(target, "release", "cua-driver.exe");
const patch = path.join(root, "cua-fast", "driver.patch");
const options = new Set(process.argv.slice(2));

/** 只使用参数数组启动工具；失败会中止，不发布旧的编译产物。 */
function run(command, args, cwd = root, env = process.env) {
  execFileSync(command, args, { cwd, env, windowsHide: true, stdio: "inherit" });
}

/** 用于区分上游提交、补丁版本和最终可执行文件。 */
function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** 优先复用开发者终端。便携 MSVC 可用本机路径文件补充本进程的搜索目录。 */
function toolchain() {
  const env = {
    ...process.env, CARGO_TARGET_DIR: target, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "6",
    CARGO_PROFILE_RELEASE_LTO: "off", CARGO_PROFILE_RELEASE_OPT_LEVEL: "2",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16", CUA_DRIVER_GIT_SHA: upstream,
  };
  const local = path.join(work, "msvc.json");
  if (!fs.existsSync(local) || env.VSCMD_ARG_TGT_ARCH) return env;
  const { tools, sdk, version, spectre = tools } = JSON.parse(fs.readFileSync(local, "utf8"));
  const bin = dir => path.join(dir, "bin", "Hostx64", "x64");
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === "path") || "PATH";
  env[pathKey] = [bin(spectre), bin(tools), path.join(sdk, "bin", version, "x64"), env[pathKey]].join(";");
  env.LIB = [path.join(spectre, "lib", "spectre", "x64"), path.join(tools, "lib", "x64"),
    ...["ucrt", "um"].map(name => path.join(sdk, "Lib", version, name, "x64"))].join(";");
  env.INCLUDE = [path.join(tools, "include"),
    ...["ucrt", "shared", "um", "winrt"].map(name => path.join(sdk, "Include", version, name))].join(";");
  return Object.assign(env, {
    VCINSTALLDIR: path.resolve(tools, "../../..") + path.sep,
    VCToolsInstallDir: spectre + path.sep, WindowsSdkDir: sdk + path.sep,
    WindowsSDKVersion: version + path.sep, VSCMD_ARG_TGT_ARCH: "x64", VSCMD_ARG_HOST_ARCH: "x64",
  });
}

/** 独立读取工具说明，防止增量构建误将快速版当成原版或反之。 */
function verifyVariant(fast) {
  const description = execFileSync(driver, ["describe", "get_window_state"], {
    cwd: work, windowsHide: true, encoding: "utf8",
    env: { ...process.env, CUA_DRIVER_RS_HOME: work, CUA_HOME: work,
      CUA_TELEMETRY: "0", DO_NOT_TRACK: "1", CUA_DRIVER_RS_UPDATE_CHECK: "false" },
  });
  const expected = fast ? "Fast mode: prefer element_token" : "Always returns BOTH the element tree AND a screenshot";
  if (!description.includes(expected)) throw new Error("驱动版本不符，请检查 Cargo 构建缓存");
}

/** 先逐字节校验暂存副本，再一次替换目标；正在运行的 EXE 不会被强制关闭。 */
function publish(to, fast) {
  verifyVariant(fast);
  const temp = to + "." + process.pid + ".tmp";
  fs.copyFileSync(driver, temp, fs.constants.COPYFILE_EXCL);
  try {
    const hash = sha256(driver);
    if (hash !== sha256(temp)) throw new Error("驱动复制校验失败");
    fs.renameSync(temp, to);
    console.log(to, "SHA256", hash);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** 执行同配置构建，补丁路径固定在私有目录下，拒绝未验证的新上游版本。 */
function build() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("此构建入口面向 Windows x64");
  for (const arg of options) {
    if (!["--baseline", "--test"].includes(arg)) throw new Error("未知选项：" + arg);
  }
  const rev = execFileSync("git", ["-C", "cua", "rev-parse", "HEAD"], {
    cwd: root, encoding: "utf8", windowsHide: true,
  }).trim();
  if (rev !== upstream) throw new Error("Cua 版本不匹配，请核对 git submodule status 和 driver.patch");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(output, { recursive: true });
  const source = fs.mkdtempSync(path.join(work, "src-"));
  const archive = path.join(source, "cua.tar");
  const rust = path.join(source, "libs", "cua-driver", "rust");
  const env = toolchain();
  const cargo = (...args) => run("cargo", args, rust, env);
  const compile = () => cargo("build", "--locked", "--release", "-p", "cua-driver", "--bin", "cua-driver");
  try {
    // 上游使用 text=auto；即使 Windows 的 Git 默认检出 CRLF，补丁也应匹配 LF 源码。
    run("git", ["-C", "cua", "-c", "core.autocrlf=input", "archive", "--format=tar", "--output=" + archive, upstream,
      "libs/cua-driver", "libs/cua", "libs/images/sandbox-images.json"]);
    // -m 让原版源码使用当前时间；否则 Cargo 可能重用上轮补丁生成的对象文件。
    run("tar", ["-xmf", archive, "-C", source]);
    const dir = path.relative(root, source).split(path.sep).join("/");
    const apply = ["-c", "core.autocrlf=false", "apply", "--whitespace=error", "--directory=" + dir];
    run("git", [...apply, "--check", patch]);
    if (options.has("--baseline")) {
      compile();
      publish(path.join(work, "baseline.exe"), false);
    }
    run("git", [...apply, patch]);
    console.log("Cua", upstream, "补丁 SHA256", sha256(patch));
    compile();
    if (options.has("--test")) {
      cargo("test", "--locked", "--release", "-p", "cua-driver-core", "--lib", "batch_tools", "--", "--test-threads=1");
      cargo("test", "--locked", "--release", "-p", "platform-windows", "--lib", "display_only_tests", "--", "--test-threads=1");
    }
    publish(path.join(output, "cua-driver.exe"), true);
  } finally {
    // 只清理本次 mkdtemp 创建且没有被替换为联接的源码目录，保留 Cargo 依赖缓存。
    const folder = fs.realpathSync(source);
    if (path.dirname(folder) === fs.realpathSync(work) && path.basename(folder) === path.basename(source)) {
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

build();
