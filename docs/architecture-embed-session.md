# 内嵌会话窗口（Unity Editor 内 dsh web）技术方案

日期：2026-11-19（18:20 修订：web 点「桥接」改为「让 Unity 开窗」，新增 embed 通道与多窗口消费互斥）
状态：P0 完成、P1 完成（桥接 + 注入通道，已重启验收）、P2 骨架完成（宿主侧 + Unity 侧入口，WebView2 需放托管 DLL）

## 目标

在 Unity 编辑器里开一个可停靠窗口，直接是 **dsh web 本身**（不是重写的聊天 UI），支持：

1. 从 Hierarchy / Project 拖动对象与资产进窗口输入框；
2. Inspector 里右键组件、属性 → 「发到 DSH 输入框」；
3. 不切浏览器、不打断对话。

同时插件退化为纯 Unity 通道：**采集箱 / 剪切板 / 工具 / Skill 四个箱子与采集模式全部删除**，`dsh-toolbox` 方向废弃。

## 注入方式：桥接 + InputActions（关键决策）

最初考虑过两条路，都被否掉：

| 方案 | 否掉原因 |
|---|---|
| DOM 注入（找到 composer 节点，改 value 并派发 `input`） | 依赖前端 DOM 结构，改样式/类名即失效；React 受控组件下还可能丢失输入 |
| 给 dsh 上游加写入 API | 要改 dsh 本体，跟随版本升级维护 |

**最终方案：用 dsh 已经公开的 `InputActions`。** 源码级证据：

- `packages/client/ui-conversation/src/client/apply.ts`：session 级插槽装配时
  `ctx.uiSession.provide({ hooks: [...], props: ['inputActions'], resolve: ... props: { inputActions: shell.actions } })`
  —— 也就是说**任何 session-scope 插槽组件都收到 `props.inputActions`**；
- `packages/client/ui-conversation/src/client/contract/input.ts`：`InputActions` 提供
  `insertQuote(text)`（原子引用块，随消息以 Markdown blockquote 发出）、
  `setDraft(text)`（整体替换）、`insertText(text, span)`（按 span CAS 插入纯文本）。

插件挂在 `conversation.input.dock`（`kind: 'list'`, `scope: 'session'`, `owner: InputZone`），
因此**天生就有 `inputActions`**。用它写入 = 走契约，不爬 DOM，也不改上游。

### 数据流

```
Unity Editor (DshCapture.cs)
   └─ POST /unity-pool/api/compose { text, mode, source }
        └─ dsh-unity-pool host：投给「最近心跳的已桥接会话」
             └─ 插件 dock 组件：1.5s 轮询 /api/compose?sessionId=…
                  └─ props.inputActions.insertQuote() / setDraft()
                       └─ dsh 原生 composer（原子引用块，用户可单独删）
                  └─ POST /api/compose/ack 出队
```

## 桥接（bridge）语义

用户的约束：**一个内嵌窗口同一时刻只桥接一个会话；换会话时旧会话自动解绑；可开多个窗口 = 多个会话各自桥接。**

落点：

- `POST /unity-pool/api/bridge {action:'acquire'|'release', sessionId, windowId}`；
- `acquire` 时若同一 `windowId` 已绑别的会话，先自动释放旧会话（`stats.released` 记账）；
- 桥接靠轮询心跳保活，`90s` 无心跳即视为失效；
- Unity 侧不知道 sessionId，`/compose` 投给**最近心跳**的桥接会话；未桥接时返回 `409 no-bridge`，不静默吞掉；
- 内嵌窗口通过导航参数 `?dshEmbed=<windowId>` 自动 `acquire`；普通浏览器标签不自动抢目标，需手动点「桥接」胶囊。

### v0.16 修正：点「桥接」= 让 Unity 开窗，而不是把标签当桥

用户 2026-11-19 指出：在 web 上点「桥接」的意图是**让 Unity 打开这个会话的内嵌窗口**，由那个窗口去桥接。
原实现把当前浏览器标签 `acquire(windowId='tab')` 当投递目标 —— 结果 Unity 发的东西进了浏览器，用户还得自己切过去，等于没解决问题。

新链路：

```
web 点「桥接」
  └─ POST /unity-pool/api/embed/open { sessionId }
       └─ host 计算 windowId + navUrl(=/?dshEmbed=…&sessionId=…)
            └─ umcp execute_code → DshCapture.DshEmbed.Open(sessionId, url, windowId)
                 ├─ transport=embed      ：WebView2 子 HWND 挂在可停靠 EditorWindow 上
                 └─ transport=app-window ：降级 Edge --app 独立窗口（同 URL，同样自动桥接）
       └─ 窗口自己 GET /compose?windowId=… 并 acquire ⇒ 桥接成立
  └─ Unity 不可用（409 no-unity）→ 客户端**回退**把本标签 acquire，并在胶囊 note 里写明原因
```

胶囊三态：`桥接`（可点）/ `Unity 已桥接` / `本标签已桥接`（点一下 release，窗口不关）。

### 多窗口消费互斥（v0.16）

同一会话可能在浏览器标签 + Unity 内嵌窗同时打开。若两个页面都轮询 `/compose`，同一令牌会被 `insertQuote` 两次。
落点：桥接记录里的 `windowId` 是唯一「持有者」，`drain` 校验 `windowId` —— 不匹配返回 `bridged:false, items:[]`
**且不刷新心跳**（避免把投递目标抢过去）。

