# BrowserAgentBridge 项目开发与交付规范

本项目（原名 ChromeAgentBridge，现全面重构并更名为 **BrowserAgentBridge**）所有开发、重构、构建与协作均严格遵守以下约定（对齐时间：2026-12-22）：

## 1. 架构与代码规范
1. **严格模块化与分层解耦**：
   - **前端（`frontend/`）**、**后端（`backend/`）**、**数据库与持久化层（`database/`）**、**跨层共享纯逻辑（`shared/`）** 严格区分，保持极低耦合。
   - 持久化数据统一由 `database/` 层基于 Node 原生 `node:sqlite` 管理，运行期数据库文件存放在本机用户数据目录（Windows：`%LOCALAPPDATA%\BrowserAgentBridge\bridge.db`）。
2. **完整中文注释（强制）**：
   - 每一个模块、功能块、函数、对象、类与方法都必须标注清晰的中文注释，说明其职责、参数含义、返回值与关键边界，让任何开发者一眼看懂用途。
3. **极高扩展性**：
   - 面向未来功能新增与修改，核心扩展点一律通过注册表或适配器模式组织：MCP 工具注册表、HTTP 路由表、浏览器适配器列表、Agent 部署目录表、主题配色注册表、数据库仓储与迁移表。
4. **少造轮子**：
   - 优先使用平台原生能力与成熟依赖（如 `node:sqlite`、`@modelcontextprotocol/sdk`、`ws`、`zod`、`esbuild`、`jsonc-parser`、`smol-toml`、Windows 原生 `.NET WinForms`），不重复造轮子。

## 2. 命名与旧配置迁移规范
1. **统一命名**：
   - 产品名：`BrowserAgentBridge`；MCP 服务名：`browser-agent-bridge`；全部 34 个 MCP 工具前缀统一为 `browser_*`。
   - Native Messaging 宿主名：`com.browser_agent_bridge.host`；Firefox 扩展 ID：`browser-agent-bridge@local`；标签分组名：`BrowserBridge`。
2. **平滑迁移与自动清理旧配置**：
   - 首次运行自动迁移旧 `ChromeAgentBridge` 数据目录配置与鉴权密钥。
   - 部署或移除 Agent 时自动识别并清理旧 `chrome-agent-bridge` 托管条目，避免新旧冲突。
   - 构建与注册入口时自动替换旧开始菜单快捷方式、旧 Native Messaging 项及已开启的旧自启动项。

## 3. 前端 UI 与高自定义规范
1. **统一样式与高自定义度**：
   - 扩展弹窗、页内 HUD 与桌面客户端共享同一套设计 Token（`shared/themes.js`）。
   - 支持多套内置主题预设（深色、浅色、石板灰、暖纸白）及自定义强调色、字号缩放、间距密度与 HUD 停靠位置。
2. **极简留白居中、严禁花哨特效**：
   - 所有卡片、按钮、功能区域之间保持充足留白，对应文本与状态标签统一居中对齐。
   - 严禁炫光、呼吸脉冲、波纹、过度阴影等冗余动画特效。
3. **不抢占宿主桌面焦点**：
   - 默认通过浏览器扩展直连操控网页，不干扰用户正常键鼠操作。

## 4. 构建、测试与仓库整洁规范
1. **精简测试与快速构建**：
   - 只保留少量高价值核心回归测试（`tests/`），不堆积过多测试脚本，不做冗长冒烟测试与重复门禁等待。
   - 及时清理冗余代码、过期文档、临时文件与截图。
2. **编译前自动关停运行中的软件**：
   - 每次编译前自动检测 `BrowserAgentBridge.exe`（及历史 `ChromeAgentBridge.exe`）是否正在运行；若在运行直接关停，编译完成后立即重新打开，不触碰浏览器与其他无关程序。
3. **每次修改必 Commit 并推送**：
   - 每次代码修改验证无误后，必须执行 `git commit`，提交信息包含本地时间 `[YYYY-MM-DD HH:mm:ss]` 与清晰中文说明，并推送到对应远程仓库。
4. **沟通与交付风格**：
   - 先给明确结论，用直白大白话说明做了什么、实现了什么效果，不堆砌长篇架构说教、术语或反复罗列方案。
