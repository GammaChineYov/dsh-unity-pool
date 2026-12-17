# 宿主与客户端架构

插件分三层：Unity 侧 C# 包、dsh 宿主（Node）、dsh 页面（React 插槽组件）。本文写清各层职责与关键状态机；内嵌窗的 Win32/WebView2 细节见 [embed-window.md](embed-window.md)。

## 模块

| 文件 | 角色 |
|---|---|
| `lib/index.js` | 宿主插件（cordis）：服务池、实例发现、会话绑定、MCP 代理、原生工具、启动/关闭编辑器、模态窗、状态携带、全部 HTTP 路由 |
| `lib/mcp-client.js` | streamable-HTTP MCP 薄封装：`initialize` / `tools/list` / `tools/call` / `resources/read`，SSE + JSON，每 client 串行 |
| `lib/compose.mjs` | 桥接状态机 + 注入队列（纯内存，无 IO） |
| `lib/compose-http.mjs` | `compose` / `bridge` 的 HTTP 适配，桥接前调用 `hooks.onBridgeAcquire`，投递前调用 `hooks.onComposeSubmit` |
| `lib/dsh-auth.mjs` | 用 dsh 的持久化签名密钥现签浏览器会话 cookie |
| `lib/client.js` | 客户端：头部胶囊、dock 绑定芯片、桥接胶囊、注入泵；全部行内样式，不注入全局 CSS |

宿主拿到的注入项：`tools`、`webServer`、`systemPrompt`；客户端拿到 `slots`、`sessions` 与 session 级 `props.inputActions`。

## 服务与实例发现

- 每个服务 = 一个 mcp-for-unity 端点。`probe()` 按 `probeIntervalMs` 周期执行：GET 探活 → `resources/read` 读 `mcpforunity://instances` → 更新实例表。
- 发现失败不清空上次列表，只标 `instancesValid=false`；连续离线达阈值才把服务记离线（`offlineStreak`）。
- `scan()` 额外握手 `scanPorts` 里的端口，发现新服务并入池。单端口预算 `scanPortTimeoutMs`，整段预算 `scanTimeoutMs`（默认 20s）：超时返回已完成部分 + `timedOut`，端口级超时记 `skippedPorts`。探测/扫描都用 `Promise.allSettled` 隔离单服务异常。
- MCP 请求的超时器必须活到**响应体读完**。只覆盖到响应头会让「只回头不收尾」的端口永久占住串行链，表现为工具调用一直「运行中」。

## 绑定与调用路由

绑定是 `sessionId → { serviceId, instanceId }`，一个会话只锁一个实例，写盘持久化。

路由按两层钉住实例：

1. **会话级**：本会话在该服务上的 MCP 会话（`Mcp-Session-Id`）调一次 `set_active_instance`；
2. **调用级**（主）：每次 `tools/call` 都带 `unity_instance=<绑定实例>`，由官方 `UnityInstanceMiddleware` 在本次调用上解析。

为什么两层都要：本地镜像「已激活」与服务端会话状态可能脱节（服务重启、会话被清理、编辑器域重载都会重建会话）。只靠会话状态时，服务上只有一个实例会被官方自动选中而掩盖问题，一旦并存两个实例就整片 `instance_selection_required`。老服务端不认识 `unity_instance` 时自动降级为只用会话状态，只降一次。

其它调用期行为：

| 行为 | 规则 |
|---|---|
| 忙时等待 | 转发前探测 `isCompiling/isUpdating/progressCount`，忙则按 `busyWaitIntervalMs` 重试，上限 `busyMaxWaitMs`；探测失败视为可能忙，保守等待 |
| 工具集合动态变化 | 请求的工具不在缓存清单里 → 重拉 `tools/list` 再转发 |
| 工具名不存在 | 报错附当前可用工具名 + Levenshtein 相似名，不盲猜 |
| 错误携带 | 调用前后各探测一次 Console；新增 error 随本次结果返回（`errorWatch`），同批只报一次；游标在解绑/重建基线时归零 |
| 实例离线 | 给 `callReconnectTimeoutMs`（20s）让官方服务端重连；超时才判失败，并附 `editorState` 与检测到的模态窗 |
| 归档 | 只订阅 `session/disposed`：会话归档 → 解绑。实例掉线/域重载不解绑、不通知 |

## 原生工具

绑定成功后把该服务的 MCP 工具注册成 `umcp_<原名>`，模型上下文直接可见可调：

- `nativeToolSchema: compact`：参数只保留 `name / type / required / enum`，描述截到 `nativeToolDescChars`；完整 schema 用 `unity_pool_tool(name)` 按需读（预算 `toolDetailMaxChars`）。
- 注册键 = 服务。跨服务同名工具后绑定者接管；服务不再被任何会话绑定时注销该服务的 `umcp_*`；`stop()` 全量注销。
- 进程重启后按持久化绑定 `rehydrate`（确保 client → 拉工具 → 注册），否则「绑定还在、工具没了」。
- 未绑定会话能看到 `umcp_*` 但调用报「未锁定目标实例」。
- 清单是服务级并集：同服务多工程实例的自定义工具合并列出，个别工具不属于当前实例属正常。

## 状态携带

