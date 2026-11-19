# DSH Unity Bridge（Unity Editor 桥）

把 Unity 编辑器里的**对象 / 组件 / 属性 / 资产**直接送进当前 DSH 会话的输入框，不用切窗口、不打断对话。

- 发送端：本包（`Editor/DshCapture.cs`）
- 接收端：`dsh-unity-pool` 插件的 `POST /unity-pool/api/compose`，由插件客户端把令牌写入 dsh 输入框

## 安装

1. DSH 侧已安装并启用 `dsh-unity-pool`，`dsh web` 正在运行；
2. 复制本目录到 Unity 工程 `Packages/` 下（或点 DSH 里 Unity 胶囊的「安装/更新」按钮，它会写到 `Packages/com.dsh.unity-capture`）；
3. `Tools/DSH Bridge/设置…` 确认端点（默认 `http://127.0.0.1:3080`）与工作区根目录；点「测试连接」验证。

## 入口

| 位置 | 操作 | 送入输入框的内容 |
|---|---|---|
| Hierarchy / Scene | 右键 → `发送到 DSH 输入框/对象引用` | `[unity:obj] 路径 @ 场景 ← Prefab 来源` |
| Hierarchy / Scene | 右键 → `发送到 DSH 输入框/全部组件` | 对象 + 其全部组件引用 |
| Hierarchy / Scene | 右键 → `发送到 DSH 输入框/UI 结构树` | `[unity:uitree]` + 缩进树（含 rect/active） |
| Project | 右键 → `发送到 DSH 输入框/资产引用` | `[unity:asset] Assets/...` |
| Project | 右键 → `发送到 DSH 输入框/资产内容（Prefab 层级）` | 资产 + 全节点（含组件名） |
| Inspector | 组件标题栏 `⇢ DSH` 按钮 | `[unity:comp] 路径 > 组件名 @ 场景` |
| Inspector | 任意属性**右键** → `发送到 DSH 输入框` | `[unity:prop] 路径 > 组件.字段 = 当前值 @ 场景` |
| Tools | `DSH Bridge/截屏 Game 视图` / `Scene 视图` | 截图落盘到 `<workspace>/.dsh/unity-shots/`，只送路径令牌 |

## 令牌格式

```
[unity:obj]   Stage/Target  @ Assets/Scenes/Main.unity  ← Assets/Prefabs/Target.prefab
[unity:comp]  Stage/Target > MeshRenderer  @ Assets/Scenes/Main.unity
[unity:prop]  Stage/Target > MeshRenderer.m_Materials = MeshRenderer Assets/Materials/A.mat  @ ...
[unity:asset] Assets/Prefabs/Target.prefab
[unity:shot]  Game 视图 → C:/proj/.dsh/unity-shots/20261119-174501_game.png
```

这些是可读文本，agent 直接据此定位，不需要额外协议解析。

## 与旧版（0.2.0）的差异

- **删除**采集模式与采集箱：不再轮询 `/api/captures`，也不再往 `/api/capture` 投递；
- 截屏改为落盘 + 路径令牌（旧版是把 PNG base64 塞进采集箱）；
- 新增 Inspector 组件标题按钮与属性右键菜单；
- 写入模式可在设置里选「追加 / 替换」。

## 排错

| 现象 | 原因 | 处理 |
|---|---|---|
| `发送失败：Cannot connect` | `dsh web` 没在跑 | 启动 dsh web |
| `404` | unity-pool 插件未加载或版本过旧（无 `/api/compose`） | 重启 dsh web，确认插件在 bundles 里 |
| 发送成功但输入框没反应 | 会话页未打开 / 插件客户端未加载 | 打开该会话的 dsh web 页面 |
