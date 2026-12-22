#!/usr/bin/env node
/**
 * BrowserAgentBridge 后端轻量引导入口
 *
 * 职责说明：
 * 1. 当以 `--native-host` 启动时，直接加载独立的精简编译产物 `dist/native.js`，避免引入 MCP SDK 开销。
 * 2. 其余场景优先加载预编译的 `dist/index.js`，开发未编译时自动回退源码 `src/index.js`。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const isNativeHost = process.argv.includes("--native-host");
const distNative = path.join(currentDir, "dist", "native.js");
const distIndex = path.join(currentDir, "dist", "index.js");
const srcIndex = path.join(currentDir, "src", "index.js");

if (isNativeHost && fs.existsSync(distNative)) {
  const { runNativeHostSession } = await import(pathToFileURL(distNative).href);
  await runNativeHostSession();
  process.exit(0);
}

const targetEntry = fs.existsSync(distIndex) ? distIndex : srcIndex;
await import(pathToFileURL(targetEntry).href);