心跳排序也从「比 `at` 毫秒」改成「单调 `seq`」：同一毫秒内多个窗口 acquire 时，只比时间戳会退化成
"先遍历者永远赢"，投递目标随机。

## 宿主技术：WebView2 Core 层（P2）

已核实本机 `_mini`：WebView2 Runtime `157.0.4341.60` 已安装（HKLM WOW6432Node EdgeUpdate），用户无需额外装。

### 先否掉的两条路（都试过）

| 方案 | 结论 |
|---|---|
| WinForms `Form` + `WebView2` 控件 | **编译不过**。工程 API 兼容级别实际是 `netstandard2.1`（P4 的 csproj `TargetFramework` 实测），编译期引用集只有 `netstandard.dll`，Unity 的 compat shim 里**没有 `System.Windows.Forms`** |
| Edge `--app` 独立窗口 | **不是内嵌**。用户实测点一下就切应用焦点，与"嵌在 Unity 里"完全不是一个预期，已删除 |

`gree/unity-webview`（CEF 老内核、只能占 Game 视图）、iframe（Unity 不渲染网页）同样不行。

### 实际方案：Core controller 直挂 Unity 主窗口

```
CoreWebView2Environment.CreateAsync(null, userDataDir, null)
  → env.CreateCoreWebView2ControllerAsync(Unity 主窗口 HWND)
    → controller.Bounds = EditorWindow 矩形（物理像素）
    → controller.CoreWebView2.Navigate(url)
```

不建 Form、不 `SetParent`、不起独立进程 —— 是编辑器里的一块视图，点它不切应用。

**可行性依据（引用表实测）**：`Microsoft.Web.WebView2.Core.dll` 只引用
`mscorlib / System / System.Core / System.Drawing`，这四个在 Unity netstandard2.1 的
`compat/2.1.0/shims/netfx` 里都有；而 `Microsoft.Web.WebView2.WinForms.dll` 引用
`System.Windows.Forms` —— 所以**只用 Core 层，绝不引 WinForms 层**。

**全反射**（不 `using` 任何 WebView2 类型）：DLL 缺失时是运行时报一条可读错误，而不是让整个包
编译失败、连「发到 DSH 输入框」一起废掉。`System.Drawing.Rectangle` 也用反射构造。

随包分发：`Editor/Plugins/Microsoft.Web.WebView2.Core.dll`（NuGet net45）+ `Editor/Plugins/x86_64/WebView2Loader.dll`。
Loader 在代码里按绝对路径 `NativeLibrary.Load` 预加载一次，不依赖 Unity 的 DllImport 搜索路径。

已知风险：`controller.Bounds` 是相对父窗口客户区的物理像素，`EditorWindow.position` 是 GUI 点坐标，
高 DPI 与编辑器工具栏偏移可能需要一个常量校正（实测再定）。


## 拖拽：内嵌方案唯一的真难点

Unity 拖 Hierarchy 物体是**编辑器内部拖拽**，不产生 OS 级 drag，HTML5 `drop` 永远收不到；WebView2 还吃掉了非托管鼠标消息。

可行路径：

1. **Unity 侧收口**（推荐）：`EditorWindow` 装 `DragAndDrop`（`DragUpdated`/`DragPerform`），拖到窗口矩形内由 Unity 接管，
   取 `DragAndDrop.objectReferences` → 生成引用令牌 → 走 `/api/compose`。前提是窗口区域被子 HWND 覆盖，
   所以要在拖动开始时 `Hide()` 露出 Unity 层、`DragExited` 后 `Show()`。
2. **OS 级拖拽源**（实验）：拖动时构造真实 OS 拖放（`DoDragDrop`），WebView2 以 `AllowExternalDrop` 接收。

## 分期

| 期 | 内容 | 状态 |
|---|---|---|
| P0 | 删四箱 + 采集模式；废弃 dsh-toolbox | ✅ 完成 |
| P1 | 桥接 + InputActions 注入通道；C# 右键（对象/组件/属性/资产）+ 截屏落盘 | ✅ 完成，已重启验收 |
| P2 | 内嵌会话窗：host `/embed/open` 经 umcp 触发 + `DshEmbed.cs`（WebView2 反射 / Edge 降级） | 🟡 骨架完成；WebView2 需把 `Microsoft.Web.WebView2.*.dll` 放进工程 |
| P3 | 拖拽落点（Unity 接管 → 令牌） | 未开工 |

## 验收基线

- 宿主：`node scripts/bridge-route-smoke.mjs` 18 项（未桥接拒绝 / acquire / 投递 / 持有窗口拉取 / 非持有窗口拉空 / ack / 重复 ack / 换绑释放 / 最近心跳 / 队列不串 / embed 记录 / close / 不拦其它路由）
- 客户端：`node scripts/client-vm-smoke.mjs` 69 项全绿，含 6 项桥接行为（append→insertQuote、replace→setDraft、未桥接不消费、泵不渲染 UI、胶囊状态）+ 6 项 v0.16（点桥接先开窗、成功不占标签、失败回退、文案、release、轮询带 windowId）
