/** 在同一台机器上用真实 MCP 和 UIA 测量原版与快速版，不触碰用户窗口。 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StdioClientTransport } from "../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const work = path.join(root, "dist", "cua-work");
const baseline = path.join(work, "baseline.exe");
const fast = path.join(root, "dist", "cua-fast", "cua-driver.exe");
const fields = Array.from({ length: 12 }, (_, i) => "Field" + (100 + i));

/** 给子进程响应设置上限，若窗体未创建或已退出则直接终止本轮。 */
async function line(stream) {
  let timer;
  try {
    const item = await Promise.race([
      stream.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("测试窗体没有响应")), 12000);
      }),
    ]);
    assert(!item.done, "测试窗体已退出");
    return item.value;
  } finally {
    clearTimeout(timer);
  }
}

/** 一个驱动对应一个独立的 MCP 进程和状态目录。连接和预热不计入操作耗时。 */
async function measure(command, home, fixture, output, windowId, label) {
  mkdirSync(home);
  const client = new Client({ name: "cab-cua-bench", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command, args: ["mcp", "--direct"],
    env: {
      ...process.env, CUA_DRIVER_RS_HOME: home, CUA_HOME: home, DO_NOT_TRACK: "1",
      CUA_TELEMETRY: "0", CUA_DRIVER_RS_UPDATE_CHECK: "false",
    },
  });
  const target = { pid: fixture.pid, window_id: windowId, session: "cab-bench" };
  /** 计时包含本地 MCP 编解码、调度与动作执行，失败结果一律不计入样本。 */
  async function call(name, args) {
    const start = performance.now();
    const result = await client.callTool({ name, arguments: { ...target, ...args } });
    const ms = performance.now() - start;
    assert(!result.isError, result.content.find(part => part.type === "text")?.text ?? name);
    const images = result.content.filter(part => part.type === "image").length;
    return { ms, images, bytes: Buffer.byteLength(JSON.stringify(result)), data: result.structuredContent };
  }

  /** 执行、检查末尾观测，再从控件自身回读以排除漏填、错填和空操作。 */
  async function write(steps, values) {
    const batch = await call("run_steps", { steps, observe: {} });
    assert.equal(batch.data.ok, true, JSON.stringify(batch.data.steps.at(-1)));
    assert.equal(batch.data.executed, fields.length);
    assert.equal(batch.data.observation.ok, true);
    assert.equal(batch.images, 0);
    fixture.stdin.write("read\n");
    assert.deepEqual((await line(output)).split("|"), values, "驱动报告与实际文本不符");
    return batch.ms;
  }
  const samples = [];
  try {
    await client.connect(transport);
    const initial = await call("get_window_state", { tree_format: "elements", include_screenshot: false });
    const labels = initial.data.elements.map(e => e.label);
    assert(fields.every(name => labels.includes(name)), "未找到全部测试控件：" + labels.join(", "));
    assert.equal(initial.images, 0);
    const explicit = await call("get_window_state", { include_screenshot: true });
    assert.equal(explicit.images, 1, "显式截图失败");
    for (let round = 0; round < 4; round++) {
      const read = await call("get_window_state", {});
      const values = fields.map((_, i) => label + "-" + round + "-" + i);
      const steps = fields.map((name, i) => ({
        wait_for: { name },
        set_value: { name, value: values[i] },
      }));
      const batch = await write(steps, values);

      // 仅适用于控件不重排的界面；将首次定位时间也算入整组写入。
      const scan = await call("get_window_state", { tree_format: "elements", include_screenshot: false });
      const stableValues = values.map(value => value + "-stable");
      const bound = fields.map((name, i) => {
        const matches = scan.data.elements.filter(e => e.label === name);
        assert.equal(matches.length, 1);
        assert(matches[0].element_token);
        return { set_value: { element_token: matches[0].element_token, value: stableValues[i] } };
      });
      const stable = scan.ms + await write(bound, stableValues);
      if (round) samples.push({ read: read.ms, bytes: read.bytes, images: read.images, batch, stable });
    }
  } finally {
    await client.close();
  }
  /** 每项取预热后三次的中位数，另输出每次批量实测值以暴露抖动。 */
  const median = key => samples.map(s => s[key]).sort((a, b) => a - b)[1];
  const stats = {
    readMs: +median("read").toFixed(2), readBytes: median("bytes"), readImages: median("images"),
    batchMs: +median("batch").toFixed(2), stableMs: +median("stable").toFixed(2),
    batches: samples.map(s => +s.batch.toFixed(2)), stable: samples.map(s => +s.stable.toFixed(2)),
  };
  console.log(label, JSON.stringify(stats));
  return stats;
}

/** 启动可回读的离屏窗口，始终关闭本次创建的测试进程。 */
async function main() {
  if (process.platform !== "win32" || !existsSync(baseline) || !existsSync(fast)) {
    throw new Error("请在 Windows 上先执行 npm run cua:build -- --baseline");
  }
  const dir = mkdtempSync(path.join(work, "bench-"));
  const exe = path.join(dir, "Fixture.exe");
  const csc = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  execFileSync(csc, ["/nologo", "/utf8output", "/target:exe", "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll", "/out:" + exe, path.join(root, "cua-fast", "Fixture.cs")],
  { windowsHide: true, stdio: "inherit" });
  const fixture = spawn(exe, [], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const output = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
  try {
    const hwnd = Number(await line(output));
    assert(Number.isSafeInteger(hwnd) && hwnd > 0);
    const before = await measure(baseline, path.join(dir, "original"), fixture, output, hwnd, "base");
    const after = await measure(fast, path.join(dir, "fast"), fixture, output, hwnd, "fast");
    assert.equal(before.readImages, 1);
    assert.equal(after.readImages, 0);
    console.log("所有字段回读一致；按名称批量 " + (before.batchMs / after.batchMs).toFixed(2)
      + "×；稳定表单 " + (before.stableMs / after.stableMs).toFixed(2) + "×");
  } finally {
    fixture.stdin.end();
    const stop = setTimeout(() => fixture.kill(), 2500);
    stop.unref();
    fixture.once("exit", () => clearTimeout(stop));
  }
}

await main();
