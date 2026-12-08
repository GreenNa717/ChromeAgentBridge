# ChromeAgentBridge

通过 **本地 WebSocket MCP 后端 (`mcp-server/`)**、**通用浏览器扩展 (`extension/` 与 `dist/firefox-extension/`)** 与 **轻量级 Windows 托盘程序 (`desktop-tray/` → `dist/ChromeAgentBridge.exe`)** 直连你的日常桌面浏览器（**Chrome / Microsoft Edge / Brave / Opera / Vivaldi / Firefox**）：

- **多浏览器并发直连**：同一端口（`127.0.0.1:18923`）支持多个浏览器同时在线、互不挤下线；可通过 `chrome_list_browsers` / `chrome_select_browser` 切换默认目标，或在任意工具传 `browser: "edge"` / `"chrome"` / `"firefox"` 跨浏览器直达。
- **零侵入直连日常浏览器**：无需开启 `chrome://inspect/#remote-debugging`，直接复用日常浏览器的全部登录态与 Cookie，不抢占宿主桌面鼠标键盘焦点。
- **Hub / Peer 多会话隔离与本地鉴权**：多路 MCP 会话携带独立 `sessionId` 复用本地 Hub，各会话私有的默认浏览器选择互不串扰；本地 HTTP 与 WebSocket 服务强制校验回环 `Host`（防 DNS Rebinding）与扩展协议 `Origin`，严禁 URL Query 传参，浏览器扩展通过首帧 `auth` 完成与 `%LOCALAPPDATA%\ChromeAgentBridge\bridge-token` 的常时比对（构建产物绝不内嵌明文密钥）。
- **跨 iframe 与 Shadow DOM 穿透**：自动并发采集顶层与多层嵌套 iframe（`f<frameId>_e1`）及开放 Shadow DOM（支持 `host >>> inner` 语法）内的交互元素与滚动容器。
- **页面内简洁可视化与多重安全护栏**：提供虚拟光标、实线定位框、可自定义主题与强调色的停靠状态栏（HUD），支持精确域名边界保护、高风险操作（中文短语 + 英文词边界与 `evaluate` 高危 API 模式）暂停确认、**按拦截类别隔离的临时放行**、**标签页白名单隔离与 `ChromeBridge` 分组标识**，以及一键人工接管。
- **Windows 搜索与托盘守护**：构建生成的 `dist/ChromeAgentBridge.exe` 自动注册到 Windows 开始菜单（可在 Windows 搜索直接搜到 `ChromeAgentBridge`），支持后台守护、异步状态刷新、开机静默自启、关闭隐藏到托盘及完全退出。
- **GitHub 自动更新检测与确认提示**：Windows 托盘启动与扩展弹窗打开时自动对比本地版本/提交与 GitHub 最新分支状态；发现新版本时展示提示并询问用户是否立即更新，确认后自动执行 `git pull --ff-only` 与全量重构建（无未提交修改保护）。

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
│     │  ├─ ws-hub.js         # Hub/Peer 中继核心状态机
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
├─ desktop-tray/              # 原生轻量 Windows 托盘程序 C# 源码（ProcessRunner / BridgeProcessManager / MainForm）
├─ shared/                    # 前后端共享工具（Semver 比对、回环 URL 校验与高风险关键词/代码模式规则）
├─ tests/                     # 基于 node:test 的自动化回归测试套（auth/hub/failover/guards/snapshot-dom/updater）
└─ scripts/build.mjs          # 一键编译（需在首次克隆后运行以生成 dist/ 与本地 Token）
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

> 仓库已将编译产物（`dist/`、`extension/dist/`、`mcp-server/dist/`）与本机随机鉴权文件移出 Git 跟踪，首次克隆或拉取后请先安装依赖并构建一次。

1. **安装依赖、运行测试与编译前后端及 Windows `.exe`**：
   ```bash
   npm install
   npm --prefix mcp-server install
   npm test
   npm run build
   ```
   > 构建脚本会确保本机用户目录下已生成高熵鉴权 Token（绝不写入扩展源码或编译产物）；若后续仅修改 JS 或 C# 源码，可分别执行 `npm run build:js` 或 `npm run build:exe`。

2. **加载浏览器扩展并完成一次本地配对（按内核二选一或同时加载）**：
   - **Chromium 系浏览器（Chrome / Microsoft Edge / Brave / Opera / Vivaldi 等）**：
     打开 `chrome://extensions/`（Edge 为 `edge://extensions/`、Brave 为 `brave://extensions/`）→ 开启 **开发者模式** → **加载已解压的扩展程序**，选择 `extension/` 目录。
   - **Mozilla Firefox（112+）**：
     打开 `about:debugging#/runtime/this-firefox` → **临时载入附加组件**，选择构建生成的 `dist/firefox-extension/manifest.json`（注：Firefox 原生不提供 `chrome.debugger` 接口，普通 DOM 交互、截图与 JS 求值完全可用，CDP 专属功能如 `trusted: true`、无选框文件直传、`console`/`network` 监听与 `fullPage` 长截图仅在 Chromium 系浏览器可用）。
   - **首次本地配对**：打开桌面托盘点击「**复制本机配对密钥 (Bridge Token)**」（或运行 `npm run token` 查看），粘贴到浏览器扩展弹窗底部的密钥输入框点击「**保存密钥**」即可永久存于 `chrome.storage.local`。
   - 后续修改代码后运行 `npm run build`，脚本会自动通知在线扩展热重载并刷新当前受控标签页。

3. **启动托盘或连接 MCP**：
   - 可直接在 Windows 搜索输入 `ChromeAgentBridge` 打开托盘程序守护本地服务，或由 Antigravity / IDE 通过 `node mcp-server/index.js` 自动启动。
   - 托盘配置保存在 `%LOCALAPPDATA%\ChromeAgentBridge\config.json`，支持自定义 `Port`、`Theme`、`AutoStartDaemon` 与可选的 `NodePath`（留空则自动探测 `PATH` / `NVM_SYMLINK` / 常见安装目录）。

## 设计定位与同类对比要点

- **核心定位**：专精**日常桌面 Chrome 网页直连**（复用全部登录态、Cookie 与风控指纹，不占桌面键鼠焦点、不弹 `remote-debugging` 确认框）。
- **多会话与断连容错**：通过 `Hub/Peer` 中继 + 25s 协议心跳看门狗，支持 Peer 故障转移（Failover）接管；日常使用建议通过桌面托盘 `--daemon` 持续守护端口，避免短命会话退出引发切换抖动。
- **边界说明**：原生系统窗口（OS 设置、桌面客户端、本地文件管理器）与云端 CI/CD 并发无头压测不属于扩展桥接能力范围，分别由桌面级 Computer Use（如 `Cua` / `UFO`）与标准 `Playwright` 无头测试承担。
