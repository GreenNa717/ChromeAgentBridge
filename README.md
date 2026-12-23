# BrowserAgentBridge

**BrowserAgentBridge（v2.0.0）** 是让本机 AI Agent 直接操控日常桌面浏览器的本地桥接套件，支持 **Microsoft Edge / Google Chrome / Brave / Opera / Vivaldi / Mozilla Firefox** 多浏览器并发直连，完整复用日常登录态与 Cookie，不开启远程调试端口，不抢占宿主桌面键鼠焦点。

## 快速上手

1. **安装依赖并一键构建**：
   ```powershell
   npm install
   npm --prefix backend install
   npm run build
   ```
   > 构建会自动关闭正在运行的旧版/新版客户端，编译前后端与 `dist/BrowserAgentBridge.exe`，迁移旧版 `ChromeAgentBridge` 数据、刷新 Native Messaging 注册表与开始菜单快捷方式，并自动恢复托盘运行。

2. **打开客户端完成部署**：
   - 在 Windows 搜索输入 **BrowserAgentBridge** 打开桌面客户端。
   - 左侧选择目标浏览器（默认 Microsoft Edge），右侧勾选要接入的 Agent，点击 **一键部署**（会自动备份原配置并清理旧版 `chrome-agent-bridge` 重复条目）。
   - 首次使用时在浏览器扩展页开启开发者模式并加载 `frontend/extension/`（Firefox 载入 `dist/firefox-extension/manifest.json`），后续启动自动免密配对。

3. **命令行接入（支持无 MCP 环境的 Agent）**：
   ```powershell
   node backend/dist/deploy.js --list
   node backend/dist/deploy.js --apply codex,cursor,deepseek-harness --browser=edge
   node backend/index.js --tools
   node backend/index.js --browser=edge --call browser_list_tabs
   ```

## 分层目录结构

```text
BrowserAgentBridge/
├── database/              # 独立 SQLite 数据持久化层（node:sqlite + 版本化迁移 + 仓储 + 旧版迁移）
├── shared/                # 跨层共享纯逻辑（统一常量、4 套主题设计 Token、安全护栏规则、Semver）
├── backend/               # 独立后端服务层（MCP Stdio、WebSocket Hub/Peer、HTTP API、34 个 browser_* 工具、Agent 部署器）
├── frontend/
│   ├── extension/         # 多浏览器 MV3 扩展（统一样式高自定义弹窗、页内 HUD、跨 iframe/Shadow DOM 引擎）
│   └── desktop/           # Windows 轻量桌面与系统托盘客户端（C# WinForms → dist/BrowserAgentBridge.exe）
├── scripts/               # 构建、自动关停/重启运行中客户端、Firefox 适配与免安装打包
└── tests/                 # 精简核心回归测试套
```

## 核心特性

- **统一 `browser_*` 工具集（共 34 个）**：涵盖多浏览器路由、标签页生命周期与全文检索、跨 iframe / Shadow DOM 快照与 Set-of-Mark 截图、DOM/CDP 双通道点击/输入/拖拽/无选框文件上传，以及 Console/Network 观测与 JS 求值。
- **独立 SQLite 持久化层**：基于 Node 原生 `node:sqlite`，统一管理应用设置、自定义主题方案、受保护域名规则、操作审计日志与缓存（数据文件存放在 `%LOCALAPPDATA%\BrowserAgentBridge\bridge.db`）。
- **统一样式与高自定义外观**：扩展弹窗、页内 HUD 与桌面端共用同一套设计 Token，支持 4 套内置主题（深海夜色 / 纯净浅白 / 石墨灰调 / 暖纸护眼）、自定义强调色、字号缩放、留白密度与停靠位置，纯平留白居中、无花哨特效。
- **平滑升级与旧配置清理**：自动迁移旧版 `ChromeAgentBridge` 配置与密钥，自动清理旧 Native Messaging 注册项、旧开始菜单快捷方式以及 Agent 配置中的旧 `chrome-agent-bridge` 条目。
