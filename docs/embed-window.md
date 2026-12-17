# 内嵌会话窗

在 Unity 编辑器里开一个可停靠窗口，装载的是 **dsh web 本体**（不是重写的聊天 UI）：能输入、能看历史、能用 `inputActions` 接收 Unity 送来的令牌。每个 dsh 会话一个独立窗口，窗口自己桥接。

## 打开流程

```
dsh 页面 dock 点「桥接」
  └─ POST /unity-pool/api/embed/open { sessionId }
       ├─ 宿主算 windowId + 导航 URL（/unity-pool/api/embed/auth?dshEmbed=…&session=…&project=…）
       ├─ umcp execute_code → DshCapture.DshEmbed.Open(sessionId, navUrl, windowId)
       │     └─ 建 EditorWindow + 子 HWND + WebView2 controller → Navigate(navUrl)
       └─ 记录归属 embedOwner[windowId] = { 当前绑定实例 }
  └─ 窗口页面挂载后自己 POST /bridge { action:'acquire', windowId }
  └─ Unity 不可用（409 no-unity）→ 页面回退：本标签 acquire(windowId='tab')，并在胶囊 note 写明原因
```

Unity 侧只认 `(sessionId, navUrl, windowId)` 三参，URL 规则全由宿主算，免得两边各写一套。

## 承载方式

窗口结构：`EditorWindow`（Unity 自绘标题/边框）+ 自建子 HWND（承载位）+ WebView2 controller 挂在该子窗口上。

| 承载方式 | 结果 |
|---|---|
| `WS_CHILD` 子窗口挂 Unity 主窗口 | 不显示：Unity 的 D3D11 flip-model 交换链把子窗口盖住，只剩编辑器底色 |
| `WS_POPUP` + owner = 承载本窗的 Unity 顶层容器窗 + `WS_EX_TOOLWINDOW` | 正常渲染，贴住窗口矩形，任务栏不新增条目，随 owner 最小化/遮挡 |

创建时不带 `WS_VISIBLE`，随后 `ShowWindow(SW_SHOWNA)`：出现时不抢 Unity 焦点。**不要**加 `WS_EX_NOACTIVATE` —— 会连键盘一起收不到，输入框没法打字。窗口被切走时 `OnBecameInvisible` → `SW_HIDE`，切回再显示。

### owner 会换人

Unity 的每个顶层窗都是 `UnityContainerWndClass`。窗口 dock 着时本窗画在主窗里，容器就是主窗；一旦拖成浮动窗，Unity 给这个窗**新建**一个独立容器。所以 owner 必须定期复检（0.5s 一次），不能只在「旧 owner 已销毁」时重找 —— 主窗永远活着，浮窗态下会一直认主窗，宿主窗与浮窗容器成了同 owner 的兄弟，后建的容器整块压上去，用户看到的就是**浮窗一片空白**。

复检做三件事：`FindContainerWindow` 重认（同进程 + 同类名 + 矩形包含内容区左上角 + 面积最小）→ `SetWindowLongPtr(GWLP_HWNDPARENT)` 改 owner → 主动重插，保证宿主窗在新容器之上。

## WebView2 集成

**只用 Core 层，且全反射 / 全 P/Invoke**：包里不带 `Microsoft.Web.WebView2.Core.dll`，也不 `using` 任何 WebView2 类型。缺 DLL 时是一条可读的运行时错误，而不是整包编译失败、连「发送到 DSH 输入框」一起废掉。

为什么不用托管封装：在 Unity Mono 下，`CoreWebView2Environment.CreateAsync` 直接 `0xc0000374 STATUS_HEAP_CORRUPTION`（换 SDK 版本同样崩；同进程只调 Loader 原生导出则正常）。坏的是「托管对象当 COM 回调」（CCW）这条路，所以回调全部用 `GetFunctionPointerForDelegate` + 手搓 vtable 走原生。

```
ICoreWebView2Environment : 3 CreateCoreWebView2Controller, 5 get_BrowserVersionString
ICoreWebView2Controller  : 4 put_IsVisible, 6 put_Bounds, 24 Close, 25 get_CoreWebView2
ICoreWebView2            : 5 Navigate
```

坑：vtable 回调里拿到的接口指针**必须先 `AddRef` 再投递到主线程**，否则回到主线程时指针已释放（表现为读出 `0x2C7` 这类垃圾值，随后 NRE）。

`WebView2Loader.dll` 随包分发在 `Editor/Plugins/x86_64/`，代码里按绝对路径 `NativeLibrary.Load` 预加载一次，不依赖 Unity 的 DllImport 搜索路径。`controller.Bounds` 是相对父窗口客户区的物理像素，`EditorWindow.position` 是 GUI 点坐标，高 DPI 下需要常量校正。

## 凭据

WebView2 用独立 user-data 目录（`%TEMP%\dsh-webview2-<windowId>`），没有浏览器的 cookie。不带凭据只会看到 `dsh web authentication required`。

`?token=` 不可靠：dsh 的启动 token 每进程随机，只出现在启动打印的 URL 里，dsh 一重启就变，内嵌窗跟着失效。

实际方案：dsh 的浏览器会话 cookie 用**持久化密钥**签名，密钥在 `$DSH_HOME/.credentials.yaml` 的 `records['client-connection/browser-session'].payload.secret`：

