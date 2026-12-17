# dsh-unity-pool

DSH 插件，把 Unity 编辑器接进 dsh 会话：

- **服务池 + 实例绑定**：一个 dsh 会话锁定一个 Unity 实例，MCP 调用按会话路由，多会话并行互不干扰；
- **内嵌会话窗**：在 Unity 编辑器里开一个 dsh web 窗口（WebView2），不用切浏览器；
- **令牌注入**：Unity 里右键对象 / 组件 / 属性 / 资产，或以拖拽落点的方式，把可读引用令牌送进输入框；
- **状态携带**：把截图、选中项、ui-snapshot、Console 采集进上下文；
- **编辑器启停**：启动 / 关闭 Unity、处理原生模态窗。

插件 `0.17.5` · Unity 包 `com.dsh.unity-capture` `0.9.6` · 依赖 dsh `0.2.1-rc.2+` 与 mcp-for-unity。

## 能力与入口

| 能力 | 用户入口 | Agent 入口 |
|---|---|---|
| 发现服务与实例 | 头部「Unity」胶囊 → 面板；dock 绑定芯片 → 扫描 | `unity_pool_status` / `unity_pool_scan` |
| 锁定实例 | dock 绑定芯片 → 点实例；面板「锁定」 | `unity_pool_bind` / `unity_pool_unbind` |
| 调 Unity MCP 工具 | — | `umcp_<工具名>`（原生注册）或 `unity_mcp(tool, params)` |
| 启动 / 关闭编辑器 | 面板「启动 Unity」区 | `unity_pool_launch` / `unity_pool_close` |
| 处理模态窗 | 面板「模态窗」区 | `unity_pool_dialog` |
| 状态携带 | 面板开关（总开关 + 8 项） | `unity_pool_state` |
| 令牌注入 | Hierarchy/Project 右键、Inspector 按钮、拖拽落点 | —（写入输入框，由用户发送） |
| 内嵌会话窗 | dock「桥接」 | — |

## 架构

```
Unity 工程  Packages/com.dsh.unity-capture（C#，Editor 目录）
  ├─ 右键菜单 / Inspector 按钮 ──POST /unity-pool/api/compose──┐
  ├─ 拖拽拦截（DragAndDrop）──────────────────────────────────┤
  └─ 内嵌窗：EditorWindow + 子 HWND + WebView2（纯 P/Invoke）─┐│
                                                             ││
dsh 宿主  lib/index.js（cordis 插件）                         ││
  ├─ 服务发现 / 实例发现 / 会话绑定 / MCP 代理（per-session Mcp-Session-Id + unity_instance）
  ├─ 原生工具注册 umcp_*
  ├─ compose hub：队列 / 桥接 / 心跳 / 多窗口互斥  ◀──────────┘│
  ├─ 回环 HTTP API（/unity-pool/api/*，仅 127.0.0.1）           │
  └─ 内嵌窗凭据签发（lib/dsh-auth.mjs，现签浏览器会话 cookie）  │
                                                             │
dsh 页面  lib/client.js（两个插槽）                            │
  ├─ 会话头部 utilities：「Unity」胶囊 + 面板（服务/实例/开关/启停/模态窗）
  └─ 输入框 dock：绑定芯片（含 ⇄ 桥接标志）、桥接芯片、注入泵（挂起等事件 → inputActions）◀┘
```

### 数据模型

| 概念 | 落点 | 说明 |
|---|---|---|
| 服务 Service | 配置 `services[]` | 一个 mcp-for-unity server（一个端口），如 `http://127.0.0.1:8080/mcp` |
| 实例 Instance | 服务发现结果 | 一个已连接的 Unity 编辑器，id 形如 `工程名@hash` |
| 绑定 Binding | `~/.dsh/unity-pool-state.json` | `sessionId → { serviceId, instanceId }`，一个会话只锁一个实例 |
| MCP 会话 | 内存 | 每 dsh 会话 × 服务一条 `Mcp-Session-Id`，每次 `tools/call` 另带 `unity_instance` 钉住实例 |
| 桥接 Bridge | 内存（TTL 90s） | `sessionId → { windowId, label, at, seq }`，`windowId` 是唯一投递持有者 |
| 内嵌窗归属 | 内存 | `windowId → { project, instanceId, pendingAt }`，桥接时据此把会话绑到那台 Unity |
| 注入队列 | 内存（TTL 60s，上限 50 条） | `sessionId → [{ id, text, mode, at }]`，mode ∈ `append` / `replace` / `caret` |

