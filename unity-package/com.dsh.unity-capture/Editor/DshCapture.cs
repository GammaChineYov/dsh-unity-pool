// DSH Unity Bridge —— 把编辑器里的对象 / 组件 / 属性 / 资产 送上 DSH 输入框。
// 依赖：Unity 2021.3+；DSH 侧 dsh-unity-pool 插件（提供 /unity-pool/api/compose）。
//
// 设计变化（v0.3.0，2026-11-19）：
//   - 采集箱与采集模式已从插件移除，本包不再向 /api/capture 投递；
//   - 改为「引用令牌」直接追加到当前会话的输入框：不打断对话、不用切窗口；
//   - 截屏改为落盘到 <workspace>/.dsh/unity-shots/，正文只带文件路径（agent 自己读）。
//
// 入口：
//   Hierarchy 右键 / GameObject 菜单：GameObject/发送到 DSH 输入框/*
//   Project 面板右键 / Assets 菜单：Assets/发送到 DSH 输入框/*
//   Inspector 组件标题栏：⇢ DSH 按钮（Editor.finishedDefaultHeaderGUI）
//   Inspector 任意属性右键：EditorApplication.contextualPropertyMenu
//   Tools/DSH Bridge/*：状态、设置、截屏
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using UnityEditor;
using UnityEngine;
using UnityEngine.Networking;

namespace DshCapture
{
    /// <summary>端点与工作区配置（EditorPrefs 持久化）。</summary>
    [InitializeOnLoad]
    public static class DshBridgeSettings
    {
        const string KeyEndpoint = "DshBridge.Endpoint";
        const string KeyWorkspace = "DshBridge.Workspace";
        const string KeyTimeout = "DshBridge.TimeoutSec";
        const string KeyMode = "DshBridge.ComposeMode";

        public static string Endpoint
        {
            get => EditorPrefs.GetString(KeyEndpoint, "http://127.0.0.1:3080").TrimEnd('/');
            set => EditorPrefs.SetString(KeyEndpoint, (value ?? string.Empty).Trim().TrimEnd('/'));
        }

        public static string Workspace
        {
            get
            {
                var v = EditorPrefs.GetString(KeyWorkspace, string.Empty);
                if (!string.IsNullOrEmpty(v)) return v;
                var root = Directory.GetParent(Application.dataPath);
                return root != null ? root.FullName : Application.dataPath;
            }
            set => EditorPrefs.SetString(KeyWorkspace, (value ?? string.Empty).Trim());
        }

        public static int TimeoutSeconds
        {
            get => Mathf.Max(1, EditorPrefs.GetInt(KeyTimeout, 10));
            set => EditorPrefs.SetInt(KeyTimeout, Mathf.Max(1, value));
        }

        /// <summary>0 = 追加到输入框末尾（默认）；1 = 替换输入框内容。</summary>
        public static int ComposeMode
        {
            get => Mathf.Clamp(EditorPrefs.GetInt(KeyMode, 0), 0, 1);
            set => EditorPrefs.SetInt(KeyMode, Mathf.Clamp(value, 0, 1));
        }

        public static string ComposeUrl => Endpoint + "/unity-pool/api/compose";

        /// <summary>截屏落盘目录：工作区下的 .dsh/unity-shots。</summary>
        public static string ShotDir => Path.Combine(Workspace, ".dsh", "unity-shots");
    }

    /// <summary>引用令牌：一行可读文本，agent 也能直接据此定位对象。</summary>
    public static class DshRef
    {
        const string Tag = "[unity:";

        public static string ScenePath()
        {
            var scene = UnityEditor.SceneManagement.EditorSceneManager.GetActiveScene();
            return string.IsNullOrEmpty(scene.path) ? "(未保存场景)" : scene.path;
        }

        public static string TransformPath(Transform t)
        {
            var parts = new List<string>();
            while (t != null) { parts.Add(t.name); t = t.parent; }
            parts.Reverse();
            return string.Join("/", parts);
        }

        public static string ForGameObject(GameObject go)
        {
            if (go == null) return null;
            var prefab = PrefabUtility.GetCorrespondingObjectFromSource(go);
            var origin = prefab != null ? AssetDatabase.GetAssetPath(prefab) : "(场景对象)";
            return Tag + "obj] " + TransformPath(go.transform) + "  @ " + ScenePath() + "  ← " + origin;
        }

