/** Cua Fast 的启动约定。Agent 直接连接原生 stdio，不经过浏览器服务或本地端口。 */
import fs from "node:fs";
import path from "node:path";

/** 与浏览器桥接使用不同的配置键，允许同时安装和单独移除。 */
export const CUA_SERVICE = "cua-fast";

/** 开发目录和免安装包保持同样的相对路径；只读查询和移除不要求驱动仍在。 */
export function cuaLaunch(root) {
  return {
    service: CUA_SERVICE,
    command: path.resolve(root, "dist", "cua-fast", "cua-driver.exe"),
    args: ["mcp", "--direct"],
  };
}

/** 写入配置或实际调用前检查本机产物，禁止静默回退到系统驱动或浏览器。 */
export function requireCua(launch) {
  if (!fs.statSync(launch.command, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("未找到 Cua Fast，请先执行 npm run cua:build，或使用含驱动的完整免安装包。");
  }
}