持久化文件 `~/.dsh/unity-pool-state.json` 只有四项：`bindings`、`stateSwitches`（旧全局层，迁移用）、`stateSwitchesBySession`、`toolUsage`。

## 安装

### dsh 侧

```powershell
# 1) 链接插件到 web profile
New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\web\node_modules\dsh-unity-pool" -Target "C:\Users\PC\dsh-unity-pool" -Force
New-Item -ItemType Junction -Path "C:\Users\PC\dsh-unity-pool\node_modules" -Target "C:\Users\PC\.dsh\profiles\node_modules" -Force

# 2) ~/.dsh/profiles/web/package.json：dependencies 加 "dsh-unity-pool": "link:C:/Users/PC/dsh-unity-pool"
#    dsh.profile.bundles 加 "dsh-unity-pool"（文件不要带 BOM）
# 3) ~/.dsh/profiles/web/cordis.patch.yml 加配置段（见下）

# 4) 重启 dsh web 生效
```

宿主改动必须重启 `dsh web`；客户端改动刷新页面即可。验证：`dsh --profile web --dump-config | grep unity-pool`。

### Unity 侧

```powershell
pwsh scripts/install-unity-capture.ps1 -ProjectPath "<Unity 工程根目录>"
```

等价的图形入口：面板底部「安装/更新」（`POST /unity-pool/api/install-capture`，把本仓库 `unity-package/com.dsh.unity-capture` 写进工程 `Packages/`）。装完执行 `Tools/DSH Bridge/设置…` 确认端点与工作区，点「测试连接」。

## 配置

```yaml
- id: unity-pool
  config:
    # ---- 服务池 ----
    services:
      - id: unity-e-line
        name: 'E线-8080'
        url: 'http://127.0.0.1:8080/mcp'
        startCommand: ['uvx', '--offline', '--from', 'mcpforunityserver==10.1.0',
                       'mcp-for-unity', '--transport', 'http', '--http-url', 'http://127.0.0.1:8080']
    probeIntervalMs: 10000        # 探活 + 实例发现间隔
    probeTimeoutMs: 3000          # 单次 MCP 请求超时
    scanPorts: [8080, 8081, 8082, 8083, 8084, 8090]
    scanPortTimeoutMs: 0          # 单端口预算；0 = max(2000, probeTimeoutMs×2)
    scanTimeoutMs: 20000          # unity_pool_scan 总预算，超时返回已完成部分 + timedOut
    autoAssign: true              # 未指定实例时自动分配
    enforceExclusive: true        # 仅在显式 force=false 时拒绝并行绑定（默认 force=true）
    connectHint: ''               # 系统提示里的连接说明，空则用内置文案

    # ---- 调用行为 ----
    busyWaitEnabled: true         # 编译/刷新期间自动等待
    busyMaxWaitMs: 10000
    busyWaitIntervalMs: 500
    callReconnectTimeoutMs: 20000 # 实例离线时给官方服务端重连的时间
    autoUnbindOnArchive: true     # 会话归档时解绑；实例掉线/域重载不解绑

    # ---- 启动 / 关闭编辑器 ----
    launchEnabled: true
    projects:
      - { name: '_P4_总装车间E线', path: 'C:\Users\Public\Project\_P4_总装车间E线', serviceId: 'unity-e-line' }
    editorPaths: []               # 显式 Unity.exe（优先于 editorRoots 扫描）
    editorRoots: ['C:\Program Files\Unity\Hub\Editor']
    allowVersionMismatch: true    # 版本不一致用已装版本打开并标 mismatch
    allowAnyProject: true         # 允许 launch 清单外工程
    launchLogDir: '~/.dsh/unity-pool-launch'
    launchWaitReadyMs: 120000
    launchPollIntervalMs: 2000
    launchArgs: []
    launchDialogCheckEnabled: true
    launchDialogCheckAfterMs: 8000
    dialogWatchEnabled: true      # 后台每 10s 扫模态窗，结果进 view.dialogs
    dialogPollIntervalMs: 10000
    autoDismissDialogs: []        # {match, option} 或 {match, close:true}
    autoDismissOnMCPFailure: false
    serverStartWaitMs: 30000
    closeWaitMs: 15000
    closeStopsServer: true        # 关掉最后一个实例后连 MCP 服务一起停

    # ---- 状态携带（默认全关）----
    stateEnabled: false
    stateGameScreenshot: false
    stateSceneScreenshot: false
    stateSelection: false
    stateUiSnapshot: false
    stateSerialized: false
    stateConsoleAll: false
    stateConsoleSelected: false
    stateConsoleError: false
    stateScreenshotMaxRes: 640
    stateDir: '~/.dsh/unity-pool-state'
    stateMaxChars: 8000
    stateSnapshotMaxChars: 8000
    stateSnapshotStyle: tree      # tree = Hierarchy 缩进树；map = 分层地图
    stateConsoleMaxChars: 6000
    stateConsoleCount: 50

    # ---- 原生工具 ----
    nativeToolsEnabled: true
    nativeToolSchema: compact     # 只留参数名/类型/required/enum；full = 完整 inputSchema
    nativeToolAllowlist: []       # 空 = 全部注册；列表外仍可经 unity_mcp 代理调用
    nativeToolDescChars: 120
    toolDetailMaxChars: 8000      # unity_pool_tool 单次预算

    # ---- 工具清单可见性预算 ----
    toolListThresholdChars: 8192
    toolListHeadChars: 4096
    toolListTailChars: 1024

    # ---- 错误携带 ----
    errorWatchEnabled: true
    errorWatchCount: 5
    errorWatchMaxChars: 2000
    errorWatchFetchMax: 50
    errorWatchStacktrace: true

    customToolsFirst: true        # 本工程自定义工具排在官方工具之前
```