        public static string ForComponent(Component c)
        {
            if (c == null) return null;
            return Tag + "comp] " + TransformPath(c.transform) + " > " + c.GetType().Name + "  @ " + ScenePath();
        }

        /// <summary>属性令牌：带类型的当前值，改起来有据可依。</summary>
        public static string ForProperty(SerializedProperty prop)
        {
            if (prop == null) return null;
            var obj = prop.serializedObject != null ? prop.serializedObject.targetObject : null;
            var owner = obj is Component c ? TransformPath(c.transform) : (obj != null ? obj.name : "(?)");
            var comp = obj != null ? obj.GetType().Name : "(?)";
            var path = string.Join(".", PropertyPath(prop));
            return Tag + "prop] " + owner + " > " + comp + "." + path + " = " + DescribeValue(prop) + "  @ " + ScenePath();
        }

        public static string ForAsset(string assetPath)
        {
            if (string.IsNullOrEmpty(assetPath)) return null;
            return Tag + "asset] " + assetPath;
        }

        static IEnumerable<string> PropertyPath(SerializedProperty prop)
        {
            // SerializedProperty.propertyPath 形如 "m_Sprite" 或 "list.Array.data[2].name"；
            // 保留原样更好用（agent 可直接按 propertyPath 定位），但 data 段太吵，折叠一下。
            var raw = prop.propertyPath ?? string.Empty;
            return new[] { raw.Replace(".Array.data", string.Empty) };
        }

        static string DescribeValue(SerializedProperty prop)
        {
            try
            {
                switch (prop.propertyType)
                {
                    case SerializedPropertyType.ObjectReference:
                        {
                            var o = prop.objectReferenceValue;
                            if (o == null) return "null";
                            var p = AssetDatabase.GetAssetPath(o);
                            return string.IsNullOrEmpty(p) ? (o.GetType().Name + "「" + o.name + "」") : (o.GetType().Name + " " + p);
                        }
                    case SerializedPropertyType.String: return "\"" + Truncate(prop.stringValue) + "\"";
                    case SerializedPropertyType.Integer: return prop.intValue.ToString();
                    case SerializedPropertyType.Boolean: return prop.boolValue ? "true" : "false";
                    case SerializedPropertyType.Float: return prop.floatValue.ToString("0.####");
                    case SerializedPropertyType.Enum: return prop.enumNames != null && prop.enumValueIndex >= 0 && prop.enumValueIndex < prop.enumNames.Length
                        ? prop.enumNames[prop.enumValueIndex] : prop.enumValueIndex.ToString();
                    case SerializedPropertyType.Vector2: return prop.vector2Value.ToString();
                    case SerializedPropertyType.Vector3: return prop.vector3Value.ToString();
                    case SerializedPropertyType.Color: return prop.colorValue.ToString();
                    case SerializedPropertyType.Rect: return prop.rectValue.ToString();
                    default: return "(" + prop.propertyType + ")";
                }
            }
            catch (Exception) { return "(读取失败)"; }
        }

        static string Truncate(string s, int max = 200)
            => string.IsNullOrEmpty(s) || s.Length <= max ? s : s.Substring(0, max) + "…";
    }

    /// <summary>POST /unity-pool/api/compose：把令牌追加进当前会话输入框。</summary>
    public static class DshComposeSender
    {
        [Serializable]
        class Payload
        {
            public string workspace;
            public string sessionId;
            public string text;
            public string mode;
            public string source;
        }

