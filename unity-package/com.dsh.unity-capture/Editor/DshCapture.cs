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
//
// 入口显隐（v0.9.8）：
//   上面这些**送进输入框**的入口，只在「至少有一扇内嵌会话窗开着」时存在（判据 DshEmbed.AnyOpen）。
//   没开窗时：右键菜单里看不到「发送到 DSH 输入框」、Inspector 标题栏不画 ⇢ DSH、属性右键不挂项。
//   ⛔ 别退回 [MenuItem] + validate：validate 只能置灰，父级菜单项仍占着右键菜单。
//   注册/摘除见 DshEntryMenus（UnityEditor.Menu.AddMenuItem/RemoveMenuItem，internal → 反射）。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Reflection;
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

        /// <summary>任意被拖过来的对象 → 一条令牌（GameObject / Component / 资产 / 其它）。</summary>
        public static string ForObject(UnityEngine.Object o)
        {
            if (o == null) return null;
            var go = o as GameObject;
            if (go != null) return ForGameObject(go);
            var comp = o as Component;
            if (comp != null) return ForComponent(comp);

            var path = AssetDatabase.GetAssetPath(o);
            if (!string.IsNullOrEmpty(path)) return ForAsset(path);
            return Tag + "so] " + o.GetType().Name + "「" + o.name + "」";
        }

        static IEnumerable<string> PropertyPath(SerializedProperty prop)
        {
            // SerializedProperty.propertyPath 形如 "m_Sprite" 或 "list.Array.data[2].name"；
            // 保留原样更好用（agent 可直接按 propertyPath 定位），但 data 段太吵，折叠一下。
            var raw = prop.propertyPath ?? string.Empty;
            return new[] { raw.Replace(".Array.data", string.Empty) };
        }

        internal static string DescribeValue(SerializedProperty prop)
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
                    case SerializedPropertyType.Vector4: return prop.vector4Value.ToString();
                    case SerializedPropertyType.Vector2Int: return prop.vector2IntValue.ToString();
                    case SerializedPropertyType.Vector3Int: return prop.vector3IntValue.ToString();
                    // 四元数直接给人看的欧拉角：agent 读 "(Quaternion)" 毫无信息量，读欧拉角才知道朝向
                    case SerializedPropertyType.Quaternion: return prop.quaternionValue.eulerAngles.ToString("0.##") + "°(euler)";
                    case SerializedPropertyType.Bounds: return prop.boundsValue.ToString();
                    case SerializedPropertyType.RectInt: return prop.rectIntValue.ToString();
                    case SerializedPropertyType.LayerMask: return prop.intValue.ToString();
                    case SerializedPropertyType.ArraySize: return prop.intValue.ToString();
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

    /// <summary>
    /// 「详细栏」令牌：把对象展开成 agent 直接能用的文本。
    ///
    /// 路径语法一律取自 scenesearch 插件自己的统一构造点
    /// <c>WuLing.Editor.SceneSearch.SceneSearchPaths</c>
    /// （Build / ComponentPath / PropertyQuery 及其 Extended 版），
    /// 走**反射**而不是编译期引用 —— 本包不硬依赖 LBTools.SceneSearch：
    ///   · 装了：串与「GameObject/复制路径」「复制路径（扩展）」「CONTEXT/Component/复制组件路径（扩展）」逐字一致；
    ///     插件的 BuildExtended 负责往路径里挂「父链最近引用者」谓词，本包不重复实现；
    ///   · 没装：退回本地简化路径（能看，只是名字含 / @ = [ ] 的节点不会自动转 [@name = '…']，也没有引用谓词）。
    /// 为什么不抄一份语法进来：抄了就有两份真源，插件改了这边不会跟，最后"复制能查到、拖拽查不到"。
    /// </summary>
    public static class DshRefDetail
    {
        /// <summary>栏位：0=基础 1=详细 2=视图（详细 + 快照）</summary>
        public const int ZoneBasic = 0;
        public const int ZoneDetail = 1;
        public const int ZoneView = 2;

        const int MaxChars = 12000;            // 单条消息上限：agent 读得动，输入框也不至于卡
        const int MaxFieldsPerComponent = 40;  // 单组件字段上限（Inspector 全量会把输入框灌满）
        const int MaxComponents = 12;
        const int MaxUiNodes = 120;
        const int MaxAncestors = 6;
        const int MaxArrayPreview = 3;

        // ---- 对外：按对象类型分派 ----

        public static List<string> ForObject(UnityEngine.Object o, int zone)
        {
            if (o == null) return new List<string>();
            var go = o as GameObject;
            if (go != null) return ForGameObject(go, zone);
            var comp = o as Component;
            if (comp != null) return ForComponent(comp, zone);
            var path = AssetDatabase.GetAssetPath(o);
            if (!string.IsNullOrEmpty(path)) return ForAsset(path, zone);
            return new List<string> { "[unity:so] " + o.GetType().Name + "「" + o.name + "」  @" + DshRef.ScenePath() };
        }

        public static List<string> ForGameObject(GameObject go, int zone)
        {
            var lines = new List<string>();
            if (go == null) return lines;

            // 路径即「谁在引用我」的完整说明：带 prefab 标注 + 父链最近引用者谓词（v0.9.4）。
            // 不再单列 "← prefab"：来源信息已经在那段括号里，没有括号就是场景对象。
            lines.Add("[unity:obj] " + ExtendedObjectPath(go, true) + "  @ " + DshRef.ScenePath());
            lines.Add("  gfind: " + ObjectQuery(go));
            lines.Add("  instanceID: " + go.GetInstanceID());
            if (zone == ZoneBasic) return lines;

            var comps = go.GetComponents<Component>().Where(c => c != null).Take(MaxComponents).ToArray();
            var all = go.GetComponents<Component>().Count(c => c != null);
            lines.Add("  components[" + all + "]: " + string.Join(", ", comps.Select(c => c.GetType().Name))
                + (all > comps.Length ? " …" : ""));

            var sb = new StringBuilder();
            foreach (var c in comps)
            {
                if (sb.Length > MaxChars * 0.6f) { sb.AppendLine("  …（组件过多，已截断）"); break; }
                sb.Append("  ── ").Append(c.GetType().Name).AppendLine(" ──");
                AppendFields(c, sb, MaxFieldsPerComponent);
            }

            var rt = go.GetComponent<RectTransform>();
            if (rt != null)
            {
                string tree = UiTree(rt);
                if (!string.IsNullOrEmpty(tree))
                {
                    sb.AppendLine("  ── UI 树（同 GameObject/发送到 DSH 输入框/UI 结构树）──");
                    sb.Append(tree);
                }
            }

            var refs = AncestorReferencePaths(go);
            if (refs.Count > 0)
            {
                sb.AppendLine("  ── 父链引用（scenesearch 谓词；粘进搜索框可定位到「引用了本物体的那一级」）──");
                foreach (var r in refs) sb.Append("    ").AppendLine(r);
            }
            // 父链只覆盖"上层容器控制我"。真正的引用者常在兄弟或深层（实测：TogglePanel 在 AI按钮 上，
            // 引用的 AItest 是它的兄弟）⇒ 再给一条反向查询串，让 agent 自己一查就全在。
            sb.AppendLine("  ── 反向引用查询（谁引用了本物体）──");
            sb.Append("    [@* = objid:").Append(go.GetInstanceID()).AppendLine("]");

            lines.Add(sb.ToString().TrimEnd());
            return lines;
        }

        public static List<string> ForComponent(Component c, int zone)
        {
            var lines = new List<string>();
            if (c == null) return lines;

            lines.Add("[unity:comp] " + ExtendedObjectPath(c.gameObject, true) + " > " + c.GetType().Name
                + "  @ " + DshRef.ScenePath());
            lines.Add("  gfind: " + ComponentQuery(c));
            lines.Add("  instanceID: " + c.GetInstanceID());
            if (zone == ZoneBasic) return lines;

            var sb = new StringBuilder();
            sb.Append("  ── ").Append(c.GetType().Name).AppendLine(" 字段（Inspector 可见项）──");
            AppendFields(c, sb, MaxFieldsPerComponent * 2);

            var refs = AncestorReferencePaths(c.gameObject);
            if (refs.Count > 0)
            {
                sb.AppendLine("  ── 父链引用 ──");
                foreach (var r in refs) sb.Append("    ").AppendLine(r);
            }

            lines.Add(sb.ToString().TrimEnd());
            return lines;
        }

        public static List<string> ForAsset(string assetPath, int zone)
        {
            var lines = new List<string>();
            if (string.IsNullOrEmpty(assetPath)) return lines;
            lines.Add("[unity:asset] " + assetPath + "（guid:" + AssetDatabase.AssetPathToGUID(assetPath) + "）");
            if (zone == ZoneBasic) return lines;

            var root = AssetDatabase.LoadAssetAtPath<GameObject>(assetPath);
            if (root == null) return lines;      // 材质/图片之类：给路径就够，内容让 agent 自己读

            var sb = new StringBuilder();
            var nodes = root.GetComponentsInChildren<Transform>(true);
            sb.Append("  ── prefab 层级（").Append(nodes.Length).AppendLine(" 节点）──");
            int n = 0;
            foreach (var t in nodes)
            {
                if (n++ >= MaxUiNodes) { sb.AppendLine("    …（节点过多，已截断）"); break; }
                sb.Append("    ").Append(DshRef.TransformPath(t)).Append("  comps=")
                  .AppendLine(string.Join(",", t.GetComponents<Component>().Where(x => x != null).Select(x => x.GetType().Name)));
            }
            lines.Add(sb.ToString().TrimEnd());
            return lines;
        }

        // ---- scenesearch 路径（反射桥；拿不到就本地兜底） ----

        /// <summary>
        /// 扩展路径（带「谁在引用我」的谓词）；scenesearch 未装或旧版没有该方法时退回兜底路径。
        /// withPrefab=true 只用于人读那一行 —— 带 (资产路径) 标注的串不能当查询串。
        /// </summary>
        static string ExtendedObjectPath(GameObject go, bool withPrefab)
        {
            if (go == null) return "";
            string p = Call("BuildExtended", go, withPrefab);
            return string.IsNullOrEmpty(p) ? FallbackPath(go) : p;
        }

        public static string ObjectQuery(GameObject go)
        {
            if (go == null) return "";
            return "//" + ExtendedObjectPath(go, false);
        }

        public static string ComponentQuery(Component c)
        {
            if (c == null) return "";
            string p = Call("ComponentPathExtended", c, false);
            if (!string.IsNullOrEmpty(p)) return "//" + p;
            return "//" + FallbackPath(c.gameObject)
                + "[@component = '" + c.GetType().Name + "'][@* = objid:" + c.gameObject.GetInstanceID() + "]";
        }

        static Type _pathsType;
        static int _pathsProbe;           // 1 = 已确认可用的缓存结果
        static double _pathsRetryAt;

        static Type PathsType()
        {
            if (_pathsProbe == 1) return _pathsType;
            // 找不到不永久钉死：程序集可能在首次调用之后才加载完（InitializeOnLoad 早期）
            if (EditorApplication.timeSinceStartup < _pathsRetryAt) return null;
            _pathsRetryAt = EditorApplication.timeSinceStartup + 5.0;
            _pathsType = null;
            try
            {
                _pathsType = Type.GetType("WuLing.Editor.SceneSearch.SceneSearchPaths, LBTools.SceneSearch", false);
                if (_pathsType == null)
                {
                    // 程序集名可能被改（asmdef 重命名 / 装到别处）：扫一遍已加载程序集
                    foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
                    {
                        try
                        {
                            var t = asm.GetType("WuLing.Editor.SceneSearch.SceneSearchPaths", false);
                            if (t != null) { _pathsType = t; break; }
                        }
                        catch { }
                    }
                }
            }
            catch { _pathsType = null; }
            if (_pathsType != null) _pathsProbe = 1;
            return _pathsType;
        }

        /// <summary>调用 SceneSearchPaths 的静态 string 方法；找不到/签名不符/抛异常一律返回 null（走兜底）。</summary>
        static string Call(string method, params object[] args)
        {
            string key = method + "#" + args.Length;
            MethodInfo cached;
            if (_methodCache.TryGetValue(key, out cached))
                return cached == null ? null : Invoke(cached, method, args);

            var t = PathsType();
            if (t == null) return null;
            MethodInfo found = null;
            try
            {
                var methods = t.GetMethods(BindingFlags.Public | BindingFlags.Static);
                for (int i = 0; i < methods.Length; i++)
                {
                    var m = methods[i];
                    if (m.Name != method) continue;
                    var ps = m.GetParameters();
                    if (ps.Length != args.Length) continue;
                    bool ok = true;
                    for (int k = 0; k < ps.Length; k++)
                    {
                        if (args[k] == null) continue;
                        if (!ps[k].ParameterType.IsInstanceOfType(args[k])) { ok = false; break; }
                    }
                    if (!ok) continue;
                    found = m;
                    break;
                }
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DSH Bridge] scenesearch 方法查找失败(" + method + "): " + err.Message);
            }
            _methodCache[key] = found;
            return found == null ? null : Invoke(found, method, args);
        }

        static readonly Dictionary<string, MethodInfo> _methodCache = new Dictionary<string, MethodInfo>();

        static string Invoke(MethodInfo m, string label, object[] args)
        {
            try { return m.Invoke(null, args) as string; }
            catch (Exception err)
            {
                Debug.LogWarning("[DSH Bridge] scenesearch 路径调用失败(" + label + "): " + err.Message);
                return null;
            }
        }

        static string FallbackPath(GameObject go)
        {
            if (go == null) return "";
            var parts = new List<string>();
            var t = go.transform;
            while (t != null) { parts.Add(FallbackSegment(t)); t = t.parent; }
            parts.Reverse();
            return string.Join("/", parts);
        }

        /// <summary>兜底路径段：与 scenesearch 的 IsSafeName 同口径（特殊字符转 [@name = '…']，重名加 [n]）。</summary>
        static string FallbackSegment(Transform t)
        {
            string n = t.name ?? "";
            bool unsafeName = string.IsNullOrEmpty(n) || n != n.Trim();
            for (int i = 0; i < n.Length && !unsafeName; i++)
            {
                char c = n[i];
                if (c == '/' || c == '@' || c == '=' || c == '[' || c == ']' || c == '<' || c == '>') unsafeName = true;
            }
            if (unsafeName) return "[@name = '" + n.Replace("'", "''") + "']";

            var p = t.parent;
            if (p != null)
            {
                int dup = 0, mine = -1;
                for (int i = 0; i < p.childCount; i++)
                {
                    var ch = p.GetChild(i);
                    if (ch.name != n) continue;
                    dup++;
                    if (ch == t) mine = i + 1;
                }
                if (dup > 1 && mine > 0) return n + "[" + mine + "]";
            }
            return n;
        }

        // ---- 字段 ----

        static void AppendFields(Component c, StringBuilder sb, int maxFields)
        {
            SerializedObject so;
            try { so = new SerializedObject(c); } catch (Exception) { return; }
            var it = so.GetIterator();
            int budget = maxFields;
            bool enter = true;
            while (it.NextVisible(enter))
            {
                enter = false;
                if (it.name == "m_Script" || SkipField(it.name)) continue;
                AppendField(it, sb, "    ", ref budget);
                if (budget <= 0) { sb.AppendLine("    …（字段过多，已截断）"); break; }
            }
        }

        /// <summary>纯噪音字段：sprite 状态/动画触发器几乎永远是默认值，白占字段预算。</summary>
        static bool SkipField(string name)
        {
            return name == "m_SpriteState" || name == "m_AnimationTriggers";
        }

        static void AppendField(SerializedProperty p, StringBuilder sb, string indent, ref int budget)
        {
            if (budget <= 0 || p == null) return;

            // string 在序列化里就是 char 数组：isArray 对它也是 true，
            // 不先拦住就会把 "Normal" 吐成 [0]78 [1]111 [2]114…
            if (p.propertyType == SerializedPropertyType.String)
            {
                budget--;
                sb.Append(indent).Append(p.name).Append(" = ").AppendLine(DshRef.DescribeValue(p));
                return;
            }

            if (p.isArray) { AppendArray(p, sb, indent, ref budget); return; }

            if (p.propertyType == SerializedPropertyType.Generic && p.hasVisibleChildren)
            {
                // UnityEvent：它的 m_PersistentCalls/m_Calls 空着时是一大片噪音，
                // 真正有价值的是「点了会调谁」⇒ 只输出持久调用的 方法名 → 目标
                var calls = PersistentCalls(p);
                if (calls != null) { AppendUnityEvent(p, calls, sb, indent, ref budget); return; }

                // 只展开一层：再深就是 Inspector 镜像了，agent 也读不动
                budget--;
                sb.Append(indent).Append(p.name).AppendLine(":");
                var child = p.Copy();
                var end = p.GetEndProperty();
                bool enter = true;
                while (child.NextVisible(enter))
                {
                    enter = false;
                    // 必须停在子树末尾：只 NextVisible(false) 会窜到父级的兄弟，把 m_Sprite 之类重复吐一百遍
                    if (SerializedProperty.EqualContents(child, end)) break;
                    AppendField(child, sb, indent + "  ", ref budget);
                    if (budget <= 0) return;
                }
                return;
            }

            budget--;
            sb.Append(indent).Append(p.name).Append(" = ").AppendLine(DshRef.DescribeValue(p));
        }

        static void AppendArray(SerializedProperty p, StringBuilder sb, string indent, ref int budget)
        {
            budget--;
            sb.Append(indent).Append(p.name).Append('[').Append(p.arraySize).AppendLine("]");
            int n = Mathf.Min(p.arraySize, MaxArrayPreview);
            for (int i = 0; i < n; i++)
            {
                var el = p.GetArrayElementAtIndex(i);
                sb.Append(indent).Append("  [").Append(i).Append("] ");
                if (el.propertyType == SerializedPropertyType.Generic && el.hasVisibleChildren)
                {
                    sb.AppendLine();
                    var sub = el.Copy();
                    var endSub = el.GetEndProperty();
                    bool enter = true;
                    while (sub.NextVisible(enter))
                    {
                        enter = false;
                        if (SerializedProperty.EqualContents(sub, endSub)) break;
                        AppendField(sub, sb, indent + "    ", ref budget);
                        if (budget <= 0) return;
                    }
                }
                else
                {
                    sb.AppendLine(DshRef.DescribeValue(el));
                    budget--;
                }
            }
            if (p.arraySize > n) sb.Append(indent).Append("  … 另有 ").Append(p.arraySize - n).AppendLine(" 项");
        }

        /// <summary>UnityEvent 的持久调用数组；不是事件属性就返回 null。</summary>
        static SerializedProperty PersistentCalls(SerializedProperty p)
        {
            var pc = p.FindPropertyRelative("m_PersistentCalls");
            if (pc == null) return null;
            return pc.FindPropertyRelative("m_Calls");
        }

        static void AppendUnityEvent(SerializedProperty p, SerializedProperty calls, StringBuilder sb, string indent, ref int budget)
        {
            budget--;
            int n = calls.arraySize;
            if (n == 0) { sb.Append(indent).Append(p.name).AppendLine(" = (无持久调用)"); return; }
            sb.Append(indent).Append(p.name).Append(" (").Append(n).AppendLine(" 个持久调用):");
            int show = Mathf.Min(n, MaxArrayPreview);
            for (int i = 0; i < show; i++)
            {
                var call = calls.GetArrayElementAtIndex(i);
                var target = call.FindPropertyRelative("m_Target");
                var method = call.FindPropertyRelative("m_MethodName");
                var mode = call.FindPropertyRelative("m_Mode");
                sb.Append(indent).Append("  [").Append(i).Append("] ")
                  .Append(method != null ? method.stringValue : "?")
                  .Append(" → ").Append(target == null ? "?" : DshRef.DescribeValue(target));
                if (mode != null && mode.enumValueIndex >= 0 && mode.enumValueIndex < mode.enumNames.Length)
                    sb.Append("  (").Append(mode.enumNames[mode.enumValueIndex]).Append(')');
                sb.AppendLine();
            }
            if (n > show) sb.Append(indent).Append("  … 另有 ").Append(n - show).AppendLine(" 个");
        }

        // ---- UI 树（口径同 GameObject/发送到 DSH 输入框/UI 结构树） ----

        static string UiTree(RectTransform root)
        {
            var sb = new StringBuilder();
            int budget = MaxUiNodes;
            AppendUi(root, 0, sb, ref budget);
            if (budget <= 0) sb.AppendLine("    …（节点过多，已截断）");
            return sb.ToString();
        }

        static void AppendUi(RectTransform rt, int depth, StringBuilder sb, ref int budget)
        {
            if (rt == null || budget <= 0) return;
            budget--;
            sb.Append("    ").Append(new string(' ', depth * 2)).Append(rt.name)
              .Append("  rect=").Append(rt.rect)
              .Append("  active=").Append(rt.gameObject.activeSelf)
              .AppendLine();
            for (int i = 0; i < rt.childCount; i++)
            {
                if (budget <= 0) return;
                AppendUi(rt.GetChild(i) as RectTransform, depth + 1, sb, ref budget);
            }
        }

        // ---- 父链引用：谁在上层引用了我 ----

        /// <summary>
        /// 沿父链找「引用了本物体（或它的组件）」的组件，输出 scenesearch 谓词路径。
        /// 为什么要它：UI 上真正决定行为的是**引用者**（Button.onClick 指向某个脚本方法），
        /// 只给物体路径，agent 还得自己猜是谁在调它。
        /// </summary>
        public static List<string> AncestorReferencePaths(GameObject go)
        {
            var found = new List<string>();
            if (go == null) return found;

            var targets = new HashSet<int> { go.GetInstanceID() };
            foreach (var c in go.GetComponents<Component>())
                if (c != null) targets.Add(c.GetInstanceID());

            var t = go.transform.parent;
            int guard = 0;
            while (t != null && guard++ < MaxAncestors * 6 && found.Count < MaxAncestors)
            {
                foreach (var c in t.GetComponents<Component>())
                {
                    if (c == null) continue;
                    var hit = FindReferenceTo(c, targets);
                    if (hit == null) continue;
                    string line = ReferencePath(c, hit, targets);
                    if (!string.IsNullOrEmpty(line)) found.Add(line);
                    if (found.Count >= MaxAncestors) break;
                }
                t = t.parent;
            }
            return found;
        }

        static SerializedProperty FindReferenceTo(Component c, HashSet<int> targets)
        {
            SerializedObject so;
            try { so = new SerializedObject(c); } catch (Exception) { return null; }
            var it = so.GetIterator();
            bool enter = true;
            int guard = 0;
            while (it.NextVisible(enter) && guard++ < 4000)
            {
                enter = false;
                if (it.propertyType != SerializedPropertyType.ObjectReference) continue;
                var refObj = it.objectReferenceValue;
                if (refObj == null) continue;
                if (targets.Contains(refObj.GetInstanceID())) return it.Copy();
            }
            return null;
        }

        /// <summary>优先用插件的 PropertyQuery（口径与「复制谓词路径」一致）；事件字段取不到值就手工拼 id: 谓词。</summary>
        static string ReferencePath(Component owner, SerializedProperty prop, HashSet<int> targets)
        {
            string q = Call("PropertyQuery", owner, prop, false);
            if (!string.IsNullOrEmpty(q)) return "//" + q;

            string attr = Call("PropertyAttributePath", owner, prop);
            if (string.IsNullOrEmpty(attr))
                attr = owner.GetType().Name + "." + (prop.propertyPath ?? "").Replace(".Array.data", "");
            var refObj = prop.objectReferenceValue;
            int id = refObj != null ? refObj.GetInstanceID() : 0;
            return "//" + FallbackPath(owner.gameObject) + "[@" + attr + " = id:" + id + "]";
        }
    }

    /// <summary>POST /unity-pool/api/compose：把令牌追加进当前会话输入框。</summary>
    public static class DshComposeSender
    {
        [Serializable]
        class Payload
        {
            public string workspace;
            public string sessionId;
            public string windowId;
            public string text;
            public string mode;
            public string source;
        }

        /// <summary>追加多条引用（自动跳过空行）。返回是否成功送达 host。</summary>
        public static bool Send(IEnumerable<string> lines, string source = "editor")
        {
            string ignored;
            return Send(lines, source, null, out ignored);
        }

        /// <summary>
        /// 带写入模式的投递。
        /// </summary>
        /// <param name="mode">
        /// null/空 = 跟随设置；<c>append</c> = 作为引用块追加；<c>replace</c> = 替换草稿；
        /// <c>caret</c> = 插入到输入框「上次光标处」（拖拽落点用这个，不打断用户正在写的句子）。
        /// </param>
        /// <param name="error">失败时的可读原因（含 host 返回的 code/message），成功时为 null。</param>
        public static bool Send(IEnumerable<string> lines, string source, string mode, out string error)
        {
            error = null;
            var body = (lines ?? Enumerable.Empty<string>())
                .Where(l => !string.IsNullOrEmpty(l))
                .ToArray();
            if (body.Length == 0) { error = "没有可发送的引用"; return false; }

            var payload = new Payload
            {
                workspace = DshBridgeSettings.Workspace.Replace('\\', '/'),
                // 目标会话由 host 按 windowId 定（页面 /ui-active + /bridge 各有一份实时记录），不靠这里。
                // 这两个字段只是兼容与本地记录：老 host 不带 windowId 时才拿 sessionId 兜底；
                // 而 sessionId 是开窗快照 + 2s 标题轮询跟进的滞后副本，不能当路由依据。
                sessionId = DshEmbed.ActiveSessionId(),
                windowId = DshEmbed.ActiveWindowId(),
                text = string.Join("\n", body),
                mode = string.IsNullOrEmpty(mode)
                    ? (DshBridgeSettings.ComposeMode == 1 ? "replace" : "append")
                    : mode,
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
                    error = req.error + " "
                        + (req.downloadHandler != null ? req.downloadHandler.text : string.Empty)
                        + "（端点 " + DshBridgeSettings.Endpoint + "：检查 dsh web 是否在跑、unity-pool 插件是否加载）";
                    Debug.LogWarning("[DSH Bridge] 发送失败：" + error);
                    return false;
                }
            }
            Debug.Log("[DSH Bridge] 已送入输入框（" + payload.mode + "）："
                + (body.Length == 1 ? body[0] : body.Length + " 条引用"));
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
            if (!string.IsNullOrEmpty(p.windowId)) { sb.Append(','); Append(sb, "windowId", p.windowId); }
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
                    // 丢掉 \r：正文是 Windows 的 CRLF，到了页面上会变成一行多余的 \r（视觉上就是空行错位）
                    case '\r': break;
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
            if (!DshEmbed.AnyOpen) return;   // 没开内嵌会话窗：这两项不挂上去（挂了也投不进任何人）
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
            if (!DshEmbed.AnyOpen) return;   // 没开内嵌会话窗：标题栏不留按钮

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

    /// <summary>
    /// 「送进 DSH 输入框」入口的注册闸：**没开内嵌会话窗时，这些菜单项根本不注册**（不是置灰）。
    ///
    /// 为什么不用 [MenuItem] + validate：validate 只能把项置灰，父级「发送到 DSH 输入框」
    /// 连同灰项仍留在右键菜单里；要的是"没开窗就看不到"。
    /// 做法：这些项不写 [MenuItem]，改调 UnityEditor.Menu.AddMenuItem / RemoveMenuItem
    /// （internal → 反射）。那张 registry 就是 Unity 造菜单用的表：
    /// `Menu.GetMenuItems("GameObject")` 能同时读到 [MenuItem] 注册项与本类动态加的项，
    /// RemoveMenuItem 立即生效，RebuildAllMenus 只把 [MenuItem] 项补回来。
    /// 域重载会重建 registry 并清空本类静态态 ⇒ [InitializeOnLoad] 之后按当时窗口状态重放一遍。
    /// </summary>
    [InitializeOnLoad]
    public static class DshEntryMenus
    {
        sealed class Entry
        {
            public readonly string Path;
            public readonly int Priority;
            public readonly Action Execute;
            public Entry(string path, int priority, Action execute)
            {
                Path = path; Priority = priority; Execute = execute;
            }
        }

        /// <summary>要跟着「有没有窗」一起显隐的入口；顺序/优先级沿用原来 [MenuItem] 上的值。</summary>
        static readonly Entry[] Entries =
        {
            new Entry("GameObject/发送到 DSH 输入框/对象引用", 10, DshBridgeMenus.SendGameObjectRef),
            new Entry("GameObject/发送到 DSH 输入框/全部组件", 11, DshBridgeMenus.SendComponentRefs),
            new Entry("GameObject/发送到 DSH 输入框/UI 结构树", 12, DshBridgeMenus.SendUiTree),
            new Entry("Assets/发送到 DSH 输入框/资产引用", 10, DshBridgeMenus.SendAssetRef),
            new Entry("Assets/发送到 DSH 输入框/资产内容（Prefab 层级）", 11, DshBridgeMenus.SendAssetContent),
            new Entry("Tools/DSH Bridge/截屏 Game 视图", 20, DshBridgeMenus.CaptureGameView),
            new Entry("Tools/DSH Bridge/截屏 Scene 视图", 21, DshBridgeMenus.CaptureSceneView),
        };

        /// <summary>兜底校验：万一某次 Remove 没成功，没开窗时至少是灰的、点不动。</summary>
        static readonly Func<bool> Enabled = () => DshEmbed.AnyOpen;

        static bool _shown;
        static bool _apiTried, _apiReady;
        static MethodInfo _add, _remove, _exists;

        static DshEntryMenus()
        {
            // 域重载：DshEmbed 的窗口恢复也排在 delayCall 里。押后两帧再对齐一次，
            // 保证读到的是窗口恢复之后的状态（早一帧会把入口全摘掉，之后再没人加回来）。
            EditorApplication.delayCall += () => EditorApplication.delayCall += Refresh;
        }

        /// <summary>按「有没有内嵌会话窗」把这几项加/摘一遍。幂等，重复调用无副作用。</summary>
        public static void Refresh()
        {
            try
            {
                if (!EnsureApi()) return;
                bool show = DshEmbed.AnyOpen;
                if (show == _shown && (!show || StillRegistered())) return;
                foreach (var e in Entries)
                {
                    if (show) Add(e);
                    else Remove(e);
                }
                _shown = show;
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DSH Bridge] 菜单显隐同步失败: " + err.Message);
            }
        }

        /// <summary>别的插件调过 RebuildAllMenus 时动态项会被清掉，这里探一下首项是否还在。</summary>
        static bool StillRegistered()
        {
            if (_exists == null) return true;
            try { return (bool)_exists.Invoke(null, new object[] { Entries[0].Path }); }
            catch (Exception) { return true; }
        }

        static bool EnsureApi()
        {
            if (_apiTried) return _apiReady;
            _apiTried = true;
            try
            {
                var t = typeof(Editor).Assembly.GetType("UnityEditor.Menu");
                if (t == null) { WarnMissing("找不到 UnityEditor.Menu"); return false; }
                const BindingFlags flags = BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic;
                _add = t.GetMethod("AddMenuItem", flags);
                _remove = t.GetMethod("RemoveMenuItem", flags);
                _exists = t.GetMethod("MenuItemExists", flags);
                if (_add == null || _remove == null)
                {
                    WarnMissing("UnityEditor.Menu 缺 AddMenuItem/RemoveMenuItem");
                    return false;
                }
                _apiReady = true;
            }
            catch (Exception err) { WarnMissing("反射 UnityEditor.Menu 失败: " + err.Message); }
            return _apiReady;
        }

        static void Add(Entry e)
        {
            try { _add.Invoke(null, new object[] { e.Path, null, false, e.Priority, e.Execute, Enabled }); }
            catch (Exception err) { Debug.LogWarning("[DSH Bridge] 注册菜单项失败 " + e.Path + ": " + err.Message); }
        }

        static void Remove(Entry e)
        {
            try { _remove.Invoke(null, new object[] { e.Path }); }
            catch (Exception err) { Debug.LogWarning("[DSH Bridge] 摘除菜单项失败 " + e.Path + ": " + err.Message); }
        }

        static bool _warned;
        static void WarnMissing(string why)
        {
            if (_warned) return;
            _warned = true;
            Debug.LogWarning("[DSH Bridge] " + why + "：这个 Unity 版本不支持菜单动态注册，"
                + "「发送到 DSH 输入框」入口不会出现（其它功能不受影响）");
        }
    }

    public static class DshBridgeMenus
    {
        // ⚠ 本类**不挂 [MenuItem]**：菜单项由 DshEntryMenus 按「有没有开内嵌会话窗」动态注册。
        //   直接加 [MenuItem] 会让它在没开窗时也常驻右键菜单（validate 只能置灰，摘不掉父级）。
        // ---------- Hierarchy / GameObject ----------
        public static void SendGameObjectRef()
        {
            var objs = Selection.gameObjects;
            if (objs.Length == 0) return;
            DshComposeSender.Send(objs.Select(DshRef.ForGameObject), "hierarchy");
        }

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
        public static void SendAssetRef()
        {
            var paths = Selection.assetGUIDs
                .Select(AssetDatabase.GUIDToAssetPath)
                .Where(p => !string.IsNullOrEmpty(p))
                .ToArray();
            if (paths.Length == 0) return;
            DshComposeSender.Send(paths.Select(DshRef.ForAsset), "project");
        }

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

        // ---------- 截屏（落盘 + 路径令牌；同属"送进输入框"，没窗时也不出现） ----------
        public static void CaptureGameView()
        {
            var cam = Camera.allCameras.FirstOrDefault(c => c.isActiveAndEnabled);
            if (cam == null) { Debug.LogWarning("[DSH Bridge] 场景中没有可用相机"); return; }
            SendShot("game", "Game 视图", cam);
        }

        public static void CaptureSceneView()
        {
            var sv = SceneView.lastActiveSceneView;
            if (sv == null || sv.camera == null) return;
            SendShot("scene", "Scene 视图", sv.camera);
        }

        static void SendShot(string kind, string label, Camera cam)
        {
            var path = DshShot.Save(cam, kind);
            if (string.IsNullOrEmpty(path)) { Debug.LogWarning("[DSH Bridge] 截屏失败：没有可用相机"); return; }
            DshComposeSender.Send(new[] { "[unity:shot] " + label + " → " + path.Replace('\\', '/') }, "screenshot");
        }
    }

    /// <summary>
    /// 视图快照：渲染一帧 → 落盘 &lt;workspace&gt;/.dsh/unity-shots → 返回绝对路径。
    /// 拖拽的「视图栏」和 Tools 菜单的截屏共用这一份，避免两处各自的宽高/命名漂移。
    /// </summary>
    public static class DshShot
    {
        public static string Save(Camera cam, string kind, int width = 1600, int height = 900)
        {
            if (cam == null) return null;
            var tex = Render(cam, width, height);
            if (tex == null) return null;
            string path = null;
            try
            {
                Directory.CreateDirectory(DshBridgeSettings.ShotDir);
                path = Path.Combine(DshBridgeSettings.ShotDir,
                    DateTime.Now.ToString("yyyyMMdd-HHmmss-fff") + "_" + kind + ".png");
                File.WriteAllBytes(path, tex.EncodeToPNG());
            }
            catch (Exception err)
            {
                Debug.LogWarning("[DSH Bridge] 快照落盘失败: " + err.Message);
                path = null;
            }
            finally { UnityEngine.Object.DestroyImmediate(tex); }
            return path;
        }

        /// <summary>优先当前 Scene 视图（用户看的就是它）；没有就退到场景里第一个活相机。</summary>
        public static Camera BestCamera()
        {
            var sv = SceneView.lastActiveSceneView;
            if (sv != null && sv.camera != null) return sv.camera;
            return Camera.allCameras.FirstOrDefault(c => c.isActiveAndEnabled);
        }

        public static Texture2D Render(Camera cam, int w, int h)
        {
            if (cam == null || w <= 0 || h <= 0) return null;
            var rt = RenderTexture.GetTemporary(w, h, 24, RenderTextureFormat.ARGB32);
            var prev = cam.targetTexture;
            try
            {
                cam.targetTexture = rt;
                cam.Render();
                var tex = new Texture2D(w, h, TextureFormat.RGB24, false);
                RenderTexture.active = rt;
                tex.ReadPixels(new UnityEngine.Rect(0, 0, w, h), 0, 0);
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

        [MenuItem("Tools/DSH Bridge/拖拽落点自检", false, 32)]
        static void DropProbe()
        {
            Debug.Log("[DSH Bridge] drop 自检：" + DshDropCatcher.Probe());
        }
    }

    /// <summary>
    /// 把「拖进内嵌会话窗」的对象接住并送进 DSH 输入框。
    ///
    /// 为什么必须自己在 Unity 侧接：Unity 面板拖拽 = 鼠标捕获 + GUI 事件，**不是 OLE 数据对象**；
    /// 指针移进自建宿主窗后没有任何窗口收 drop，Unity 自己把光标切成「禁止」，松手即作废。
    /// WebView2 的 IDropTarget 只认 CF_HDROP/CF_UNICODETEXT 这类真实数据对象，
    /// 所以往内嵌窗里塞 drop target 也没用 —— 只能在 Unity 这侧把落点认下来。
    ///
    /// 判据：拖拽活跃（DragAndDrop.objectReferences 非空）+ 屏幕物理坐标落在某个内嵌窗真实矩形内
    ///      + 左键在此抬起 ⇒ 解析成引用令牌，走既有 compose 通道（与右键「发送到 DSH 输入框」同一条路）。
    /// 期间把光标换成「可放置」，压掉 Unity 的禁止光标。
    /// </summary>
    [InitializeOnLoad]
    public static class DshDropCatcher
    {
        const int VK_LBUTTON = 0x01;
        const int VK_ESCAPE = 0x1B;
        const int IDC_HAND = 32649;

        [StructLayout(LayoutKind.Sequential)]
        struct POINT { public int X, Y; }

        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out POINT p);

        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int vk);

        [DllImport("user32.dll")]
        static extern IntPtr SetCursor(IntPtr cursor);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr LoadCursorW(IntPtr instance, IntPtr name);

        static IntPtr _hand;
        static bool _hot;                              // 本次拖拽是否曾悬停在会话窗上
        static bool _consumed;                         // 本次拖拽已投递（防多帧重复）
        static bool _seen;                             // 本次拖拽已记过起始日志
        static UnityEngine.Object[] _snapshot;         // 拖拽中抓的对象快照（拖拽结束后 DragAndDrop 会清空）
        static int _delivered;

        public static int DeliveredCount { get { return _delivered; } }

        /// <summary>人读自检：光标在哪、算不算在会话窗上（命中哪一栏）、投递过几次。</summary>
        public static string Probe()
        {
            POINT p;
            bool ok = GetCursorPos(out p);
            string winId = null; int zone = -1;
            bool over = ok && DshEmbed.HitHostZone(p.X, p.Y, out winId, out zone);
            return "cursor=" + (ok ? p.X + "," + p.Y : "?")
                + " overHost=" + over + (over ? "(" + winId + ":" + zone + ")" : "")
                + " hot=" + _hot + " delivered=" + _delivered
                + " drop=" + DshEmbed.DropState()
                + " rects=[" + DshEmbed.HostRects() + "]";
        }

        static DshDropCatcher()
        {
            EditorApplication.update -= Poll;          // 域重载后可能残留，先摘再挂
            EditorApplication.update += Poll;
        }

        static void Poll()
        {
            var objs = DragAndDrop.objectReferences;
            bool dragging = objs != null && objs.Length > 0;
            if (dragging) _snapshot = objs;

            POINT p;
            bool hasCursor = GetCursorPos(out p);
            bool down = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;

            string winId = null;
            int zone = -1;
            // 落点用**几何矩形**判（DshEmbed.HitHostZone）：提示层一出来宿主窗就 SW_HIDE 了，
            // 按可见性判会在同一帧变成"已经拖走了"，提示层一亮就灭。
            bool over = hasCursor && dragging && DshEmbed.HitHostZone(p.X, p.Y, out winId, out zone);

            if (!dragging)
            {
                // 松手/取消那一帧：Unity 往往已把拖拽状态清了，只能就此刻光标位置再判一次
                string w2 = null; int z2 = -1;
                bool stillOver = hasCursor && DshEmbed.HitHostZone(p.X, p.Y, out w2, out z2);
                if (_hot && !_consumed && stillOver)
                {
                    _consumed = true;
                    Deliver(_snapshot, z2, w2);
                }
                else if (_hot || _consumed)
                {
                    Debug.Log("[DSH Bridge] drop: 拖拽结束 hot=" + _hot + " consumed=" + _consumed
                        + " cursor=" + (hasCursor ? p.X + "," + p.Y : "?") + " stillOver=" + stillOver);
                }
                else if (_seen)
                {
                    Debug.Log("[DSH Bridge] drop: 拖拽结束（没进过会话窗）cursor=" + (hasCursor ? p.X + "," + p.Y : "?"));
                }
                DshEmbed.SetDropHint(null, -1, null);
                _hot = false; _consumed = false; _seen = false; _snapshot = null;
                return;
            }

            if (!_seen)
            {
                // 每条拖拽只记一行：这行同时是"拖拽监听活着"和"宿主矩形登记着"的证据
                _seen = true;
                Debug.Log("[DSH Bridge] drop: 拖拽开始 objs=" + _snapshot.Length + " rects=[" + DshEmbed.HostRects() + "]");
            }

            // 提示层：命中的窗口点亮对应栏，其余窗口一律清空（多开时不能两个都亮）
            DshEmbed.SetDropHint(winId, zone, over ? Summary(_snapshot) : null);
            if (over) DshEmbed.RepaintHosts();

            if (over && !_hot)
            {
                _hot = true;
                Debug.Log("[DSH Bridge] drop: 进入会话窗 zone=" + zone + " x=" + p.X + " y=" + p.Y
                    + " objs=" + _snapshot.Length + " rects=" + DshEmbed.HostRects());
            }
            else if (!over && _hot && !_consumed)
            {
                _hot = false;
                Debug.Log("[DSH Bridge] drop: 离开会话窗（拖拽未投递）");
            }

            // 光标：压掉 Unity 的「禁止」；visualMode 一并改成 Copy，让 Unity 自己的光标逻辑也认为这里可放
            if (over)
            {
                try { DragAndDrop.visualMode = DragAndDropVisualMode.Copy; } catch (Exception) { }
                if (_hand == IntPtr.Zero) _hand = LoadCursorW(IntPtr.Zero, (IntPtr)IDC_HAND);
                if (_hand != IntPtr.Zero) SetCursor(_hand);
            }

            if ((GetAsyncKeyState(VK_ESCAPE) & 0x8000) != 0 && !_consumed)
            {
                _consumed = true;                     // ESC 取消：不投递
                _hot = false;
                DshEmbed.SetDropHint(null, -1, null);
                Debug.Log("[DSH Bridge] drop: ESC 取消");
                return;
            }

            if (over && !down && !_consumed)
            {
                _consumed = true;
                Deliver(_snapshot, zone, winId);
            }
        }

        /// <summary>拖过来的是什么（提示层顶部横幅用）：让用户松手前就确认没拖错对象。</summary>
        static string Summary(UnityEngine.Object[] objs)
        {
            if (objs == null || objs.Length == 0) return null;
            var first = objs[0];
            if (first == null) return null;
            return objs.Length == 1 ? first.name : first.name + " 等 " + objs.Length + " 个";
        }

        static string ZoneName(int zone)
        {
            if (zone == DshRefDetail.ZoneBasic) return "基础栏";
            if (zone == DshRefDetail.ZoneView) return "视图栏";
            return "详细栏";
        }

        // 单条消息的字符预算：与 DshRefDetail.MaxChars 同量级，超了就截断（再多 agent 也吸不动）
        const int DropCharBudget = 14000;

        static void Deliver(UnityEngine.Object[] objs, int zone, string windowId)
        {
            var lines = new List<string>();
            int total = 0, count = 0;

            if (objs != null)
            {
                foreach (var o in objs)
                {
                    var one = DshRefDetail.ForObject(o, zone);
                    if (one.Count == 0) continue;
                    lines.AddRange(one);
                    count++;
                    foreach (var l in one) total += l.Length + 1;
                    if (total > DropCharBudget) { lines.Add("  …（内容过多，已截断）"); break; }
                }
            }
            if (lines.Count == 0)
            {
                var paths = DragAndDrop.paths;
                if (paths != null)
                {
                    foreach (var path in paths)
                    {
                        var one = DshRefDetail.ForAsset(path, zone);
                        if (one.Count == 0) continue;
                        lines.AddRange(one);
                        count++;
                    }
                }
            }
            if (lines.Count == 0)
            {
                Debug.LogWarning("[DSH Bridge] drop: 落点认到了，但拖拽内容解析不出引用（可能是外部文件或非资产对象）");
                DshEmbed.ToastHost(windowId, "认不出拖的是什么（外部文件？）", true);
                return;
            }

            // 视图栏：详细内容 + 当前视图快照。Scene/Game 视图本身不是可拖对象，
            // 所以"拖 view 进去"用这一栏替代 —— 拖任何东西来，画面替你拍下来。
            if (zone == DshRefDetail.ZoneView)
            {
                var shot = DshShot.Save(DshShot.BestCamera(), "drop-view");
                lines.Add(string.IsNullOrEmpty(shot)
                    ? "[unity:shot] （没有可用相机，快照未生成）"
                    : "[unity:shot] 当前视图快照 → " + shot.Replace('\\', '/'));
            }

            string error;
            long t0 = DateTime.UtcNow.Ticks;
            bool ok = DshComposeSender.Send(lines, "drop", "caret", out error);
            int ms = (int)((DateTime.UtcNow.Ticks - t0) / TimeSpan.TicksPerMillisecond);

            if (ok)
            {
                _delivered++;
                DshEmbed.ToastHost(windowId, "已插入" + ZoneName(zone) + " · " + count + " 个对象 · " + lines.Count + " 行 · " + ms + "ms", false);
            }
            else
            {
                DshEmbed.ToastHost(windowId, "插入失败：" + Short(error), true);
            }
            Debug.Log("[DSH Bridge] drop 投递 zone=" + zone + " 行=" + lines.Count + " 对象=" + count
                + " 成功=" + ok + " 耗时=" + ms + "ms（累计 " + _delivered + "）"
                + (ok ? "" : " 原因=" + error));
        }

        static string Short(string s, int max = 90)
            => string.IsNullOrEmpty(s) || s.Length <= max ? (s ?? "") : s.Substring(0, max) + "…";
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
