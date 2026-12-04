# ChromeAgentBridge

通过 **本地 WebSocket MCP 后端 (`mcp-server/`)**、**Chrome Manifest V3 扩展 (`extension/`)** 与 **轻量级 Windows 托盘程序 (`desktop-tray/` → `dist/ChromeAgentBridge.exe`)** 直连你的日常桌面 Chrome：

- **无需开启 `chrome://inspect/#remote-debugging`**，直接复用日常 Chrome 的全部登录态和 Cookie，不抢占宿主桌面鼠标键盘焦点。
- **页面内简洁可视化**：虚拟光标、实线元素定位框、可自定义主题与强调色的停靠状态栏（HUD），支持一键暂停接管 / 恢复。
- **Windows 搜索与托盘守护**：构建生成的 `dist/ChromeAgentBridge.exe` 自动注册到 Windows 开始菜单（可在 Windows 搜索直接搜到 `ChromeAgentBridge`），支持后台守护、关闭隐藏到托盘及完全退出。

## 目录结构

- `mcp-server/`：后端 MCP 服务与 WebSocket Hub/Peer 中继（源码 `src/`，编译产物 `dist/index.js`）
- `extension/`：前端 Chrome 扩展（存储层 `src/storage/`、后台 `src/background/`、页面脚本 `src/content/`、弹窗 `src/popup/` + `popup.html`/`popup.css`，编译产物 `dist/`）
- `desktop-tray/`：原生轻量 Windows 托盘程序 C# 源码（编译产物 `dist/ChromeAgentBridge.exe`）
- `scripts/build.mjs`：一键编译前后端并打包 `.exe` 与注册开始菜单快捷方式

## 构建与使用

1. **编译前后端并打包 Windows `.exe`**：
   ```bash
   npm run build
   ```
2. **加载 Chrome 扩展**：
   - Chrome 打开 `chrome://extensions/` → 开启 **开发者模式** → **加载已解压的扩展程序**，选择 `extension/` 目录。
3. **启动托盘或连接 MCP**：
   - 可直接在 Windows 搜索输入 `ChromeAgentBridge` 打开托盘程序守护本地服务，或由 Antigravity / IDE 通过 `node mcp-server/index.js` 自动启动。