以下键已无行为，仅为兼容旧配置保留：`stateRefreshMs`、`screenshotStaleMs`、`stateFirstTurnWaitMs`、`stateCollectCooldownMs`（采集早已改为手动触发，不存在后台轮询与自动补采）。

## Agent 工具

| 工具 | 作用 |
|---|---|
| `unity_pool_status` | 服务池 → 每服务实例列表（`Name@hash`、是否本会话激活）+ 本会话绑定 + 规则 + `launch` 清单 + 最近归档解绑；已绑定时附 `tools: {count, names}` 速查 |
| `unity_pool_scan` | 重探服务、重读实例、扫 `scanPorts` 发现新服务；全程有预算，超时返回 `timedOut` + `skippedPorts` |
| `unity_pool_bind` | 锁定实例（`instance` / `serviceId` / 自动分配）；每次绑定都重拉 `tools`（含 schema），并把该服务工具注册成 `umcp_*` |
| `unity_mcp` | 代理调用（先激活本会话 MCP 会话 → `tools/call`）；未知工具自动重拉清单，仍不存在则回可用工具名 + 相似名提示 |
| `unity_pool_unbind` | 释放绑定并关闭本会话 MCP 会话（同时重置错误携带游标） |
| `unity_pool_launch` | 解析编辑器版本 → 防重复打开 → 拉起 `-projectPath/-logFile` → 轮询实例 → 自动绑定；返 `pid` / `logFile` / `ready` |
| `unity_pool_close` | 优雅退出（`taskkill` 不带 `/F`）→ 超时返 `stillRunning`，`force=true` 强杀；顺手清陈旧 `UnityLockfile` |
| `unity_pool_dialog` | 枚举 / 点击（`BM_CLICK`）/ 关闭 Unity 原生 `#32770` 模态窗 |
| `unity_pool_state` | 手动采集一次状态快照并返回 `view.state.injectText`（下一条消息将注入的原文）；`refresh:false` 只读缓存 |
| `unity_pool_tool` | 按需读单个 MCP 工具的完整 `description + inputSchema`；不传 `name` 只列清单 + 是否暴露 + 使用次数 |

`umcp_*` 与 `unity_mcp` 等价并存：前者把工具声明直接摆进上下文（按声明体积付费），后者是兜底代理。工具太多时用 `nativeToolAllowlist` 收窄，列表外工具仍可代理调用。

## HTTP API

全部走 `/unity-pool/api/*`，仅接受回环来源（`127.0.0.1` / `localhost` / `[::1]`），其它 403。

