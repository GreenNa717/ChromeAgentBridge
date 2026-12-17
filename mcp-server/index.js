/**
 * 后端兼容入口包装文件
 * 保留 mcp-server/index.js 路径，使现有 Antigravity mcp_config.json 配置无需改动即可加载编译产物。
 */
// 浏览器断线期间会定期请求配对信息。此路径只加载小型原生宿主，
// 不初始化 MCP SDK、工具、更新器或本地服务器，避免反复拉高 CPU。
if (process.argv[2] === "--native-host") {
  const { runNativeHostSession } = await import("./dist/native.js");
  await runNativeHostSession();
  process.stdin.pause();
} else {
  await import("./dist/index.js");
}
