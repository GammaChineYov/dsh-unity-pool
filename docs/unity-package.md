# Unity 侧包（com.dsh.unity-capture）

Unity 编辑器插件，装在工程 `Packages/com.dsh.unity-capture`。职责三件：把对象/组件/属性/资产变成可读令牌投给 dsh、按拖拽落点把内容插到输入框、提供内嵌会话窗（`DshEmbed.cs`，见 [embed-window.md](embed-window.md)）。

```
Editor/DshCapture.cs   设置、令牌构造、投递、右键菜单、Inspector 按钮、拖拽拦截
Editor/DshEmbed.cs     内嵌窗、WebView2 P/Invoke、owner 复检、标题栏轮询、落点几何
Editor/Plugins/x86_64/WebView2Loader.dll
```

## 设置

`Tools/DSH Bridge/设置…`，存在 `EditorPrefs`：

| 项 | 键 | 默认 |
|---|---|---|
| 端点 | `DshBridge.Endpoint` | `http://127.0.0.1:3080` |
| 工作区 | `DshBridge.Workspace` | 工程根（`Assets` 的父目录），截屏落 `<工作区>/.dsh/unity-shots/` |
| 超时 | `DshBridge.TimeoutSec` | 10s |
| 写入模式 | `DshBridge.ComposeMode` | 0 = 追加（引用块），1 = 替换草稿 |

投递走 `POST <端点>/unity-pool/api/compose`，载荷 `{workspace, sessionId, windowId, text, mode, source}`。`sessionId` 取当前内嵌窗正在看的会话；它来自 2s 一轮的标题轮询，窗口里刚点「新会话」时还是旧的，所以同时报 `windowId`——宿主按「这扇窗页面自报的当前会话」校正目标（`pickComposeTarget`），避免引用投进旧会话、页面永远拉不到。

## 菜单与令牌

| 位置 | 菜单 | 产出 |
|---|---|---|
| Hierarchy / Scene | `GameObject/发送到 DSH 输入框/对象引用` | `[unity:obj] 路径 @ 场景` |
| Hierarchy / Scene | `…/全部组件` | 每个组件一条 `[unity:comp]` |
| Hierarchy / Scene | `…/UI 结构树` | `[unity:uitree]` + 缩进树（含 rect / active） |
| Project | `Assets/发送到 DSH 输入框/资产引用` | `[unity:asset] path（guid:…）` |
| Project | `…/资产内容（Prefab 层级）` | 资产 + 全节点（含组件名） |
| Inspector | 组件标题栏 `⇢ DSH` | `[unity:comp] 路径 > 组件 @ 场景` |
| Inspector | 属性右键 → `发送到 DSH 输入框` | `[unity:prop] 路径 > 组件.字段 = 值 @ 场景` |
| Tools | `DSH Bridge/截屏 Game 视图` / `Scene 视图` | `[unity:shot] Game 视图 → <绝对路径>` |
| Tools | `DSH Bridge/查看状态` | 内嵌窗 Probe + 连接状态 |
| Tools | `DSH Bridge/拖拽落点自检` | 落点几何与命中自检 |

令牌是可读文本，agent 直接据此定位，不需要额外协议：

```
[unity:obj]   Stage/Target  @ Assets/Scenes/Main.unity
[unity:obj]   Stage/Target [@DZTopViewState.rtsCamera = id:-4128]  @ ...   ← 父链引用者谓词
[unity:comp]  Stage/Target > MeshRenderer  @ Assets/Scenes/Main.unity
[unity:prop]  Stage/Target > MeshRenderer.m_Materials = MeshMaterial Assets/Materials/A.mat  @ ...
[unity:asset] Assets/Prefabs/Target.prefab（guid:…）
[unity:shot]  Game 视图 → C:/proj/.dsh/unity-shots/20261119-174501_game.png
```

路径语法与 scenesearch 插件同源：通过**反射**调用 `WuLing.Editor.SceneSearch.SceneSearchPaths` 的 `Build / ComponentPath / PropertyQuery` 及其 `Extended` 版，不编译期依赖。装了插件时，串与「复制路径」「复制路径（扩展）」「复制组件路径（扩展）」逐字一致（含父链引用谓词与 prefab 标注）；没装时退回本地简化路径（能看，只是名字含 `/ @ = [ ]` 的节点不会自动写成 `[@name = '…']`，也没有引用谓词）。不把语法抄一份进来是硬要求：抄了就有两份真源，插件改了这边不跟，最后「复制能查到、拖拽查不到」。

## 拖拽落点

拖 Hierarchy / Project 里的对象进内嵌窗，按几何位置决定插入什么：

| 落点 | 栏位 | 内容 |
|---|---|---|
| 窗口左半 | 基础栏 | 一行令牌 + `gfind:` 查询串 + `instanceID` |
| 窗口右半 | 详细栏 | 基础 + 组件清单 + 每组件字段（Inspector 可见项）+ UI 树（RectTransform 时）+ 父链引用 + 反向引用查询 `[@* = objid:<id>]` |
| 底部横条（内容区 12%，56–96pt） | 视图栏 | 详细 + `[unity:shot] 当前视图快照 → <路径>` |

预算：单条消息 ≤ 12000 字符、单组件 ≤ 40 字段、组件 ≤ 12 个、UI 树 ≤ 120 节点、数组预览 ≤ 3 项、父链 ≤ 6 级。超限截断并标注。

规则：

- 每帧 `DragAndDrop.objectReferences` 判拖拽活跃 + 屏幕物理坐标命中窗口矩形 → `HitHostZone` 返回 `{windowId, zone}`；提示层只写命中窗口，多开时其余一律清空。
- 插入用 `mode: 'caret'`，落到输入框上次光标处 —— 用户写半句话时拖东西进来不会被推到句末。
- 完成后窗口内弹 `已插入基础栏 · N 个对象 · M 行 · T ms`。
- 拖拽期间 `DragAndDrop.visualMode = Copy`；对象快照在拖拽开始时就抓住（拖拽结束后 Unity 会清空 `objectReferences`）。

## 内嵌窗

见 [embed-window.md](embed-window.md)。入口是宿主 `POST /api/embed/open` 经 umcp 调 `DshCapture.DshEmbed.Open(sessionId, navUrl, windowId)`；也可在 Unity 里手动 Add Tab（空窗走 `/embed/auth?project=<工程名>` 自举，靠工程名认领归属）。

## 离线编译校验

改完 C# 不必开编辑器就能查语法/类型错误 —— 用 Unity 自带 Roslyn 编译整个包：

```powershell
pwsh scripts/check-unity-capture.ps1
```

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `发送失败：Cannot connect` | `dsh web` 没跑 | 启动 dsh web |
| `404` | unity-pool 插件未加载或版本过旧（无 `/api/compose`） | 重启 dsh web，确认插件在 bundles 里 |
| 发送成功但输入框没反应 | 该会话页面没开，或没有窗口持有桥接 | 打开该会话页面 / 点 dock「桥接」或开内嵌窗 |
| `409 no-bridge` | 该会话未桥接 | 桥接后再发 |
| 内嵌窗白屏 / 一片空白 | owner 认错容器窗（浮窗态） | `查看状态` 看 host 与 owner；等 0.5s 复检或重开窗 |
| 内嵌窗 401 | cookie 未写入（密钥读不到） | 检查 `$DSH_HOME/.credentials.yaml`；兜底用 `?token=` |