| 方法与路径 | 作用 |
|---|---|
| `GET /status?sessionId=` | 服务 / 实例 / 绑定视图 |
| `GET /config` | 生效配置摘要 |
| `POST /scan` `{sessionId}` | 重探 + 端口扫描 |
| `POST /bind` `{sessionId, instance?, serviceId?, force?}` | 锁定实例，返回 `tools` |
| `POST /unbind` `{sessionId}` | 释放绑定 |
| `GET /state?sessionId=` | 状态携带缓存与视图 |
| `POST /state-refresh` `{sessionId}` | 手动采集一次；未绑定 400 `not-bound` |
| `POST /state-switch` `{sessionId, key, value}` | 运行时改开关，按会话持久化 |
| `GET /launch` | 工程清单 + 最近启动记录 |
| `POST /launch` `{sessionId, project?\|projectPath?, ...}` | 启动编辑器并等就绪、自动绑定 |
| `POST /close` `{sessionId, project?\|projectPath?\|pid?, force?}` | 关闭编辑器 |
| `GET /dialog?projectPath=&pid=` | 枚举模态窗 |
| `POST /dialog` `{action:'list'\|'click'\|'close', ...}` | 查看 / 选择 / 关闭模态窗（Windows） |
| `POST /install-capture` `{sessionId, projectPath?}` | 把 Unity 包写进工程 `Packages/` |
| `POST /bridge` `{sessionId, action:'acquire'\|'release', windowId?, project?}` | 建立 / 断开桥接；`acquire` 会顺带纠正绑定 |
| `GET /bridge?sessionId=` | 桥接视图（`bridges` / `embeds` / `activeSession`） |
| `POST /compose` `{text, mode, source, sessionId?, windowId?}` | Unity 侧投递令牌（未桥接 409 `no-bridge`）；目标会话按 `windowId` 取页面自报/桥接，`sessionId` 仅旧客户端兜底 |
| `GET /compose?sessionId=&windowId=` | 立即取件（兼心跳，只有持有该 `windowId` 的页面能取；首拉与旧页面用） |
| `GET /compose/wait?sessionId=&windowId=&timeout=` | 事件驱动取件：挂起到有件/桥接变化，超时空手返回（默认 25s，兼心跳） |
| `POST /compose/ack` `{sessionId, ids[]}` | 确认出队 |
| `GET /compose/view` | 注入队列诊断 |
| `GET /embed/auth?dshEmbed=&session=&project=` | 现签会话 cookie 后 302 进首页（内嵌窗专用） |
| `POST /embed/open` `{sessionId, windowId?}` | 经 umcp 让 Unity 开内嵌窗；Unity 不可用 409 `no-unity` |
| `POST /embed/close` `{windowId}` | 关内嵌窗 |
| `GET /session-title?sessionId=` | 会话名（取不到为 `null`，不用 id 冒充） |
| `POST /ui-active` `{ui, sessionId}` | 页面自报「我在看哪个会话」（dock 槽上报，新会话也挂；15s 心跳） |
| `POST /ui-seen` `{sessionId}` | 清未读 |
| `GET /session-state?ui=&sessionId=` | 内嵌窗标题栏取数：`title` / `running` / `phase`（`none`/`running`/`unread`） |

## 界面

**头部「Unity」胶囊**（会话 header，`order: 110`）：`● 实例名`，点开面板 —— 服务与实例列表（锁定 / 解绑 / 扫描）、「安装/更新」、状态携带开关（总开关 + 8 项）、「启动 Unity」工程清单（启动 / 关闭）、「模态窗」检查与选项。

**输入框上方 dock**（`order: 90`）：绑定芯片 = `● 实例名 ▾`，点开是服务池实例列表；未绑定时显示「绑定 Unity」。

**桥接两态**：

- 未桥接：dock 里出现独立「桥接」胶囊（未绑定时不显示；点后变「开窗中…」）；
- 已桥接：独立胶囊收起，状态并进绑定芯片 —— 边框转天蓝 `#0ea5e9`，实例名后出现 `⇄`，点 `⇄` 断开（窗口不关）。

圆点只管实例健康：绿 `#30a46c` 存活 / 红 `#e5484d` 掉线 / 灰 `#888` 未绑定。