        /// <summary>追加多条引用（自动跳过空行）。返回是否成功送达 host。</summary>
        public static bool Send(IEnumerable<string> lines, string source = "editor")
        {
            var body = (lines ?? Enumerable.Empty<string>())
                .Where(l => !string.IsNullOrEmpty(l))
                .ToArray();
            if (body.Length == 0) return false;

            var payload = new Payload
            {
                workspace = DshBridgeSettings.Workspace.Replace('\\', '/'),
                text = string.Join("\n", body),
                mode = DshBridgeSettings.ComposeMode == 1 ? "replace" : "append",
                source = source,
            };

            var json = ToJson(payload);
            using (var req = new UnityWebRequest(DshBridgeSettings.ComposeUrl, "POST"))
            {
                req.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(json));
                req.downloadHandler = new DownloadHandlerBuffer();
                req.SetRequestHeader("Content-Type", "application/json");
                req.timeout = DshBridgeSettings.TimeoutSeconds;
                var op = req.SendWebRequest();
                while (!op.isDone) { }
                if (req.result != UnityWebRequest.Result.Success)
                {
                    Debug.LogWarning("[DSH Bridge] 发送失败：" + req.error + " "
                        + (req.downloadHandler != null ? req.downloadHandler.text : string.Empty)
                        + "\n端点：" + DshBridgeSettings.Endpoint + "（检查 dsh web 是否在跑、unity-pool 插件是否加载）");
                    return false;
                }
            }
            Debug.Log("[DSH Bridge] 已送入输入框：" + (body.Length == 1 ? body[0] : body.Length + " 条引用"));
            return true;
        }

        public static bool Send(params string[] lines) => Send((IEnumerable<string>)lines);

        static string ToJson(Payload p)
        {
            var sb = new StringBuilder(512);
            sb.Append('{');
            Append(sb, "workspace", p.workspace); sb.Append(',');
            Append(sb, "text", p.text); sb.Append(',');
            Append(sb, "mode", p.mode); sb.Append(',');
            Append(sb, "source", p.source);
            if (!string.IsNullOrEmpty(p.sessionId)) { sb.Append(','); Append(sb, "sessionId", p.sessionId); }
            sb.Append('}');
            return sb.ToString();
        }

