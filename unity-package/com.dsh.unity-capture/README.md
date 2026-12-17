# DSH Unity Bridge（Unity Editor 桥）

把 Unity 编辑器里的对象 / 组件 / 属性 / 资产送进当前 DSH 会话的输入框，不用切窗口、不打断对话；并提供编辑器内嵌的 dsh 会话窗。

- 发送端：本包（`Editor/DshCapture.cs`、`Editor/DshEmbed.cs`）
- 接收端：`dsh-unity-pool` 插件（`POST /unity-pool/api/compose`，由页面把令牌写进输入框）

## 安装

1. DSH 侧已装并启用 `dsh-unity-pool`，`dsh web` 正在运行；
2. 复制本目录到 Unity 工程 `Packages/`（或点 DSH 里 Unity 胶囊面板的「安装/更新」）；
3. `Tools/DSH Bridge/设置…` 确认端点（默认 `http://127.0.0.1:3080`）与工作区，点「测试连接」。

## 入口

> **入口显隐**（v0.9.8）：下面这些「送进输入框」的入口（右键菜单 / Inspector 按钮 / 属性右键 / Tools 截屏）只在**至少有一扇内嵌会话窗开着**时出现；没开窗时它们不注册、不绘制（不是置灰）。判据 `DshEmbed.AnyOpen`，注册闸 `DshEntryMenus`（`UnityEditor.Menu` 动态注册）。诊断入口（查看状态 / 设置… / 拖拽落点自检）始终可见。

| 位置 | 操作 | 送入输入框的内容 |
|---|---|---|
| Hierarchy / Scene | 右键 → `发送到 DSH 输入框/对象引用` | `[unity:obj] 路径 @ 场景` |
| Hierarchy / Scene | 右键 → `…/全部组件` | 对象 + 每个组件的 `[unity:comp]` |
| Hierarchy / Scene | 右键 → `…/UI 结构树` | `[unity:uitree]` + 缩进树（含 rect/active） |
| Project | 右键 → `发送到 DSH 输入框/资产引用` | `[unity:asset] Assets/...（guid:…）` |
| Project | 右键 → `…/资产内容（Prefab 层级）` | 资产 + 全节点（含组件名） |
| Inspector | 组件标题栏 `⇢ DSH` | `[unity:comp] 路径 > 组件名 @ 场景` |
| Inspector | 任意属性右键 → `发送到 DSH 输入框` | `[unity:prop] 路径 > 组件.字段 = 值 @ 场景` |
| 内嵌窗 | 从 Hierarchy / Project 拖对象进窗口 | 按落点分栏，插到输入框上次光标处 |
| Tools | `DSH Bridge/截屏 Game 视图` / `Scene 视图` | `[unity:shot] 视图 → <绝对路径>` |
| Tools | `DSH Bridge/查看状态` / `设置…` / `拖拽落点自检` | — |

拖拽落点：窗口**左半 = 基础栏**（令牌 + gfind + instanceID）、**右半 = 详细栏**（基础 + 组件字段 + UI 树 + 父链引用 + 反向引用查询）、**底部横条 = 视图栏**（详细 + 当前视图快照）。

## 令牌格式

```
[unity:obj]   Stage/Target  @ Assets/Scenes/Main.unity
[unity:comp]  Stage/Target > MeshRenderer  @ Assets/Scenes/Main.unity
[unity:prop]  Stage/Target > MeshRenderer.m_Materials = MeshMaterial Assets/Materials/A.mat  @ ...
[unity:uitree] Root（N 节点）
[unity:asset] Assets/Prefabs/Target.prefab（guid:…）
[unity:shot]  Game 视图 → C:/proj/.dsh/unity-shots/20261119-174501_game.png
```

路径语法与 scenesearch 插件的「复制路径（扩展）」同源（反射调用，未装则退回本地简化路径）。

## 内嵌会话窗

需要 WebView2 Runtime（Win10/11 一般已随 Edge 安装）。窗口 = `EditorWindow` + 顶层 POPUP 宿主 + WebView2（纯 P/Invoke，无需托管 DLL）；凭据由宿主现签会话 cookie 下发。详细机制见仓库 `docs/embed-window.md`。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `发送失败：Cannot connect` | `dsh web` 没在跑 | 启动 dsh web |
| `404` | unity-pool 插件未加载或版本过旧（无 `/api/compose`） | 重启 dsh web，确认插件在 bundles 里 |
| `409 no-bridge` | 该会话未桥接 | 在 dsh 页面点「桥接」或开内嵌窗 |
| 发送成功但输入框没反应 | 会话页未打开 / 无窗口持有桥接 | 打开该会话页面，或开内嵌窗 |
| 内嵌窗 401 | cookie 未写入（密钥读不到） | 检查 `$DSH_HOME/.credentials.yaml` |