## Unity 侧入口

| 位置 | 菜单 | 令牌 |
|---|---|---|
| Hierarchy / Scene | `GameObject/发送到 DSH 输入框/对象引用` | `[unity:obj]` |
| Hierarchy / Scene | `…/全部组件` | `[unity:comp]` ×N |
| Hierarchy / Scene | `…/UI 结构树` | `[unity:uitree]` |
| Project | `Assets/发送到 DSH 输入框/资产引用` | `[unity:asset]` |
| Project | `…/资产内容（Prefab 层级）` | `[unity:asset]` + 层级 |
| Inspector | 组件标题栏 `⇢ DSH` | `[unity:comp]` |
| Inspector | 属性右键 → `发送到 DSH 输入框` | `[unity:prop]` |
| Tools | `DSH Bridge/截屏 Game 视图`、`Scene 视图` | `[unity:shot]` + 落盘路径 |
| Tools | `DSH Bridge/设置…`、`查看状态`、`拖拽落点自检` | — |

令牌是可读文本，agent 直接据此定位：

```
[unity:obj]   Stage/Target  @ Assets/Scenes/Main.unity  ← Assets/Prefabs/Target.prefab
[unity:comp]  Stage/Target > MeshRenderer  @ Assets/Scenes/Main.unity
[unity:prop]  Stage/Target > MeshRenderer.m_Materials = ...  @ ...
[unity:asset] Assets/Prefabs/Target.prefab
[unity:shot]  Game 视图 → C:/proj/.dsh/unity-shots/20261119-174501_game.png
```

**拖拽落点**（拖 Hierarchy/Project 对象进内嵌窗）：窗口左半 → 基础栏，右半 → 详细栏，底部横条（内容区 12%，56–96pt）→ 视图栏（详细 + 当前视图快照）。落点按物理坐标几何判定，插入到输入框上次光标处，完成后窗口内弹 `已插入基础栏 · N 个对象 · M 行 · T ms`。

## 测试

```powershell
node scripts/smoke-test-v2.mjs        # 宿主：服务池 / 绑定 / 代理 / 启动关闭 / 状态携带 / 原生工具
node scripts/client-vm-smoke.mjs      # 客户端：胶囊与 dock、桥接泵、写入模式
node scripts/bridge-route-smoke.mjs   # 桥接与注入队列路由
node scripts/bridge-bind-smoke.mjs    # 桥接即绑定（归属 / 改绑 / 待绑重试）
node scripts/dsh-auth-smoke.mjs       # 内嵌窗 cookie 签发与 dsh 校验一致
bash scripts/run-gui-embed-test.sh <tag>   # 内嵌窗 GUI 真机自检（需有窗口的编辑器，跑测试工程）
```

纯脚本可验证的边界：Unity 拖拽、WebView2 渲染、模态窗真实点击都需要真机。

## 目录

```
lib/index.js          宿主插件：服务池 / 绑定 / 代理 / 启动关闭 / 状态携带 / 工具 / HTTP
lib/client.js         客户端：胶囊、dock、桥接泵、写入
lib/compose.mjs       注入队列 + 桥接状态机
lib/compose-http.mjs  compose / bridge 的 HTTP 适配
lib/dsh-auth.mjs      内嵌窗会话 cookie 现签
lib/mcp-client.js     streamable-HTTP MCP 薄客户端
unity-package/        Unity 侧 C# 包（DshCapture.cs 令牌与拖拽、DshEmbed.cs 内嵌窗）
scripts/              冒烟测试、安装 / 编译校验、GUI 自检
docs/                 架构与内嵌窗说明
```

## 已知限制

- 状态采集目前只有 `unity_pool_state` 与 `POST /api/state-refresh` 两个入口，面板里没有采集按钮（面板文案仍指向旧按钮）；
- 内嵌窗只支持 Windows（WebView2 + Win32）；macOS 未实现；
- 一个窗口同一时刻只桥接一个会话；同一会话多开时只有桥接记录里的 `windowId` 能取走注入；
- 工具清单是**服务级并集**，同服务多工程实例的自定义工具会混在一起，调用失败即说明当前实例没注册；
- 两个内嵌窗重叠时，容器窗归属靠「矩形含中心 + 面积最小」判定，极端重叠下 z 序可能错乱。