        static void Append(StringBuilder sb, string key, string value)
        {
            sb.Append('"').Append(key).Append("\":\"");
            foreach (var c in value ?? string.Empty)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    /// <summary>Inspector 属性右键：任意序列化属性都能发到输入框。</summary>
    [InitializeOnLoad]
    public static class DshPropertyContextMenu
    {
        const string Item = "发送到 DSH 输入框";

        static DshPropertyContextMenu()
        {
            EditorApplication.contextualPropertyMenu -= OnPropertyMenu; // 防重复注册（域重载后句柄可能残留）
            EditorApplication.contextualPropertyMenu += OnPropertyMenu;
        }

        static void OnPropertyMenu(GenericMenu menu, SerializedProperty property)
        {
            if (property == null || property.serializedObject == null) return;
            var target = property.serializedObject.targetObject;
            if (!(target is Component)) return; // 只处理组件字段，避免材质/工程设置里刷屏

            menu.AddItem(new GUIContent(Item), false, () =>
            {
                var line = DshRef.ForProperty(property);
                if (line != null) DshComposeSender.Send(new[] { line }, "inspector-property");
            });
            menu.AddItem(new GUIContent(Item + "（连同所在组件）"), false, () =>
            {
                var comp = target as Component;
                var lines = new List<string> { DshRef.ForComponent(comp), DshRef.ForProperty(property) };
                DshComposeSender.Send(lines, "inspector-property");
            });
        }
    }

    /// <summary>Inspector 组件标题栏的 ⇢ DSH 按钮。</summary>
    [InitializeOnLoad]
    public static class DshHeaderButton
    {
        static DshHeaderButton()
        {
            Editor.finishedDefaultHeaderGUI -= OnHeader;
            Editor.finishedDefaultHeaderGUI += OnHeader;
        }

        static void OnHeader(Editor editor)
        {
            if (editor == null || editor.target == null) return;
            var go = editor.target as GameObject;
            var comp = editor.target as Component;
            if (go == null && comp == null) return;

            using (new EditorGUILayout.HorizontalScope())
            {
                GUILayout.FlexibleSpace();
                if (GUILayout.Button(new GUIContent("⇢ DSH", "把这个" + (comp != null ? "组件" : "对象") + "的引用送进 DSH 输入框（不打断对话）"),
                        EditorStyles.miniButton, GUILayout.Width(64)))
                {
                    var line = comp != null ? DshRef.ForComponent(comp) : DshRef.ForGameObject(go);
                    DshComposeSender.Send(new[] { line }, "inspector-header");
                }
            }
        }
    }

    public static class DshBridgeMenus
    {
        // ---------- Hierarchy / GameObject ----------
        [MenuItem("GameObject/发送到 DSH 输入框/对象引用", false, 10)]
        public static void SendGameObjectRef()
        {
            var objs = Selection.gameObjects;
            if (objs.Length == 0) return;
            DshComposeSender.Send(objs.Select(DshRef.ForGameObject), "hierarchy");
        }

        [MenuItem("GameObject/发送到 DSH 输入框/全部组件", false, 11)]
        public static void SendComponentRefs()
        {
            var objs = Selection.gameObjects;
            if (objs.Length == 0) return;
            var lines = new List<string>();
            foreach (var go in objs)
            {
                lines.Add(DshRef.ForGameObject(go));
                foreach (var c in go.GetComponents<Component>().Where(c => c != null))
                    lines.Add(DshRef.ForComponent(c));
            }
            DshComposeSender.Send(lines, "hierarchy");
        }

        [MenuItem("GameObject/发送到 DSH 输入框/UI 结构树", false, 12)]
        public static void SendUiTree()
        {
            var roots = Selection.gameObjects.Where(g => g.GetComponent<RectTransform>() != null).ToArray();
            if (roots.Length == 0)
            {
                Debug.LogWarning("[DSH Bridge] 选中项里没有 RectTransform，UI 结构树用不上");
                return;
            }
            var sb = new StringBuilder();
            foreach (var root in roots)
            {
                sb.Append("[unity:uitree] ").Append(DshRef.TransformPath(root.transform))
                  .Append("  @ ").AppendLine(DshRef.ScenePath());
                Walk(root.GetComponent<RectTransform>(), 1, sb);
            }
            DshComposeSender.Send(new[] { sb.ToString().TrimEnd() }, "hierarchy");
        }

        static void Walk(RectTransform rt, int depth, StringBuilder sb)
        {
            sb.Append(new string(' ', depth * 2)).Append(rt.name)
              .Append("  rect=").Append(rt.rect)
              .Append("  active=").Append(rt.gameObject.activeSelf)
              .AppendLine();
            for (int i = 0; i < rt.childCount; i++)
            {
                var child = rt.GetChild(i) as RectTransform;
                if (child != null) Walk(child, depth + 1, sb);
            }
        }

        // ---------- Project / Assets ----------
        [MenuItem("Assets/发送到 DSH 输入框/资产引用", false, 10)]
        public static void SendAssetRef()
        {
            var paths = Selection.assetGUIDs
                .Select(AssetDatabase.GUIDToAssetPath)
                .Where(p => !string.IsNullOrEmpty(p))
                .ToArray();
            if (paths.Length == 0) return;
            DshComposeSender.Send(paths.Select(DshRef.ForAsset), "project");
        }

        [MenuItem("Assets/发送到 DSH 输入框/资产内容（Prefab 层级）", false, 11)]
        public static void SendAssetContent()
        {
            var lines = new List<string>();
            foreach (var path in Selection.assetGUIDs.Select(AssetDatabase.GUIDToAssetPath).Where(p => !string.IsNullOrEmpty(p)))
            {
                lines.Add(DshRef.ForAsset(path));
                var go = AssetDatabase.LoadAssetAtPath<GameObject>(path);
                if (go == null) continue;
                foreach (var t in go.GetComponentsInChildren<Transform>(true))
                {
                    lines.Add("[unity:node] " + path + " :: " + DshRef.TransformPath(t) + "  comps="
                        + string.Join(",", t.GetComponents<Component>().Where(c => c != null).Select(c => c.GetType().Name)));
                }
            }
            if (lines.Count == 0) return;
            DshComposeSender.Send(lines, "project");
        }

        // ---------- 截屏（落盘 + 路径令牌） ----------
        [MenuItem("Tools/DSH Bridge/截屏 Game 视图", false, 20)]
        public static void CaptureGameView()
        {
            var cam = Camera.allCameras.FirstOrDefault(c => c.isActiveAndEnabled);
            if (cam == null) { Debug.LogWarning("[DSH Bridge] 场景中没有可用相机"); return; }
            SendShot("game", "Game 视图", cam);
        }

        [MenuItem("Tools/DSH Bridge/截屏 Scene 视图", false, 21)]
        public static void CaptureSceneView()
        {
            var sv = SceneView.lastActiveSceneView;
            if (sv == null || sv.camera == null) return;
            SendShot("scene", "Scene 视图", sv.camera);
        }

        static void SendShot(string kind, string label, Camera cam)
        {
            var tex = RenderCamera(cam);
            if (tex == null) return;
            string path;
            try
            {
                Directory.CreateDirectory(DshBridgeSettings.ShotDir);
                path = Path.Combine(DshBridgeSettings.ShotDir,
                    DateTime.Now.ToString("yyyyMMdd-HHmmss") + "_" + kind + ".png");
                File.WriteAllBytes(path, tex.EncodeToPNG());
            }
            finally { UnityEngine.Object.DestroyImmediate(tex); }
            var rel = path.Replace('\\', '/');
            DshComposeSender.Send(new[] { "[unity:shot] " + label + " → " + rel }, "screenshot");
        }

        static Texture2D RenderCamera(Camera cam)
        {
            const int w = 1600, h = 900;
            var rt = RenderTexture.GetTemporary(w, h, 24, RenderTextureFormat.ARGB32);
            var prev = cam.targetTexture;
            try
            {
                cam.targetTexture = rt;
                cam.Render();
                var tex = new Texture2D(w, h, TextureFormat.RGB24, false);
                RenderTexture.active = rt;
                tex.ReadPixels(new Rect(0, 0, w, h), 0, 0);
                tex.Apply();
                return tex;
            }
            finally
            {
                cam.targetTexture = prev;
                RenderTexture.active = null;
                RenderTexture.ReleaseTemporary(rt);
            }
        }

        // ---------- 状态 ----------
        [MenuItem("Tools/DSH Bridge/查看状态", false, 30)]
        static void LogStatus()
        {
            Debug.Log("[DSH Bridge] 端点=" + DshBridgeSettings.Endpoint
                + "\n工作区=" + DshBridgeSettings.Workspace
                + "\n截屏目录=" + DshBridgeSettings.ShotDir
                + "\n写入模式=" + (DshBridgeSettings.ComposeMode == 0 ? "追加" : "替换")
                + "\n入口：Hierarchy 右键 / Project 右键 / Inspector 组件标题 ⇢ DSH / 属性右键");
        }

        [MenuItem("Tools/DSH Bridge/设置…", false, 31)]
        static void OpenSettings() => DshBridgeSettingsWindow.Open();
    }

    public class DshBridgeSettingsWindow : EditorWindow
    {
        public static void Open() => GetWindow<DshBridgeSettingsWindow>("DSH Bridge");

        void OnGUI()
        {
            EditorGUILayout.LabelField("DSH 端点", EditorStyles.boldLabel);
            DshBridgeSettings.Endpoint = EditorGUILayout.TextField(DshBridgeSettings.Endpoint);
            EditorGUILayout.LabelField("工作区根目录（截屏写入 <workspace>/.dsh/unity-shots）", EditorStyles.boldLabel);
            DshBridgeSettings.Workspace = EditorGUILayout.TextField(DshBridgeSettings.Workspace);
            DshBridgeSettings.TimeoutSeconds = EditorGUILayout.IntSlider("超时(秒)", DshBridgeSettings.TimeoutSeconds, 1, 60);
            EditorGUILayout.Space();
            DshBridgeSettings.ComposeMode = EditorGUILayout.Popup("写入输入框", DshBridgeSettings.ComposeMode, new[] { "追加到末尾", "替换全部内容" });
            EditorGUILayout.Space();
            EditorGUILayout.HelpBox(
                "本包不再使用采集模式：引用直接送进当前 DSH 会话的输入框。\n"
                + "若发送失败，先确认 dsh web 在跑、unity-pool 插件已加载。", MessageType.Info);
            if (GUILayout.Button("测试连接（发一条引用）"))
            {
                var go = Selection.activeGameObject;
                var line = go != null ? DshRef.ForGameObject(go) : "[unity:test] 来自 Unity 的连通性测试";
                DshComposeSender.Send(new[] { line }, "settings-test");
            }
        }
    }
}
