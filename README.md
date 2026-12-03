# Antigravity Chrome Bridge (路线二：插件直连 + 可视化 HUD)

通过 **本地 WebSocket MCP Server (`mcp-server/`)** 与 **Chrome Manifest V3 扩展 (`extension/`)** 直连你的日常桌面 Chrome：

- **无需开启 `chrome://inspect/#remote-debugging`**，彻底告别每次“Allow remote debugging”确认弹窗。
- **直接复用你日常 Chrome 的全部登录态和 Cookie**。
- **页面内实时可视化观察**：
  - 虚拟指针移动 + 点击波纹动画
  - 目标元素发光高亮框 + 操作类型标签（如 `CLICK · 登录 / 注册`、`FILL · 搜索框`）
  - 右下角可拖拽 **状态浮窗 (HUD)**：显示连接状态、当前步骤、最近动作时间线，以及一键 **⏸ 暂停接管 / ▶ 继续**、折叠、隐藏按钮。

## 安装与使用步骤

1. 在你的桌面 Chrome 打开 `chrome://extensions/`
2. 打开右上角 **开发者模式 (Developer mode)**
3. 点击 **加载已解压的扩展程序 (Load unpacked)**，选择目录：
   `D:\02-Dev-File\VibeCodingProject\ChromeAgentBridge\extension`
4. 确认扩展图标徽标显示绿色 `ON`（如果之前打开过网页，刷新一下该网页即可看到右下角 HUD 浮窗，也可点扩展图标里的 **✨ 测试高亮浮窗**）。
5. 在 Antigravity 左侧 **Customizations → Installed → MCP Servers** 中刷新/重启 `chrome-agent-bridge`（或新开一个对话）。