```
cookie 名 = 'dsh-auth-' + base64url(sha256(authority))
cookie 值 = 'v1.' + base64url(JSON{v:1,authority,issuedAt,expiresAt})
                + '.' + base64url(HMAC-SHA256(secret, body))
```

`lib/dsh-auth.mjs` 现签一枚（29 天，dsh 上限 30 天），由同源 `GET /unity-pool/api/embed/auth` 先 `Set-Cookie` 再 `302` 进首页；WebView2 收到响应就把 cookie 存进自己的 profile，跨 dsh 重启依然有效。签发后本地按 dsh 的 `authenticate()` 规则自检一遍再交给 Unity，免得窗口打开又是 401。密钥读不到时 `/embed/open` 退回 `?token=`（`body.token` 或 `DSH_WEB_TOKEN`）。

authority 取请求的 `Host`，必须与 dsh 端一致；payload 的 `expiresAt - issuedAt` 超过 dsh 的 `cookieMaxAgeDays` 会被判非法。

## 页面里的桥接

内嵌窗页面带三个参数：`?dshEmbed=<windowId>&session=<sessionId>&project=<实例名>`。

- `dshEmbed`：窗口身份，`acquire` / `drain` 都用它；
- `session`：直接落到该会话（dsh 的深链参数名是 `session`）；
- `project`：Unity 自报工程名。dsh 重启后宿主归属表是空的，而窗口还开着、不会重走 `/embed/auth` —— URL 里这份 `project` 是唯一还记得「我是哪台 Unity」的地方。

### 桥接即绑定

窗口挂载就 `acquire`，此前只建立投递通道、不管绑定，于是会出现「已桥接（⇄ 天蓝）但实例胶囊还是灰点『绑定 Unity』」的割裂状态。现在 `acquire` 先问钩子 `composeHooks.onBridgeAcquire` → `pool.bindToWindowOwner`：

1. 查归属 `embedOwner[windowId]`（`/embed/auth?project=` 或 `/embed/open` 写入）；
2. 没绑 → 绑上；绑在别的实例 → 改绑到这台 Unity（`force:true`，并行开发不拦）；
3. 查不到归属 → 什么都不做（普通标签 `windowId='tab'`、实例还没扫到）。

绑定失败只回 `bindingError`，不阻断桥接：桥接是投递通道，绑定是拖拽目标，两者解耦。

### 状态当场可见

| 断点 | 处理 |
|---|---|
| `acquire` 的响应没被页面使用（界面靠 5s 轮询，先看到「⇄ + 灰点」） | `acquire` 成功后立刻 `storeLoad()` 拉权威状态，绑定与 `⇄` 同帧出现 |
| `acquire` 时实例没就绪（域重载中实例列表短暂为空） | 归属记 `pendingAt`，`probe()` 每轮补绑，最多 10 分钟；绑上（自动或手点）即清，不跟用户抢方向盘 |
| dsh 重启后桥接表清空 | 挂起的取件断开即重连（800ms 退避），拿到 `bridged:false` 时按会话级判据补发一次 `acquire`（5s 节流），两个内嵌窗不会互抢 |

## 标题栏

标题 = 会话名 + 阶段标记，唯一取数口是宿主：

```
GET /unity-pool/api/session-state?ui=<windowId>&sessionId=<绑定值>
  → { sessionId, title, running, phase }   phase ∈ none / running / unread
POST /unity-pool/api/ui-seen { sessionId }  → 清未读
```

每 2s 拉一次，线程池发请求，不占主线程。`title` 三种取值要分清：`null` = 不知道在哪个会话（保持原样）；`""` = 知道会话但还没有名字（用兜底标题）；非空 = 会话名。**不用 sessionId / cwd 冒充**。不要改成读页面 `document.title`，也不要自造 COM 回调进页面取值 —— 那条路会把编辑器打成堆损坏。域重载后 `titleContent` 不被序列化，所以标题与 phase 先持久化顶住，下一轮轮询校正。

「在哪个会话」由页面自报（`POST /ui-active`），上报点在输入条 dock —— 新会话页没有会话头部槽，只靠头部会漏报，表现为「标题停在旧会话、拖进去的引用跑进旧会话」。切会话立即报，之后 15s 心跳。

## 多窗口

- 窗口注册表 `Windows[windowId] → DshEmbedWindow`，每个 dsh 会话一个实例，用 `CreateInstance` 而不是 `GetWindow<T>`（后者按「类型 + 标题」复用，多开时全指向同一个实例，第二个会话把第一个顶掉）。
- 同一会话可能在浏览器标签与内嵌窗同时打开，只有桥接记录里的 `windowId` 能取走注入（见 [architecture.md](architecture.md) 桥接节）。
- 拖拽命中判据是几何 + 注册表：`HitHostZone(x, y)` 逐个窗口试 `HitRect`，命中就返回 `{windowId, zone}`；提示层只写命中窗口，其余一律清空。

## 诊断

- `DshEmbed.Probe()` 返回窗口状态（host/owner 句柄、rect、transport、标题来源、WebView2 是否 ready），`Tools/DSH Bridge/查看状态` 直接看。
- GUI 自检：`scripts/gui-selftest/DshEmbedGuiTest.cs`（`[InitializeOnLoad]` 自动开窗、轮询 Probe、截主窗口、写报告），批处理入口 `bash scripts/run-gui-embed-test.sh <tag>`。batchmode 验不了视图创建（无窗口、消息循环不转），必须在有窗口的编辑器里跑。