采集与注入是分离的两段：

- **采集**（手动）：`unity_pool_state` 或 `POST /api/state-refresh` → 按本会话开关逐项采集 → 写 `stateCaches[sessionId]`。没有后台轮询、没有绑定后自动采集、没有装配期补采；单项失败记 `ok:false` 并带原因，不整轮静默丢弃。
- **注入**（每回合一次）：`systemPrompt.context('unity-pool:state')` 读缓存原文 → `<unity_pool_state>` 块。按回合号去重，同回合各 step 一致；快照不变时文本逐字相同，宿主整段去重。

采集项：Game/Scene 截图（PNG 落 `stateDir/<sessionId>/`，上下文给路径）、当前选中项、选中物体 ui-snapshot（`tree` = Hierarchy 缩进树，`map` = 分层地图）、序列化字段、Console 全文 / 选中 / 仅 error。Console 选中以 `ConsoleWindow.m_ListView.selectedItems` 为准（域重载后 `m_LastActiveEntryIndex` 会是 -1 或越界），兜底 `m_LastActiveEntryIndex` → `m_ActiveText`；「缺脚本」类消息按 Unity 固定文案从 error 里剔除。

## 桥接与注入队列

桥接 = 「哪个页面有权接这个会话的注入」。

```
Unity ─ POST /compose {text, mode, sessionId?, windowId?} ─▶ 队列（按已桥接会话）
页面  ─ GET  /compose/wait?sessionId&windowId&timeout ─▶ 挂起等事件，有件/桥接变化即返回（兼心跳）+ ack
        （首拉用 /compose 立即拿初始状态；旧 host 没有 /wait 时退回 1.5s 短轮询）
```

- 一窗一桥接：同一 `windowId` 换绑到别的会话时先释放原会话；可开多个窗口，多个会话各自桥接。
- 心跳 90s 失效；心跳排序用单调 `seq`，同毫秒内也分先后。
- `windowId` 是唯一持有者：`drain` 校验不匹配就返回 `bridged:false, items:[]` 且**不刷新心跳**（不抢投递目标）。
- 投递目标：句柄是 `windowId`，不是会话 id。宿主按 `pickComposeTarget` 定位：本窗页面自报（`/ui-active`，切会话即报，5 分钟内有效）> 本窗当前桥接（`/bridge`，取件时刷新心跳）。Unity 报来的 `sessionId` 是开窗快照 + 2s 标题轮询的滞后副本，只在没有 `windowId`（旧客户端）或这扇窗当前没人接时才兜底；`windowId` 的工程归属与载荷 `workspace` 不符时不采信。
- 取件是事件驱动的：`submit` / `acquire` / `release` 直接唤醒挂起的 `/compose/wait`（`notify`），页面不再靠定时器猜；超时返回与心跳共用一次 `drain`。同一 `windowId` 重复挂起时旧连接先返回，不会越攒越多。
- 写入模式：`append`（引用块追加）、`replace`（整体替换草稿）、`caret`（插到输入框上次光标处）。三种都走 `inputActions`（`insertQuote` / `setDraft` / `insertText`），不碰 DOM。
- 队列 TTL 60s、上限 50 条；未桥接提交返回 409 `no-bridge`，不静默吞。

## 会话态（内嵌窗标题栏用）

| 事实 | 来源 |
|---|---|
| 会话名 | `sessionTitle.get()`（log-backed）；有会话但还没名字返回 `""`（Unity 用兜底标题），只有不知道在哪个会话时才返回 `null`（保持原样） |
| 运行中 | 会话事件派生的 `running` |
| 未读 | `running` 由 true → false 记 `uiDoneAt`，`ui-seen` 记 `uiSeenAt`，`doneAt > seenAt` 即 `unread` |
| 「我在看哪个会话」 | 页面 `POST /ui-active` 自报，宿主只存不判；上报点在输入条 dock（新会话没有会话头部槽），切会话即报 + 15s 心跳 |

`GET /session-state?ui=&sessionId=` 把三者合成一个响应，Unity 每 2s 拉一次。页面报过就以自报为准（含空白新会话），不再退回 Unity 记的旧 `sessionId`；自报超过 5 分钟未刷新按过期处理。

## 持久化

`~/.dsh/unity-pool-state.json`（`dataFile` 可改）：

```json
{ "bindings": {}, "stateSwitches": {}, "stateSwitchesBySession": {}, "toolUsage": {} }
```

写入走「临时文件 + rename」；损坏或首次运行按空状态处理。状态开关合并顺序：配置默认 ← 旧全局层（`stateSwitches`，迁移兼容）← 本会话覆盖层。

## 不变量

1. 回环限制：`/unity-pool/api/*` 只接受 `127.0.0.1` / `localhost` / `[::1]`，其余 403。
2. 绑定与桥接解耦：桥接失败不影响绑定，绑定失败不阻断桥接（只回 `bindingError`）。
3. 不伪造成功：`set_active_instance` 真转发、真结果；路由失败明确说「本次调用未在任何实例上执行」，绝不改投。
4. 页面写入只经 `inputActions`，不爬 DOM、不改 dsh 本体。
5. 客户端零全局副作用：全部行内样式，不改其它插件的样式。
