# ChromeAgentBridge

## Windows 客户端快速接入

### 桌面操作：Cua Fast

打开 **ChromeAgentBridge → Cua Fast · 桌面 → 测试 MCP**。测试会发现工具并试调内置指南，不读取你的屏幕。勾选需要的 Agent，单击 **一键部署**，然后在对应 Agent 里重新加载 MCP。桌面模式无需浏览器扩展，也不用预先启动守护进程。可用「列出可用窗口」试用。

已有浏览器接入可以保留。只想连接网页时选「浏览器扩展」，操作本机窗口时选「Cua Fast · 桌面」。切换时会清空勾选，不会删除已部署的服务。没有预设的 Agent 可在「其他 Agent」复制配置。桌面驱动仅向本机进程提供 stdio，不监听网络端口。

### 浏览器操作：扩展桥接

1. Windows 搜索 **ChromeAgentBridge** 打开客户端。使用免安装包时，先把 `dist/ChromeAgentBridge-win-x64.zip` 完整解压到固定目录，再双击其中的 `ChromeAgentBridge.exe`。内含 Node 运行时和扩展，不能只移动 EXE。
2. 左侧默认 **Microsoft Edge**，右侧勾选要使用的 Agent，点 **一键部署**。如果扩展尚未连接，客户端按勾选项打开扩展管理页并复制路径。第一次使用 Edge 时，在 `edge://extensions/` 开启 **开发人员模式 → 加载解压缩的扩展**，在选择目录时粘贴路径。后续启动会自动配对，无需重复加载。[Edge 本地扩展安装说明](https://learn.microsoft.com/microsoft-edge/extensions/getting-started/extension-sideloading)
3. 看到「扩展已连接」后，在 Agent 里重新加载 MCP 或重启该 Agent，按提示允许使用工具。试着输入：**列出在线浏览器，然后列出 Edge 的标签页。** 工具名仍是 `chrome_list_browsers` / `chrome_list_tabs`，不需要另一套 Edge 工具。
4. 想让不同 Agent 连接不同浏览器，分批选择并部署即可。指定 Edge 的会话不会因 Edge 离线而改投 Chrome。可用单次 `browser` 参数临时改目标，或用 `chrome_select_browser` 切换本次会话。选「自动选择」则保留原有自动路由。

**接入范围**：支持本机运行的 MCP stdio 客户端。预设 Codex、Claude Code、Claude Desktop、Cursor、VS Code、Gemini CLI、Antigravity、OpenCode、Windsurf 的用户级配置。默认只检测配置文件或目录，不代表 Agent 已启动；「已配置」表示文件已写入，不代表 Agent 已授权。不同配置档或其它工具可在「其他 Agent」复制通用 JSON、TOML、VS Code、OpenCode 配置或 PowerShell 命令。只支持远程 HTTP 的云端 Agent 不能直接连接此本机服务。

**配置和撤销**：只改所选 Agent 中当前模式的服务项（`chrome-agent-bridge` 或 `cua-fast`），已有文件先在同目录备份为 `*.cab-*.bak`，不会把浏览器密钥写入 Agent 配置。文件路径可悬停查看；同名冲突、格式损坏时跳过该项并显示原因。点击「移除接入」仅移除当前安装管理的条目。迁移目录前先移除，再从新位置部署。关闭窗口会隐藏到托盘；「退出」停止客户端托管的服务，不会关闭浏览器和独立运行的 Agent。

### 命令行接入

以下命令在构建后的项目根目录执行。免安装包中可将 `node` 替换为 `.\runtime\node.exe`。

**Cua Fast**：支持 stdio 的客户端直接以驱动为命令、`mcp` 和 `--direct` 为两个独立参数；生成配置时自动使用当前安装位置。以下各行按需执行：

```powershell
# 只读测试及配置预览；json 也可替换为 codex、vscode、opencode、cli
node mcp-server/index.js --cua --check
node mcp-server/dist/deploy.js --cua --list
node mcp-server/dist/deploy.js --cua --copy json

# 仅部署到指定客户端；撤销时把 --apply 改为 --remove
node mcp-server/dist/deploy.js --cua --apply codex,cursor

# 非 MCP Agent：列出工具和参数，或用 JSON 调用一个工具
node mcp-server/index.js --cua --tools
node mcp-server/index.js --cua --call get_screen_size
'{"topic":"overview"}' | node mcp-server/index.js --cua --call get_guide -
```

命令行的标准输出是 JSON，执行失败时退出码非零。每次命令独立启动并关闭桌面会话，不能跨进程复用控件令牌或截图标识；连续任务优先用原生 MCP 长连接，或一次调用 `run_steps` / `run_script`。多个 Agent 可以同时配置，但不要让它们同时向同一窗口输入。

**浏览器桥接**：不传 `--cua` 时保持原行为。

```powershell
node mcp-server/dist/deploy.js --list
node mcp-server/dist/deploy.js --copy json --browser=edge
node mcp-server/dist/deploy.js --apply codex,cursor --browser=edge
node mcp-server/dist/deploy.js --remove codex,cursor

# 不支持 MCP 但能运行命令的 Agent：复用本地同一组工具，标准输出为 JSON。
node mcp-server/index.js --tools
node mcp-server/index.js --browser=edge --call chrome_list_tabs
'{"browser":"edge"}' | node mcp-server/index.js --call chrome_status -
```

首次调用前建议让客户端在托盘运行。单次命令不保留会话选择，可指定 `--browser=edge-2` 等精确实例 ID；`--daemon` 是守护模式，不是给 MCP 客户端填写的参数。

### Firefox / Camoucat 显示服务在线，但扩展未连接

如果旧版扩展一直显示「自动连接中」，升级到 1.4.1 后请在 `about:debugging#/runtime/this-firefox` 找到 **ChromeAgentBridge → 重新加载**，或重新临时载入 `dist/firefox-extension/manifest.json`。仅点「立即重连」不会重新读取清单。再让 Antigravity 调用 `chrome_list_browsers`，此类浏览器的路由名称为 `firefox`，无需重装 MCP。

原因：Gecko 的 [MV3 默认安全策略](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_Security_Policy)可能将本机 WebSocket 自动升级为 TLS，造成 1015 握手失败。新版仅在 Firefox 扩展页面为本机回环地址指定连接规则，不更改浏览器或网站的全局安全设置。

## 功能概览

通过 **本地 WebSocket MCP 后端 (`mcp-server/`)**、**通用浏览器扩展 (`extension/` 与 `dist/firefox-extension/`)** 与 **轻量级 Windows 托盘程序 (`desktop-tray/` → `dist/ChromeAgentBridge.exe`)** 直连你的日常桌面浏览器（**Chrome / Microsoft Edge / Brave / Opera / Vivaldi / Firefox**）：

- **多浏览器并发直连**：同一端口（`127.0.0.1:18923`）支持多个浏览器同时在线、互不挤下线；可通过 `chrome_list_browsers` / `chrome_select_browser` 切换默认目标，或在任意工具传 `browser: "edge"` / `"chrome"` / `"firefox"` 跨浏览器直达。
- **零侵入直连日常浏览器**：无需开启 `chrome://inspect/#remote-debugging`，直接复用日常浏览器的全部登录态与 Cookie，不抢占宿主桌面鼠标键盘焦点。
- **零配置自动发现与 Native Messaging 无感鉴权**：扩展启动后自动通过浏览器原生的 `Native Messaging`（`com.chrome_agent_bridge.host`）从本机用户目录自动获取端口与高熵鉴权密钥（无需手动复制粘贴 Token，也不把明文密钥写入任何编译产物），并持续自动探测本地 MCP / 桌面服务状态，上线即连、断线自愈。
- **全自动检测与平滑自更新（MCP + 扩展 + 托盘）**：桌面守护、MCP Hub 与浏览器扩展联动支持后台自动检测 GitHub 新版本并全自动拉取重建（`git pull --ff-only` + 智能按需编译）；更新完成后自动向在线扩展下发温和重载并主动重注已开标签页 HUD（无需强刷用户网页），独立 `--daemon` 后端更新后自动自举接替重启。
- **跨 iframe 与 Shadow DOM 穿透**：自动并发采集顶层与多层嵌套 iframe（`f<frameId>_e1`）及开放 Shadow DOM（支持 `host >>> inner` 语法）内的交互元素与滚动容器。
- **页面内简洁可视化与多重安全护栏**：提供虚拟光标、实线定位框、可自定义主题与强调色的停靠状态栏（HUD），支持精确域名边界保护、高风险操作（中文短语 + 英文词边界与 `evaluate` 高危 API 模式）暂停确认、**按拦截类别隔离的临时放行**、**标签页白名单隔离与 `ChromeBridge` 分组标识**，以及一键人工接管。
- **Windows 搜索与托盘守护**：构建生成的 `dist/ChromeAgentBridge.exe` 自动注册到 Windows 开始菜单（可在 Windows 搜索直接搜到 `ChromeAgentBridge`），支持后台守护、异步状态刷新、开机静默自启、关闭隐藏到托盘及完全退出。
- **GitHub 自动更新检测与确认提示**：Windows 托盘启动与扩展弹窗打开时自动对比本地版本/提交与 GitHub 最新分支状态；默认开启全自动拉取重建与平滑重载（亦可一键切换为手动确认）。

## 目录结构

```text
ChromeAgentBridge/
├─ mcp-server/              # 本地 MCP 服务与 WebSocket Hub/Peer 中继
│  ├─ index.js              # 入口转发
│  └─ src/
│     ├─ index.js           # MCP Stdio / --daemon 纯守护引导
│     ├─ config/constants.js
│     ├─ bridge/
│     │  ├─ auth.js           # 本机随机 Token 与 Origin 鉴权校验
│     │  ├─ browser-registry.js # 多浏览器注册表与按会话隔离路由
│     │  ├─ http-routes.js    # 本地 HTTP 状态、控制、关闭与更新路由
│     │  ├─ native-host.js    # Native Messaging 原生宿主与 HKCU 自动注册
│     │  ├─ ws-hub.js         # Hub/Peer 中继核心状态机与后台自更新循环
│     │  └─ updater.js        # GitHub 版本比对与拉取重建（兼 CLI 复用）
│     └─ tools/               # 模块化 MCP 工具集（共 34 个工具）
│        ├─ registry.js
│        ├─ status-tools.js
│        ├─ tab-tools.js
│        ├─ inspect-tools.js
│        ├─ action-tools.js
│        └─ debug-tools.js
├─ extension/                 # 通用多浏览器 Manifest V3 扩展
│  ├─ manifest.json
│  ├─ popup.html / popup.css
│  └─ src/
│     ├─ storage/state-store.js
│     ├─ background/          # cdp-core / cdp-actions / cdp-inspect / tab-guard / action-router
│     ├─ content/             # hud / snapshot (单次 Shadow DOM 与无 innerText 提取) / dom-actions / dom-events / dom-drag
│     └─ popup/               # 扩展弹窗控制界面
├─ desktop-tray/              # Windows 客户端、浏览器引导与托盘（C# WinForms）
├─ client/                    # Agent 适配器目录、独立配置读写与部署命令，编译到 mcp-server/dist/deploy.js
├─ shared/                    # 前后端共享工具（Semver 比对、回环 URL 校验与高风险关键词/代码模式规则）
├─ cua/                       # 可选的 trycua/cua 子模块，锁定上游原版
├─ cua-fast/                  # Windows Cua Driver 性能补丁、独立构建与实测
├─ tests/                     # 基于 node:test 的自动化回归测试套（auth/hub/failover/guards/snapshot-dom/updater）
└─ scripts/                   # 一键编译、客户端进程管理与带 Node 运行时的免安装打包
```

## MCP 工具列表（共 34 个）

> 所有操控与查询工具均支持可选 `browser` 参数（如 `"chrome"`、`"edge"`、`"firefox"` 或精确 `browserId`），未传时默认路由到当前默认浏览器。

### 多浏览器与状态控制（`status-tools.js`）
| 工具名 | 说明 |
| --- | --- |
| `chrome_list_browsers` | 列出当前所有在线的桌面浏览器实例、能力矩阵（`debugger`/`tabGroups`）与默认选择 |
| `chrome_select_browser` | 切换默认控制的目标浏览器（如 `edge`、`chrome`、`firefox`） |
| `chrome_status` | 查询扩展连接状态、暂停状态、HUD 配置与调试器挂载情况 |
| `chrome_check_update` | 比对本地仓库版本与 GitHub 最新提交，返回是否存在可用更新 |
| `chrome_set_status` | 更新页内 HUD 状态与提示文案，可选高亮目标元素 |
| `chrome_dialog` | 查询或处理原生 JS 弹窗（`alert` / `confirm` / `prompt` / `beforeunload`） |
| `chrome_detach_debugger` | 手动分离指定标签页的 `chrome.debugger`（消除调试横幅） |
| `chrome_reload_extension` | 触发扩展热重载（`chrome.runtime.reload`）并自动刷新活跃标签页 |

### 标签页与导航（`tab-tools.js`）
| 工具名 | 说明 |
| --- | --- |
| `chrome_list_tabs` | 列出桌面 Chrome 所有已打开标签页（含隔离模式授权状态） |
| `chrome_search_tabs` | 按标题、URL 与可选正文内容并发检索所有已打开标签页 |
| `chrome_open_tab` | 打开新标签页并等待加载完成（支持 `waitUntil: "domcontentloaded"` 快速返回） |
| `chrome_navigate` | 导航指定或当前活跃标签页到目标 URL（支持 `waitUntil: "domcontentloaded"`） |
| `chrome_reload_tab` | 刷新标签页（支持 `bypassCache` 强制跳过缓存与 `waitUntil`） |
| `chrome_history` | 历史记录后退（`back`）或前进（`forward`） |
| `chrome_select_tab` | 激活并聚焦指定 `tabId` 标签页 |
| `chrome_close_tab` | 关闭指定 `tabId` 标签页 |

### 页面感知与截图（`inspect-tools.js`）
| 工具名 | 说明 |
| --- | --- |
| `chrome_snapshot` | 采集交互元素（含跨 iframe、开放 Shadow DOM 及 `checked`/`expanded`/`selected` 状态）与滚动容器 `uid`，支持 `viewportOnly` 与 `compact`（精简无障碍语义视图） |
| `chrome_get_text` | 读取整页或指定 CSS 选择器（支持 `>>>` 穿透 Shadow DOM）的可见文本 |
| `chrome_screenshot` | 截取可见视口、局部元素裁剪放大、`annotate: true` 视觉编号标注（Set-of-Mark），或 `fullPage: true` 整页长截图 |

### 交互与批处理（`action-tools.js`）
| 工具名 | 说明 |
| --- | --- |
| `chrome_click` | 单击/多击元素或视口坐标，支持修饰键、右键/中键与 `trusted: true` CDP 硬件输入 |
| `chrome_double_click` | 双击元素或视口坐标 |
| `chrome_hover` | 移动虚拟光标至元素或坐标并派发悬停事件（支持 `trusted: true`） |
| `chrome_drag` | 平滑插值拖拽（支持 HTML5 `DragEvent` 与 `trusted: true`） |
| `chrome_fill` | 向输入框 / `textarea` / `contenteditable` 输入文本（兼容 React/Vue 受控组件） |
| `chrome_set_input_files` | 通过 CDP `DOM.setFileInputFiles` 直接为 `<input type="file">` 挂载本地文件（不弹系统选框） |
| `chrome_select_option` | 按 `value`/`text`（或 `values`/`texts` 数组）选择 `<select>` 单选/多选下拉项 |
| `chrome_check` | 幂等设置复选框、开关（`switch`）或单选框的勾选状态（仅在状态不一致时触发操作） |
| `chrome_press_key` | 派发键盘按键与组合键（`ctrl` / `shift` / `alt` / `meta`，支持 `trusted: true`） |
| `chrome_scroll` | 滚动页面、滚动目标元素进视口，或滚动指定局部容器（`containerUid`） |
| `chrome_wait` | 等待文本/选择器出现或消失（`hidden: true`）、URL 包含子串（`urlIncludes`）或固定延迟 |
| `chrome_batch` | 单次往返顺序执行多步浏览器动作（同标签同 frame 连续 DOM 操作自动合并执行） |

### 观测与求值（`debug-tools.js`）
| 工具名 | 说明 |
| --- | --- |
| `chrome_console` | 启用/读取/清空/关闭页面 Console 与未捕获异常缓冲区（支持按级别过滤） |
| `chrome_network` | 启用/读取/清空/关闭页面 HTTP/XHR/Fetch 请求观测（支持 `urlIncludes` 与 `failedOnly`） |
| `chrome_evaluate` | 在页面 `MAIN` 世界执行 JS 表达式或多语句（默认通过 `chrome.scripting` 不弹调试横幅；强 CSP 站点或跨 iframe 严格求值可传 `trusted: true` 走 CDP，统一支持 `BigInt`/循环引用/`Map`/`Set` 安全序列化） |

## 构建与使用

### 可选：Cua Fast 桌面驱动（Windows x64）

ChromeAgentBridge 的浏览器直连不依赖 [Cua](https://github.com/trycua/cua)。桌面任务可另用 Cua Fast，它是单独编译的原生驱动，不会替换 Codex 内置工具，也不会改变浏览器默认路由。先拉取本项目锁定的 Cua 源码：

```bash
# 新克隆项目时一并拉取
git clone --recurse-submodules https://github.com/GreenNa717/ChromeAgentBridge.git

# 已克隆项目时，在项目根目录执行
git submodule update --init --recursive -- cua
```

在带有 Rust MSVC 工具链、Windows SDK、MSVC x64 Spectre 缓解库的开发者终端中运行：

```powershell
npm run cua:build
# 需要对比原版时，改用以下命令构建两版、运行 Rust 测试并实测
npm --prefix mcp-server ci
npm run cua:build -- --baseline --test
npm run cua:bench
```

补丁只应用到临时副本，子模块保留原样。将 MCP 客户端的命令设为 `dist/cua-fast/cua-driver.exe` 的**绝对路径**，参数为 `["mcp", "--direct"]`。构建客户端前先生成驱动，`npm run build:client` 即会将它和相应许可打包；未构建驱动时仍可独立使用浏览器模式。

- **窗口稳定**：用 `get_window_state` 指定 `pid`、`window_id`、`tree_format:"elements"` 和 `include_screenshot:false`。一次取到控件令牌，再用 `run_steps` 顺序操作，在末尾 `observe:{}`。选择提交、切换窗口或重排控件前分批，不能复用已失效的令牌。
- **界面变化**：在同一步写 `wait_for` 和按名称定位的动作，精确窗口命中时只遍历一次。用 `expect` 检查结果，不必靠固定休眠。首次重试从 16 ms 起，逐步退回 100 ms。失败会停止，已执行的动作不自动重放。
- **需要看图**：默认仅在控件树不可用、降级或截断等情况下截图；涉及画布、布局、像素坐标时传 `include_screenshot:true` 获取新图。批处理中间不等待虚拟光标动画，单步和 `run_steps` 末步保留原行为。设置 `CUA_DRIVER_BATCH_PACING=full` 可恢复逐步等待动画。

测速使用独立的屏幕外 WinForms 窗口，按名称等待写入与预定位令牌写入各测 12 个输入框。两版分别预热后取三轮中位数，每轮从窗口独立回读。计时包含本地 MCP 往返和末尾观测，预定位组还包含首次扫描；不包含模型思考、网络和应用加载时间。

### 浏览器扩展与桥接客户端

> 仓库已将编译产物（`dist/`、`extension/dist/`、`mcp-server/dist/`）与本机随机鉴权文件移出 Git 跟踪，首次克隆或拉取后请先安装依赖并构建一次。

1. **安装依赖、运行测试与编译前后端及 Windows `.exe`**：
   ```bash
   npm install
   npm --prefix mcp-server install
   npm test
   npm run build
   ```
   > 完整构建会更新本项目运行中的客户端、开始菜单、现有快捷方式与已开启的自启动项，并刷新 Native Messaging 注册。使用 `npm run build:client` 可在同一次构建中额外打出免安装 ZIP。打包会读取本机 Node 许可，找不到时从官方仓库获取；离线可设置 `CAB_NODE_LICENSE` 为对应 Node 版本的 LICENSE 文件路径。`--no-reload` 可避免通知正在工作的扩展重载。

2. **加载浏览器扩展并完成一次本地配对（按内核二选一或同时加载）**：
   - **Chromium 系浏览器（Chrome / Microsoft Edge / Brave / Opera / Vivaldi 等）**：
     打开 `chrome://extensions/`（Edge 为 `edge://extensions/`、Brave 为 `brave://extensions/`）→ 开启 **开发者模式** → **加载已解压的扩展程序**，选择 `extension/` 目录。
   - **Mozilla Firefox（112+）**：
     打开 `about:debugging#/runtime/this-firefox` → **临时载入附加组件**，选择构建生成的 `dist/firefox-extension/manifest.json`（注：Firefox 原生不提供 `chrome.debugger` 接口，普通 DOM 交互、截图与 JS 求值完全可用，CDP 专属功能如 `trusted: true`、无选框文件直传、`console`/`network` 监听与 `fullPage` 长截图仅在 Chromium 系浏览器可用）。
   - **免密自动配对**：构建脚本与托盘启动时已自动将扩展固定 ID 写入当前用户 `HKCU` Native Messaging 注册表；加载扩展后即自动读取本机密钥与端口并连接，无需手动复制粘贴任何 Token。
   - **极简状态与高级折叠**：弹窗首页仅保留本地服务/自动配对实时状态、核心开关与自动更新状态；外观主题、安全规则及手动地址/密钥兜底已收拢至「高级设置」折叠区。
   - **状态栏自动恢复**：扩展启动或自动更新重载后，会自动向当前已打开网页温和重注 `content.js` 并守护宿主挂载，无需强刷网页即可直接显示页内状态栏（HUD）。

3. **启动托盘或连接 MCP**：
   - 可直接在 Windows 搜索输入 `ChromeAgentBridge` 打开托盘程序守护本地服务，或由 Antigravity / IDE 通过 `node mcp-server/index.js` 自动启动。
   - 托盘配置保存在 `%LOCALAPPDATA%\ChromeAgentBridge\config.json`，支持自定义 `Port`、`Theme`、`AutoStartDaemon` 与可选的 `NodePath`（留空则自动探测 `PATH` / `NVM_SYMLINK` / 常见安装目录）。

## 设计定位与同类对比要点

- **核心定位**：专精**日常桌面 Chrome 网页直连**（复用全部登录态、Cookie 与风控指纹，不占桌面键鼠焦点、不弹 `remote-debugging` 确认框）。
- **多会话与断连容错**：通过 `Hub/Peer` 中继 + 25s 协议心跳看门狗，支持 Peer 故障转移（Failover）接管；日常使用建议通过桌面托盘 `--daemon` 持续守护端口，避免短命会话退出引发切换抖动。
- **边界说明**：原生系统窗口（OS 设置、桌面客户端、本地文件管理器）与云端 CI/CD 并发无头压测不属于扩展桥接能力范围，分别由桌面级 Computer Use（如 `Cua` / `UFO`）与标准 `Playwright` 无头测试承担。
